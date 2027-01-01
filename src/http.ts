import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isInitializeRequest, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, type ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { requireHostedAdapter } from "./adapters/auth/hosted.js";
import { LocalBearerAuthenticator } from "./adapters/auth/local-bearer.js";
import type { App } from "./app.js";
import { expandHome, type Config } from "./config.js";
import { handleOAuthCallback } from "./google/callback.js";
import { MAX_FEEDBACK_BODY } from "./feedback.js";
import { REQUEST_RESOLVED } from "./mcp/request-resolved.js";
import { buildMcpServer, warmToolSchemas } from "./mcp/server.js";
import { SessionRegistry, type CloseReason, type SessionLimits } from "./mcp/sessions.js";
import type { Authenticator, Principal } from "./ports/auth.js";
import { OutcomeDispatcher, type DispatcherOptions } from "./runtime/outcome-dispatcher.js";
import { isTailnetIPv4, listenUnix, validateBind } from "./transports/listen.js";
import { authInfoOf, stillAuthorized } from "./transports/principal.js";
import { McpOriginPolicy, type OriginPolicy } from "./transports/origin.js";

export { isTailnetIPv4 };

const MAX_BODY = 1024 * 1024;
/** "/warden" is an exact alias of "/mcp". Both paths use the same handler, auth and policy. */
const MCP_PATHS = new Set(["/mcp", "/warden"]);
interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  /** The session belongs to this principal. A request of another principal is refused. */
  principal: Principal;
  agentId: string;
  lastSeen: number;
  lifetime: AbortController;
  getStreams: Set<ServerResponse>;
  /** The standalone GET stream is open now. */
  streamOpened: () => void;
  standaloneStream: () => boolean;
  isAuthorized: () => boolean;
  /** The open tool calls and pings by their JSON-RPC ID. A signal aborts when the client closed the stream of the call. */
  calls: Map<string | number, AbortSignal>;
}

export interface HttpOptions {
  port?: number;
  /** The agent sign-in. Default: the local bearer token. The hosted profile has no default: its adapter is not in this repository. */
  authenticator?: Authenticator;
  /** The Host and Origin checks. Default: the listener's own addresses. It gets the allowed "address:port" values. */
  originPolicy?: (hosts: ReadonlySet<string>) => OriginPolicy;
  /** Default: the `mcp` section of the config. */
  sessions?: Partial<SessionLimits> & { sweepMs?: number; now?: () => number };
  /** Listen on this Unix socket and on no TCP address. Default: `mcp.socket_path` of the config, which is unset. */
  socketPath?: string;
  /** The timing of the request outcomes, and the resolver and the CA of a test. */
  outcomes?: DispatcherOptions;
}

function logCatalog(agent: string): void {
  try { console.error(`[warden] tools_list_requested: ${JSON.stringify({ agent })}`); }
  catch { /* Diagnostics must not change a request. */ }
}

function logSessionClosed(agent: string, reason: CloseReason): void {
  if (reason === "idle") return;
  // Only the agent id and a fixed reason word.
  try { console.error(`[warden] session_closed: ${JSON.stringify({ agent, reason })}`); }
  catch { /* Diagnostics must not change a request. */ }
}

function send(res: ServerResponse, code: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(code, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

function readBody(req: IncomingMessage, hasSession: boolean): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let failed = false;
    const chunks: Buffer[] = [];
    const fail = (message: string, status: number) => {
      if (failed) return;
      failed = true;
      chunks.length = 0;
      reject(Object.assign(new Error(message), { status }));
    };
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > (hasSession ? MAX_FEEDBACK_BODY : MAX_BODY)) return fail("body too large", 413);
      chunks.push(chunk);
    });
    req.once("error", () => fail("invalid request", 400));
    req.once("aborted", () => fail("request aborted", 400));
    req.once("end", () => {
      if (failed) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (size > MAX_BODY && !(body?.method === "tools/call" && body?.params?.name === "submit_feedback")) {
          return fail("body too large", 413);
        }
        resolve(body);
      }
      catch { fail("invalid JSON", 400); }
    });
  });
}

/** The JSON-RPC IDs of the tool calls and pings in one POST body. Both can carry a change of the tool list. */
function trackedIds(body: unknown): Array<string | number> {
  return (Array.isArray(body) ? body : [body]).flatMap((message: { method?: unknown; id?: unknown } | null | undefined) =>
    (message?.method === "tools/call" || message?.method === "ping") && (typeof message.id === "string" || typeof message.id === "number") ? [message.id] : []);
}

