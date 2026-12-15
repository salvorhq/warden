import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isInitializeRequest, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIPv4, type AddressInfo } from "node:net";
import type { App } from "./app.js";
import type { Config } from "./config.js";
import { handleOAuthCallback } from "./google/callback.js";
import { MAX_FEEDBACK_BODY } from "./feedback.js";
import { buildMcpServer } from "./mcp/server.js";

const MAX_BODY = 1024 * 1024;
/** "/warden" is an exact alias of "/mcp". Both paths use the same handler, auth and policy. */
const MCP_PATHS = new Set(["/mcp", "/warden"]);
const SESSION_IDLE_MS = 60 * 60 * 1000;
interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  agentId: string;
  tokenHash: string;
  lastSeen: number;
  lifetime: AbortController;
  getStreams: Set<ServerResponse>;
}

function logCatalog(agent: string): void {
  try { console.error(`[warden] tools_list_requested: ${JSON.stringify({ agent })}`); }
  catch { /* Diagnostics must not change a request. */ }
}

export function isTailnetIPv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split(".").map(Number);
  return first === 100 && second !== undefined && second >= 64 && second <= 127;
}

function validateBind(addresses: string[]): void {
  if (!addresses.includes("127.0.0.1") || new Set(addresses).size !== addresses.length || addresses.length > 2 ||
      addresses.some((address) => address !== "127.0.0.1" && !isTailnetIPv4(address))) {
    throw new Error("Bind only 127.0.0.1 and one Tailscale IPv4 address.");
  }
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

export async function startHttp(
  app: App,
  config: Config,
  opts: { port?: number } = {},
): Promise<{ urls: string[]; ports: number[]; close(): Promise<void> }> {
  validateBind(config.bind);
  const sessions = new Map<string, Session>();
  const allowedHosts = new Set<string>();
  const servers: Server[] = [];
  const ports: number[] = [];
  let sweep: NodeJS.Timeout | undefined;
  let closed = false;

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    if (sweep) clearInterval(sweep);
    const live = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(live.map(async (session) => {
      session.lifetime.abort();
      await session.server.close();
    }));
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
  }

  async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      if (pathname === "/oauth/google/callback") {
        const callbackHost = config.email.callback_url ? new URL(config.email.callback_url).host : null;
        return handleOAuthCallback(app.emailAccounts, req, res, new Set([...allowedHosts, ...(callbackHost ? [callbackHost] : [])]));
      }
      if (!MCP_PATHS.has(pathname)) return send(res, 404, "not found");
      if (!allowedHosts.has(req.headers.host ?? "")) return send(res, 403, "host not allowed");
      const origin = req.headers.origin;
      if (origin && ![...allowedHosts].some((host) => origin === `http://${host}`)) return send(res, 403, "origin not allowed");
      const authorization = req.headers.authorization ?? "";
      const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
      const agent = token ? app.agents.verify(token) : undefined;
      if (!agent) return send(res, 401, "unauthorized", { "WWW-Authenticate": "Bearer" });
      const tokenHash = createHash("sha256").update(token).digest("hex");
      const sid = req.headers["mcp-session-id"];
      if (sid !== undefined && typeof sid !== "string") return send(res, 400, "invalid session");
      const session = sid ? sessions.get(sid) : undefined;
      if (session && (session.agentId !== agent.id || session.tokenHash !== tokenHash)) return send(res, 403, "session belongs to another agent");
      if (sid && !session) return send(res, 404, "unknown session");
      (req as IncomingMessage & { auth?: unknown }).auth = { token, clientId: agent.id, scopes: [] };
      const body = req.method === "POST" ? await readBody(req, Boolean(session)) : undefined;
      if (session) {
        session.lastSeen = Date.now();
        if (body && typeof body === "object" && "method" in body && body.method === "tools/list") {
          logCatalog(session.agentId);
        }
        if (req.method === "GET") {
          session.getStreams.add(res);
          res.once("close", () => session.getStreams.delete(res));
        }
        await session.transport.handleRequest(req, res, body);
        return;
      }
      if (req.method !== "POST" || !isInitializeRequest(body)) return send(res, 400, "no valid session");
      const lifetime = new AbortController();
      const getStreams = new Set<ServerResponse>();
      const requestedVersion = /^\d{4}-\d{2}-\d{2}$/.test(body.params.protocolVersion) ? body.params.protocolVersion : "other";
      const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(body.params.protocolVersion) ? body.params.protocolVersion : LATEST_PROTOCOL_VERSION;
      const standaloneStream = () => [...getStreams].some(stream => stream.statusCode === 200 && stream.headersSent &&
        !stream.destroyed && !stream.writableEnded);
      const server = buildMcpServer(app, config, agent, {
        signal: lifetime.signal,
        standaloneStream,
        probeTransportInfo: () => ({
          requested_protocol: requestedVersion,
          negotiated_protocol: negotiatedVersion,
          standalone_sse: standaloneStream(),
        }),
        isAuthorized: () => {
          const current = app.agents.verify(token);
          return current?.id === agent.id && current.approval_mode === agent.approval_mode && current.chat_approval === agent.chat_approval;
        },
      });
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id): void => { sessions.set(id, { transport, server, agentId: agent.id, tokenHash, lifetime, getStreams, lastSeen: Date.now() }); },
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

  try {
    for (const address of config.bind) {
      const server = createServer((req, res) => { void handler(req, res); });
      servers.push(server);
      server.requestTimeout = 30_000;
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
  } catch (error) {
    await close();
    throw error;
  }
  sweep = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, session] of sessions) {
      if (session.lastSeen < cutoff) {
        sessions.delete(id);
        session.lifetime.abort();
        void session.server.close().catch(() => undefined);
      }
    }
  }, 5 * 60 * 1000);
  sweep.unref();
  return { urls: config.bind.map((address, i) => `http://${address}:${ports[i]}/mcp`), ports, close };
}
