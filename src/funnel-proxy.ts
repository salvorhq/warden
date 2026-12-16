import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream";
import { pathToFileURL } from "node:url";
import { localPaths } from "./ports/paths.js";
import { checkSecretFile } from "./ports/secret-files.js";

interface ProxyOptions {
  port: number;
  upstreamPort: number;
  publicOrigin: string;
  /** more HTTPS origins without a path (for example a Cloudflare Tunnel host). Each one is checked like publicOrigin. */
  publicOrigins?: string[];
  /** The shared token. Optional when `legacyToken` is false. */
  token?: string;
  /** Default true. When false, the shared token gets 401 and per-agent tokens still pass. */
  legacyToken?: boolean;
  upstreamToken: string;
}

const digest = (value: string) => createHash("sha256").update(value).digest();
/** the public MCP paths. "/warden" is an alias of "/mcp". Both go upstream as "/mcp". */
const PATHS = new Set(["/mcp", "/warden"]);
const FORWARD = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"];

function reject(res: ServerResponse, status: number): void {
  res.writeHead(status, {
    "Content-Type": "application/json", "Cache-Control": "no-store",
    ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
  });
  res.end(JSON.stringify({ error: status === 401 ? "unauthorized" : status === 502 ? "upstream unavailable" : "request rejected" }));
}

/** Legacy tokens map to the bridge agent. Native tokens retain their identity and are verified by Warden. */
function httpsOrigin(value: unknown, name: string): URL {
  let origin: URL | undefined;
  try { origin = typeof value === "string" ? new URL(value) : undefined; } catch { origin = undefined; }
  if (!origin || origin.protocol !== "https:" || origin.origin !== value || origin.username || origin.password) {
    throw new Error(`${name} must be an HTTPS origin without a path.`);
  }
  return origin;
}

export async function startFunnelProxy(opts: ProxyOptions) {
  const origin = httpsOrigin(opts.publicOrigin, "publicOrigin");
  if (opts.publicOrigins !== undefined && !Array.isArray(opts.publicOrigins)) throw new Error("publicOrigins must be a list.");
  const extra = (opts.publicOrigins ?? []).map((value) => httpsOrigin(value, "publicOrigins"));
  const origins = new Set([origin.origin, ...extra.map((url) => url.origin)]);
  const legacyEnabled = opts.legacyToken !== false;
  if ((legacyEnabled || opts.token !== undefined) && !/^[a-f0-9]{64}$/.test(opts.token ?? "")) {
    throw new Error("Invalid proxy token format.");
  }
  if (!/^wdn_[A-Za-z0-9_-]{43}$/.test(opts.upstreamToken)) {
    throw new Error("Invalid proxy token format.");
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535 ||
      !Number.isInteger(opts.upstreamPort) || opts.upstreamPort < 1 || opts.upstreamPort > 65535) {
    throw new Error("Invalid proxy port.");
  }
  const expected = digest(`Bearer ${opts.token ?? ""}`);
  const hosts = new Set([origin.host, ...extra.map((url) => url.host)]);
  const server = createServer((req, res) => {
    const authorization = req.headers.authorization ?? "";
    const legacy = legacyEnabled && timingSafeEqual(digest(authorization), expected);
    if (!legacy && !/^Bearer wdn_[A-Za-z0-9_-]{43}$/.test(authorization)) return reject(res, 401);
    if (!hosts.has(req.headers.host ?? "")) return reject(res, 403);
    if (req.headers.origin && !origins.has(req.headers.origin)) return reject(res, 403);
    const target = req.url ? new URL(req.url, "http://localhost") : undefined;
    if (!target || !PATHS.has(target.pathname)) return reject(res, 404);
    const headers: IncomingHttpHeaders = { authorization: legacy ? `Bearer ${opts.upstreamToken}` : authorization };
    for (const name of FORWARD) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    const upstream = request({
      hostname: "127.0.0.1", port: opts.upstreamPort, method: req.method, path: `/mcp${target.search}`, headers,
    }, (response) => {
      // Preserve SSE and session headers. Do not buffer the response.
      const forwarded = { ...response.headers, "cache-control": "no-store" };
      delete forwarded["connection"];
      delete forwarded["transfer-encoding"];
      res.writeHead(response.statusCode ?? 502, forwarded);
      pipeline(response, res, () => upstream.destroy());
    });
    upstream.on("error", () => {
      if (!res.headersSent && !res.destroyed) reject(res, 502);
      else res.destroy();
    });
    req.on("aborted", () => upstream.destroy());
    req.on("error", () => upstream.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.requestTimeout = 30_000;
  await new Promise<void>((resolve, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(opts.port, "127.0.0.1", () => { server.off("error", rejectListen); resolve(); });
  });
  const port = (server.address() as AddressInfo).port;
  hosts.add(`127.0.0.1:${port}`);
  hosts.add(`localhost:${port}`);
  return {
    port,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

function readToken(path: string): string {
  checkSecretFile(path, { kind: "funnel_token", onBad: "refuse", message: "Token files must use mode 0600." });
  return readFileSync(path, "utf8").trim();
}

/** only the JSON value false retires the shared token. Any other value keeps it enabled. */
export function legacyEnabled(config: { legacyToken?: unknown }): boolean {
  return config.legacyToken !== false;
}

async function main(): Promise<void> {
  // The service entry: it resolves WARDEN_HOME one time, here.
  const paths = localPaths();
  const config = JSON.parse(readFileSync(paths.funnel.config, "utf8")) as {
    port: number; upstreamPort: number; publicOrigin: string; publicOrigins?: string[]; legacyToken?: unknown;
  };
  // with "legacyToken": false the shared token file is not needed.
  const legacyToken = legacyEnabled(config);
  const token = legacyToken ? readToken(paths.funnel.token) : undefined;
  const proxy = await startFunnelProxy({
    ...config, legacyToken, token, upstreamToken: readToken(paths.funnel.upstreamToken),
  });
  console.log(`Warden proxy listens on http://127.0.0.1:${proxy.port}/mcp and /warden`);
  const stop = () => { void proxy.close().then(() => process.exit(0)); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(() => { console.error("Warden proxy could not start. Check its config and token files."); process.exitCode = 1; });
}