export async function startHttp(
  app: App,
  config: Config,
  opts: HttpOptions = {},
): Promise<{ urls: string[]; ports: number[]; close(): Promise<void> }> {
  const configuredSocket = opts.socketPath ?? (config.mcp.socket_path ? expandHome(config.mcp.socket_path) : undefined);
  if (!configuredSocket) validateBind(config.bind);
  // The hosted profile needs the hosted sign-in. This build does not have it, so the listener does not start.
  const authenticator = app.profile.hosted
    ? requireHostedAdapter(opts.authenticator, "Hosted agent sign-in (signed assertion and MCP OAuth)")
    : opts.authenticator ?? new LocalBearerAuthenticator(app.agents);
  const limits: SessionLimits = {
    maxSessions: opts.sessions?.maxSessions ?? config.mcp.max_sessions,
    maxPerAgent: opts.sessions?.maxPerAgent ?? config.mcp.max_sessions_per_agent,
    idleMs: opts.sessions?.idleMs ?? config.mcp.session_idle_minutes * 60 * 1000,
  };
  const endSession = (session: Session) => {
    session.lifetime.abort();
    void session.server.close().catch(() => undefined);
  };
  const sessions = new SessionRegistry<Session>(limits, (_id, session, reason) => {
    logSessionClosed(session.agentId, reason);
    endSession(session);
  }, opts.sessions?.now);
  const allowedHosts = new Set<string>();
  const origins = opts.originPolicy?.(allowedHosts) ?? new McpOriginPolicy(allowedHosts);
  const servers: Server[] = [];
  const ports: number[] = [];
  const cleanups: Array<() => void> = [];
  let sweep: NodeJS.Timeout | undefined;
  let dispatcher: OutcomeDispatcher | undefined;
  let closed = false;

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    if (sweep) clearInterval(sweep);
    // Before the caller closes the database: each open attempt stores its result.
    await dispatcher?.close();
    await Promise.allSettled(sessions.drain().map(async (session) => {
      session.lifetime.abort();
      await session.server.close();
    }));
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
    for (const cleanup of cleanups.splice(0)) cleanup();
  }

  async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      if (pathname === "/oauth/google/callback") {
        const callbackHost = config.email.callback_url ? new URL(config.email.callback_url).host : null;
        return handleOAuthCallback(app.emailAccounts, req, res, new Set([...allowedHosts, ...(callbackHost ? [callbackHost] : [])]));
      }
      if (!MCP_PATHS.has(pathname)) return send(res, 404, "not found");
      const facts = { host: req.headers.host, origin: req.headers.origin };
      const hostVerdict = origins.checkHost(facts);
      if (!hostVerdict.ok) return send(res, hostVerdict.status, hostVerdict.message);
      const originVerdict = origins.checkOrigin(facts);
      if (!originVerdict.ok) return send(res, originVerdict.status, originVerdict.message);
      // The Authenticator is the only door. The tenant and the agent come from the credential, never from the path or a tool argument.
      const principal = await authenticator.authenticate({ authorization: req.headers.authorization });
      const agent = principal ? app.agents.get(principal.agentId) : undefined;
      if (!principal || !agent) return send(res, 401, "unauthorized", { "WWW-Authenticate": authenticator.challenge });
      const sid = req.headers["mcp-session-id"];
      if (sid !== undefined && typeof sid !== "string") return send(res, 400, "invalid session");
      const session = sid ? sessions.get(sid) : undefined;
      if (session && (session.principal.tenant !== principal.tenant || session.principal.agentId !== principal.agentId ||
          session.principal.binding !== principal.binding)) return send(res, 403, "session belongs to another agent");
      if (sid && !session) return send(res, 404, "unknown session");
      // The SDK passes this object to each tool handler. It holds the binding, not the credential text.
      (req as IncomingMessage & { auth?: unknown }).auth = authInfoOf(principal);
      const body = req.method === "POST" ? await readBody(req, Boolean(session)) : undefined;
      if (session) {
        sessions.touch(session);
        if (body && typeof body === "object" && "method" in body && body.method === "tools/list") {
          logCatalog(session.agentId);
        }
        if (req.method === "GET") {
          session.getStreams.add(res);
          res.once("close", () => session.getStreams.delete(res));
          // handleRequest() ends together with the stream, so the start of the answer says that the stream is open.
          const writeHead = res.writeHead;
          res.writeHead = ((...args: Parameters<typeof writeHead>) => {
            const written = writeHead.apply(res, args);
            if (res.statusCode === 200) setImmediate(session.streamOpened);
            return written;
          }) as typeof writeHead;
        }
        const calls = trackedIds(body);
        if (calls.length) {
          // The answer of a call leaves on this stream only. When the client closes it, the call ends and claims nothing.
          const stream = new AbortController();
          for (const id of calls) session.calls.set(id, stream.signal);
          res.once("close", () => {
            if (!res.writableEnded) stream.abort();
            for (const id of calls) if (session.calls.get(id) === stream.signal) session.calls.delete(id);
          });
        }
        await session.transport.handleRequest(req, res, body);
        return;
      }
      if (req.method !== "POST" || !isInitializeRequest(body)) return send(res, 400, "no valid session");
      const lifetime = new AbortController();
      const getStreams = new Set<ServerResponse>();
      const calls = new Map<string | number, AbortSignal>();
      let streamOpened = (): void => undefined;
      const requestedVersion = /^\d{4}-\d{2}-\d{2}$/.test(body.params.protocolVersion) ? body.params.protocolVersion : "other";
      const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(body.params.protocolVersion) ? body.params.protocolVersion : LATEST_PROTOCOL_VERSION;
      const standaloneStream = () => [...getStreams].some(stream => stream.statusCode === 200 && stream.headersSent &&
        !stream.destroyed && !stream.writableEnded);
      // "Is this principal still valid": the credential still belongs to the agent, and the agent kept the approval
      // settings that this session's tools were built for.
      const isAuthorized = stillAuthorized(authenticator, app.agents, principal, agent);
      const server = buildMcpServer(app, config, agent, {
        signal: lifetime.signal,
        standaloneStream,
        onStandaloneStream: (opened) => { streamOpened = opened; },
        callSignal: (id) => calls.get(id),
        probeTransportInfo: () => ({
          requested_protocol: requestedVersion,
          negotiated_protocol: negotiatedVersion,
          standalone_sse: standaloneStream(),
        }),
        isAuthorized,
      });
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id): void => {
          if (closed) return;
          sessions.add(id, { transport, server, principal, agentId: agent.id, lifetime, getStreams, streamOpened, standaloneStream, isAuthorized, calls, lastSeen: 0 });
          sessions.touch(sessions.get(id)!);
        },
        onsessionclosed: (id) => { sessions.delete(id); lifetime.abort(); },
      });
      await server.connect(transport);
      const onclose = transport.onclose;
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
        lifetime.abort();
        onclose?.();
      };
      try {
        await transport.handleRequest(req, res, body);
        if (!transport.sessionId) await server.close();
      } catch (error) {
        await server.close();
        throw error;
      }
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      if (!res.headersSent && !res.destroyed) send(res, status, status === 500 ? "internal error" : (error as Error).message);
      else if (!res.writableEnded) res.end();
      if (status === 500) console.error("[warden] request error");
    }
  }

  const newServer = () => {
    const server = createServer((req, res) => { void handler(req, res); });
    servers.push(server);
    server.requestTimeout = 30_000;
    return server;
  };
  try {
    // Every schema of every tool is built here, one time, before the first session.
    warmToolSchemas(app, config);
    if (configuredSocket) {
      cleanups.push(await listenUnix(newServer(), configuredSocket));
      for (const host of config.mcp.socket_hosts) allowedHosts.add(host);
    } else {
      for (const address of config.bind) {
        const server = newServer();
        await new Promise<void>((resolve, reject) => {
          const fail = (error: Error) => reject(error);
          server.once("error", fail);
          server.listen(opts.port ?? config.port, address, () => {
            server.off("error", fail);
            resolve();
          });
        });
        const port = (server.address() as AddressInfo).port;
        ports.push(port);
        allowedHosts.add(`${address}:${port}`);
        if (address === "127.0.0.1") allowedHosts.add(`localhost:${port}`);
      }
    }
  } catch (error) {
    await close();
    throw error;
  }
  // The content of a finished request must not wait for somebody to read the request. Diagnostics name no request.
  const clearRequests = () => {
    try { app.pending.sweepFinished(); }
    catch { try { console.error("[warden] request sweep failed"); } catch { /* Diagnostics must not stop the server. */ } }
  };
  clearRequests();
  sweep = setInterval(() => { sessions.sweep(); clearRequests(); }, opts.sessions?.sweepMs ?? 5 * 60 * 1000);
  sweep.unref();
  if (app.outcomes && app.webhooks) dispatcher = new OutcomeDispatcher({ outcomes: app.outcomes, webhooks: app.webhooks, audit: app.audit,
    transaction: (work) => app.db.transaction(work).immediate(), expire: () => { app.pending.expireAllDue(); },
    notify: ({ agent, request_id, status }) => {
      for (const session of sessions.forAgent(agent)) {
        try {
          // Without the stream, the SDK drops the message. The client then asks with check_request, as before.
          if (!session.standaloneStream() || !session.isAuthorized()) continue;
          // The types of the SDK know only the methods of MCP itself.
          void session.server.server.notification({ method: REQUEST_RESOLVED, params: { request_id, status } } as unknown as ServerNotification).catch(() => undefined);
        } catch { /* One broken session must not stop the others. */ }
      }
    } }, opts.outcomes).start();
  const urls = configuredSocket ? [`unix:${configuredSocket}`] : config.bind.map((address, i) => `http://${address}:${ports[i]}/mcp`);
  return { urls, ports, close };
}
