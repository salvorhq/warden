/**
 * The MCP endpoint as a Web Standard fetch handler (hosted plan v3, items S4 and S5). A Cloudflare Durable Object
 * calls it with a Request and returns the Response. There is no listener and no session. No tenant, agent, request
 * or credential data is kept in module state. The body read can start timers (the optional deadline and short
 * turns of the event loop); it clears them before the answer.
 *
 * Each POST is handled statelessly: a new McpServer and a new WebStandardStreamableHTTPServerTransport for the one
 * request, closed in a finally block. No Mcp-Session-Id is issued, and an incoming one has no effect. The order of
 * the checks: the path, the Host and Origin verdict, the Authenticator, the method, the body, then the authority
 * again (isAuthorized: assertCurrent and the agent's approval settings) after the body, after the connect of the
 * server, and right before the answer leaves: after the cleanup of the server and the transport, in the outer
 * function. Every answer carries Cache-Control: no-store.
 *
 * The options are read once, at construction: the handler keeps its own copy of each value that it uses, so a later
 * change to the options object changes nothing. A used body (Request.bodyUsed) gets 400 before the read.
 * docs/hosted-handlers.md gives the full contract.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.js";
import { MAX_FEEDBACK_BODY } from "../feedback.js";
import { oauthCallbackResponse } from "../google/callback.js";
import { limitedBody, refusalBytes, whatsappReplyLimit } from "../mcp/reply-limit.js";
import { buildMcpServer } from "../mcp/server.js";
import type { Authenticator, Principal } from "../ports/auth.js";
import { capabilitiesOf } from "../ports/profile.js";
import type { AnyTenantContext } from "../tenant-context.js";
import type { OriginPolicy } from "../transports/origin.js";
import { authInfoOf, stillAuthorized } from "../transports/principal.js";
import { BodyError, readBodyLimited, utf8 } from "./body.js";

/** The body limit of an MCP request, as in src/http.ts. */
export const MCP_MAX_BODY = 1024 * 1024;

export interface McpLimits {
  /** The largest body of a request. Default: 1 MiB, the limit of src/http.ts. */
  maxBodyBytes?: number;
  /**
   * The largest body of one tools/call of submit_feedback, when the profile has that tool. Default: the feedback
   * limit of src/feedback.ts, as for a session request of src/http.ts. It is never lower than maxBodyBytes.
   */
  maxFeedbackBodyBytes?: number;
  /**
   * The longest time the read of the body may take, in milliseconds. Absent: no deadline. A read past it gets 408.
   * The request signal stops the read in any case.
   */
  bodyDeadlineMs?: number;
}

export interface McpFetchDeps {
  /** The context of one tenant. A handler serves this context and no other one. */
  app: AnyTenantContext;
  config: Config;
  /**
   * The tenant of this handler. A principal of another tenant gets 401, before any store is read. Self-hosted:
   * LOCAL_TENANT.
   */
  tenant: string;
  /** The only door. Required: the hosted profile has no default sign-in. */
  authenticator: Authenticator;
  /**
   * The Host and Origin checks. The caller gives the allowed hosts. Hosted: new McpOriginPolicy(hosts, { scheme:
   * "https", strict: true }).
   */
  originPolicy: OriginPolicy;
  limits?: McpLimits;
  /**
   * Serve GET /oauth/google/callback with these Host values, as src/http.ts does. Absent (the default): the path
   * gives 404. The hosted profile refuses it: the constructor throws when a hosted context gets this option.
   */
  googleCallbackHosts?: ReadonlySet<string>;
}

export type McpFetchHandler = (request: Request) => Promise<Response>;

/** "/warden" is an exact alias of "/mcp". Both paths use the same handler, auth and policy. */
const MCP_PATHS = Object.freeze(["/mcp", "/warden"]);

/**
 * The only request headers that the SDK sees. The SDK copies every header and the URL of its Request into
 * extra.requestInfo of each tool call, so the credential, the cookies, an assertion header and the query stay out.
 * In stateless mode the SDK reads only these: Accept and Content-Type for the POST checks, MCP-Protocol-Version
 * for the version check.
 */
const SDK_HEADERS = Object.freeze(["accept", "content-type", "mcp-protocol-version"]);

const json = (status: number, message: string, headers: Record<string, string> = {}, code = -32000): Response =>
  new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), { status, headers: { "Content-Type": "application/json", ...headers } });

