import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { LocalConfigProvider, type ConfigProvider } from "../ports/config.js";
import type { TLSSocket } from "node:tls";
import type { App } from "../app.js";
import type { AuditEntry } from "../audit.js";
import { isTailnetIPv4 } from "../http.js";
import { WhatsAppSource } from "../messages/whatsapp.js";
import { RuleConflictError } from "../rules.js";
import {
  cookie, LOGIN_COOKIE, LoginLimiter, parseCookies, readWebToken, sameSecret, SESSION_COOKIE, SESSION_MS, SessionStore, webSessionPaths,
  type Session,
} from "./auth.js";
import { staticFiles } from "./assets.js";
import { calendarAccess } from "../calendar/accounts.js";
import { driveAccess } from "../drive/accounts.js";
import { chatNameCache } from "./chat-names.js";
import { targetCache } from "./pickers.js";
import { layout, type Page } from "./html.js";
import { MemoryDedup } from "../memory/dedup.js";
import { MemoryStore } from "../memory/store.js";
import { memoryItemPage, memoryPage } from "./memory-pages.js";
import { overviewPage } from "./overview.js";
import { isToolChangeMode, isToolChangeTarget, recentAutoAccepts, toolChangePatch } from "../upstream/trust.js";
import { AUDIT_KINDS, auditEntryPage, auditKind, auditPage, editRulePage, loginPage, rulesPage, connectionsPage, connectors, isConnectorId, attentionFacts, type AuditKind, type AuditView, type ConnectionsView } from "./pages.js";
import { waitLookup } from "./activity.js";
import { RuleChanges, RuleInputError } from "./rule-changes.js";
import { isTargetKind, resolveTarget, TargetError } from "./targets.js";
import type { ChatNames } from "./words.js";

/** the default web port. The MCP server uses 7410 and the paste sign-in 7412. */
export const WEB_PORT = 7420;
const MAX_FORM = 16 * 1024;
const AUDIT_SCAN = 5000;

// font-src 'self' lets the page load the self-hosted fonts. Nothing else changed.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; " +
  "form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  // "no-referrer" makes browsers send Origin: null on form posts, which the origin check refuses.
  "Referrer-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
};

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

const FLASH: Record<string, string> = {
  created: "The rule is saved.",
  updated: "The rule is changed.",
  deleted: "The rule is deleted.",
  "drive-folder": "The folder is allowed. Agents can use it and the folders inside it.",
  "drive-full": "Full Drive access is on.",
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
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
}

