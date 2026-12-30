import { WARDEN_VERSION } from "../version.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ErrorCode, ListToolsResultSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import { canonicalJson } from "../audit.js";
import { waitFor } from "../google/wait.js";

export class UpstreamError extends Error {
  constructor(message: string, readonly status?: number, options?: ErrorOptions, readonly retryAfterMs = 1000) { super(message, options); this.name = "UpstreamError"; }
}
export interface UpstreamResourceInfo { resourceType: string; resourceName: string }
/** A typed error from this tool call, never an HTTP or MCP session status. */
export class UpstreamToolNotFoundError extends UpstreamError {
  constructor(readonly tool: string, readonly resourceInfo?: UpstreamResourceInfo) {
    super("The upstream tool reported a missing resource.");
    this.name = "UpstreamToolNotFoundError";
  }
}
// PENDING JAY'S DECISION (HAR-136 Gap #4: Google MCP form elicitation)
// Google's Workspace MCP servers can ask for the user's approval in a form before they answer a call. Warden declares no
// elicitation capability and shows no such form. Until the decision, every sign of such a question ends the call with
// UpstreamElicitationError: no answer to the question, no other endpoint, no retry and no partial result.
export type ElicitationSign = "missing_client_capability" | "input_required" | "elicitation_request" | "url_elicitation_required";
/** The upstream wants an answer from the user before it gives a result. The message holds no upstream text. */
export class UpstreamElicitationError extends UpstreamError {
  constructor(readonly sign: ElicitationSign, options?: ErrorOptions) {
    super("The upstream server asks for an approval that Warden cannot give. The call did not complete.", undefined, options);
    this.name = "UpstreamElicitationError";
  }
}
/** JSON-RPC error codes: MissingRequiredClientCapability (MCP 2026-07-28) and URLElicitationRequired (MCP 2025-11-25). */
const ELICITATION_CODES = new Map<unknown, ElicitationSign>([[-32021, "missing_client_capability"], [ErrorCode.UrlElicitationRequired, "url_elicitation_required"]]);
/** The sign in an error of the SDK: a JSON-RPC error, or an HTTP error whose body is a JSON-RPC error (HTTP 400 in the MCP specification). */
function elicitationSignOf(error: unknown): ElicitationSign | undefined {
  if (error instanceof McpError) return ELICITATION_CODES.get(error.code);
  if (!(error instanceof StreamableHTTPError)) return undefined;
  const at = error.message.indexOf("{");
  if (at < 0) return undefined;
  try { return ELICITATION_CODES.get((JSON.parse(error.message.slice(at)) as { error?: { code?: unknown } }).error?.code); }
  catch { return undefined; }
}
/** An InputRequiredResult: the server gave questions, or a state for a second try, in place of a result. */
const inputRequired = (result: Record<string, unknown>): boolean =>
  result.resultType === "input_required" || result.inputRequests !== undefined || result.requestState !== undefined;

const notFoundSchema = z.object({ error: z.object({ code: z.literal(404), status: z.literal("NOT_FOUND"),
  details: z.array(z.record(z.string(), z.unknown())).optional() }) });
const resourceInfoSchema = z.object({ resourceType: z.string().min(1), resourceName: z.string().min(1) });
function toolNotFound(name: string, content: unknown): UpstreamToolNotFoundError | null {
  const parsed = notFoundSchema.safeParse(content);
  if (!parsed.success) return null;
  const resources = (parsed.data.error.details ?? []).filter((d) => d["@type"] === "type.googleapis.com/google.rpc.ResourceInfo");
  if (resources.length > 1) return null;
  if (!resources.length) return new UpstreamToolNotFoundError(name);
  const resource = resourceInfoSchema.safeParse(resources[0]);
  return resource.success ? new UpstreamToolNotFoundError(name, resource.data) : null;
}
/** Retry-After can contain seconds or an HTTP date. Gmail waits never exceed two seconds. */
export function retryAfterMillis(value: string | null): number {
  if (value === null) return 1000;
  const delay = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, Math.min(delay, 2000)) : 1000;
}
export interface Fingerprint { all: string; tools: Record<string, string> }
export interface UpstreamOptions {
  url: string;
  allowlist: readonly string[];
  bearer: () => Promise<string>;
  refresh: () => Promise<void>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** a tool result that is not JSON comes back as { text }. Gmail leaves this off and fails closed. */
  textResult?: boolean;
  /** Stops the retry wait. After it aborts, no second attempt starts. The caller passes it to its own fetchImpl for the requests. */
  signal?: AbortSignal;
}

