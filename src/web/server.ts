import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { TLSSocket } from "node:tls";
import { LocalConfigProvider, type ConfigProvider } from "../ports/config.js";
import type { App } from "../app.js";
import { DeviceStore } from "../device-pairing.js";
import { requireHostedAdapter } from "../adapters/auth/hosted.js";
import { createWebFetchHandler, type WebInput } from "../handlers/web.js";
import type { AdminApi } from "../ports/admin.js";
import { LOCAL_TENANT, type OwnerAuth } from "../ports/auth.js";
import { localAdmin } from "../runtime/local-admin.js";
import { purposeCheckFile, readPurposeCheck } from "../runtime/purpose-check-file.js";
import { isTailnetIPv4, listenUnix } from "../transports/listen.js";
import { WebOriginPolicy } from "../transports/origin.js";
import { DiskAssetManifest } from "./assets.js";
import { readWebToken } from "./auth.js";
import { deviceApi } from "./device-api.js";
import { LocalOwnerAuth } from "./owner-auth.js";
import type { RouteInfo } from "./routes.js";

/**
 * The owner web app on a Node listener. The routes are in src/handlers/web.ts, the Web Standard core. This file is
 * the bridge: it checks the bind addresses, opens the listeners, makes the local defaults (the owner token sign-in,
 * the local AdminApi, the package files) and writes the core's Response to the ServerResponse.
 */

/** the default web port. The MCP server uses 7410 and the paste sign-in 7412. */
export const WEB_PORT = 7420;

/** only 127.0.0.1 and Tailscale IPv4 addresses. Never a wildcard address. */
/** A Host header name: a plain DNS name. No wildcard, port, IP wildcard or path. */
export function validateWebHostNames(names: string[]): string[] {
  return names.map((raw) => {
    const name = raw.trim().toLowerCase().replace(/\.$/, "");
    if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(name)) {
      throw new Error(`Not a valid host name: ${raw}`);
    }
    return name;
  });
}

/** Returns the Host header value of each https origin: name, or name:port for a non-default port. */
export function validatePublicOrigins(origins: string[]): string[] {
  return origins.map((raw) => {
    let u: URL;
    try { u = new URL(raw); } catch { throw new Error(`Not a valid origin: ${raw}`); }
    if (u.protocol !== "https:" || u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) {
      throw new Error(`A public origin must be https://<name>[:port] with no path: ${raw}`);
    }
    const [name] = validateWebHostNames([u.hostname]);
    return u.port ? `${name}:${u.port}` : name!;
  });
}

export function validateWebHosts(hosts: string[]): void {
  if (!hosts.length) throw new Error("Give at least one address to bind.");
  for (const host of hosts) {
    if (host === "0.0.0.0" || host === "::" || host === "[::]" || host === "" || host === "*") {
      throw new Error(`Refusing to bind the wildcard address "${host}". Bind 127.0.0.1 and the Tailscale IPv4 address only.`);
    }
    if (host !== "127.0.0.1" && !isTailnetIPv4(host)) {
      throw new Error(`Refusing to bind "${host}". Bind 127.0.0.1 and the Tailscale IPv4 address only.`);
    }
  }
  if (new Set(hosts).size !== hosts.length) throw new Error("The address list contains a duplicate.");
}

