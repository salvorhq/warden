import { WARDEN_VERSION } from "../version.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import { canonicalJson } from "../audit.js";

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
}

/** The requests of one operation. They share one MCP session, so the tool check and the tool call need one initialize. */
export interface UpstreamSession {
  fingerprint(): Promise<Fingerprint>;
  call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}
/** The open client of a session. null before the first request and after a failed one. */
interface Held { client: Client | null }

const sha = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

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

  /**
   * Run one operation on one MCP session. The session opens at the first request and closes when `work` settles.
   * The caller checks the fingerprint before it calls a tool: this class does not hold the pin.
   */
  async session<T>(work: (session: UpstreamSession) => Promise<T>): Promise<T> {
    return this.holding((held) => work({
      fingerprint: async () => fingerprintTools(await this.listOn(held)),
      call: (name, args) => this.callOn(held, name, args),
    }));
  }

  private async holding<T>(work: (held: Held) => Promise<T>): Promise<T> {
    const held: Held = { client: null };
    try { return await work(held); }
    finally { await this.release(held); }
  }

  private async release(held: Held): Promise<void> {
    const client = held.client;
    held.client = null;
    await client?.close().catch(() => undefined);
  }

  /** Send requests on the held client, or open one first. A failure closes it, so a retry starts on a new session. */
  private async withClient<T>(held: Held, work: (client: Client) => Promise<T>): Promise<T> {
    if (held.client) {
      try { return await work(held.client); }
      catch (error) { await this.release(held); throw error; }
    }
    const doFetch = this.o.fetchImpl ?? fetch;
    const transport = new StreamableHTTPClientTransport(new URL(this.o.url), {
      // No authProvider: the SDK would ask Google for every advertised scope, including send.
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${await this.o.bearer()}`);
        const response = await doFetch(url, { ...init, headers });
        if (response.status === 429) {
          const delay = retryAfterMillis(response.headers.get("retry-after"));
          await response.body?.cancel();
          throw new UpstreamError("The upstream request exceeded its quota.", 429, undefined, delay);
        }
        return response;
      },
    });
    const client = new Client({ name: "warden", version: WARDEN_VERSION }, { capabilities: {} });
    held.client = client;
    try {
      await client.connect(transport, { timeout: this.o.timeoutMs ?? 30_000 });
      return await work(client);
    } catch (error) {
      await this.release(held);
      throw error;
    }
  }

  private async retrying<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await work(); }
      catch (error) {
        const status = error instanceof StreamableHTTPError ? error.code : error instanceof UpstreamError ? error.status : undefined;
        if (status === 401 && attempt === 1) { await this.o.refresh(); continue; }
        if (status === 429 && attempt === 1) { await new Promise((resolve) => setTimeout(resolve, error instanceof UpstreamError ? error.retryAfterMs : 1000)); continue; }
        if (error instanceof UpstreamError) throw error;
        throw new UpstreamError("Upstream request failed.", status, { cause: error });
      }
    }
  }

  async listTools(): Promise<Array<{ name: string; inputSchema: unknown; outputSchema?: unknown }>> {
    return this.holding((held) => this.listOn(held));
  }

  private async listOn(held: Held): Promise<Array<{ name: string; inputSchema: unknown; outputSchema?: unknown }>> {
    return this.retrying(() => this.withClient(held, async (client) => {
      const tools: Array<{ name: string; inputSchema: unknown; outputSchema?: unknown }> = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 100; page++) {
        const result = await client.listTools(cursor ? { cursor } : {}, { timeout: this.o.timeoutMs ?? 30_000 });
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
    }));
  }

  async fingerprint(): Promise<Fingerprint> {
    return fingerprintTools(await this.listTools());
  }

  async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.holding((held) => this.callOn(held, name, args));
  }

  private async callOn(held: Held, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.o.allowlist.includes(name)) throw new UpstreamError(`Warden does not call the upstream tool "${name}".`);
    return this.retrying(() => this.withClient(held, async (client) => {
      // Not client.callTool(): after tools/list on the same client it also checks the output schema and the task support,
      // and it would refuse results that Warden accepts when the call has a session of its own.
      const result = await client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, { timeout: this.o.timeoutMs ?? 30_000 });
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
    }));
  }
}