/**
 * Compares the tools of a session with the pin that the caller holds. It throws when the call must not be sent, and
 * that error reaches the caller unchanged. It must not send requests on the session itself.
 */
export type VerifyTools = (current: Fingerprint) => Promise<void> | void;
/**
 * Starts the tool check of a replacement session. It runs before that session opens, so the caller can end a kept check
 * result and read the pin before the tools are listed. An error reaches the caller unchanged, and nothing is sent.
 */
export type StartToolCheck = () => VerifyTools;
/**
 * The requests of one operation. They share one MCP session, so the tool check and the tool call need one initialize.
 * The requests run one after the other. After the operation ends every request throws.
 */
export interface UpstreamSession {
  fingerprint(): Promise<Fingerprint>;
  /** `startCheck` runs when a new MCP session must replace the one that the caller checked. Its result runs before tools/call. */
  call(name: string, args: Record<string, unknown>, startCheck: StartToolCheck): Promise<Record<string, unknown>>;
}
interface Connection {
  client: Client;
  transport: StreamableHTTPClientTransport;
  /** The Mcp-Session-Id of the initialize response, or null without one. undefined until that response arrives. */
  assigned: string | null | undefined;
  /** Aborts the DELETE request that ends the remote session. */
  ending: AbortController;
  /** The server sent an elicitation request on this connection. Warden refused it, so no result of the call counts. */
  elicited: boolean;
}
interface Held {
  /** The open connection. null before the first request and after a failed one. */
  open: Connection | null;
  /** A connection was opened before, so the next one is a replacement. */
  opened: boolean;
  ended: boolean;
}
class SessionEndedError extends Error {
  constructor() { super("The upstream session has ended with its operation."); this.name = "SessionEndedError"; }
}
/** Carries the error of a StartToolCheck or VerifyTools function past the retry and the error mapping. */
class ToolsRefused extends Error { constructor(readonly reason: unknown) { super("The tool check refused the call."); } }
const TERMINATE_TIMEOUT_MS = 2000;
const sessionChanged = () => new UpstreamError("The upstream server changed the MCP session.");

/** Settles with `work`, or rejects with `late()` after `ms`. */
async function within<T>(ms: number, work: Promise<T>, late: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(late()), ms); })]); }
  finally { clearTimeout(timer); }
}

const sha = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

/** The same tools with the same schemas. */
export const sameFingerprint = (a: Fingerprint, b: Fingerprint): boolean => canonicalJson(a) === canonicalJson(b);

/** names and schemas only. Descriptions are long prompt text that changes often. */
export function fingerprintTools(tools: Array<{ name: string; inputSchema: unknown; outputSchema?: unknown }>): Fingerprint {
  const entries = [...tools].sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => [t.name, sha({ name: t.name, inputSchema: t.inputSchema, outputSchema: t.outputSchema ?? null })] as const);
  return { all: sha(entries), tools: Object.fromEntries(entries) };
}

/** A change to an allowlisted tool blocks the path until the owner accepts it. Other changes only warn. */
export function compareFingerprint(stored: Fingerprint | null, current: Fingerprint, allowlist: readonly string[]) {
  if (!stored) return { changed: false, blocked: [] as string[] };
  const blocked = allowlist.filter((name) => stored.tools[name] !== current.tools[name]);
  return { changed: stored.all !== current.all, blocked };
}

/** an MCP client for one remote server, with Warden's own bearer token and a tool allowlist. */
export class UpstreamMcp {
  constructor(private readonly o: UpstreamOptions) {}

  /** the URL that Warden calls. Trust compares its origin with the publisher. */
  get url(): string { return this.o.url; }

  private get timeoutMs(): number { return this.o.timeoutMs ?? 30_000; }