/** Every answer of this handler: Cache-Control no-store, and no body for HEAD. */
function finish(response: Response, head: boolean): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  if (head) { void response.body?.cancel().catch(() => undefined); }
  return new Response(head ? null : response.body, { status: response.status, statusText: response.statusText, headers });
}

/** The name of an error class when it is a plain identifier, for the log. Never the message. */
function errorClass(error: unknown): string {
  if (error === null || typeof error !== "object") return "unknown";
  let name: unknown;
  try { name = (Object.getPrototypeOf(error) as { constructor?: { name?: unknown } } | null)?.constructor?.name; } catch { return "unknown"; }
  return typeof name === "string" && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name) ? name : "unknown";
}

function logCatalog(agent: string): void {
  try { console.error(`[warden] tools_list_requested: ${JSON.stringify({ agent })}`); }
  catch { /* Diagnostics must not change a request. */ }
}

function positive(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`The MCP limit ${name} must be a positive integer.`);
  return value;
}

/**
 * One explicit read of each limit, at construction. A getter on a class prototype or a non-enumerable property
 * counts, as for any McpLimits value; an object spread would drop them. The handler keeps only the numbers.
 */
function readLimit(limits: McpLimits | undefined, name: keyof McpLimits): unknown {
  if (limits === undefined) return undefined;
  try { return limits[name]; }
  catch { throw new Error(`The MCP limit ${name} must be a positive integer.`); }
}

/**
 * A frozen copy of the values of the principal, made right after authenticate(). The handler uses only this copy:
 * an adapter that changes the object that it returned (a rotation, a new binding) cannot move the checks of this
 * request to other values. An Authenticator must key assertCurrent on these values, not on the object identity.
 */
function frozenPrincipal(principal: Principal): Principal {
  const scopes: readonly string[] = Object.freeze([...principal.scopes]);
  return Object.freeze({ tenant: principal.tenant, agentId: principal.agentId, method: principal.method, scopes, binding: principal.binding });
}

/** The answer of an aborted request. The client is gone, so nobody reads it. */
function abortedResponse(signal: AbortSignal): Promise<Response> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(json(400, "request aborted"));
    signal.addEventListener("abort", () => resolve(json(400, "request aborted")), { once: true });
  });
}

/** The parts of the SDK that the handler builds for each request. Tests replace them to prove the cleanup. */
export interface McpFactories {
  server: typeof buildMcpServer;
  transport: (options: ConstructorParameters<typeof WebStandardStreamableHTTPServerTransport>[0]) => WebStandardStreamableHTTPServerTransport;
}

const FACTORIES: Readonly<McpFactories> = Object.freeze<McpFactories>({
  server: buildMcpServer,
  transport: (options) => new WebStandardStreamableHTTPServerTransport(options),
});

