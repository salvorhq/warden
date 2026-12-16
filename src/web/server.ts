import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { LocalConfigProvider, type ConfigProvider } from "../ports/config.js";
import type { TLSSocket } from "node:tls";
import type { App } from "../app.js";
import type { AuditEntry } from "../audit.js";
import { requireHostedAdapter } from "../adapters/auth/hosted.js";
import { OwnerDecisionError } from "../application/lifecycle.js";
import { SettingRefusedError, type AdminApi } from "../ports/admin.js";
import type { OwnerAuth, OwnerRequest, OwnerSession } from "../ports/auth.js";
import { localAdmin } from "../runtime/local-admin.js";
import { isTailnetIPv4, listenUnix } from "../transports/listen.js";
import { WebOriginPolicy } from "../transports/origin.js";
import { RuleConflictError } from "../rules.js";
import { sameSecret } from "./auth.js";
import { LocalOwnerAuth } from "./owner-auth.js";
import { PASS, RouteTable, type RouteInfo, type RouteResult } from "./routes.js";
import { staticFiles } from "./assets.js";
import { chatNameCache } from "./chat-names.js";
import { targetCache } from "./pickers.js";
import { layout, type Page } from "./html.js";
import { MemoryDedup } from "../memory/dedup.js";
import { MemoryStore } from "../memory/store.js";
import { memoryItemPage, memoryPage } from "./memory-pages.js";
import { overviewPage } from "./overview.js";
import { isToolChangeMode, isToolChangeTarget } from "../upstream/trust.js";
import { approvalPage, approvalsPage, AUDIT_KINDS, auditEntryPage, auditKind, auditPage, editRulePage, loginPage, rulesPage, connectionsPage, connectors, isConnectorId, attentionFacts, type AuditKind, type AuditView, type ConnectionsView } from "./pages.js";
import { waitLookup } from "./activity.js";
import { RuleInputError } from "./rule-changes.js";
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
const APPROVAL_FLASH: Record<string, string> = {
  approved: "The request is approved one time.",
  denied: "The request is denied.",
  "deny-rule": "A deny rule applies. The request is denied.",
  withdrawn: "The approval is withdrawn. The request is denied.",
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
}

/** What a handler of a public route can use. */
interface PublicContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  isPost: boolean;
  facts: OwnerRequest;
}

/** What a handler of an owner route can use. `form` is set for a POST, after the CSRF check. */
interface OwnerContext {
  session: OwnerSession;
  form: URLSearchParams | null;
  csrf: string;
  show(status: number, title: string, nav: Page["nav"], body: Page["body"], flash?: Page["flash"]): void;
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
  const assets = staticFiles();
  // config.yaml sits next to the web token in WARDEN_HOME.
  const settings: ConfigProvider = opts.config ?? new LocalConfigProvider(join(dirname(tokenPath), "config.yaml"));
  const ownAdmin = opts.admin ? null : localAdmin(app, { settings, webTokenPath: tokenPath, now });
  const admin: AdminApi = opts.admin ?? ownAdmin!.admin;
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