  /**
   * Run one operation on one MCP session. The session opens at the first request and closes when `work` settles.
   * The caller checks the fingerprint before it calls a tool: this class does not hold the pin. When a failure replaces
   * the session, call() starts a new check with the caller's `startCheck`, and lists the tools again before it sends tools/call.
   */
  async session<T>(work: (session: UpstreamSession) => Promise<T>): Promise<T> {
    return this.holding((held) => {
      // One request at a time: a failure closes the connection, and that must not cut off another request.
      let last: Promise<unknown> = Promise.resolve();
      const inOrder = <R>(step: () => Promise<R>): Promise<R> => {
        const run = last.then(step);
        last = run.catch(() => undefined);
        return run;
      };
      return work({
        fingerprint: () => inOrder(async () => fingerprintTools(await this.listOn(held))),
        call: (name, args, startCheck) => inOrder(() => this.callOn(held, name, args, startCheck)),
      });
    });
  }

  private async holding<T>(work: (held: Held) => Promise<T>): Promise<T> {
    const held: Held = { open: null, opened: false, ended: false };
    try { return await work(held); }
    finally {
      held.ended = true;
      await this.release(held);
    }
  }

  /** Ends the remote session if initialize gave it an ID, then closes the client. It never throws and never hangs. */
  private async release(held: Held): Promise<void> {
    const open = held.open;
    if (!open) return;
    held.open = null;
    try {
      // Only the ID of the initialize response. The SDK can hold another one, from a later response.
      if (open.assigned && open.transport.sessionId) await within(TERMINATE_TIMEOUT_MS, open.transport.terminateSession(), () => new Error("The session end timed out."));
    } catch { /* best effort: the server also drops an idle session */ }
    finally {
      open.ending.abort();
      await open.client.close().catch(() => undefined);
    }
  }