export function createMcpFetchHandler(deps: McpFetchDeps, factories: Readonly<McpFactories> = FACTORIES): McpFetchHandler {
  const { app, config, tenant, authenticator, originPolicy } = deps;
  // One read of the callback hosts, into a copy of this handler. Dispatch uses only this copy.
  const callbackOption = deps.googleCallbackHosts;
  if (!authenticator) throw new Error("createMcpFetchHandler needs an Authenticator.");
  if (!originPolicy) throw new Error("createMcpFetchHandler needs an OriginPolicy.");
  if (!tenant) throw new Error("createMcpFetchHandler needs the tenant of the context.");
  // The hosted broker owns the Google OAuth. The callback would be a second door that takes an OAuth code.
  if (app.profile.hosted && callbackOption !== undefined) {
    throw new Error("createMcpFetchHandler: the hosted profile cannot serve the Google callback. Leave googleCallbackHosts absent.");
  }
  const callbackHosts: ReadonlySet<string> | undefined = callbackOption === undefined ? undefined : new Set(callbackOption);
  // One read of each limit, here. The handler keeps the three numbers, never the limits object.
  const limits = deps.limits;
  const bodyOption = readLimit(limits, "maxBodyBytes");
  const feedbackOption = readLimit(limits, "maxFeedbackBodyBytes");
  const deadlineOption = readLimit(limits, "bodyDeadlineMs");
  const maxBody = positive(bodyOption, MCP_MAX_BODY, "maxBodyBytes");
  const maxFeedback = Math.max(maxBody, positive(feedbackOption, MAX_FEEDBACK_BODY, "maxFeedbackBodyBytes"));
  const deadline = deadlineOption === undefined ? undefined : positive(deadlineOption, 0, "bodyDeadlineMs");
  const feedbackOn = capabilitiesOf(app.profile).feedback;
  const unauthorized = () => json(401, "unauthorized", { "WWW-Authenticate": authenticator.challenge });

  async function readJson(request: Request): Promise<unknown> {
    const limit = feedbackOn ? maxFeedback : maxBody;
    const bytes = await readBodyLimited(request.body, request.headers.get("content-length"), limit,
      { tooLarge: "body too large", failed: "invalid request", timedOut: "request timeout" },
      // A body that the caller read in part and released is used, but not locked: it is refused all the same.
      { signal: request.signal, used: request.bodyUsed, ...(deadline !== undefined ? { deadlineMs: deadline } : {}) });
    let body: unknown;
    try { body = JSON.parse(utf8(bytes)); }
    catch { throw new BodyError(400, "invalid JSON"); }
    const feedback = (body as { method?: unknown; params?: { name?: unknown } } | null)?.method === "tools/call"
      && (body as { params?: { name?: unknown } }).params?.name === "submit_feedback";
    if (bytes.byteLength > maxBody && !feedback) throw new BodyError(413, "body too large");
    return body;
  }

  /**
   * The answer of one request. `release` is set when the answer comes from the SDK: the outer function calls it after
   * the cleanup, right before the answer leaves, and a false result drops the answer for the 401.
   */
  interface Outcome { response: Response; release?: () => boolean }

  async function handle(request: Request, url: URL): Promise<Outcome> {
    const plain = (response: Response): Outcome => ({ response });
    if (url.pathname === "/oauth/google/callback" && callbackHosts) {
      return plain(await oauthCallbackResponse(app.emailAccounts, request, callbackHosts));
    }
    if (!MCP_PATHS.includes(url.pathname)) return plain(json(404, "not found"));
    const facts = { host: request.headers.get("host") ?? undefined, origin: request.headers.get("origin") ?? undefined };
    const hostVerdict = originPolicy.checkHost(facts);
    if (!hostVerdict.ok) return plain(json(hostVerdict.status, hostVerdict.message));
    const originVerdict = originPolicy.checkOrigin(facts);
    if (!originVerdict.ok) return plain(json(originVerdict.status, originVerdict.message));
    // The Authenticator is the only door. The tenant and the agent come from the credential, never from the path,
    // a header that the caller chose or a tool argument.
    const returned = await authenticator.authenticate({ authorization: request.headers.get("authorization") ?? undefined });
    // From here on, only the frozen copy: the tenant check, the agent lookup, every authority check and the authInfo.
    const principal = returned ? frozenPrincipal(returned) : null;
    // The initial tenant check, before any store is read. The later checks are assertCurrent's.
    const agent = principal && principal.tenant === tenant ? app.agents.get(principal.agentId) : undefined;
    if (!principal || !agent || agent.id !== principal.agentId) return plain(unauthorized());
    // Stateless: no standalone stream (GET) and no session to end (DELETE). HEAD gets this answer with no body.
    if (request.method !== "POST") return plain(json(405, "method not allowed", { Allow: "POST" }));
    const body = await readJson(request);
    // One request, one message: a batch would run several tool calls on one body and one principal check.
    if (Array.isArray(body)) return plain(json(400, "batch not supported", {}, -32600));
    // A JSON value that is not an object (null, a number, a string, a boolean) is not a JSON-RPC message.
    if (typeof body !== "object" || body === null) return plain(json(400, "invalid request", {}, -32600));
    const base = stillAuthorized(authenticator, app.agents, principal, agent);
    // The agent of every later check is still the agent of the original id.
    const isAuthorized = () => base() && app.agents.get(principal.agentId)?.id === principal.agentId;
    // The body can take long to arrive. The authority is checked again before any answer: a principal that lost it
    // gets the 401 of an unauthenticated request, with no tool list and no data.
    if (!isAuthorized()) return plain(unauthorized());
    const message = body as { method?: unknown; params?: { protocolVersion?: unknown } };
    if (message.method === "tools/list") logCatalog(agent.id);
    // The response limit of WhatsApp, before the SDK reads the message: each error of the SDK repeats the request ID too.
    const { id } = body as { id?: unknown };
    const requestId = typeof id === "string" || typeof id === "number" ? id : undefined;
    const idTooLong = (): Outcome => ({ response: json(400, "The request ID is too long.", {}, -32600), release: isAuthorized });
    const replyLimit = message.method === "tools/call" && requestId !== undefined ? await whatsappReplyLimit(app, agent.id, message.params) : undefined;
    if (replyLimit !== undefined && refusalBytes(requestId!) > replyLimit) return idTooLong();

    const header = request.headers.get("mcp-protocol-version") ?? "";
    const initVersion = message.method === "initialize" ? message.params?.protocolVersion : undefined;
    const asked = typeof initVersion === "string" ? initVersion : header;
    const requestedVersion = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : "other";
    const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION;

    // The Request of the SDK: a fixed path, no query, and only the headers that the SDK needs. The body is parsed.
    const sdkHeaders = new Headers();
    for (const name of SDK_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) sdkHeaders.set(name, value);
    }
    const sdkRequest = new Request(new URL("/mcp", url.origin), { method: "POST", headers: sdkHeaders });

    // The life of this one request. A client abort ends it, and so does the end of the request. The finally block
    // starts before the listener and the resources, so a failed construction still releases all of them.
    const lifetime = new AbortController();
    const onAbort = () => lifetime.abort();
    let server: McpServer | undefined;
    let transport: WebStandardStreamableHTTPServerTransport | undefined;
    let replyRefused = false;
    try {
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) lifetime.abort();
      server = factories.server(app, config, agent, {
        signal: lifetime.signal,
        // No GET stream exists. A tool-set change waits for the next tool call of a later request.
        standaloneStream: () => false,
        probeTransportInfo: () => ({ requested_protocol: requestedVersion, negotiated_protocol: negotiatedVersion, standalone_sse: false }),
        isAuthorized,
        stateless: true,
        replyRefused: () => { replyRefused = true; },
      });
      // sessionIdGenerator undefined: the stateless mode of the SDK. JSON answers: no event stream and no keep-alive timer.
      transport = factories.transport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: maxFeedback });
      await server.connect(transport);
      if (lifetime.signal.aborted) return plain(json(400, "request aborted"));
      // The connect is asynchronous. The authority is checked again before the SDK reads the message.
      if (!isAuthorized()) return plain(unauthorized());
      const answer = await Promise.race([
        transport.handleRequest(sdkRequest, { parsedBody: body, authInfo: authInfoOf(principal) }),
        abortedResponse(lifetime.signal),
      ]);
      // The answer of the SDK repeats the request ID, and the ID alone nearly fills the response limit of WhatsApp.
      if (replyRefused) {
        void answer.body?.cancel().catch(() => undefined);
        return idTooLong();
      }
      if (replyLimit !== undefined) {
        const { status, headers } = answer;
        return { response: new Response(limitedBody(await answer.text(), replyLimit, requestId!), { status, headers }), release: isAuthorized };
      }
      // Every SDK answer can carry protected data (initialize gives the instructions, tools/list the tools of this
      // agent). It is kept until the cleanup below ends. The outer function then runs the last check.
      return { response: answer, release: isAuthorized };
    } finally {
      request.signal.removeEventListener("abort", onAbort);
      lifetime.abort();
      // server.close() closes its transport too (Protocol.close calls transport.close). The direct transport.close()
      // is the fallback for a connect that failed before the server owned the transport. It depends on an idempotent
      // close: SDK 1.32.2 returns at once on a second call. Do not remove it without a test of a failed connect.
      await server?.close().catch(() => undefined);
      await transport?.close().catch(() => undefined);
    }
  }

  return async (request: Request): Promise<Response> => {
    const head = request.method === "HEAD";
    let response: Response;
    try {
      const outcome = await handle(request, new URL(request.url));
      response = outcome.response;
      // The last check, after the cleanup and right before the answer leaves. A principal that lost its authority
      // meanwhile, also during server.close() or transport.close(), gets the 401 of an unauthenticated request, and
      // the SDK answer is dropped unread.
      if (outcome.release && !outcome.release()) {
        void response.body?.cancel().catch(() => undefined);
        response = unauthorized();
      }
    } catch (error) {
      if (error instanceof BodyError) {
        response = json(error.status, error.message);
      } else {
        // A 500 never says why. Only a fixed word and the error class reach the log, never the message.
        try { console.error(`[warden] request error: ${errorClass(error)}`); } catch { /* Diagnostics must not change a request. */ }
        response = json(500, "internal error");
      }
    }
    return finish(response, head);
  };
}