  function send(res: ServerResponse, status: number, body: string | Buffer, type: string, headers: Record<string, string | string[]> = {}): void {
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, ...headers });
    res.end(body);
  }
  const text = (res: ServerResponse, status: number, body: string, headers: Record<string, string | string[]> = {}) =>
    send(res, status, body, "text/plain; charset=utf-8", headers);
  const page = (res: ServerResponse, status: number, p: Page, headers: Record<string, string | string[]> = {}) =>
    send(res, status, layout(p), "text/html; charset=utf-8", headers);
  const redirect = (res: ServerResponse, location: string, headers: Record<string, string | string[]> = {}) =>
    text(res, 303, "", { Location: location, ...headers });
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

  function checkCsrf(form: URLSearchParams, expected: string): void {
    const given = form.get("csrf") ?? "";
    if (!given || !sameSecret(given, expected)) throw new HttpError(403, "The form expired. Reload the page and try again.");
  }

  const agentIds = async (): Promise<string[]> => (await admin.agents.list()).map((a) => a.id);

  function ruleInput(form: URLSearchParams) {
    return { agent: form.get("agent") ?? "", decision: form.get("decision") ?? "", operation: form.get("operation") ?? "*", note: form.get("note") ?? "" };
  }

  async function connections(): Promise<ConnectionsView> {
    const status = await admin.connections.status();
    return { ...status, agents: await admin.agents.list(),
      trust: { ...await admin.trust.state(), accepted: await admin.trust.recentAutoAccepts(20), modes: await admin.trust.modes() } };
  }

  // what each "pending" entry's request is now. Read only: the pages never apply expiry or write to the audit log.
  // the audit history decides for a request whose pending row is gone.
  const waitFor = (history: ReadonlyArray<{ seq: number; entry: AuditEntry }>) => waitLookup(app.pending, app.approvalTtlHours, now(), history);

  /**
   * One bounded read of the log, newest first: at most AUDIT_SCAN entries below the cursor `before`. The kind and agent
   * filters apply to that window, as before. `next` is the cursor of the entries below this page, when the log has more.
   */
  async function auditRows(params: URLSearchParams) {
    const kind = (Object.hasOwn(AUDIT_KINDS, params.get("kind") ?? "") ? params.get("kind") : "all") as AuditKind;
    const agent = params.get("agent") ?? "";
    const limit = [50, 100, 200, 500].includes(Number(params.get("limit"))) ? Number(params.get("limit")) : 100;
    // grouped is the default. The limit counts entries, before the grouping, so no entry shows twice.
    const view: AuditView = params.get("view") === "flat" ? "flat" : "grouped";
    const before = /^[1-9][0-9]{0,15}$/.test(params.get("before") ?? "") ? Number(params.get("before")) : undefined;
    const scan = await admin.audit.page({ ...(before !== undefined ? { beforeSeq: before } : {}), limit: AUDIT_SCAN });
    const matches = scan.filter(({ entry }) => (!agent || entry.agent === agent) && (kind === "all" || auditKind(entry) === kind));
    const rows = matches.slice(0, limit);
    // the agent filter lists only agents that have activity.
    const agents = [...new Set(scan.map(({ entry }) => entry.agent))].sort();
    // More matches in this window: continue below the last shown row. A full window: continue below the window.
    const last = matches.length > limit ? rows.at(-1)!.seq : scan.length === AUDIT_SCAN ? scan.at(-1)!.seq : undefined;
    const next = last !== undefined && last > 1 ? last : undefined;
    return { rows, filter: { kind, agent, limit, view }, agents, scan, next };
  }

  function olderLink(list: { filter: { kind: AuditKind; agent: string; limit: number; view: AuditView }; next?: number }): string | undefined {
    if (list.next === undefined) return undefined;
    const query = new URLSearchParams({ kind: list.filter.kind, agent: list.filter.agent, limit: String(list.filter.limit) });
    if (list.filter.view === "flat") query.set("view", "flat");
    query.set("before", String(list.next));
    return `/audit?${query.toString()}`;
  }

  async function activity(params: URLSearchParams) {
    const list = await auditRows(params);
    return auditPage(list.rows, list.filter, list.agents, await admin.audit.chain(), now(), await chatNames(), waitFor(list.scan), olderLink(list));
  }

  const memoryStore = () => new MemoryStore(app.db, app.audit, "web", null);
  /** The Rules page as an answer: the list, with a message. `nav: null` marks no page in the menu (the common 404 page). */
  const rulesList = async (c: OwnerContext, status: number, flash: Page["flash"], form: { values?: Parameters<typeof rulesPage>[4]; names?: ChatNames; drive?: Parameters<typeof rulesPage>[6]; connector?: Parameters<typeof rulesPage>[7]; nav?: null } = {}) =>
    c.show(status, status === 404 ? "Not found" : "Rules", form.nav === null ? undefined : "rules",
      rulesPage(await admin.rules.list(), await agentIds(), c.csrf, now(), form.values, form.names, form.drive, form.connector), flash);
  const ruleRefusal = (error: unknown): error is Error => error instanceof TargetError || error instanceof RuleInputError || error instanceof RuleConflictError;
  const approvalsList = async (c: OwnerContext, status: number, flash: Page["flash"]) =>
    c.show(status, status === 200 ? "Approvals" : "Not found", "approvals", approvalsPage(await admin.approvals.list(), now(), await admin.approvals.approved()), flash);

  type Context = PublicContext & OwnerContext;
  const table = new RouteTable<PublicContext, OwnerContext>();
  const add = (name: string, method: RouteInfo["method"], path: string, access: RouteInfo["access"],
    handle: (c: Context, params: string[]) => RouteResult | Promise<RouteResult>) => table.add({ name, method, path, access, handle });

  /* ---------- Public routes: no owner session ---------- */

  add("static", "GET", "/static/*", "public", ({ res, url }, [file]) => {
    const asset = assets.get(file!);
    // An unknown file is not public: the request goes on to the owner check.
    if (!asset) return PASS;
    // Only a URL with the current content hash may be cached. Any other URL keeps no-store, so an upgrade never serves stale files.
    const cache: Record<string, string> = url.searchParams.get("v") === asset.version ? { "Cache-Control": "private, max-age=31536000, immutable" } : {};
    return send(res, 200, asset.body, asset.type, cache);
  });
  // Browsers fetch /favicon.ico on their own. Unauthenticated, it used to redirect to /login and mint a new login cookie, so the shown form expired.
  add("favicon", "GET", "/favicon.ico", "public", ({ res }) => send(res, 204, "", "image/x-icon"));
  if (local) {
    add("login.form", "GET", "/login", "public", async ({ res, facts }) => {
      if (await local.authenticate(facts)) return redirect(res, "/");
      const form = local.loginForm(facts);
      return page(res, 200, loginPage(form.csrf, null), { "Set-Cookie": form.setCookie });
    });
    add("login.submit", "POST", "/login", "public", async ({ req, res, facts }) => {
      const client = req.socket.remoteAddress ?? "unknown";
      const wait = local.blocked(client);
      if (wait) return text(res, 429, "Too many failed logins. Try again later.", { "Retry-After": String(wait) });
      const form = await readForm(req);
      if (!local.loginCsrfOk(facts, form.get("csrf") ?? "")) throw new HttpError(403, "The form expired. Reload the page and try again.");
      const signedIn = local.signIn(facts, client, form.get("token") ?? "");
      if (!signedIn) {
        const fresh = local.loginForm(facts, true);
        return page(res, 401, loginPage(fresh.csrf, "The access token is not correct."), { "Set-Cookie": fresh.setCookie });
      }
      // the owner lands on the Salvor overview.
      return redirect(res, "/", { "Set-Cookie": signedIn.setCookie });
    });
  }
  // the Services page is now the Connections page. Old links and bookmarks still work. 302, so a browser does not keep it forever.
  add("services.redirect", "GET", "/services", "public", ({ res }) => text(res, 302, "", { Location: "/connections" }));

  /* ---------- Owner routes: an owner session, and the CSRF token for each POST ---------- */

  if (local) {
    add("logout", "POST", "/logout", "owner", ({ res, facts }) => redirect(res, "/login", { "Set-Cookie": local.signOut(facts) }));
  }
  // the Salvor overview. It reads the same local facts as Connections, Activity and Memory, and changes nothing.
  add("overview", "GET", "/", "owner", async (c) => {
    const store = memoryStore();
    const items = store.items({ limit: 200 });
    const audit = await admin.audit.tail(AUDIT_SCAN);
    const view = await connections();
    return c.show(200, "Overview", "overview", overviewPage({
      connectors: connectors(view, now()).map((x) => ({ id: x.id, state: x.state })), attention: attentionFacts(view, now()),
      audit, wait: waitFor(audit), rules: (await admin.rules.list()).length, agents: (await admin.agents.list()).length,
      memory: { health: store.health(true), items: items.length, capped: items.length >= 200 },
    }, now()));
  });
  add("connections", "GET", "/connections", "owner", async (c) => {
    const notice = c.url.searchParams.get("ok") === "tool-changes"
      ? { kind: "ok" as const, text: "Saved. Strict works at once. Auto-accept works after warden service restart." } : null;
    return c.show(200, "Connections", "connections", connectionsPage(await connections(), now(), c.csrf), notice);
  });
  add("tool-changes", "POST", "/tool-changes", "owner", async ({ res, form }) => {
    // the owner's session and the CSRF token are checked before this handler. The value is validated before config.yaml changes.
    const target = form!.get("target") ?? "";
    const mode = form!.get("mode") ?? "";
    if (!isToolChangeTarget(target) || !isToolChangeMode(mode)) return text(res, 400, "Choose a connector and a setting.");
    try {
      await admin.trust.setMode(target, mode, "web");
    } catch (error) {
      if (!(error instanceof SettingRefusedError)) throw error;
      return text(res, 400, "The setting could not be saved. Check config.yaml on the server.");
    }
    return redirect(res, "/connections?ok=tool-changes");
  });
  add("audit", "GET", "/audit", "owner", async (c) => c.show(200, "Activity", "audit", await activity(c.url.searchParams)));
  add("audit.entry", "GET", "/audit/:id", "owner", async (c, [id]) => {
    const seq = Number(id);
    const found = await admin.audit.get(seq);
    if (!found) return c.show(404, "Not found", "audit", await activity(new URLSearchParams()), { kind: "error", text: "This entry does not exist." });
    // The later entries of the same request decide its state. A new entry reads the newest window, as before.
    // An old entry reads the window that starts at the entry.
    const head = (await admin.audit.head()).seq;
    const history = seq > head - AUDIT_SCAN ? await admin.audit.tail(AUDIT_SCAN)
      : await admin.audit.page({ afterSeq: seq - 1, beforeSeq: seq + AUDIT_SCAN, limit: AUDIT_SCAN });
    return c.show(200, "Activity", "audit", auditEntryPage(seq, found.entry, now(), await chatNames(), waitFor(history)));
  });
  // the requests that wait for the owner. The answer goes through the lifecycle: the first answer wins.
  // A GET makes no decision. The read applies an expiry that is due and writes its audit entry, as the local command does.
  add("approvals", "GET", "/approvals", "owner", (c) => {
    const flash = APPROVAL_FLASH[c.url.searchParams.get("ok") ?? ""];
    return approvalsList(c, 200, flash ? { kind: "ok", text: flash } : null);
  });
  add("approvals.show", "GET", "/approvals/:request", "owner", async (c, [id]) => {
    try {
      return c.show(200, "Approval request", "approvals", approvalPage(await admin.approvals.show(id!), c.csrf, now()));
    } catch (error) {
      if (!(error instanceof OwnerDecisionError)) throw error;
      return approvalsList(c, 404, { kind: "error", text: "This request does not exist." });
    }
  });
  add("approvals.decide", "POST", "/approvals/:request", "owner", async (c, [id]) => {
    const decision = c.form!.get("decision") ?? "";
    if (decision !== "allow_once" && decision !== "deny") return text(c.res, 400, "Choose an answer.");
    const resource = c.form!.get("resource") || undefined;
    try {
      const result = await admin.approvals.decide(id!, decision, { ...(resource ? { resource } : {}), by: { surface: "web", user: c.session.user } });
      return redirect(c.res, `/approvals?ok=${decision === "deny" ? "denied" : result.denied ? "deny-rule" : "approved"}`);
    } catch (error) {
      // A refusal changed nothing. The second answer for a request gets this refusal.
      if (!(error instanceof OwnerDecisionError)) throw error;
      if (error.reason === "not_found") return approvalsList(c, 404, { kind: "error", text: "This request does not exist." });
      return approvalsList(c, 409, { kind: "error", text: error.message });
    }
  });
  // The owner withdraws an approval before the delivery. The same checks as an answer: the owner session, the origin and the CSRF token.
  // The withdrawal and the delivery race on one guarded change. A withdrawal that came too late gets 409 and changes nothing.
  add("approvals.withdraw", "POST", "/approvals/:request/withdraw", "owner", async (c, [id]) => {
    const resource = c.form!.get("resource") || undefined;
    try {
      await admin.approvals.withdraw(id!, { ...(resource ? { resource } : {}), by: { surface: "web", user: c.session.user } });
      return redirect(c.res, "/approvals?ok=withdrawn");
    } catch (error) {
      if (!(error instanceof OwnerDecisionError)) throw error;
      if (error.reason === "not_found") return approvalsList(c, 404, { kind: "error", text: "This request does not exist." });
      return approvalsList(c, 409, { kind: "error", text: error.message });
    }
  });
  // the owner's read-only memory view. The owner session guards it. It changes nothing.
  add("memory", "GET", "/memory", "owner", (c) => {
    const store = memoryStore();
    const q = c.url.searchParams;
    const filter = { project: (q.get("project") ?? "").slice(0, 200), source: (q.get("source") ?? "").slice(0, 40), query: (q.get("query") ?? "").slice(0, 500) };
    const items = store.items({ project: filter.project || undefined, source: filter.source || undefined, query: filter.query || undefined, limit: 200 });
    return c.show(200, "Memory", "memory", memoryPage(store.health(true), items, new MemoryDedup(app.db, app.audit).groups(), filter, now()));
  });
  add("memory.item", "GET", "/memory/:id", "owner", (c, [id]) => {
    const store = memoryStore();
    const item = store.item(Number(id), { includeHistory: true, includeDeleted: true, includeForgotten: true });
    if (item) return c.show(200, "Memory", "memory", memoryItemPage(item, new MemoryDedup(app.db, app.audit).groups({ fileId: item.id }), now()));
    return c.show(404, "Not found", "memory", memoryPage(store.health(true), [], [], { project: "", source: "", query: "" }, now()), { kind: "error", text: "This item does not exist." });
  });
  add("api.rules", "GET", "/api/rules", "owner", async ({ res }) => json(res, 200, { rules: await admin.rules.list() }));
  add("api.audit", "GET", "/api/audit", "owner", async ({ res, url }) => {
    const list = await auditRows(url.searchParams);
    // `next` is present only when the log has older entries: pass it as `before` to read them.
    return json(res, 200, { entries: list.rows, ...(list.next !== undefined ? { next: list.next } : {}) });
  });
  add("rules", "GET", "/rules", "owner", async (c) => {
    const flash = FLASH[c.url.searchParams.get("ok") ?? ""];
    // ?connector=<id> shows only the rules for one connector. An unknown value shows all rules.
    const connector = c.url.searchParams.get("connector") ?? "";
    return rulesList(c, 200, flash ? { kind: "ok", text: flash } : null, { names: await chatNames(), connector: isConnectorId(connector) ? connector : undefined });
  });
  add("rules.create", "POST", "/rules", "owner", async (c) => {
    const form = c.form!;
    const kind = form.get("kind") ?? "";
    const values = { kind, target: form.get("target") ?? "", ...ruleInput(form) };
    try {
      if (!isTargetKind(kind)) throw new TargetError("Choose a target type.");
      // a rule target reads the calendars and folders fresh, with the failed accounts, so a name or 'primary' is never a guess.
      await admin.rules.create(await resolveTarget(app, kind, values.target, { calendars: () => app.calendar.ownerCalendars(), driveFolders: folderReport }), ruleInput(form));
    } catch (error) {
      if (!ruleRefusal(error)) throw error;
      return rulesList(c, 400, { kind: "error", text: error.message }, { values, names: await chatNames() });
    }
    return redirect(c.res, "/rules?ok=created");
  });
  // the Google Drive section of the Rules page. Both routes make an ordinary owner rule, and the change goes to the audit log.
  const driveAccessRoute = (full: boolean) => async (c: Context) => {
    const agent = c.form!.get("agent") ?? "";
    const folder = (c.form!.get("folder") ?? "").trim();
    try {
      if (!full) {
        await admin.rules.create(await resolveTarget(app, "gdrive-folder", folder, { driveFolders: folderReport }), { agent, decision: "allow", operation: "*", note: "" });
      } else {
        await admin.rules.create("gdrive:*", { agent, decision: "allow", operation: "*", note: "Full Drive access" });
      }
    } catch (error) {
      if (!ruleRefusal(error)) throw error;
      return rulesList(c, 400, { kind: "error", text: error.message }, { names: await chatNames(), drive: { agent: agent || "*", folder } });
    }
    return redirect(c.res, full ? "/rules?ok=drive-full" : "/rules?ok=drive-folder");
  };
  add("drive.access.folder", "POST", "/drive/access/folder", "owner", driveAccessRoute(false));
  add("drive.access.full", "POST", "/drive/access/full", "owner", driveAccessRoute(true));

  /** The rule of a /rules/:id route. A missing rule answers 404 here, for each method, as before. */
  const ruleOf = async (c: Context, id: string) => {
    const rule = await admin.rules.get(Number(id));
    if (!rule) await rulesList(c, 404, { kind: "error", text: "This rule does not exist." });
    return rule;
  };
  add("rules.delete", "POST", "/rules/:id/delete", "owner", async (c, [id]) => {
    if (!await ruleOf(c, id!)) return;
    await admin.rules.remove(Number(id));
    return redirect(c.res, "/rules?ok=deleted");
  });
  add("rules.edit", "GET", "/rules/:id/edit", "owner", async (c, [id]) => {
    const rule = await ruleOf(c, id!);
    if (!rule) return;
    if (rule.source !== "owner") return redirect(c.res, "/rules");
    return c.show(200, `Edit rule ${id}`, "rules", editRulePage(rule, await agentIds(), c.csrf, undefined, await chatNames()));
  });
  add("rules.update", "POST", "/rules/:id", "owner", async (c, [id]) => {
    const rule = await ruleOf(c, id!);
    if (!rule) return;
    const input = ruleInput(c.form!);
    try {
      if (!await admin.rules.update(Number(id), input)) throw new RuleInputError("Only owner rules can change.");
    } catch (error) {
      if (!(error instanceof RuleInputError || error instanceof RuleConflictError)) throw error;
      return c.show(400, `Edit rule ${id}`, "rules", editRulePage(rule, await agentIds(), c.csrf, input, await chatNames()), { kind: "error", text: error.message });
    }
    return redirect(c.res, "/rules?ok=updated");
  });
  // Every other method on a rule address: "This rule does not exist." for a missing rule, and the common 404 page for a rule that exists.
  const ruleFallback = async (c: Context, [id]: string[]) => (await ruleOf(c, id!)) ? PASS : undefined;
  add("rules.other", "ANY", "/rules/:id", "owner", ruleFallback);
  add("rules.other.edit", "ANY", "/rules/:id/edit", "owner", ruleFallback);
  add("rules.other.delete", "ANY", "/rules/:id/delete", "owner", ruleFallback);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const headerFacts = { host: req.headers.host, origin: req.headers.origin, fetchSite: req.headers["sec-fetch-site"] as string | undefined };
    const hostVerdict = originPolicy.checkHost(headerFacts);
    if (!hostVerdict.ok) return text(res, hostVerdict.status, hostVerdict.message);
    // An HTTPS origin is reachable only through the local TLS proxy.
    if (httpsHosts.has((req.headers.host ?? "").toLowerCase()) && !secure(req)) return text(res, 421, "Use the HTTPS address.");
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const isPost = method === "POST";
    if (method !== "GET" && method !== "HEAD" && !isPost) return text(res, 405, "Method not allowed.", { Allow: "GET, POST" });
    // A state change must come from this origin. Browsers send Origin on every POST.
    if (isPost) {
      const originVerdict = originPolicy.checkOrigin({ ...headerFacts, secure: secure(req) });
      if (!originVerdict.ok) throw new HttpError(originVerdict.status, originVerdict.message);
    }
    const facts: OwnerRequest = { headers: req.headers, secure: secure(req) };
    const open: PublicContext = { req, res, url, path, isPost, facts };

    // The public context has no session and no form. A public handler reads only the PublicContext part.
    for (const { route, params } of table.matches("public", isPost, path)) {
      if (await route.handle(open as Context, params) !== PASS) return;
    }

    const session = await ownerAuth.authenticate(facts);
    if (!session) {
      if (path.startsWith("/api/")) return json(res, 401, { error: "Log in first." });
      return local ? redirect(res, "/login") : text(res, 401, "Sign in first.");
    }
    const form = isPost ? await readForm(req) : null;
    if (form) checkCsrf(form, session.csrf);
    const csrf = session.csrf;
    const context: Context = {
      ...open, session, form, csrf,
      show: (status, title, nav, body, flash = null) => page(res, status, { title, nav, csrf, body, flash }),
    };
    for (const { route, params } of table.matches("owner", isPost, path)) {
      if (await route.handle(context, params) !== PASS) return;
    }
    if (path.startsWith("/api/")) return json(res, 404, { error: "Not found." });
    return rulesList(context, 404, { kind: "error", text: "This page does not exist." }, { nav: null });
  }

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof HttpError) return text(res, error.status, error.message);
      console.error(`[warden-web] error: ${(error as Error).message}`);
      text(res, 500, "Internal error.");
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

  return { port, urls, routes: table.list(), close: closeAll };
}