export interface WebOptions {
  hosts: string[];
  /** Extra DNS names accepted in the Host header, such as the Tailscale MagicDNS name. They never change what Warden binds. */
  hostNames?: string[];
  /** HTTPS origins served by a local TLS proxy (tailscale serve), e.g. https://box.ts.net:7443. Requests for them must arrive on loopback; they get Secure, __Host- cookies. */
  publicOrigins?: string[];
  port?: number;
  tokenPath?: string;
  /** The settings reader and writer. Default: config.yaml next to the web token. */
  config?: ConfigProvider;
  now?: () => number;
  /** Who is the owner. Default: the local owner token with its sign-in form. The hosted profile needs its own adapter. */
  ownerAuth?: OwnerAuth;
  /** The owner's commands. Default: the local commands on this context. */
  admin?: AdminApi;
  /**
   * Listen on this Unix socket and on no TCP address. Off by default. The file has mode 0600, so only this user can connect.
   * `hosts` is then not used and can be empty.
   */
  socketPath?: string;
  /** The Host header values that the socket serves. Default: "localhost". */
  socketHosts?: string[];
  /** The address of the MCP server, for the Agents page. Absent: the page shows a placeholder. */
  mcpUrl?: string;
  /** The address of the web app for a paired iPhone (web.approval_origin). It is used only when it is also one of publicOrigins, because the server refuses every other HTTPS host. Else the first of publicOrigins is used. With no publicOrigins there is no pairing. */
  deviceOrigin?: string;
  /** The name of this Warden on a paired iPhone. Default: the host name of this computer. */
  instanceName?: string;
}

/** How often the web app looks for ended pairings. A device token that no iPhone collected stays at most this long after its end. */
const PAIRING_SWEEP_MS = 5_000;

/** The most bytes of a refused form that the bridge reads and drops, so that the 413 can reach the client. More closes the connection. */
const DRAIN_LIMIT = 1024 * 1024;

/**
 * The request body as a Web stream for the core. The core reads it only for a form POST, after the owner check. A
 * cancel (a form over the limit, declared or sent) stops the read but does not destroy the request: the cancel starts
 * the drain at once (req.resume()), before the bridge writes the answer, and Node reads and drops the rest, up to
 * DRAIN_LIMIT bytes, so the client gets a readable 413. A longer rest destroys the request and closes the connection;
 * the client can then see the close before the 413.
 *
 * One cleanup path: end, error, close and cancel each call `settle`, which removes the same named listeners that
 * `start` added. The drain after a cancel has its own named listeners, and the close of the request removes them.
 * A request that ended or closed before the stream starts (a client that left during the owner check) settles at once.
 * Exported for the tests of the bridge.
 */
export function requestBody(req: IncomingMessage): ReadableStream<Uint8Array> {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let settled = false;
  const onData = (chunk: Buffer) => {
    if (settled || !controller) return;
    controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    if ((controller.desiredSize ?? 0) <= 0) req.pause();
  };
  const onEnd = () => settle((c) => c.close());
  const onError = () => settle((c) => c.error(new Error("request aborted")));
  // After close no other event comes. A close before the end is a client that left.
  const onClose = () => onError();
  const detach = () => {
    req.off("data", onData);
    req.off("end", onEnd);
    req.off("error", onError);
    req.off("close", onClose);
  };
  function settle(act?: (c: ReadableStreamDefaultController<Uint8Array>) => void): void {
    if (settled) return;
    settled = true;
    detach();
    if (act && controller) {
      try { act(controller); } catch { /* A cancelled stream refuses close and error. */ }
    }
  }
  // The drain after a cancel. Named, so the close of the request removes exactly these.
  let left = DRAIN_LIMIT;
  const drainData = (chunk: Buffer) => { left -= chunk.length; if (left < 0) req.destroy(); };
  // An error after the cancel must not reach the process as an unhandled event.
  const drainError = () => undefined;
  const drainDone = () => {
    req.off("data", drainData);
    req.off("error", drainError);
    req.off("end", drainDone);
    req.off("close", drainDone);
  };
  return new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      if (req.readableEnded) return settle((x) => x.close());
      if (req.destroyed) return settle((x) => x.error(new Error("request aborted")));
      req.pause();
      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      req.on("close", onClose);
    },
    pull() { if (!settled) req.resume(); },
    cancel() {
      settle();
      if (req.readableEnded || req.destroyed) return;
      req.on("error", drainError);
      req.on("data", drainData);
      req.on("end", drainDone);
      req.on("close", drainDone);
      req.resume();
    },
  }, { highWaterMark: 0 });
}