export async function startWeb(app: App, opts: WebOptions): Promise<{ urls: string[]; port: number; close(): Promise<void> }> {
  validateWebHosts(opts.hosts);
  const hostNames = validateWebHostNames(opts.hostNames ?? []);
  const httpsHosts = new Set(validatePublicOrigins(opts.publicOrigins ?? []));
  const tokenPath = opts.tokenPath ?? app.paths.web.token;
  readWebToken(tokenPath);
  const assets = staticFiles();
  const now = opts.now ?? Date.now;
  // the sessions persist next to the web token (the Warden home by default).
  const sessions = new SessionStore(now, webSessionPaths(dirname(tokenPath)));
  const limiter = new LoginLimiter(now);
  const changes = new RuleChanges(app.db, app.rules, app.audit, () => new Date(now()));
  const chatNamesOnly = chatNameCache(app.messageSource, now);
  // Notion page titles for rule sentences come from Notion with the owner's token. Warden stores none.
  const notionNames = targetCache(() => app.notionStatus().state === "ok" ? app.notionTargets() : Promise.resolve([]), now);
  // calendar names come from Google with the owner's token, for rule targets and sentences. Warden stores none.
  const calendars = targetCache(async () => (await app.calendar.ownerCalendars()).calendars, now);
  // Drive folder names come from Google with the owner's token, for rule targets and sentences. Warden stores none.
  const driveFolders = targetCache(async () => (await app.drive.ownerFolders()).folders, now);
  // a rule target reads the folders fresh, with the failed and cut-off accounts, so a name is never a guess from a partial list.
  const folderReport = () => app.drive.ownerFolders();
  const chatNames = async (): Promise<ChatNames> => {
    const [chats, pages, found, folders] = await Promise.all([chatNamesOnly(), notionNames(), calendars(), driveFolders()]);
    if (!pages.length && !found.length && !folders.length) return chats;
    const merged = new Map(chats);
    for (const p of pages) merged.set(p.resource, { name: p.name, kind: "notion" });
    for (const c of found) merged.set(c.resource, { name: c.name, kind: "calendar" });
    for (const f of folders) merged.set(f.resource, { name: f.name, kind: "folder" });
    return merged;
  };
  const allowedHosts = new Set<string>();
  const servers: Server[] = [];

  const loopback = (req: IncomingMessage) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
  const proxiedHttps = (req: IncomingMessage) => httpsHosts.has((req.headers.host ?? "").toLowerCase()) && loopback(req)
    && [undefined, "https"].includes((req.headers["x-forwarded-proto"] as string | undefined)?.toLowerCase());
  const secure = (req: IncomingMessage) => Boolean((req.socket as TLSSocket).encrypted) || proxiedHttps(req);
  /** Browsers keep __Host- cookies only when Secure, Path=/ and no Domain: that pins them to this exact origin. */
  const named = (req: IncomingMessage, name: string) => (secure(req) ? `__Host-${name}` : name);

  function send(res: ServerResponse, status: number, body: string | Buffer, type: string, headers: Record<string, string | string[]> = {}): void {
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, ...headers });
    res.end(body);
  }
  const page = (res: ServerResponse, status: number, p: Page, headers: Record<string, string | string[]> = {}) =>
    send(res, status, layout(p), "text/html; charset=utf-8", headers);
  const redirect = (res: ServerResponse, location: string, headers: Record<string, string | string[]> = {}) =>
    send(res, 303, "", "text/plain; charset=utf-8", { Location: location, ...headers });
  const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, JSON.stringify(value), "application/json; charset=utf-8");

  function readForm(req: IncomingMessage): Promise<URLSearchParams> {
    const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/x-www-form-urlencoded") return Promise.reject(new HttpError(415, "Send a form."));
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_FORM) { reject(new HttpError(413, "The form is too large.")); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.once("error", () => reject(new HttpError(400, "Invalid request.")));
      req.once("end", () => resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    });
  }

  /** A state change must come from this origin. Browsers send Origin on every POST. */
  function checkOrigin(req: IncomingMessage): void {
    const origin = req.headers.origin;
    const scheme = secure(req) ? "https" : "http";
    // The allowed origins are exactly the allowed Host values (IPs, localhost and --name DNS names), and the Origin must name this request's host.
    const host = (req.headers.host ?? "").toLowerCase();
    if (origin !== undefined) {
      const o = origin.toLowerCase();
      if (o !== `${scheme}://${host}` || !allowedHosts.has(o.slice(scheme.length + 3))) throw new HttpError(403, "Cross-origin request refused.");
    }
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") throw new HttpError(403, "Cross-site request refused.");
  }

  function checkCsrf(form: URLSearchParams, expected: string): void {
    const given = form.get("csrf") ?? "";
    if (!given || !sameSecret(given, expected)) throw new HttpError(403, "The form expired. Reload the page and try again.");
  }

  function session(req: IncomingMessage): Session | undefined {
    return sessions.get(parseCookies(req.headers.cookie)[named(req, SESSION_COOKIE)], readWebToken(tokenPath));
  }

  function agentIds(): string[] {
    return app.agents.list().map((a) => a.id);
  }

  function ruleInput(form: URLSearchParams) {
    return { agent: form.get("agent") ?? "", decision: form.get("decision") ?? "", operation: form.get("operation") ?? "*", note: form.get("note") ?? "" };
  }

  // config.yaml sits next to the web token in WARDEN_HOME.
  const settings: ConfigProvider = opts.config ?? new LocalConfigProvider(join(dirname(tokenPath), "config.yaml"));
  /** The tool change settings as written in config.yaml: the default and each connector's own key, if any. */
  async function toolChangeModes(): Promise<NonNullable<ConnectionsView["trust"]>["modes"]> {
    try {
      const c = (await settings.load()).config;
      return { auto: c.tool_changes.auto_accept, granola: c.granola.trusted, notion: c.notion.trusted, gmail: c.email.google.trusted };
    } catch { return undefined; }
  }

  async function connections(): Promise<ConnectionsView> {
    const source = app.messageSource;
    // a reader that was never set up is "not set up", not broken. The page then shows "Connect".
    const whatsapp = !app.whatsappSetUp() ? { ok: false as const, cause: "not_configured" as const, detail: "The WhatsApp reader is not set up." }
      : source instanceof WhatsAppSource ? await source.check()
      : (await source.available()) ? { ok: true as const, chats: (await source.listChats({ includeArchived: true })).length, textMessages: 0, lastMessageAt: null }
        : { ok: false as const, cause: "not_configured" as const, detail: "No WhatsApp source." };
    return { whatsapp, accounts: app.emailAccounts.list(), notion: app.notionStatus(), granola: app.granolaStatus(), calendar: calendarAccess(app.emailAccounts, app.googleTokens), drive: driveAccess(app.emailAccounts, app.googleTokens), agents: app.agents.list(),
      trust: { ...app.trust.state(), accepted: recentAutoAccepts(app.audit, 20), modes: await toolChangeModes() } };
  }

  // what each "pending" entry's request is now. Read only: the pages never apply expiry or write to the audit log.
  // the audit history decides for a request whose pending row is gone.
  const waitFor = (history: ReadonlyArray<{ seq: number; entry: AuditEntry }>) => waitLookup(app.pending, app.approvalTtlHours, now(), history);

  function auditRows(params: URLSearchParams) {
    const kind = (Object.hasOwn(AUDIT_KINDS, params.get("kind") ?? "") ? params.get("kind") : "all") as AuditKind;
    const agent = params.get("agent") ?? "";
    const limit = [50, 100, 200, 500].includes(Number(params.get("limit"))) ? Number(params.get("limit")) : 100;
    // grouped is the default. The limit counts entries, before the grouping, so no entry shows twice.
    const view: AuditView = params.get("view") === "flat" ? "flat" : "grouped";
    const scan = app.audit.tail(AUDIT_SCAN).reverse();
    const rows = scan
      .filter(({ entry }) => (!agent || entry.agent === agent) && (kind === "all" || auditKind(entry) === kind))
      .slice(0, limit);
    // the agent filter lists only agents that have activity.
    const agents = [...new Set(scan.map(({ entry }) => entry.agent))].sort();
    return { rows, filter: { kind, agent, limit, view }, agents, scan };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!allowedHosts.has((req.headers.host ?? "").toLowerCase())) return send(res, 421, "Host not allowed.", "text/plain; charset=utf-8");
    // An HTTPS origin is reachable only through the local TLS proxy.
    if (httpsHosts.has((req.headers.host ?? "").toLowerCase()) && !secure(req)) return send(res, 421, "Use the HTTPS address.", "text/plain; charset=utf-8");
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const isPost = method === "POST";
    if (method !== "GET" && method !== "HEAD" && !isPost) return send(res, 405, "Method not allowed.", "text/plain; charset=utf-8", { Allow: "GET, POST" });
    if (isPost) checkOrigin(req);

    const asset = !isPost && path.startsWith("/static/") ? assets.get(path.slice("/static/".length)) : undefined;
    if (asset) {
      // Only a URL with the current content hash may be cached. Any other URL keeps no-store, so an upgrade never serves stale files.
      const cache: Record<string, string> = url.searchParams.get("v") === asset.version ? { "Cache-Control": "private, max-age=31536000, immutable" } : {};
      return send(res, 200, asset.body, asset.type, cache);
    }
    // Browsers fetch /favicon.ico on their own. Unauthenticated, it used to redirect to /login and mint a new login cookie, so the shown form expired.
    if (path === "/favicon.ico" && !isPost) return send(res, 204, "", "image/x-icon");

    if (path === "/login") {
      const secureCookie = secure(req);
      if (!isPost) {
        if (session(req)) return redirect(res, "/");
        // Reuse a well-formed login cookie: a second GET (reload, a second tab, a browser re-request) must not orphan the form already shown.
        const existing = parseCookies(req.headers.cookie)[named(req, LOGIN_COOKIE)] ?? "";
        const loginCsrf = /^[A-Za-z0-9_-]{43}$/.test(existing) ? existing : randomBytes(32).toString("base64url");
        const p = loginPage(loginCsrf, null);
        return page(res, 200, p, { "Set-Cookie": cookie(named(req, LOGIN_COOKIE), loginCsrf, { secure: secureCookie, maxAgeS: 600 }) });
      }
      const client = req.socket.remoteAddress ?? "unknown";
      const wait = limiter.blocked(client);
      if (wait) return send(res, 429, "Too many failed logins. Try again later.", "text/plain; charset=utf-8", { "Retry-After": String(wait) });
      const form = await readForm(req);
      checkCsrf(form, parseCookies(req.headers.cookie)[named(req, LOGIN_COOKIE)] ?? "");
      if (!sameSecret(form.get("token") ?? "", readWebToken(tokenPath))) {
        limiter.fail(client);
        const loginCsrf = randomBytes(32).toString("base64url");
        return page(res, 401, loginPage(loginCsrf, "The access token is not correct."),
          { "Set-Cookie": cookie(named(req, LOGIN_COOKIE), loginCsrf, { secure: secureCookie, maxAgeS: 600 }) });
      }
      limiter.succeed(client);
      sessions.destroy(parseCookies(req.headers.cookie)[named(req, SESSION_COOKIE)]);
      const created = sessions.create(readWebToken(tokenPath));
      // the owner lands on the Salvor overview.
      return redirect(res, "/", { "Set-Cookie": [
        cookie(named(req, SESSION_COOKIE), created.cookie, { secure: secureCookie, maxAgeS: SESSION_MS / 1000, sameSite: "Lax" }),
        cookie(named(req, LOGIN_COOKIE), "", { secure: secureCookie, maxAgeS: 0 }),
      ] });
    }

    // the Services page is now the Connections page. Old links and bookmarks still work. 302, so a browser does not keep it forever.
    if (path === "/services" && !isPost) return send(res, 302, "", "text/plain; charset=utf-8", { Location: "/connections" });

    const current = session(req);
    if (!current) {
      if (path.startsWith("/api/")) return json(res, 401, { error: "Log in first." });
      return redirect(res, "/login");
    }
    const form = isPost ? await readForm(req) : null;
    if (form) checkCsrf(form, current.csrf);
    const csrf = current.csrf;
    const show = (status: number, title: string, nav: Page["nav"], body: Page["body"], flash: Page["flash"] = null) =>
      page(res, status, { title, nav, csrf, body, flash });

    if (path === "/logout" && form) {
      sessions.destroy(parseCookies(req.headers.cookie)[named(req, SESSION_COOKIE)]);
      return redirect(res, "/login", { "Set-Cookie": cookie(named(req, SESSION_COOKIE), "", { secure: secure(req), maxAgeS: 0, sameSite: "Lax" }) });
    }
    // the Salvor overview. It reads the same local facts as Connections, Activity and Memory, and changes nothing.
    if (path === "/" && !form) {
      const store = new MemoryStore(app.db, app.audit, "web", null);
      const items = store.items({ limit: 200 });
      const audit = app.audit.tail(AUDIT_SCAN);
      return show(200, "Overview", "overview", overviewPage({
        ...await (async () => {
          const view = await connections();
          return { connectors: connectors(view, now()).map((c) => ({ id: c.id, state: c.state })), attention: attentionFacts(view, now()) };
        })(),
        audit, wait: waitFor(audit), rules: app.rules.list().length, agents: app.agents.list().length,
        memory: { health: store.health(true), items: items.length, capped: items.length >= 200 },
      }, now()));
    }
    if (path === "/connections" && !form) {
      const notice = url.searchParams.get("ok") === "tool-changes"
        ? { kind: "ok" as const, text: "Saved. Strict works at once. Auto-accept works after warden service restart." } : null;
      return show(200, "Connections", "connections", connectionsPage(await connections(), now(), csrf), notice);
    }
    if (path === "/tool-changes" && form) {
      // the owner's session and the CSRF token are checked above. The value is validated before config.yaml changes.
      const target = form.get("target") ?? "";
      const mode = form.get("mode") ?? "";
      if (!isToolChangeTarget(target) || !isToolChangeMode(mode)) return send(res, 400, "Choose a connector and a setting.", "text/plain; charset=utf-8");
      app.trust.state();
      try {
        // The one settings writer. It validates the result before it replaces config.yaml.
        await settings.update(null, toolChangePatch(target, mode), "web");
      } catch {
        return send(res, 400, "The setting could not be saved. Check config.yaml on the server.", "text/plain; charset=utf-8");
      }
      app.trust.state("web");
      return redirect(res, "/connections?ok=tool-changes");
    }
    if (path === "/audit" && !form) {
      const { rows, filter, agents, scan } = auditRows(url.searchParams);
      return show(200, "Activity", "audit", auditPage(rows, filter, agents, app.audit.verify(), now(), await chatNames(), waitFor(scan)));
    }
    const entryMatch = /^\/audit\/([1-9][0-9]{0,15})$/.exec(path);
    if (entryMatch && !form) {
      const seq = Number(entryMatch[1]);
      const history = app.audit.tail(AUDIT_SCAN);
      const found = history.find((t) => t.seq === seq);
      if (found) return show(200, "Activity", "audit", auditEntryPage(seq, found.entry, now(), await chatNames(), waitFor(history)));
      const list = auditRows(new URLSearchParams());
      return show(404, "Not found", "audit", auditPage(list.rows, list.filter, list.agents, app.audit.verify(), now(), await chatNames(), waitFor(list.scan)), { kind: "error", text: "This entry does not exist." });
    }
    // the owner's read-only memory view. The owner session above guards it. It changes nothing.
    if (path === "/memory" && !form) {
      const store = new MemoryStore(app.db, app.audit, "web", null);
      const filter = { project: (url.searchParams.get("project") ?? "").slice(0, 200), source: (url.searchParams.get("source") ?? "").slice(0, 40), query: (url.searchParams.get("query") ?? "").slice(0, 500) };
      const items = store.items({ project: filter.project || undefined, source: filter.source || undefined, query: filter.query || undefined, limit: 200 });
      return show(200, "Memory", "memory", memoryPage(store.health(true), items, new MemoryDedup(app.db, app.audit).groups(), filter, now()));
    }
    const memoryMatch = /^\/memory\/([1-9][0-9]{0,15})$/.exec(path);
    if (memoryMatch && !form) {
      const store = new MemoryStore(app.db, app.audit, "web", null);
      const item = store.item(Number(memoryMatch[1]), { includeHistory: true, includeDeleted: true, includeForgotten: true });
      if (item) return show(200, "Memory", "memory", memoryItemPage(item, new MemoryDedup(app.db, app.audit).groups({ fileId: item.id }), now()));
      return show(404, "Not found", "memory", memoryPage(store.health(true), [], [], { project: "", source: "", query: "" }, now()), { kind: "error", text: "This item does not exist." });
    }
    if (path === "/api/rules" && !form) return json(res, 200, { rules: app.rules.list() });
    if (path === "/api/audit" && !form) return json(res, 200, { entries: auditRows(url.searchParams).rows });

    if (path === "/rules") {
      if (!form) {
        const flash = FLASH[url.searchParams.get("ok") ?? ""];
        // ?connector=<id> shows only the rules for one connector. An unknown value shows all rules.
        const connector = url.searchParams.get("connector") ?? "";
        return show(200, "Rules", "rules", rulesPage(app.rules.list(), agentIds(), csrf, now(), undefined, await chatNames(), undefined, isConnectorId(connector) ? connector : undefined),
          flash ? { kind: "ok", text: flash } : null);
      }
      const kind = form.get("kind") ?? "";
      const values = { kind, target: form.get("target") ?? "", ...ruleInput(form) };
      try {
        if (!isTargetKind(kind)) throw new TargetError("Choose a target type.");
        // a rule target reads the calendars and folders fresh, with the failed accounts, so a name or 'primary' is never a guess.
        changes.create(await resolveTarget(app, kind, values.target, { calendars: () => app.calendar.ownerCalendars(), driveFolders: folderReport }), ruleInput(form));
      } catch (error) {
        if (!(error instanceof TargetError || error instanceof RuleInputError || error instanceof RuleConflictError)) throw error;
        return show(400, "Rules", "rules", rulesPage(app.rules.list(), agentIds(), csrf, now(), values, await chatNames()), { kind: "error", text: error.message });
      }
      return redirect(res, "/rules?ok=created");
    }

    // the Google Drive section of the Rules page. Both routes make an ordinary owner rule, and the change goes to the audit log.
    if ((path === "/drive/access/folder" || path === "/drive/access/full") && form) {
      const agent = form.get("agent") ?? "";
      const folder = (form.get("folder") ?? "").trim();
      try {
        if (path === "/drive/access/folder") {
          changes.create(await resolveTarget(app, "gdrive-folder", folder, { driveFolders: folderReport }), { agent, decision: "allow", operation: "*", note: "" });
        } else {
          changes.create("gdrive:*", { agent, decision: "allow", operation: "*", note: "Full Drive access" });
        }
      } catch (error) {
        if (!(error instanceof TargetError || error instanceof RuleInputError || error instanceof RuleConflictError)) throw error;
        return show(400, "Rules", "rules", rulesPage(app.rules.list(), agentIds(), csrf, now(), undefined, await chatNames(), { agent: agent || "*", folder }), { kind: "error", text: error.message });
      }
      return redirect(res, path === "/drive/access/full" ? "/rules?ok=drive-full" : "/rules?ok=drive-folder");
    }

    const match = /^\/rules\/([1-9][0-9]{0,15})(\/edit|\/delete)?$/.exec(path);
    if (match) {
      const id = Number(match[1]);
      const rule = app.rules.get(id);
      if (!rule) return show(404, "Not found", "rules", rulesPage(app.rules.list(), agentIds(), csrf, now()), { kind: "error", text: "This rule does not exist." });
      if (match[2] === "/delete" && form) {
        changes.remove(id);
        return redirect(res, "/rules?ok=deleted");
      }
      if (match[2] === "/edit" && !form) {
        if (rule.source !== "owner") return redirect(res, "/rules");
        return show(200, `Edit rule ${id}`, "rules", editRulePage(rule, agentIds(), csrf, undefined, await chatNames()));
      }
      if (match[2] === undefined && form) {
        const input = ruleInput(form);
        try {
          if (!changes.update(id, input)) throw new RuleInputError("Only owner rules can change.");
        } catch (error) {
          if (!(error instanceof RuleInputError || error instanceof RuleConflictError)) throw error;
          return show(400, `Edit rule ${id}`, "rules", editRulePage(rule, agentIds(), csrf, input, await chatNames()), { kind: "error", text: error.message });
        }
        return redirect(res, "/rules?ok=updated");
      }
    }
    if (path.startsWith("/api/")) return json(res, 404, { error: "Not found." });
    return show(404, "Not found", undefined, rulesPage(app.rules.list(), agentIds(), csrf, now()), { kind: "error", text: "This page does not exist." });
  }

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof HttpError) return send(res, error.status, error.message, "text/plain; charset=utf-8");
      console.error(`[warden-web] error: ${(error as Error).message}`);
      send(res, 500, "Internal error.", "text/plain; charset=utf-8");
    });
  };

  let port = opts.port ?? WEB_PORT;
  try {
    for (const host of opts.hosts) {
      const server = createServer(handler);
      server.headersTimeout = 10_000;
      server.requestTimeout = 30_000;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => { server.off("error", reject); resolve(); });
      });
      servers.push(server);
      port = (server.address() as AddressInfo).port;
    }
  } catch (error) {
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    throw error;
  }
  for (const host of opts.hosts) {
    allowedHosts.add(`${host}:${port}`);
    if (host === "127.0.0.1") allowedHosts.add(`localhost:${port}`);
  }
  for (const name of hostNames) allowedHosts.add(`${name}:${port}`);
  for (const host of httpsHosts) allowedHosts.add(host);

  return {
    port,
    urls: opts.hosts.map((host) => `http://${host}:${port}/`),
    close: () => Promise.all(servers.map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }))).then(() => undefined),
  };
}