  /** Send requests on the held connection, or open one first. A failure closes it, so a retry starts on a new session. */
  private async withClient<T>(held: Held, work: (open: Connection) => Promise<T>): Promise<T> {
    if (held.ended) throw new SessionEndedError();
    if (held.open) {
      try { return await work(held.open); }
      catch (error) { await this.release(held); throw error; }
    }
    const doFetch = this.o.fetchImpl ?? fetch;
    const transport = new StreamableHTTPClientTransport(new URL(this.o.url), {
      // No authProvider: the SDK would ask Google for every advertised scope, including send.
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        const ending = init?.method === "DELETE";
        // The SDK takes over a new session ID from any response. A request must not go to a session that was not checked.
        if (!ending && open.assigned !== undefined && headers.get("mcp-session-id") !== open.assigned) throw sessionChanged();
        // The DELETE ends the session that initialize opened, never one that a later response named.
        if (ending && open.assigned) headers.set("mcp-session-id", open.assigned);
        headers.set("Authorization", `Bearer ${await this.o.bearer()}`);
        // The SDK aborts its own signal when the handshake fails. The DELETE must still go out then.
        const response = await doFetch(url, { ...init, headers, ...(ending ? { signal: open.ending.signal } : {}) });
        // The first response that is not a redirect answers initialize.
        if (open.assigned === undefined && (response.status < 300 || response.status > 399)) open.assigned = response.headers.get("mcp-session-id") || null;
        if (response.status === 429) {
          const delay = retryAfterMillis(response.headers.get("retry-after"));
          await response.body?.cancel();
          throw new UpstreamError("The upstream request exceeded its quota.", 429, undefined, delay);
        }
        return response;
      },
    });
    const client = new Client({ name: "warden", version: WARDEN_VERSION }, { capabilities: {} });
    const open: Connection = { client, transport, assigned: undefined, ending: new AbortController(), elicited: false };
    // The SDK answers a request without a handler with "method not found". This handler does the same and keeps the sign.
    client.fallbackRequestHandler = async (request) => {
      if (request.method === "elicitation/create") open.elicited = true;
      throw new McpError(ErrorCode.MethodNotFound, "Method not found");
    };
    held.open = open;
    held.opened = true;
    try {
      // The SDK timeout covers initialize only, not notifications/initialized.
      await within(this.timeoutMs, client.connect(transport, { timeout: this.timeoutMs }), () => new UpstreamError("The upstream handshake timed out."));
      this.sameSession(open);
      return await work(open);
    } catch (error) {
      await this.release(held);
      throw error;
    }
  }

  private sameSession(open: Connection): void {
    if ((open.transport.sessionId ?? null) !== (open.assigned ?? null)) throw sessionChanged();
  }

  private async retrying<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await work(); }
      catch (error) {
        if (error instanceof ToolsRefused) throw error.reason;
        if (error instanceof SessionEndedError) throw error;
        const sign = elicitationSignOf(error);
        if (sign) throw new UpstreamElicitationError(sign, { cause: error });
        const status = error instanceof StreamableHTTPError ? error.code : error instanceof UpstreamError ? error.status : undefined;
        const { signal } = this.o;
        if ((status === 401 || status === 429) && attempt === 1 && !signal?.aborted) {
          if (status === 401) await this.o.refresh();
          else await waitFor(error instanceof UpstreamError ? error.retryAfterMs : 1000, signal).catch(() => undefined);
          if (!signal?.aborted) continue;
        }
        if (signal?.aborted) throw new UpstreamError("The upstream request was stopped.", status, { cause: error });
        if (error instanceof UpstreamError) throw error;
        throw new UpstreamError("Upstream request failed.", status, { cause: error });
      }
    }
  }

  async listTools(): Promise<Array<{ name: string; inputSchema: unknown; outputSchema?: unknown }>> {
    return this.holding((held) => this.listOn(held));
  }

  private async listOn(held: Held): Promise<Array<{ name: string; inputSchema: unknown; outputSchema?: unknown }>> {
    return this.retrying(() => this.withClient(held, (open) => this.listPages(open)));
  }

  private async listPages(open: Connection): Promise<Array<{ name: string; inputSchema: unknown; outputSchema?: unknown }>> {
    const tools: Array<{ name: string; inputSchema: unknown; outputSchema?: unknown }> = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      // Not client.listTools(): it compiles each output schema with Ajv, and a Cloudflare Worker refuses to generate code
      // from a string. Warden does not use those validators. The answer passes the same schema of the SDK.
      const result = await open.client.request({ method: "tools/list", params: cursor ? { cursor } : {} }, ListToolsResultSchema, { timeout: this.timeoutMs });
      this.sameSession(open);
      tools.push(...result.tools);
      if (!result.nextCursor) {
        if (new Set(tools.map((t) => t.name)).size !== tools.length) throw new UpstreamError("The upstream tool list repeats a name.");
        return tools;
      }
      if (cursors.has(result.nextCursor)) throw new UpstreamError("The upstream tool list repeats a page.");
      cursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new UpstreamError("The upstream tool list exceeds its page limit.");
  }

  async fingerprint(): Promise<Fingerprint> {
    return fingerprintTools(await this.listTools());
  }

  async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.holding((held) => this.callOn(held, name, args));
  }

  private async callOn(held: Held, name: string, args: Record<string, unknown>, startCheck?: StartToolCheck): Promise<Record<string, unknown>> {
    if (!this.o.allowlist.includes(name)) throw new UpstreamError(`Warden does not call the upstream tool "${name}".`);
    return this.retrying(async () => {
      let verify: VerifyTools | undefined;
      if (startCheck && held.opened && !held.open && !held.ended) {
        try { verify = startCheck(); }
        catch (error) { throw new ToolsRefused(error); }
      }
      return this.withClient(held, (open) => this.callOnce(open, name, args, verify));
    });
  }

  /** One attempt of a tool call. With `verify`, the tools of this connection are checked first. */
  private async callOnce(open: Connection, name: string, args: Record<string, unknown>, verify?: VerifyTools): Promise<Record<string, unknown>> {
    if (verify) {
      // Part of this attempt, so it gets no retry of its own.
      const current = fingerprintTools(await this.listPages(open));
      try { await verify(current); }
      catch (error) { throw new ToolsRefused(error); }
    }
    // Not client.callTool(): it can also check the output schema and the task support, and it would refuse results that
    // Warden accepts.
    const result = await open.client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, { timeout: this.timeoutMs });
    if (open.elicited) throw new UpstreamElicitationError("elicitation_request");
    if (inputRequired(result)) throw new UpstreamElicitationError("input_required");
    const text = Array.isArray(result.content)
      ? result.content.filter((c): c is { type: "text"; text: string } => c?.type === "text").map((c) => c.text).join("\n") : "";
    if (result.isError) {
      // Prose and transport status cannot prove that the requested resource was deleted.
      throw toolNotFound(name, result.structuredContent) ?? new UpstreamError("The upstream tool failed.");
    }
    const parsed: unknown = result.structuredContent ?? (() => {
      try { return JSON.parse(text); }
      catch { if (this.o.textResult) return { text }; throw new UpstreamError("The upstream tool returned invalid JSON."); }
    })();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UpstreamError("The upstream tool returned an invalid object.");
    return parsed as Record<string, unknown>;
  }
}