export interface WebServer {
  urls: string[];
  port: number;
  /** The route table: every route that this server answers. */
  routes: RouteInfo[];
  close(): Promise<void>;
}

export async function startWeb(app: App, opts: WebOptions): Promise<WebServer> {
  if (opts.socketPath === undefined) validateWebHosts(opts.hosts);
  const hostNames = validateWebHostNames(opts.hostNames ?? []);
  const httpsHosts = new Set(validatePublicOrigins(opts.publicOrigins ?? []));
  const tokenPath = opts.tokenPath ?? app.paths.web.token;
  const now = opts.now ?? Date.now;
  // The hosted profile has no owner token. Its owner sign-in is an adapter that this build does not have.
  const ownerAuth: OwnerAuth = app.profile.hosted
    ? requireHostedAdapter(opts.ownerAuth, "Hosted owner sign-in (the account session of the hosted service)")
    : opts.ownerAuth ?? new LocalOwnerAuth(tokenPath, now);
  /** The sign-in form, the sign-out and the redirect to the form exist only with the local owner token. */
  const local = ownerAuth instanceof LocalOwnerAuth ? ownerAuth : null;
  // The package files under web/assets/. They are read and hashed here, before the first request, as before.
  const assets = new DiskAssetManifest();
  assets.names();
  // config.yaml sits next to the web token in WARDEN_HOME.
  const settings: ConfigProvider = opts.config ?? new LocalConfigProvider(join(dirname(tokenPath), "config.yaml"));
  const ownAdmin = opts.admin ? null : localAdmin(app, { settings, webTokenPath: tokenPath, now, warmWhatsApp: true });
  const admin: AdminApi = opts.admin ?? ownAdmin!.admin;
  const allowedHosts = new Set<string>();
  /** Which Host and Origin headers the web app accepts. The set fills when the listeners are up. */
  const originPolicy = new WebOriginPolicy(allowedHosts);
  const servers: Server[] = [];
  const cleanups: Array<() => void> = [];

  // A connection on the Unix socket comes from this user on this machine: the socket file has mode 0600.
  const loopback = (req: IncomingMessage) => opts.socketPath !== undefined
    || ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
  const proxiedHttps = (req: IncomingMessage) => httpsHosts.has((req.headers.host ?? "").toLowerCase()) && loopback(req)
    && [undefined, "https"].includes((req.headers["x-forwarded-proto"] as string | undefined)?.toLowerCase());
  const secure = (req: IncomingMessage) => Boolean((req.socket as TLSSocket).encrypted) || proxiedHttps(req);

  // The MCP server is another process, so each Dashboard load reads its latest record. Hosted Warden has no such file.
  const purposeCheck = () => {
    const state = readPurposeCheck(purposeCheckFile(app.paths));
    return typeof state === "string" ? null : state;
  };

  // The paired iPhones belong to the local owner token: a new token ends them.
  if (local) app.ownerTokenFile.path = tokenPath;
  const deviceStore = local ? new DeviceStore(app.db, () => readWebToken(tokenPath), now) : null;
  // Only an address of httpsHosts: every other HTTPS host gets 421, so a QR code with it is of no use.
  const acceptedOrigins = [...httpsHosts].map((host) => `https://${host}`);
  const approvalOrigin = opts.deviceOrigin === undefined ? undefined : new URL(opts.deviceOrigin).origin;
  const deviceOrigin = acceptedOrigins.find((origin) => origin === approvalOrigin) ?? acceptedOrigins[0];
  const devices = deviceStore && { store: deviceStore, api: deviceApi(app, deviceStore, opts.instanceName ?? hostname().replace(/\.local$/i, ""), now),
    ...(deviceOrigin ? { origin: deviceOrigin } : {}) };

  // One process serves one customer: the local tenant. Every owner session of the local sign-in has it.
  const core = createWebFetchHandler(app, {
    tenant: LOCAL_TENANT, ownerAuth, admin, assets, originPolicy, httpsHosts, now, cacheNames: true, whatsappAvailable: process.platform === "darwin", ...(opts.mcpUrl ? { mcpUrl: opts.mcpUrl } : {}), ...(app.profile.hosted ? {} : { purposeCheck }), ...(local ? { signIn: local } : {}), ...(devices ? { devices } : {}),
  });

  /** The Node bridge: the same status, the same headers (also each Set-Cookie) and the same body as the core gives. */
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const input: WebInput = {
      method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, secure: secure(req), client: req.socket.remoteAddress ?? "unknown",
      // The core reads the body only for a form POST. A form over the limit gets a readable 413. See requestBody.
      body: () => requestBody(req),
    };
    core.handleInput(input).then(async (response) => {
      const headers: Record<string, string | string[]> = {};
      response.headers.forEach((value, name) => { if (name !== "set-cookie") headers[name] = value; });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) headers["set-cookie"] = cookies.length === 1 ? cookies[0]! : cookies;
      // The whole answer, then one writeHead and one end, as the bridge did before this file. Node then frames the
      // answer as it did before: no Content-Length is set, so an HTTP/1.1 answer with a body is chunked.
      const body = new Uint8Array(await response.arrayBuffer());
      if (res.headersSent || res.destroyed) return;
      res.writeHead(response.status, headers);
      res.end(body);
    }).catch(() => {
      if (res.headersSent) { res.destroy(); return; }
      console.error("[warden-web] error: the answer could not be written");
      res.destroy();
    });
  };

  const newServer = () => {
    const server = createServer(handler);
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    servers.push(server);
    return server;
  };
  const closeAll = () => Promise.all(servers.map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }))).then(() => { for (const cleanup of cleanups) cleanup(); ownAdmin?.close(); });

  // One full check of the audit chain before the first request. A break does not stop the app: the Activity page reports it,
  // and it stays reported, as for a break that a later check finds. An error of the read stops the start.
  // An admin from outside runs its own check.
  const startCheck = ownAdmin?.checkChain();
  if (startCheck && !startCheck.ok) console.error(`[warden-web] warning: the audit log was changed near entry ${startCheck.brokenAt}.`);

  let port = opts.port ?? WEB_PORT;
  let urls: string[];
  try {
    if (opts.socketPath !== undefined) {
      // Socket mode: no TCP listener. The Host header must be one of the socket names or an HTTPS origin of the local proxy.
      cleanups.push(await listenUnix(newServer(), opts.socketPath));
      for (const host of opts.socketHosts ?? ["localhost"]) {
        if (!/^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(host)) throw new Error(`Not a valid host for the socket: ${host}`);
        allowedHosts.add(host.toLowerCase());
      }
      port = 0;
      urls = [`unix:${opts.socketPath}`];
    } else {
      for (const host of opts.hosts) {
        const server = newServer();
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(port, host, () => { server.off("error", reject); resolve(); });
        });
        port = (server.address() as AddressInfo).port;
      }
      for (const host of opts.hosts) {
        allowedHosts.add(`${host}:${port}`);
        if (host === "127.0.0.1") allowedHosts.add(`localhost:${port}`);
      }
      for (const name of hostNames) allowedHosts.add(`${name}:${port}`);
      urls = opts.hosts.map((host) => `http://${host}:${port}/`);
    }
  } catch (error) {
    await closeAll();
    throw error;
  }
  for (const host of httpsHosts) allowedHosts.add(host);

  // An iPhone that never collects its token asks for nothing more, so its token must go without a request.
  if (deviceStore) {
    // One log line for each series of failures.
    let failed = false;
    const sweep = () => {
      try { deviceStore.sweep(); failed = false; } catch { if (!failed) console.error("[warden-web] warning: the ended pairings could not be removed. Warden tries again."); failed = true; }
    };
    sweep();
    const timer = setInterval(sweep, PAIRING_SWEEP_MS);
    timer.unref();
    cleanups.push(() => clearInterval(timer));
  }

  return { port, urls, routes: core.routes, close: closeAll };
}
