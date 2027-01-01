/**
 * The owner web app as a Web Standard fetch handler (hosted plan v3, item S4). Every route of the web app is here,
 * in one copy. src/web/server.ts (startWeb) is the Node bridge: it turns an IncomingMessage into the input of this
 * core and writes the Response back with the same status and headers.
 *
 * The core opens no listener, reads no file and keeps no module state. What a host must supply comes in through
 * WebFetchOptions: the OwnerAuth, the AdminApi, the AssetManifest and the OriginPolicy. docs/hosted-handlers.md
 * gives the full contract.
 */
import { isAgentLabel, type AgentIdentity } from "../agent-clients.js";
import type { AuditEntry } from "../audit.js";
import type { DeviceStore } from "../device-pairing.js";
import type { ChainStatus } from "../application/audit-chain.js";
import { OwnerDecisionError, withdrawableItems, withdrawalVersion } from "../application/lifecycle.js";
import { AgentSettingsChangedError, AgentSettingsError, SettingRefusedError, type AdminApi, type AgentSettings, type AgentSettingsSaved } from "../ports/admin.js";
import type { AssetManifest } from "../ports/assets.js";
import type { OwnerAuth, OwnerRequest, OwnerSession } from "../ports/auth.js";
import { isRuleOf, RuleChangedError, RuleConflictError, type RuleRow } from "../rules.js";
import type { PurposeCheckState } from "../resolver/purpose-check.js";
import type { AnyTenantContext } from "../tenant-context.js";
import type { OriginPolicy } from "../transports/origin.js";
import { isToolChangeMode, isToolChangeTarget } from "../upstream/trust.js";
import { entryAgents, waitLookup } from "../web/activity.js";
import { chatNameCache } from "../web/chat-names.js";
import { html, layout, pendingBadge, type Page } from "../web/html-core.js";
import { hostedAction, type HostedWebOptions } from "../web/hosted.js";
import { dashboardPending, overviewPage } from "../web/overview-page.js";
import { agentsPage, harnessOf, harnessOfAgent, removeWebhookQuestion, revokeQuestion, rotateQuestion, type AgentForm, type AgentSettingsForm, type AgentSettingsView, type CreatedAgent } from "../web/pages/agents.js";
import { approvalPage, approvalsPage, queuePreview, withdrawQuestion, type ApprovalSort } from "../web/pages/approvals.js";
import { AUDIT_KINDS, auditEntryPage, auditPage, auditUrl, matchesKind, type AuditFilter, type AuditKind, type AuditView } from "../web/pages/audit.js";
import { BeeperSetupError } from "../beeper/errors.js";
import { isBeeperResource } from "../beeper/uri.js";
import { attentionItems, BEEPER_DISCONNECT_WARNING, cloudConnectors, connectionsPage, connectors, isConnectorId, type ConnectionsView } from "../web/pages/connections-core.js";
import { loginPage } from "../web/pages/login.js";
import { confirmPage, DASHBOARD, noticePage, type Confirmation, type NoticeLink } from "../web/pages/notice.js";
import { connectorOf, driveAccess, editRulePage, fullDriveQuestion, ruleLabels, ruleRemoval, ruleReturn, rulesPage, vaultDefaultOf, type RuleSource } from "../web/pages/rules.js";
import { devicesPage, pairingState, pairPage, revokeDeviceQuestion } from "../web/pages/devices.js";
import { settingsPage } from "../web/pages/settings.js";
import { listWithin, TARGET_WAIT_MS, targetCache, type TargetLister, type TargetOption } from "../web/pickers.js";
import { AGENT_PATTERN, checkRuleInput, FullDriveUnconfirmedError, newFullDriveAgent, RuleInputError } from "../web/rule-changes.js";
import { PASS, RouteTable, type RouteInfo, type RouteResult } from "../web/routes.js";
import type { DeviceRoute } from "../web/device-api.js";
import { isServiceId } from "../web/services.js";
import { sameSecret } from "../web/same-secret.js";
import { exactChat, isTargetKind, kindOf, resolveTarget, TargetError } from "../web/targets.js";
import { agentName, agentNames, fullText, type ChatNames } from "../web/words.js";
import { BodyError, readBodyLimited, utf8 } from "./body.js";

/** The form body limit, as in src/web/server.ts before this file. */
export const WEB_MAX_FORM = 16 * 1024;
const AUDIT_SCAN = 5000;
/** The columns of the CSV export. */
const CSV_COLUMNS = ["seq", "time", "agent", "tool", "status", "source", "question", "purpose", "resources", "decisions", "outcomes", "request_id", "hash"] as const;
/** One CSV field. A spreadsheet runs a field that starts with one of these characters, so a quote mark goes before it. */
const csvField = (value: unknown): string => {
  const text = String(value ?? "");
  return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
};
/** The most requests that one bulk answer takes. */
const MAX_BULK = 100;
const DEVICE_API = "/api/device/";
/** The word of a body that the device API refuses before its route reads it. */
const DEVICE_BODY_REFUSAL: Readonly<Record<number, string>> = Object.freeze({ 413: "payload_too_large", 415: "unsupported_media_type" });
const REQUEST_ID = /^req_[A-Za-z0-9_-]{1,64}$/;

// font-src 'self' lets the page load the self-hosted fonts. Nothing else changed.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; " +
  "form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  // "no-referrer" makes browsers send Origin: null on form posts, which the origin check refuses.
  "Referrer-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
});

const FLASH: Readonly<Record<string, string>> = Object.freeze({
  created: "The rule is saved.",
  updated: "The rule is changed.",
  deleted: "The rule is deleted.",
  "drive-folder": "The folder is allowed. Agents can use it and the folders inside it.",
  "drive-full": "Full Drive access is on.",
});
const BEEPER_FLASH: Readonly<Record<string, string>> = Object.freeze({
  "beeper-accounts": "The Beeper accounts are saved.",
  "beeper-disconnected": "Beeper is disconnected. Its Allow rules are deleted.",
});
const APPROVAL_FLASH: Readonly<Record<string, string>> = Object.freeze({
  mixed: "Warden approved a part of the request one time, and denied the other part. A deny rule applies to the denied part, or it is no longer available.",
  "deny-rule": "A deny rule applies. The request is denied.",
  "bulk-decided": "Warden processed the selected requests. A request that was already answered or expired did not change. A deny rule still applies.",
  "bulk-denied": "Warden could not approve all the items. A rule blocked some items, or they are no longer available.",
  "bulk-partial": "Warden recorded some answers, but refused others. A refused request did not change. Open each request that still waits.",
});
/** The short messages. They go away after a moment, so a result that needs an explanation stays in APPROVAL_FLASH. */
const APPROVAL_TOAST: Readonly<Record<string, string>> = Object.freeze({
  approved: "Approved once", denied: "Denied", withdrawn: "Approval withdrawn",
});
const approvalFlash = (values: URLSearchParams): Page["flash"] => {
  const ok = values.get("ok") ?? "";
  if (Object.hasOwn(APPROVAL_TOAST, ok)) return { kind: "ok", text: APPROVAL_TOAST[ok]!, brief: true };
  return Object.hasOwn(APPROVAL_FLASH, ok) ? { kind: ok === "bulk-decided" ? "ok" : "warn", text: APPROVAL_FLASH[ok]! } : null;
};
const DEVICE_FLASH: Readonly<Record<string, string>> = Object.freeze({
  paired: "The iPhone is confirmed.", "pairing-ended": "The pairing ended.", revoked: "The iPhone is revoked.",
});
const AGENT_FLASH: Readonly<Record<string, string>> = Object.freeze({
  "agent-removed": "The agent is removed. Its token does not work now.",
  "settings-saved": "The settings are saved.",
  "settings-saved-no-host": "The settings are saved. Warden did not find the host of the webhook URL. Check the URL.",
  "webhook-removed": "The webhook is removed.",
});

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** The owner lost the session, or the session changed, during a lookup before a state change. The answer of no session. */
class StaleOwner extends Error {}

/**
 * The OwnerAuth threw. Every check wraps the exception in this private class, so no error class of a route (such as
 * OwnerDecisionError or RuleInputError) thrown by an adapter can reach a route refusal that reads or shows data.
 * No route catches it: the answer is the fixed 500.
 */
class AuthFailure extends Error {}

/**
 * The local owner-token sign-in (src/web/owner-auth.ts, LocalOwnerAuth). Only the self-hosted bridge passes it. With
 * it the app has the sign-in form, the sign-out and the redirect to the form. A hosted root has no such form.
 */
export interface LocalSignIn {
  authenticate(request: OwnerRequest): Promise<OwnerSession | null>;
  blocked(client: string): number;
  loginForm(request: OwnerRequest, fresh?: boolean): { csrf: string; setCookie: string };
  loginCsrfOk(request: OwnerRequest, given: string): boolean;
  signIn(request: OwnerRequest, client: string, token: string): { setCookie: string[] } | null;
  signOut(request: OwnerRequest): string;
}

export interface WebFetchOptions {
  /**
   * The tenant of this handler, from a trusted source (the Durable Object, never the request). An owner session of
   * another tenant at the first check gets the refusal of a request with no session, before any AdminApi call. A later
   * check that finds another tenant gives the same refusal, but an AdminApi read can already have run. Self-hosted:
   * LOCAL_TENANT.
   */
  tenant: string;
  /** Who is the owner. Required: the core has no default sign-in. */
  ownerAuth: OwnerAuth;
  /** The owner's commands. */
  admin: AdminApi;
  /** The static files under /static/ and the URL of each one in the pages. */
  assets: AssetManifest;
  /** The Host check of every request and the Origin check of every POST. */
  originPolicy: OriginPolicy;
  /** The local sign-in form. Absent: no /login, no /logout, and an owner route without a session gets 401. */
  signIn?: LocalSignIn;
  /** Host values that a browser may reach only over TLS. A plain request for one gets 421. */
  httpsHosts?: ReadonlySet<string>;
  now?: () => number;
  /** The largest form body. Default: 16 KiB, as before. */
  maxFormBytes?: number;
  /** The longest time the read of a form body may take, in milliseconds. Absent: no deadline. A read past it gets 408. */
  formDeadlineMs?: number;
  /**
   * Reuse the chat, page, calendar and folder names of rule sentences for one minute, inside this handler: a page in
   * that minute uses the names of the last lookup. The entries stay in memory after the minute, until a later lookup
   * replaces them or the handler goes away. Default false: no name survives its lookup. In both modes requests
   * share pending lookups and Rules briefly reuses empty answers. The self-hosted bridge passes true.
   */
  cacheNames?: boolean;
  whatsappAvailable?: boolean;
  /**
   * The pages of the hosted service: its connect, export and account links, and no server command. Absent or not
   * enabled: the self-hosted pages. The Rules page has the same forms as the self-hosted one, with the same
   * confirmations. The Integrations page shows the Drive access with no form. A command that the AdminApi refuses
   * answers 403. It opens no route, and the checks of the owner, the origin and the CSRF token do not change.
   */
  hosted?: HostedWebOptions;
  /** The MCP address that the Agents page shows. Absent: the page shows a placeholder. */
  mcpUrl?: string;
  /** The latest result of the purpose check, for Needs attention on the Dashboard. null: none. The hosted pages do not use it. */
  purposeCheck?: () => PurposeCheckState | null;
  /** The paired iPhones. Only self-hosted Warden has them. Absent: no Devices page and no /api/device/ route. */
  devices?: WebDevices;
}

export interface WebDevices {
  store: Pick<DeviceStore, "start" | "session" | "waiting" | "devices" | "confirm" | "reject" | "revoke">;
  api: readonly DeviceRoute[];
  /** The HTTPS address that the phone uses. Absent: the address of the request, when that is HTTPS. */
  origin?: string;
}

/** What a host knows of a request that the Request object does not say. */
export interface WebRequestInfo {
  /** The browser reached the app over TLS. Default: the scheme of the request URL is https. */
  secure?: boolean;
  /** The client address, for the sign-in limit. Default: "unknown". */
  client?: string;
}

/** The input of the core: the Node bridge and the Request wrapper both build it. */
export interface WebInput {
  method: string;
  /** The request target, such as "/rules?ok=created". */
  url: string;
  /** Header names in lower case, as Node gives them. */
  headers: Readonly<Record<string, string | string[] | undefined>>;
  /** The body stream. It is read only for a form POST, after the owner check. */
  body: () => ReadableStream<Uint8Array> | null;
  secure: boolean;
  client: string;
  /**
   * The request target, parsed by the caller. The Request wrapper passes it, so the core does not parse `url` a
   * second time. Absent (the Node bridge): the core parses `url` once.
   */
  target?: { pathname: string; search: string };
  /** A client abort. It stops the read of a form body. */
  signal?: AbortSignal;
  /**
   * The body was read before, in part or in full (Request.bodyUsed). The Request wrapper passes it. A used body gets
   * 400 before the read, after the owner check, as any refusal of the body. Absent (the Node bridge): not used.
   */
  used?: () => boolean;
}

export interface WebFetchHandler {
  (request: Request, info?: WebRequestInfo): Promise<Response>;
  /** The route table: every route that this handler answers. */
  readonly routes: RouteInfo[];
  /** The core, for the Node bridge. A HEAD answer keeps its body here; the bridge and Node drop it. */
  handleInput(input: WebInput): Promise<Response>;
}

/** The slot where a route handler puts its answer. One slot for each request. */
interface Reply {
  response?: Response;
  /** The CSRF token of the owner session, after the first owner check. An error page then has the menu. */
  csrf?: string;
}

/** What a handler of a public route can use. */
interface PublicContext {
  input: WebInput;
  res: Reply;
  /** The path and the query of the request, parsed once. */
  url: { pathname: string; searchParams: URLSearchParams };
  path: string;
  isPost: boolean;
  facts: OwnerRequest;
}

/** What a handler of an owner route can use. `form` is set for a POST, after the CSRF check. */
interface OwnerContext {
  session: OwnerSession;
  form: URLSearchParams | null;
  csrf: string;
  /**
   * Ask the OwnerAuth again. The same tenant, user and CSRF token as the first check of this request (copies, kept
   * apart from the adapter object), or the answer of no session and no change. Each state change calls it after its
   * last asynchronous lookup, and each refusal calls it before it reads the data of its page.
   */
  current(): Promise<void>;
  /** `pending`: the number of waiting requests, when the route has it. Without it, show() reads the number for the menu. */
  show(status: number, title: string, nav: Page["nav"], body: Page["body"], flash?: Page["flash"], pending?: number): Promise<void>;
}

type Context = PublicContext & OwnerContext;

const first = (value: string | string[] | undefined): string | undefined => Array.isArray(value) ? value[0] : value;

/** A status that a Response may not carry a body with. */
const NULL_BODY = new Set([101, 204, 205, 304]);

/**
 * A request path that two parsers can read in two ways: "//x" (an authority to a URL parser), an encoded slash or
 * backslash, a backslash, or a target that is not a path. It gets 400 before the routes and the owner check.
 * The core applies it to the raw target (Node bridge only) and to the parsed path (both paths).
 * A dot segment ("/a/../b", also encoded) is not refused: the one parse of the target resolves it, as before, and
 * test/web.test.ts pins that answer (the owner check, then the route of the resolved path). A dot segment that
 * leaves "//" at the start of the parsed path is refused by the second check.
 */
export function ambiguousPath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) return true;
  return /%2f|%5c|\\/i.test(path);
}

/** The path of the request target, also of a target that the routes refuse. */
const rawPath = (input: WebInput): string => input.target?.pathname ?? (input.url || "/").split("?")[0]!;

/** The Accept header names text/html, and not with the quality value 0, which refuses it. */
const acceptsHtml = (accept: string): boolean => accept.split(",").some((range) => {
  const [type, ...parameters] = range.split(";").map((part) => part.trim());
  return type!.toLowerCase() === "text/html" && !parameters.some((parameter) => /^q\s*=\s*0(?:\.0*)?$/i.test(parameter));
});

/**
 * A browser that opens a page or sends a form: its Accept header accepts text/html by name. It gets each refusal as a page.
 * Every other caller, and each /api/ and /static/ address, gets the plain text as before.
 */
const wantsHtml = (input: WebInput): boolean =>
  acceptsHtml(first(input.headers.accept) ?? "") && !/^\/(?:api|static)\//.test(rawPath(input));

/** The pages of this app that a form can come from. Each one answers a GET. */
const ORIGIN_PAGE = /^\/(?:|rules|rules\/[1-9][0-9]{0,15}\/edit|approvals|approvals\/req_[A-Za-z0-9_-]{1,64}|agents|connections|devices|settings|audit|login)$/;
/** The page of a form address, when the browser does not say where the form was. */
const parentPage = (path: string): string => {
  const area = path.split("/")[1] ?? "";
  if (area === "drive") return "/rules";
  if (area === "tool-changes") return "/settings";
  if (area === "beeper") return "/connections";
  return ["rules", "approvals", "agents", "connections", "devices", "settings", "audit", "login"].includes(area) ? `/${area}` : "/";
};
/**
 * The page that a form came from, for Cancel and for a new try. The Referer gives only a path of the list above, on
 * this host, so it cannot name another address. The result message of an earlier change (`ok`) does not come back.
 */
function originPage(input: WebInput): string {
  const fallback = parentPage(rawPath(input));
  try {
    const from = new URL(first(input.headers.referer) ?? "");
    if (from.host !== (first(input.headers.host) ?? "").toLowerCase() || !ORIGIN_PAGE.test(from.pathname)) return fallback;
    from.searchParams.delete("ok");
    return `${from.pathname}${from.search}`;
  } catch {
    return fallback;
  }
}

/** The heading of a refusal page. */
const REFUSAL_TITLE: Readonly<Record<number, string>> = Object.freeze({
  400: "Bad request", 403: "Request refused", 405: "Method not allowed", 408: "The form was not sent", 413: "The form was not sent",
  415: "The form was not sent", 421: "Wrong address",
});
const FORM_EXPIRED = "The form expired. Reload the page and try again.";

/** The name of an error class when it is a plain identifier, for the log. Never the message. */
function errorClass(error: unknown): string {
  if (error === null || typeof error !== "object") return "unknown";
  let name: unknown;
  try { name = (Object.getPrototypeOf(error) as { constructor?: { name?: unknown } } | null)?.constructor?.name; } catch { return "unknown"; }
  return typeof name === "string" && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name) ? name : "unknown";
}

/**
 * The display names of a request within the wait of a name lookup. A failure or a time-out gives null. At the deadline
 * the signal aborts, so the upstream reads stop too (review round 1, M8). The timer is cleared.
 */
async function displayWithin(read: (signal: AbortSignal) => Promise<string | null>, waitMs = TARGET_WAIT_MS): Promise<string | null> {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const found = await Promise.race([read(deadline.signal), new Promise<null>((resolve) => { timer = setTimeout(() => { deadline.abort(); resolve(null); }, waitMs); })]);
    return typeof found === "string" && found && !deadline.signal.aborted ? found : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}

/** An agent ID as AgentStore accepts it. AGENT_PATTERN is the same expression, and it also takes "*" for a rule. */
const isAgentId = (id: string) => id !== "*" && AGENT_PATTERN.test(id);

/** The words of an agent ID, as agentName() in src/web/words.ts splits them: "you__" is "you". */
const agentWords = (id: string) => id.toLowerCase().split(/[-_]+/).filter(Boolean).join(" ");
/** The names of the owner in the audit log ("owner") and in the pages ("You"). */
const OWNER_NAMES: readonly string[] = ["owner", "you"];

/**
 * The AdminApi refused the command: this owner or this host cannot run it. The hosted adapter is outside this
 * repository, so its error class is known only by name.
 */
const isRefusal = (error: unknown): boolean => {
  if (error instanceof SettingRefusedError || errorClass(error) === "HostedAdminRefusedError") return true;
  // A bundler can rename a class. The name on the error object stays.
  try { return (error as { name?: unknown } | null)?.name === "HostedAdminRefusedError"; } catch { return false; }
};

export function createWebFetchHandler(app: AnyTenantContext, opts: WebFetchOptions): WebFetchHandler {
  const { tenant, ownerAuth, admin, assets, originPolicy } = opts;
  if (!tenant) throw new Error("createWebFetchHandler needs the tenant of the context.");
  if (!ownerAuth) throw new Error("createWebFetchHandler needs an OwnerAuth.");
  if (!admin) throw new Error("createWebFetchHandler needs an AdminApi.");
  if (!assets) throw new Error("createWebFetchHandler needs an AssetManifest.");
  if (!originPolicy) throw new Error("createWebFetchHandler needs an OriginPolicy.");
  const now = opts.now ?? Date.now;
  const httpsHosts = opts.httpsHosts ?? new Set<string>();
  const maxForm = opts.maxFormBytes ?? WEB_MAX_FORM;
  if (!Number.isSafeInteger(maxForm) || maxForm < 1) throw new Error("The form limit must be a positive integer.");
  const formDeadline = opts.formDeadlineMs;
  if (formDeadline !== undefined && (!Number.isSafeInteger(formDeadline) || formDeadline < 1)) throw new Error("The form deadline must be a positive integer.");
  /** The sign-in form, the sign-out and the redirect to the form exist only with the local owner token. */
  const local = opts.signIn ?? null;
  const hosted = opts.hosted?.enabled === true;
  /** The hosted service has the WhatsApp bridge. app.whatsappSetUp() tells if this tenant has a paired Mac. */
  const bridged = hosted && opts.hosted?.whatsappBridge === true;
  /** This Warden offers Superlist. The hosted service offers it only with its option, read only. */
  const superlist = !hosted || opts.hosted?.superlist === true;
  // Both forms carry the CSRF token, so a bad address stops the start, also when the hosted pages are off.
  const auditExport = hostedAction("auditExportAction", opts.hosted?.auditExportAction);
  const signOutAction = hostedAction("signOutAction", opts.hosted?.signOutAction);
  const googleDisconnectAction = hostedAction("googleDisconnectAction", opts.hosted?.googleDisconnectAction);
  /** Where the sign-out form posts: the local route, or the route that the hosted root owns. null: no control. */
  const signOut = local ? "/logout" : (hosted && signOutAction) || null;
  const googleDisconnect = hosted ? googleDisconnectAction : undefined;
  const cache = opts.cacheNames === true;
  // A hosted page never asks the owner's Mac for chat names. It shows the numbers.
  const chatNamesOnly = chatNameCache(hosted ? { listChats: async () => [] } : app.messageSource, now, undefined, cache);
  const names = (list: TargetLister) => targetCache(list, now, undefined, cache);
  // Notion page titles for rule sentences come from Notion with the owner's token. These web name caches write none to storage.
  const notionNames = names(() => app.notionStatus().state === "ok" ? app.notionTargets() : Promise.resolve([]));
  // Superlist list names come from Superlist with the owner's token, only when a rule names a list.
  // The check stays outside the cache: an empty answer from before the first list rule must not hide the name of that rule.
  const superlistLists = names(async () => (await app.superlistLists()).lists.map((l) => ({ ...l, detail: null })));
  const listsNamed = () => superlist && app.superlistStatus().state === "ok" && app.rules.list().some((r) => kindOf(r.resource) === "superlist-list");
  const superlistNames = Object.assign(async () => listsNamed() ? superlistLists() : [], {
    forRules: async () => listsNamed() ? superlistLists.forRules() : [],
    peek: superlistLists.peek,
  });
  // calendar names come from Google with the owner's token, for rule targets and sentences. These web name caches write none to storage.
  const calendars = names(async () => (await app.calendar.ownerCalendars()).calendars);
  // Drive folder names come from Google with the owner's token, for rule targets and sentences. These web name caches write none to storage.
  const driveFolders = names(async () => (await app.drive.ownerFolders()).folders);
  // a rule target reads the folders fresh, with the failed and cut-off accounts, so a name is never a guess from a partial list.
  const folderReport = () => app.drive.ownerFolders();
  // Beeper names come from Beeper on this Mac, for the owner only. The key has the targets and the chosen accounts, so a change of them never gets an older answer.
  let beeperCache = { key: "", names: names(async () => []) };
  const beeperNames = async () => {
    if (!hasBeeper) return beeperCache.names;
    const targets = [...new Set((await admin.rules.list()).map((r) => r.resource).filter(isBeeperResource))].sort();
    const { accounts, connectedAt } = await beeper().status();
    const key = JSON.stringify([targets, accounts, connectedAt]);
    if (key !== beeperCache.key) beeperCache = { key, names: names(() => targets.length ? beeperTargets(targets) : Promise.resolve([])) };
    return beeperCache.names;
  };
  const beeperTargets = async (targets: string[]): Promise<TargetOption[]> => (await beeper().names(targets)).map(({ resource, name, lastActivity }) =>
    ({ resource, name: lastActivity ? `${name}, last active ${fullText(Date.parse(lastActivity))}` : name, detail: null }));
  const mergeNames = (chats: ChatNames = new Map(), pages: TargetOption[] = [], found: TargetOption[] = [], folders: TargetOption[] = [], lists: TargetOption[] = [], beeperFound: TargetOption[] = []): ChatNames => {
    if (!pages.length && !found.length && !folders.length && !lists.length && !beeperFound.length) return chats;
    const merged = new Map(chats);
    for (const p of pages) merged.set(p.resource, { name: p.name, kind: "notion" });
    for (const c of found) merged.set(c.resource, { name: c.name, kind: "calendar" });
    for (const f of folders) merged.set(f.resource, { name: f.name, kind: "folder" });
    for (const l of lists) merged.set(l.resource, { name: l.name, kind: "superlist" });
    for (const b of beeperFound) merged.set(b.resource, { name: b.name, kind: "beeper" });
    return merged;
  };

  const chatNames = async () => mergeNames(...await Promise.all([chatNamesOnly(), notionNames(), calendars(), driveFolders(), superlistNames(), beeperNames().then((read) => read())]));
  // The Rules list and edit pages only inspect completed answers. The confirmation page has no client refresh.
  const cachedRuleNames = async () => mergeNames(chatNamesOnly.peek(), notionNames.peek(), calendars.peek(), driveFolders.peek(), superlistNames.peek(), (await beeperNames()).peek());

  function send(res: Reply, status: number, body: string | Uint8Array, type: string, headers: Record<string, string | string[]> = {}): void {
    const out = new Headers();
    for (const [name, value] of Object.entries({ ...SECURITY_HEADERS, "Content-Type": type, ...headers })) {
      for (const one of Array.isArray(value) ? value : [value]) out.append(name, one);
    }
    res.response = new Response(NULL_BODY.has(status) ? null : body as BodyInit, { status, headers: out });
  }
  const text = (res: Reply, status: number, body: string, headers: Record<string, string | string[]> = {}) =>
    send(res, status, body, "text/plain; charset=utf-8", headers);
  const page = (res: Reply, status: number, p: Page, headers: Record<string, string | string[]> = {}) =>
    send(res, status, layout(p, assets), "text/html; charset=utf-8", headers);
  const redirect = (res: Reply, location: string, headers: Record<string, string | string[]> = {}) =>
    text(res, 303, "", { Location: location, ...headers });
  const json = (res: Reply, status: number, value: unknown) => send(res, status, JSON.stringify(value), "application/json; charset=utf-8");

  /** A refusal before a route answers: a page for a browser, and the plain text for every other caller. */
  function refuse(input: WebInput, res: Reply, status: number, message: string, headers: Record<string, string | string[]> = {}): void {
    if (!wantsHtml(input)) return text(res, status, message, headers);
    try {
      const expired = message === FORM_EXPIRED;
      const heading = expired ? "The form expired" : REFUSAL_TITLE[status] ?? "Request refused";
      const isForm = input.method === "POST" && status !== 421;
      const links: NoticeLink[] = [];
      // On a wrong address, each link of this app goes to the same wrong address.
      if (isForm) links.push({ href: originPage(input), label: "Open the page again", primary: true });
      if (status !== 421) links.push({ ...DASHBOARD, primary: !isForm });
      const words = expired ? "Nothing changed. Open the page again and repeat the action."
        : status === 421 ? `${message} Open Warden at its usual address.`
          : isForm ? `${message} Nothing changed.` : message;
      page(res, status, { title: heading, ...(res.csrf ? { csrf: res.csrf } : {}), body: noticePage(heading, words, links) }, headers);
    } catch {
      // The page itself can fail. The plain text needs nothing, and it keeps the status and the headers.
      text(res, status, message, headers);
    }
  }

  /** The fixed 500. The page says nothing about the error. */
  function failure(input: WebInput, res: Reply): void {
    if (wantsHtml(input)) {
      try {
        const get = input.method !== "POST";
        const search = input.target?.search ?? (/\?.*$/s.exec(input.url)?.[0] ?? "");
        const again = ambiguousPath(rawPath(input)) ? "/" : `${rawPath(input)}${search}`;
        return page(res, 500, { title: "Something went wrong", ...(res.csrf ? { csrf: res.csrf } : {}), body: noticePage("Something went wrong",
          get ? "Warden could not show this page." : "Warden could not finish this action. Check the page before you try again.",
          [{ href: get ? again : originPage(input), label: "Retry", primary: true }, DASHBOARD]) });
      } catch { /* The page itself failed. The plain text below needs nothing. */ }
    }
    text(res, 500, "Internal error.");
  }

  function checkType(input: WebInput, contentType: string, name: "form" | "request"): void {
    const type = (first(input.headers["content-type"]) ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== contentType) throw new HttpError(415, name === "form" ? "Send a form." : "Send JSON.");
  }
  async function readText(input: WebInput, name: "form" | "request"): Promise<string> {
    try {
      const bytes = await readBodyLimited(input.body(), first(input.headers["content-length"]) ?? null, maxForm,
        { tooLarge: `The ${name} is too large.`, failed: "Invalid request.", timedOut: `The ${name} took too long.` },
        { ...(input.signal ? { signal: input.signal } : {}), ...(formDeadline !== undefined ? { deadlineMs: formDeadline } : {}),
          used: input.used?.() === true });
      return utf8(bytes);
    } catch (error) {
      if (error instanceof BodyError) throw new HttpError(error.status, error.message);
      throw error;
    }
  }
  async function readBody(input: WebInput, contentType: string, name: "form" | "request"): Promise<string> {
    checkType(input, contentType, name);
    return readText(input, name);
  }
  const readForm = async (input: WebInput) => new URLSearchParams(await readBody(input, "application/x-www-form-urlencoded", "form"));
  /** undefined: the text is no JSON. */
  const parseJson = (sent: string): unknown => { try { return JSON.parse(sent) as unknown; } catch { return undefined; } };
  const readJson = async (input: WebInput): Promise<unknown> => parseJson(await readBody(input, "application/json", "request"));
  /** An empty body gives {}. Only the bytes decide: a Fetch request can have a body and no length header. */
  const readOptionalJson = async (input: WebInput): Promise<unknown> => {
    const sent = await readText(input, "request");
    if (sent === "") return {};
    checkType(input, "application/json", "request");
    return parseJson(sent);
  };

  function checkCsrf(form: URLSearchParams, expected: string): void {
    const given = form.get("csrf") ?? "";
    if (!given || !sameSecret(given, expected)) throw new HttpError(403, FORM_EXPIRED);
  }

  const agentIds = async (): Promise<string[]> => (await admin.agents.list()).map((a) => a.id);
  /** The agents for the names on the pages. It can have removed agents, so it never decides that an agent exists. */
  const knownAgents = async (): Promise<readonly AgentIdentity[]> => admin.agents.known ? admin.agents.known() : admin.agents.list();

  /** The default that decides about a vault item without a rule, as SqlitePolicy reads it. */
  const vaultDefault = vaultDefaultOf(app);

  /**
   * RuleInput.opened for the forms of a page. Take it before the page reads anything else: the page must not show an older connection
   * than its number. A form that comes back (`retry`) keeps its first value, so a refused old form stays old.
   * The link of an approval request (`query`) has the number of that request, for the Add rule form only. A link without a known request gives "", which is before everything.
   */
  const openedOf = async (c: Pick<OwnerContext, "form">, { query, retry = false }: { query?: URLSearchParams; retry?: boolean } = {}): Promise<string | undefined> => {
    if (hosted) return undefined;
    if (retry) return c.form?.get("opened") ?? "";
    if (query?.get("open") === "add" && query.has("resource")) return app.pending.peek(query.get("request") ?? "")?.connections ?? "";
    return await admin.connections.mark?.() ?? "";
  };
  function ruleInput(form: URLSearchParams) {
    return { ...(hosted ? {} : { opened: form.get("opened") ?? "" }), agent: form.get("agent") ?? "", decision: form.get("decision") ?? "", operation: form.get("operation") ?? "*", note: form.get("note") ?? "" };
  }

  /** Hosted Warden has no Beeper, so its pages do not name it. */
  const hasBeeper = !hosted && app.beeper !== undefined;
  /** Read at each use: no command is taken before the owner is known. */
  const beeper = () => admin.beeper!;
  const shownConnector = (id: string) => isConnectorId(id, superlist) && (id !== "beeper" || hasBeeper) ? id : undefined;

  async function connections(): Promise<ConnectionsView> {
    // Hosted: Superlist shows only where the service offers it, with or without a state from the host.
    const { superlist: state = hosted ? { state: "not_connected" as const } : undefined, ...status } = await admin.connections.status();
    return { ...status, ...(superlist && state ? { superlist: state } : {}), whatsappAvailable: bridged || (opts.whatsappAvailable ?? true),
      ...(bridged ? { whatsappBridge: { paired: app.whatsappSetUp() } } : {}), agents: await admin.agents.list() };
  }

  // what each "pending" entry's request is now. Read only: the pages never apply expiry or write to the audit log.
  // the audit history decides for a request whose pending row is gone.
  const waitFor = (history: ReadonlyArray<{ seq: number; entry: AuditEntry }>) => waitLookup(app.pending, app.approvalTtlHours, now(), history);

  /**
   * One bounded read of the log, newest first: at most AUDIT_SCAN entries below the cursor `before`. The kind and agent
   * filters apply to that window, as before. `window` reads another part of the log. `next` is the cursor of the entries below this page, when the log has more.
   */
  async function auditRows(params: URLSearchParams, window?: { afterSeq: number; beforeSeq: number }) {
    const kind = (Object.hasOwn(AUDIT_KINDS, params.get("kind") ?? "") ? params.get("kind") : "all") as AuditKind;
    const agent = params.get("agent") ?? "";
    const limit = [50, 100, 200, 500].includes(Number(params.get("limit"))) ? Number(params.get("limit")) : 100;
    // grouped is the default. The limit counts entries, before the grouping, so no entry shows twice.
    const view: AuditView = params.get("view") === "flat" ? "flat" : "grouped";
    const cursor = (name: string) => /^[1-9][0-9]{0,15}$/.test(params.get(name) ?? "") ? Number(params.get(name)) : undefined;
    const before = cursor("before");
    const scan = await admin.audit.page({ ...(window ?? (before !== undefined ? { beforeSeq: before } : {})), limit: AUDIT_SCAN });
    const wait = waitFor(scan);
    const matches = scan.filter(({ entry }) => (!agent || entry.agent === agent) && matchesKind(entry, kind, wait));
    const rows = matches.slice(0, limit);
    // the agent filter lists only agents that have activity.
    const agents = [...new Set(scan.map(({ entry }) => entry.agent))].sort();
    // More matches in this window: continue below the last shown row. A full window: continue below the window.
    const last = matches.length > limit ? rows.at(-1)!.seq : scan.length === AUDIT_SCAN ? scan.at(-1)!.seq : undefined;
    const next = last !== undefined && last > 1 ? last : undefined;
    return { rows, matches, filter: { kind, agent, limit, view }, agents, scan, next };
  }

  function activityQuery(params: URLSearchParams) {
    const fields = ["q", "kind", "agent", "limit", "decision", "integration", "sort", "view", "before", "after"];
    const query = new URLSearchParams([...params].filter(([key]) => fields.includes(key)));
    return query.size ? `?${query}` : "";
  }

  /**
   * The Activity page. The page gets every match in one bounded scan, so it can filter by decision and integration before
   * the display limit. The newest first reads down from `before`. The oldest first reads up from `after`.
   * The result makes the page. So a caller can tell a failed read from a failed page.
   */
  async function activity(params: URLSearchParams): Promise<() => Page["body"]> {
    const integration = params.get("integration") ?? "";
    const extra = { query: activityQuery(params), search: (params.get("q") ?? "").slice(0, 160), decision: params.get("decision") ?? "", integration: isServiceId(integration) ? integration : "" as const, beeper: hasBeeper };
    if (params.get("sort") !== "oldest") {
      const list = await auditRows(params);
      const filter: AuditFilter = { ...list.filter, ...extra };
      const end = list.scan.length === AUDIT_SCAN ? list.scan.at(-1)!.seq : 0;
      const [chain, names, known] = [await admin.audit.chain(), await chatNames(), await knownAgents()];
      return () => auditPage(list.matches, filter, list.agents, chain, now(), names, waitFor(list.scan), end > 1 ? auditUrl(filter, filter.view, end) : undefined, list.scan, known, hosted, superlist);
    }
    const after = /^[1-9][0-9]{0,15}$/.test(params.get("after") ?? "") ? Number(params.get("after")) : 0;
    const window = new URLSearchParams(params);
    window.delete("before");
    const list = await auditRows(window, { afterSeq: after, beforeSeq: after + AUDIT_SCAN + 1 });
    const filter: AuditFilter = { ...list.filter, ...extra, sort: "oldest" };
    const end = after + AUDIT_SCAN;
    const more = (await admin.audit.head()).seq > end;
    const [chain, names, known] = [await admin.audit.chain(), await chatNames(), await knownAgents()];
    return () => auditPage([...list.matches].reverse(), filter, list.agents, chain, now(), names, waitFor(list.scan), more ? auditUrl(filter, filter.view, end) : undefined, list.scan, known, hosted, superlist);
  }

  /** The number in the menu. Read only. A failed read gives no number: it must not lose the page, which can hold a new token. */
  const pendingCount = async (): Promise<number> => {
    try {
      return (await admin.approvals.list({ readOnly: true })).length;
    } catch (error) {
      console.error(`[warden-web] error: ${errorClass(error)}`);
      return 0;
    }
  };

  const connectedForRules = async () => {
    try {
      // Hosts without a reader already have a local status(). Never probe the reader for the default table.
      const status = await (admin.connections.localStatus?.() ?? admin.connections.status());
      const connected = new Set(cloudConnectors(status, now(), hosted).filter((row) => row.state === "ok" || row.state === "error").map((row) => row.id));
      if ((!hosted || bridged) && app.whatsappSetUp()) connected.add("whatsapp");
      return connected;
    } catch (error) {
      console.error(`[warden-web] error: ${errorClass(error)}`);
      return null; // rulesPage then claims no state of an integration.
    }
  };

  /** The Rules page as an answer: the list, with a message. */
  const rulesList = async (c: OwnerContext, status: number, flash: Page["flash"], form: { values?: Parameters<typeof rulesPage>[4]; drive?: Parameters<typeof rulesPage>[6]; connector?: Parameters<typeof rulesPage>[7]; query?: URLSearchParams } = {}) => {
    // Only the form that comes back, or that the link of a request fills in, has an older number. The other forms are new.
    const page = await openedOf(c);
    const opened = { page,
      add: form.values ? await openedOf(c, { retry: true }) : form.query ? await openedOf(c, { query: form.query }) : page,
      drive: form.drive ? await openedOf(c, { retry: true }) : page };
    let known = await cachedRuleNames();
    // The form can hold an exact Beeper target that no rule has yet. It shows the name, so this one lookup comes before the page.
    const target = form.values?.target ?? (form.query?.get("open") === "add" ? form.query.get("resource") : null) ?? "";
    if (hasBeeper && isBeeperResource(target) && !known.has(target)) {
      known = mergeNames(known, [], [], [], [], await listWithin(() => beeperTargets([target])));
      await c.current();
    }
    return c.show(status, status === 404 ? "Not found" : "Rules", "rules",
      rulesPage(await admin.rules.list(), await agentIds(), c.csrf, now(), form.values, known, form.drive, form.connector, form.query, hosted, vaultDefault, await knownAgents(),
        await connectedForRules(), opts.whatsappAvailable, bridged, opened, superlist, hasBeeper), flash);
  };
  /** The 403 page for a command that the AdminApi refused (isRefusal). `what`: the command in one word. */
  const commandRefused = async (c: OwnerContext, nav: Page["nav"], back: NoticeLink, what: "change" | "check" = "change") => {
    await c.current();
    const title = what === "check" ? "Check refused" : "Change refused";
    return c.show(403, title, nav, noticePage(title, `This Warden does not allow this ${what} here. Nothing changed.`, [{ ...back, primary: true }, DASHBOARD]));
  };
  /** The host refused a change of a rule or of the Drive access. Nothing changed. */
  const ruleChangeRefused = (c: OwnerContext) => commandRefused(c, "rules", { href: "/rules", label: "Back to Rules" });
  const approvalRefused = (c: OwnerContext) => commandRefused(c, "approvals", { href: `/approvals${sortOf(c.form) === "oldest" ? "?sort=oldest" : ""}`, label: "Back to Approvals" });
  /** The confirmation modal of app.js adds this field. Without it, a destructive form changes nothing. */
  const isConfirmed = (c: OwnerContext) => c.form?.get("confirmed") === "1";
  /** The owner saw the question about full Drive access. A rule form can ask about something else, so `confirmed` alone does not say this. */
  const isDriveConfirmed = (c: OwnerContext) => c.form?.get("confirmed_drive") === "1";
  const DRIVE_CONFIRMED: [string, string] = ["confirmed_drive", "1"];
  /**
   * The confirmation page: a destructive form came without `confirmed`, such as from a browser without a script. The
   * caller asks the owner again before it reads the data of the question.
   */
  const askFirst = (c: Context, nav: Page["nav"], ask: Omit<Confirmation, "action" | "cancel"> & { cancel?: string }, status = 200, flash: Page["flash"] = null) =>
    c.show(status, "Confirm action", nav, confirmPage({ ...ask, action: c.path, cancel: ask.cancel ?? originPage(c.input) }, c.csrf), flash);
  /** The fields of the first form that the confirmed form must send again. */
  const keep = (c: OwnerContext, ...fields: string[]) => fields.flatMap((name): Array<[string, string]> => { const value = c.form?.get(name); return value ? [[name, value]] : []; });
  const ruleRefusal = (error: unknown): error is Error => error instanceof TargetError || error instanceof RuleInputError || error instanceof RuleConflictError;
  // A failed audit read must not block an approval or the one-time token.
  async function recentAudit(limit: number) {
    try { return await admin.audit.tail(limit); }
    catch (error) {
      console.error(`[warden-web] error: ${errorClass(error)}`);
      return null;
    }
  }
  const approvalsList = async (c: OwnerContext, status: number, flash: Page["flash"], title = status === 200 ? "Approvals" : "Not found", sort: ApprovalSort = "newest") => {
    const waiting = await admin.approvals.list();
    return c.show(status, title, "approvals", approvalsPage(waiting, now(), await admin.approvals.approved(), c.csrf, MAX_BULK, sort, await knownAgents(), hosted, await recentAudit(200)), flash, waiting.length);
  };

  /** The order of the Approvals page, from its query or from an answer form. */
  const sortOf = (values: URLSearchParams | null): ApprovalSort => values?.get("sort") === "oldest" ? "oldest" : "newest";
  const approvalsUrl = (ok: string, sort: ApprovalSort) => `/approvals?ok=${ok}${sort === "oldest" ? "&sort=oldest" : ""}`;
  /** Only the exact value "/" goes back to the Dashboard. Every other value goes to Approvals, so the form cannot name an address. */
  const answeredUrl = (ok: string, form: URLSearchParams | null) => form?.get("return_to") === "/" ? `/?ok=${ok}` : approvalsUrl(ok, sortOf(form));

  const agentsList = async (c: OwnerContext, status: number, flash: Page["flash"], extra: { created?: CreatedAgent; form?: AgentForm; settingsForm?: AgentSettingsForm; secret?: AgentSettingsView["secret"] } = {}) => {
    const listed = await admin.agents.list();
    const settings = new Map<string, AgentSettings>();
    if (admin.agents.settings) for (const { id } of listed) {
      const own = await admin.agents.settings(id);
      if (own) settings.set(id, own);
    }
    // Another process can replace an agent between the reads. The page then shows the agent of the settings, so its name and its revision fit.
    // A host with its own names (known) keeps them: the settings have only the stored name.
    const shown = <T extends AgentIdentity>(agent: T): T | AgentSettings["agent"] => admin.agents.known ? agent : settings.get(agent.id)?.agent ?? agent;
    const agents = listed.map(shown);
    const known = (await knownAgents()).map(shown);
    return c.show(status, "Agents", "agents", agentsPage(agents, await admin.rules.list(), c.csrf, now(), extra.created, extra.form, opts.mcpUrl, known, hosted, await recentAudit(AUDIT_SCAN),
      { settings, ...(extra.settingsForm ? { form: extra.settingsForm } : {}), ...(extra.secret ? { secret: extra.secret } : {}) }), flash);
  };
  /** A refusal of an agent command. The owner is checked again before the page reads its data. */
  const agentRefusal = async (c: OwnerContext, status: number, message: string, form?: AgentForm) => {
    await c.current();
    return agentsList(c, status, { kind: "error", text: message }, { ...(form ? { form } : {}) });
  };
  /** An agent command threw. The page gets a fixed text: the message of an unknown error can hold a detail of the store. */
  const agentFailure = (c: OwnerContext, error: unknown, form?: AgentForm) => {
    if (isRefusal(error)) return agentRefusal(c, 403, "This Warden does not allow this change here.", form);
    console.error(`[warden-web] error: ${errorClass(error)}`);
    return agentRefusal(c, 400, "The change was not possible. Reload the page and try again.", form);
  };
  /** The one page with a new token. */
  const showToken = async (c: OwnerContext, created: CreatedAgent, message: string) => {
    const flash = { kind: "ok" as const, text: message };
    try {
      return await agentsList(c, 200, flash, { created });
    } catch (error) {
      // The store keeps only the hash, so only this answer has the token. A failed read of a list must not lose it.
      console.error(`[warden-web] error: ${errorClass(error)}`);
      return c.show(200, "Agents", "agents", agentsPage(null, [], c.csrf, now(), created, undefined, opts.mcpUrl, [], hosted), flash);
    }
  };
  /** `live` is the result of a full check in this request. It replaces the kept status, which can be older and say the opposite. */
  const settingsView = async (c: OwnerContext, flash: Page["flash"] = null, live?: Pick<ChainStatus, "ok" | "brokenAt" | "verifiedThrough" | "complete" | "lastCheck">, status = 200) =>
    c.show(status, "Settings", "settings", settingsPage({ chain: live ?? await admin.audit.chain(), head: await admin.audit.head(), modes: await admin.trust.modes(), trust: await admin.trust.state(),
      user: hosted ? opts.hosted?.ownerEmail ?? c.session.user : c.session.user, signOut, hosted, devices: opts.devices !== undefined, now: now(),
      accepted: await admin.trust.recentAutoAccepts(20), auditExport,
      sessionTimeout: hosted ? opts.hosted?.sessionTimeout : local ? "30 days" : undefined,
      signedCheckpoint: hosted ? opts.hosted?.signedCheckpoint : undefined }, c.csrf), flash);

  const table = new RouteTable<PublicContext, OwnerContext>();
  const add = (name: string, method: RouteInfo["method"], path: string, access: RouteInfo["access"],
    handle: (c: Context, params: string[]) => RouteResult | Promise<RouteResult>) => table.add({ name, method, path, access, handle });

  /* ---------- Public routes: no owner session ---------- */

  add("static", "GET", "/static/*", "public", ({ res, url }, [file]) => {
    const asset = assets.get(file!);
    // An unknown file is not public: the request goes on to the owner check.
    if (!asset) return PASS;
    // Only a URL with the current content hash may be cached. Any other URL keeps no-store, so an upgrade never serves stale files.
    const cacheHeader: Record<string, string> = url.searchParams.get("v") === asset.version ? { "Cache-Control": "private, max-age=31536000, immutable" } : {};
    return send(res, 200, asset.bytes(), asset.type, cacheHeader);
  });
  // Browsers fetch /favicon.ico on their own. Unauthenticated, it used to redirect to /login and mint a new login cookie, so the shown form expired.
  add("favicon", "GET", "/favicon.ico", "public", ({ res }) => send(res, 204, "", "image/x-icon"));
  if (local) {
    // The approval link of a request keeps its request through the sign-in. Only a request ID goes along, never an address.
    const requestOf = (values: URLSearchParams): string | null => {
      const id = values.get("request") ?? "";
      return REQUEST_ID.test(id) ? id : null;
    };
    const landing = (request: string | null) => (request ? `/approvals/${request}` : "/");
    add("login.form", "GET", "/login", "public", async ({ res, facts, url }) => {
      const request = requestOf(url.searchParams);
      if (await local.authenticate(facts)) return redirect(res, landing(request));
      const form = local.loginForm(facts);
      return page(res, 200, loginPage(form.csrf, null, request), { "Set-Cookie": form.setCookie });
    });
    add("login.submit", "POST", "/login", "public", async ({ input, res, facts }) => {
      const client = input.client;
      const wait = local.blocked(client);
      /** The sign-in card with a message, for a browser. */
      const card = (status: number, message: string, request: string | null = null, headers: Record<string, string> = {}, fresh = false) => {
        const made = local.loginForm(facts, fresh);
        return page(res, status, loginPage(made.csrf, message, request), { ...headers, "Set-Cookie": made.setCookie });
      };
      if (wait) {
        const headers = { "Retry-After": String(wait) };
        const minutes = Math.ceil(wait / 60);
        if (!wantsHtml(input)) return text(res, 429, "Too many failed logins. Try again later.", headers);
        // The next try still opens the request of the approval link. A form that cannot be read names no request.
        const request = await readForm(input).then(requestOf, () => null);
        return card(429, `Too many failed logins. Wait ${minutes} ${minutes === 1 ? "minute" : "minutes"}, then sign in again.`, request, headers);
      }
      let form: URLSearchParams;
      try {
        form = await readForm(input);
      } catch (error) {
        if (!(error instanceof HttpError) || !wantsHtml(input)) throw error;
        return card(error.status, `${error.message} Enter the access token again.`);
      }
      const request = requestOf(form);
      if (!local.loginCsrfOk(facts, form.get("csrf") ?? "")) {
        if (!wantsHtml(input)) throw new HttpError(403, FORM_EXPIRED);
        return card(403, "The form expired. Enter the access token again.", request, {}, true);
      }
      const signedIn = local.signIn(facts, client, form.get("token") ?? "");
      if (!signedIn) {
        const fresh = local.loginForm(facts, true);
        return page(res, 401, loginPage(fresh.csrf, "The access token is not correct.", request), { "Set-Cookie": fresh.setCookie });
      }
      // the owner lands on the Salvor overview, or on the request of the approval link.
      return redirect(res, landing(request), { "Set-Cookie": signedIn.setCookie });
    });
  }
  // the Services page is now the Connections page. Old links and bookmarks still work. 302, so a browser does not keep it forever.
  add("services.redirect", "GET", "/services", "public", ({ res }) => text(res, 302, "", { Location: "/connections" }));

  /* ---------- Owner routes: an owner session, and the CSRF token for each POST ---------- */

  if (local) {
    add("logout", "POST", "/logout", "owner", ({ res, facts }) => redirect(res, "/login", { "Set-Cookie": local.signOut(facts) }));
  }
  // The Dashboard skips due approvals without recording expiry.
  add("overview", "GET", "/", "owner", async (c) => {
    const audit = await admin.audit.tail(AUDIT_SCAN);
    const view = await connections();
    const approvals = await admin.approvals.list({ readOnly: true });
    return c.show(200, "Dashboard", "overview", overviewPage({
      connectors: connectors(view, now(), hosted).filter(x => view.whatsappAvailable || x.id !== "whatsapp")
        .map(({ id, state, hasAccountProblem = false }) => ({ id, state, hasAccountProblem })),
      attention: attentionItems(view, now(), hosted),
      approvals, csrf: c.csrf, hosted, whatsappBridge: bridged,
      audit, active: view.agents, chain: await admin.audit.chain(), agents: view.agents.length, known: await knownAgents(),
      purposeCheck: hosted ? null : opts.purposeCheck?.() ?? null,
    }, now(), assets), approvalFlash(c.url.searchParams), approvals.length);
  });
  add("approvals.pending", "GET", "/approvals/pending", "owner", async (c) => {
    const approvals = await admin.approvals.list({ readOnly: true });
    const known = approvals.length ? await knownAgents() : [];
    const nameOf = agentNames([...known, ...approvals.map(request => request.agent)]);
    const cards = dashboardPending({ approvals, csrf: c.csrf, hosted }, now(), nameOf);
    const fragment = html`<main data-pending>${pendingBadge(approvals.length)}${cards}</main>`;
    return send(c.res, 200, fragment.html, "text/html; charset=utf-8");
  });
  const toolChangeFlash = (values: URLSearchParams): Page["flash"] => values.get("ok") === "tool-changes"
    ? { kind: "ok", brief: true, text: hosted ? "Saved." : "Saved. Strict works at once. Auto-accept works after warden service restart." } : null;
  const connectionsView = async (c: OwnerContext, status: number, flash: Page["flash"], retry?: Parameters<typeof driveAccess>[4], beeperForm?: ConnectionsView["beeperForm"]) => {
    const opened = await openedOf(c, { retry: status === 400 && !!retry });
    const view = { ...await connections(), ...(beeperForm ? { beeperForm } : {}) };
    const granted = view.drive.some(d => d.read);
    const drive = granted || (retry && status === 400) ? driveAccess(await admin.rules.list(), view.agents.map((a) => a.id), c.csrf, await chatNames(), retry, undefined, await knownAgents(), hosted, "connections", opened) : undefined;
    return c.show(status, "Integrations", "connections", connectionsPage(view, now(), c.csrf, assets, drive, hosted, googleDisconnect, !!retry), flash);
  };
  add("connections", "GET", "/connections", "owner", (c) => {
    const ok = c.url.searchParams.get("ok");
    if (ok === "drive-folder" || ok === "drive-full" || ok === "updated" || ok === "deleted") {
      return connectionsView(c, 200, { kind: "ok", brief: true, text: FLASH[ok]! }, { agent: "*", folder: "" });
    }
    if (hasBeeper && c.url.searchParams.get("beeper") === "accounts") return beeperAccounts(c);
    if (hasBeeper && Object.hasOwn(BEEPER_FLASH, ok ?? "")) return connectionsView(c, 200, { kind: "ok", brief: true, text: BEEPER_FLASH[ok!]! });
    return connectionsView(c, 200, toolChangeFlash(c.url.searchParams));
  });
  // Only self-hosted Warden has these commands. A hosted Warden has no such route.
  /** The Integrations page with the live list of the Beeper accounts in its dialog. */
  const beeperAccounts = async (c: OwnerContext, status = 200, flash: Page["flash"] = null) => {
    try {
      const accounts = await beeper().accounts();
      // The answer of Beeper can take seconds. The owner must still be the same owner.
      await c.current();
      return await connectionsView(c, status, flash, undefined, { accounts });
    } catch (error) {
      if (!(error instanceof BeeperSetupError)) throw error;
      return connectionsView(c, 502, { kind: "error", text: error.message });
    }
  };
  if (hasBeeper) {
    add("beeper.connect", "POST", "/beeper/connect", "owner", async (c) => {
      const url = c.form!.get("url") ?? "";
      try {
        await c.current();
        // One connection at a time: a new token must not keep the accounts and the rules of the old one.
        const { state, problem } = await beeper().status();
        if (problem) return await connectionsView(c, 409, { kind: "error", text: `${problem.detail}. ${problem.fix}` });
        if (state !== "not_connected") return await connectionsView(c, 409, { kind: "error", text: "Beeper is connected already. Disconnect it first." });
        await beeper().connect({ url: url.includes("://") ? url : `http://${url}`, token: c.form!.get("token") ?? "" });
      } catch (error) {
        if (!(error instanceof BeeperSetupError)) throw error;
        await c.current();
        // The page never shows the token again.
        return connectionsView(c, 400, { kind: "error", text: error.message }, undefined, { retry: { url: url.slice(0, 200) } });
      }
      return redirect(c.res, "/connections?beeper=accounts");
    });
    add("beeper.accounts", "POST", "/beeper/accounts", "owner", async (c) => {
      try {
        await c.current();
        // The form names the connection that gave its list. A form without it, or from an earlier connection, changes nothing.
        await beeper().select(c.form!.getAll("account"), c.form!.get("connection") ?? "");
      } catch (error) {
        if (!(error instanceof BeeperSetupError)) throw error;
        await c.current();
        return connectionsView(c, 400, { kind: "error", text: error.message });
      }
      return redirect(c.res, "/connections?ok=beeper-accounts");
    });
    add("beeper.disconnect", "POST", "/beeper/disconnect", "owner", async (c) => {
      if (!isConfirmed(c)) return askFirst(c, "connections", { question: `Disconnect Beeper? ${BEEPER_DISCONNECT_WARNING}`, label: "Disconnect", fields: [] });
      await c.current();
      try { await beeper().disconnect(); } catch (error) {
        if (!(error instanceof BeeperSetupError)) throw error;
        return connectionsView(c, 409, { kind: "error", text: error.message });
      }
      return redirect(c.res, "/connections?ok=beeper-disconnected");
    });
  }
  add("tool-changes", "POST", "/tool-changes", "owner", async (c) => {
    const { res, form } = c;
    // the owner's session and the CSRF token are checked before this handler. The value is validated before config.yaml changes.
    const target = form!.get("target") ?? "";
    const mode = form!.get("mode") ?? "";
    // Only the exact value "/settings" goes back to Settings, so the form cannot name an address.
    const settings = form!.get("return_to") === "/settings";
    /** A page for a browser. Every other caller gets the plain text. */
    const refused = async (status: number, message: string, plainStatus = status) => {
      if (!wantsHtml(c.input)) return text(res, plainStatus, message);
      await c.current();
      const flash = { kind: "error" as const, text: message };
      return settings ? settingsView(c, flash, undefined, status) : connectionsView(c, status, flash);
    };
    if (!isToolChangeTarget(target) || !isToolChangeMode(mode)) return refused(400, "Choose a connector and a setting.");
    try {
      await c.current();
      await admin.trust.setMode(target, mode, "web");
    } catch (error) {
      if (!isRefusal(error)) throw error;
      // A caller that is no browser keeps the 400 of a refused setting, as before.
      return error instanceof SettingRefusedError ? refused(403, "The setting could not be saved. Check config.yaml on the server.", 400)
        : refused(403, "This Warden does not allow this change here. Nothing changed.");
    }
    return redirect(res, settings ? "/settings?ok=tool-changes#tool-changes" : "/connections?ok=tool-changes");
  });
  add("audit", "GET", "/audit", "owner", async (c) => {
    let render: () => Page["body"];
    try {
      render = await activity(c.url.searchParams);
    } catch (error) {
      // The read of the log failed. Only the class goes to the log of the server, as for the fixed 500.
      console.error(`[warden-web] error: ${errorClass(error)}`);
      const message = "Warden cannot read the activity now.";
      if (!wantsHtml(c.input)) return text(c.res, 503, message);
      const query = c.url.searchParams.toString();
      return c.show(503, "Activity", "audit", noticePage("Activity", message, [{ href: `/audit${query ? `?${query}` : ""}`, label: "Retry", primary: true }, DASHBOARD]));
    }
    return c.show(200, "Activity", "audit", render());
  });
  add("audit.entry", "GET", "/audit/:id", "owner", async (c, [id]) => {
    const seq = Number(id);
    const found = await admin.audit.get(seq);
    if (!found) {
      await c.current();
      return c.show(404, "Not found", "audit", (await activity(new URLSearchParams()))(), { kind: "error", text: "This entry does not exist." });
    }
    // The later entries of the same request decide its state. A new entry reads the newest window, as before.
    // An old entry reads the window that starts at the entry.
    const head = (await admin.audit.head()).seq;
    const history = seq > head - AUDIT_SCAN ? await admin.audit.tail(AUDIT_SCAN)
      : await admin.audit.page({ afterSeq: seq - 1, beforeSeq: seq + AUDIT_SCAN, limit: AUDIT_SCAN });
    // A removed agent can have the same name as the agent of this entry. The log near the entry still has its ID.
    const near = [...history, ...await admin.audit.page({ beforeSeq: seq, limit: AUDIT_SCAN })];
    const known = [...await knownAgents(), ...new Set(near.flatMap((row) => entryAgents(row.entry)))];
    return c.show(200, "Activity", "audit", auditEntryPage(seq, found.entry, now(), await chatNames(), waitFor(history), known, activityQuery(c.url.searchParams), hosted));
  });
  // the requests that wait for the owner. The answer goes through the lifecycle: the first answer wins.
  // A GET makes no decision. The read applies an expiry that is due and writes its audit entry, as the local command does.
  add("approvals", "GET", "/approvals", "owner", (c) => {
    return approvalsList(c, 200, approvalFlash(c.url.searchParams), "Approvals", sortOf(c.url.searchParams));
  });
  add("approvals.show", "GET", "/approvals/:request", "owner", async (c, [id]) => {
    try {
      const request = await admin.approvals.show(id!);
      // Hosted: the stored request holds IDs only (review B1). The names come from the upstream now, for this page only.
      // A failed or slow read shows the IDs only. Self-hosted: no read, the page as before.
      const details = app.profile.hosted ? await displayWithin((signal) => app.owner.display(id!, signal)) : null;
      return c.show(200, "Approval request", "approvals", approvalPage(request, c.csrf, now(), details, sortOf(c.url.searchParams), await knownAgents(), hosted));
    } catch (error) {
      if (!(error instanceof OwnerDecisionError)) throw error;
      await c.current();
      return approvalsList(c, 404, { kind: "error", text: "This request does not exist." }, undefined, sortOf(c.url.searchParams));
    }
  });
  /** An answer form with a bad value. Nothing changed. A browser gets the queue again, and every other caller the plain text. */
  const badAnswer = async (c: Context, message: string) => {
    if (!wantsHtml(c.input)) return text(c.res, 400, message);
    await c.current();
    return approvalsList(c, 400, { kind: "error", text: message }, "Approvals", sortOf(c.form));
  };
  // One answer for many requests. Each request is its own command, with the same rules as the answer to one request.
  add("approvals.bulk", "POST", "/approvals/bulk", "owner", async (c) => {
    const decision = c.form!.get("decision") ?? "";
    // "allow_always" is no owner answer: the lifecycle refuses it, and the route for one request does too.
    if (decision !== "allow_once" && decision !== "deny") return badAnswer(c, "Choose an answer.");
    const ids = c.form!.getAll("request");
    if (!ids.length || ids.length > MAX_BULK || !ids.every((id) => REQUEST_ID.test(id))) return badAnswer(c, `Choose 1 to ${MAX_BULK} requests.`);
    let changed = 0;
    let refused = 0;
    let reviewRequired = false;
    let blocked = false;
    let notAllowed = false;
    const nameOf = decision === "allow_once" ? agentNames(await knownAgents()) : agentName;
    for (const id of new Set(ids)) {
      await c.current();
      try {
        if (decision === "allow_once") {
          const request = await admin.approvals.show(id);
          if (queuePreview(request, nameOf).review && request.items.some((item) => item.state === "pending")) {
            reviewRequired = true;
            refused++;
            continue;
          }
          await c.current();
        }
        const result = await admin.approvals.decide(id, decision, { by: { surface: "web", user: c.session.user } });
        if (result.changed) changed++;
        if (decision === "allow_once" && result.denied) blocked = true;
      } catch (error) {
        // The AdminApi refused the command. An earlier request of this form can have its answer already, so the result counts both.
        if (isRefusal(error)) { notAllowed = true; refused++; continue; }
        if (!(error instanceof OwnerDecisionError)) throw error;
        // Nothing changed. "answered" and "not_found": no answer is possible now. "refused": the request can still wait
        // for an answer, for example when no connector can read it and the owner can only deny it.
        if (error.reason === "refused") refused++;
      }
    }
    if (changed) return redirect(c.res, approvalsUrl(refused ? "bulk-partial" : blocked ? "bulk-denied" : "bulk-decided", sortOf(c.form)));
    if (notAllowed) return approvalRefused(c);
    await c.current();
    const message = reviewRequired ? "Open Details for each request before you allow it."
      : refused ? "Warden refused this answer. Open each request that still waits."
      : "The selected requests are already answered or expired, or they do not exist.";
    return approvalsList(c, 409, { kind: "error", text: `No request changed. ${message}` }, "Approvals", sortOf(c.form));
  });
  add("approvals.decide", "POST", "/approvals/:request", "owner", async (c, [id]) => {
    const decision = c.form!.get("decision") ?? "";
    if (decision !== "allow_once" && decision !== "deny") return badAnswer(c, "Choose an answer.");
    const resource = c.form!.get("resource") || undefined;
    try {
      await c.current();
      const result = await admin.approvals.decide(id!, decision, { ...(resource ? { resource } : {}), by: { surface: "web", user: c.session.user } });
      // `changed` counts the items that took the answer, and `denied` counts the denied ones of these.
      const outcome = decision === "deny" ? "denied" : !result.denied ? "approved" : result.denied < result.changed ? "mixed" : "deny-rule";
      return redirect(c.res, answeredUrl(outcome, c.form));
    } catch (error) {
      if (isRefusal(error)) return approvalRefused(c);
      // A refusal changed nothing. The second answer for a request gets this refusal.
      if (!(error instanceof OwnerDecisionError)) throw error;
      await c.current();
      if (error.reason === "not_found") return approvalsList(c, 404, { kind: "error", text: "This request does not exist." }, undefined, sortOf(c.form));
      return approvalsList(c, 409, { kind: "error", text: error.message }, undefined, sortOf(c.form));
    }
  });
  /** The confirmation page of a withdrawal. `changed`: the approved items are not the ones that the owner confirmed, so the page asks about the items of now. */
  const askWithdrawal = async (c: Context, id: string, resource: string | undefined, changed = false) => {
    const request = await admin.approvals.show(id);
    // The same check as the withdrawal itself, so the page never asks about a withdrawal that cannot work.
    const version = withdrawalVersion(withdrawableItems(request.items, resource));
    return askFirst(c, "approvals", { question: withdrawQuestion(request, agentNames([...await knownAgents(), request.agent]), resource), label: "Withdraw approval", fields: [...keep(c, "sort", "resource"), ["version", version]] },
      changed ? 409 : 200, changed ? { kind: "error", text: "The approved items changed after you opened the confirmation. Nothing was withdrawn. Check the question again." } : null);
  };
  // The owner withdraws an approval before the delivery. The same checks as an answer: the owner session, the origin and the CSRF token.
  // The withdrawal and the delivery race on one guarded change. A withdrawal that came too late gets 409 and changes nothing.
  add("approvals.withdraw", "POST", "/approvals/:request/withdraw", "owner", async (c, [id]) => {
    const resource = c.form!.get("resource") || undefined;
    try {
      await c.current();
      // Without a version, nothing says which items the owner confirmed.
      const version = c.form!.get("version");
      if (!isConfirmed(c) || !version) return await askWithdrawal(c, id!, resource);
      try {
        await admin.approvals.withdraw(id!, { ...(resource ? { resource } : {}), by: { surface: "web", user: c.session.user }, version });
      } catch (error) {
        if (!(error instanceof OwnerDecisionError) || error.reason !== "changed") throw error;
        await c.current();
        return await askWithdrawal(c, id!, resource, true);
      }
      return redirect(c.res, approvalsUrl("withdrawn", sortOf(c.form)));
    } catch (error) {
      if (isRefusal(error)) return approvalRefused(c);
      if (!(error instanceof OwnerDecisionError)) throw error;
      await c.current();
      if (error.reason === "not_found") return approvalsList(c, 404, { kind: "error", text: "This request does not exist." }, undefined, sortOf(c.form));
      return approvalsList(c, 409, { kind: "error", text: error.message }, undefined, sortOf(c.form));
    }
  });
  add("agents", "GET", "/agents", "owner", (c) => {
    const ok = c.url.searchParams.get("ok") ?? "";
    return agentsList(c, 200, Object.hasOwn(AGENT_FLASH, ok) ? ok === "settings-saved-no-host" ? { kind: "warn", text: AGENT_FLASH[ok]! } : { kind: "ok", text: AGENT_FLASH[ok]!, brief: true } : null);
  });
  add("agents.create", "POST", "/agents", "owner", async (c) => {
    const id = c.form!.get("id") ?? "";
    const harness = harnessOf(c.form!.get("harness") ?? "");
    const name = (c.form!.get("name") ?? "").normalize("NFC").trim();
    const form: AgentForm = { id, name, harness };
    // An agent with a name of the owner looks like the owner in the audit log and in the pages.
    const words = agentWords(id);
    if (OWNER_NAMES.includes(words)) return agentRefusal(c, 400, `The agent ID ${words} is reserved. Choose another ID.`, form);
    if (!isAgentId(id)) return agentRefusal(c, 400, "Use a-z, 0-9, - and _ for the agent ID.", form);
    if (name && !isAgentLabel(name)) return agentRefusal(c, 400, "Choose another name. Use 1 to 64 letters, numbers, spaces and . _ ' ( ) & + - only.", form);
    if ((await agentIds()).includes(id)) return agentRefusal(c, 400, "An agent with this ID exists.", form);
    // The pages make the same name from the ID. Without a label, the name still follows the ID after a rename.
    const label = name && name !== agentName(id) ? { label: name } : {};
    await c.current();
    let token: string;
    try {
      ({ token } = await admin.agents.add(id, { ...label, ...(c.form!.has("harness") ? { client: harness } : {}) }));
    } catch (error) {
      return agentFailure(c, error, form);
    }
    // The token goes only into this no-store page. Never a redirect: a URL stays in the history and in logs.
    return showToken(c, { id, ...label, token, harness }, "The agent is added.");
  });
  /** The name of an agent in a question, as the Agents page shows it. */
  const nameInQuestion = async (agent: AgentIdentity) => agentNames([...await knownAgents(), agent])(agent.id);
  // The old token stops at once. The new token goes only into this no-store page, as for a new agent.
  add("agents.rotate", "POST", "/agents/rotate", "owner", async (c) => {
    const id = c.form!.get("agent") ?? "";
    if (!isAgentId(id)) return agentRefusal(c, 400, "Choose an agent.");
    if (!(await agentIds()).includes(id)) return agentRefusal(c, 404, "This agent does not exist.");
    const chosen = c.form!.get("harness");
    const agent: AgentIdentity = await admin.agents.get(id) ?? { id };
    if (!isConfirmed(c)) {
      await c.current();
      return askFirst(c, "agents", { question: rotateQuestion(await nameInQuestion(agent)), label: "New token", fields: keep(c, "agent", "harness"), danger: false });
    }
    // The last await before the change: a session that ended during the reads above makes no new token.
    await c.current();
    let token: string;
    try {
      token = await admin.agents.rotate(id);
    } catch (error) {
      return agentFailure(c, error);
    }
    return showToken(c, { id, ...(agent.label ? { label: agent.label } : {}), token, harness: chosen ? harnessOf(chosen) : harnessOfAgent(agent) }, "The agent has a new token. The old token does not work now.");
  });
  add("agents.remove", "POST", "/agents/remove", "owner", async (c) => {
    const id = c.form!.get("agent") ?? "";
    if (!isAgentId(id)) return agentRefusal(c, 400, "Choose an agent.");
    await c.current();
    if (!isConfirmed(c)) {
      const agent = await admin.agents.get(id);
      if (!agent) return agentRefusal(c, 404, "This agent does not exist.");
      return askFirst(c, "agents", { question: revokeQuestion(await nameInQuestion(agent)), label: "Revoke", fields: keep(c, "agent") });
    }
    let removed: boolean;
    try {
      removed = await admin.agents.remove(id);
    } catch (error) {
      return agentFailure(c, error);
    }
    return removed ? redirect(c.res, "/agents?ok=agent-removed") : agentRefusal(c, 404, "This agent does not exist.");
  });
  // Only self-hosted Warden has these settings. A hosted root has no such route, and another host can leave the commands out.
  if (!hosted) {
    add("agents.settings", "POST", "/agents/settings", "owner", async (c) => {
      if (!admin.agents.saveSettings) return agentRefusal(c, 404, "This Warden does not have these settings.");
      const id = c.form!.get("agent") ?? "";
      if (!isAgentId(id)) return agentRefusal(c, 400, "Choose an agent.");
      if (!(await agentIds()).includes(id)) return agentRefusal(c, 404, "This agent does not exist.");
      const hold = (c.form!.get("approval_hold") ?? "").trim();
      const url = c.form!.get("webhook_url") ?? "";
      const allowPrivate = c.form!.get("webhook_allow_private") === "1";
      // The settings that the owner saw. A form without it is stale too.
      const revision = c.form!.get("revision") ?? "";
      const wrong = async (field: AgentSettingsError["field"], message: string) => {
        await c.current();
        return agentsList(c, 400, null, { settingsForm: { agent: id, revision, hold, url, allowPrivate, error: { field, message } } });
      };
      if (hold && !/^\d{1,4}$/.test(hold)) return wrong("approval_hold", "Use a whole number for the wait.");
      let lost: { error: unknown } | undefined;
      let saved: AgentSettingsSaved;
      try {
        saved = await admin.agents.saveSettings(id, { revision, hold: hold ? Number(hold) : null, webhookUrl: url, webhookSecret: c.form!.get("webhook_secret") ?? "", allowPrivate },
          // The lookup of the webhook host takes time. A session that ended during it changes nothing.
          async () => { try { await c.current(); } catch (error) { lost = { error }; throw error; } });
      } catch (error) {
        if (lost) throw lost.error;
        // The page then shows the settings of now, not the typed values.
        if (error instanceof AgentSettingsChangedError) return agentRefusal(c, 409, error.message);
        if (error instanceof AgentSettingsError) return wrong(error.field, error.message);
        return agentFailure(c, error);
      }
      if (saved.generatedSecret === undefined) return redirect(c.res, `/agents?ok=${saved.warning ? "settings-saved-no-host" : "settings-saved"}`);
      // The secret goes only into this no-store page, as a new token does.
      const secret = { agent: id, value: saved.generatedSecret };
      const flash = { kind: saved.warning ? "warn" as const : "ok" as const, text: AGENT_FLASH[saved.warning ? "settings-saved-no-host" : "settings-saved"]! };
      try {
        return await agentsList(c, 200, flash, { secret });
      } catch (error) {
        console.error(`[warden-web] error: ${errorClass(error)}`);
        return c.show(200, "Agents", "agents", agentsPage(null, [], c.csrf, now(), undefined, undefined, opts.mcpUrl, [], hosted, [], { secret }), flash);
      }
    });
    add("agents.webhook.remove", "POST", "/agents/webhook/remove", "owner", async (c) => {
      if (!admin.agents.removeWebhook) return agentRefusal(c, 404, "This Warden does not have these settings.");
      const id = c.form!.get("agent") ?? "";
      if (!isAgentId(id)) return agentRefusal(c, 400, "Choose an agent.");
      const agent = await admin.agents.get(id);
      if (!agent) return agentRefusal(c, 404, "This agent does not exist.");
      const name = isConfirmed(c) ? "" : await nameInQuestion(agent);
      await c.current();
      if (!isConfirmed(c)) return askFirst(c, "agents", { question: removeWebhookQuestion(name), label: "Remove webhook", fields: keep(c, "agent", "revision") });
      let removed: boolean;
      try {
        removed = await admin.agents.removeWebhook(id, c.form!.get("revision") ?? "");
      } catch (error) {
        if (error instanceof AgentSettingsChangedError) return agentRefusal(c, 409, error.message);
        return agentFailure(c, error);
      }
      return removed ? redirect(c.res, "/agents?ok=webhook-removed") : agentRefusal(c, 404, "This agent has no webhook.");
    });
  }
  const devices = opts.devices;
  if (devices) {
    const devicesView = (c: OwnerContext, status = 200, flash: Page["flash"] = null) =>
      c.show(status, "Devices", "settings", devicesPage(devices.store.devices(), devices.store.waiting(), c.csrf, now()), flash);
    const tooLate = async (c: OwnerContext, message: string) => {
      await c.current();
      return devicesView(c, 409, { kind: "error", text: message });
    };
    add("devices", "GET", "/devices", "owner", (c) => {
      const ok = c.url.searchParams.get("ok") ?? "";
      return devicesView(c, 200, Object.hasOwn(DEVICE_FLASH, ok) ? { kind: "ok", text: DEVICE_FLASH[ok]!, brief: true } : null);
    });
    // The pairing code goes only into this no-store page. Never a redirect: a URL stays in the history and in logs.
    add("devices.pair.start", "POST", "/devices/pair/start", "owner", async (c) => {
      const origin = devices.origin ?? `${c.input.secure ? "https" : "http"}://${first(c.input.headers.host)}`;
      await c.current();
      // The iPhone app refuses HTTP, so a code with such an address is of no use. No session starts.
      if (new URL(origin).protocol !== "https:") {
        return devicesView(c, 409, { kind: "error", text: "An iPhone needs an HTTPS address. Set web.public_origins in config.yaml to the https:// Tailscale address of Warden. Restart Warden, then pair again." });
      }
      const started = devices.store.start();
      const uri = `warden://pair?v=1&url=${encodeURIComponent(origin)}&code=${started.code}&fp=${started.instance_fingerprint}&id=${started.instance_id}`;
      const loopback = ["127.0.0.1", "localhost"].includes(new URL(origin).hostname);
      return c.show(200, "Pair iPhone", "settings", pairPage(started, uri, c.csrf, now(), loopback));
    });
    add("devices.pair.show", "GET", "/devices/pair/:session", "owner", (c, [id]) =>
      send(c.res, 200, pairingState(devices.store.session(id!), c.csrf, now()).html, "text/html; charset=utf-8"));
    add("devices.pair.confirm", "POST", "/devices/pair/:session/confirm", "owner", async (c, [id]) => {
      await c.current();
      return devices.store.confirm(id!) ? redirect(c.res, "/devices?ok=paired") : tooLate(c, "No iPhone waits for this confirmation. Pair it again.");
    });
    add("devices.pair.reject", "POST", "/devices/pair/:session/reject", "owner", async (c, [id]) => {
      await c.current();
      return devices.store.reject(id!) ? redirect(c.res, "/devices?ok=pairing-ended") : tooLate(c, "This pairing ended already.");
    });
    add("devices.revoke", "POST", "/devices/:device/revoke", "owner", async (c, [id]) => {
      await c.current();
      const device = devices.store.devices().find((d) => d.device_id === id);
      if (!device) return tooLate(c, "This iPhone is not paired.");
      if (!isConfirmed(c)) return askFirst(c, "settings", { question: revokeDeviceQuestion(device.device_name), label: "Revoke", fields: [], cancel: "/devices" });
      return devices.store.revoke(id!) ? redirect(c.res, "/devices?ok=revoked") : tooLate(c, "This iPhone is not paired.");
    });
    for (const { name, method, path, bodyOptional, handle } of devices.api) {
      add(name, method, path, "device", async ({ input, res }, params) => {
        try {
          const { status, body } = await handle({ authorization: first(input.headers.authorization), params,
            body: async () => bodyOptional ? readOptionalJson(input) : readJson(input) });
          return json(res, status, body);
        } catch (error) {
          const word = error instanceof HttpError ? DEVICE_BODY_REFUSAL[error.status] : undefined;
          if (word === undefined) throw error;
          return json(res, (error as HttpError).status, { error: word });
        }
      });
    }
  }
  add("settings", "GET", "/settings", "owner", (c) => settingsView(c, toolChangeFlash(c.url.searchParams)));
  // The full check changes nothing. It is a POST because it can take long on a long log.
  add("settings.verify-audit", "POST", "/settings/verify-audit", "owner", async (c) => {
    let verified: Awaited<ReturnType<typeof admin.audit.verify>>;
    try {
      verified = await admin.audit.verify();
    } catch (error) {
      if (isRefusal(error)) return commandRefused(c, "settings", { href: "/settings", label: "Back to Settings" }, "check");
      throw error;
    }
    const { ok, brokenAt, lastVerifiedSeq } = verified;
    // The check can take long. The owner must still be the same owner before the page reads its data.
    await c.current();
    const result = ok ? "The full check passed." : brokenAt === undefined ? "The log was changed." : `The log was changed near entry ${brokenAt}.`;
    return settingsView(c, { kind: ok ? "ok" : "error", text: `${result} Last verified entry: ${lastVerifiedSeq}.` },
      { ok, ...(brokenAt === undefined ? {} : { brokenAt }), verifiedThrough: lastVerifiedSeq, complete: true, lastCheck: { at: now(), ok } });
  });
  add("settings.audit-export", "GET", "/settings/audit-export", "owner", async ({ res, url }) => {
    const head = await admin.audit.head();
    // Newest first, and never above the head: an entry that comes between the two reads is not in this file.
    const entries = await admin.audit.page({ beforeSeq: head.seq + 1, limit: AUDIT_SCAN });
    // The sequence starts at 1 and has no gap, so a file with every entry has as many entries as the head sequence.
    const complete = entries.length === head.seq;
    if (url.searchParams.get("format") === "csv") {
      const line = (values: readonly unknown[]) => values.map(csvField).join(",");
      const rows = entries.map(({ seq, hash, entry: e }) => line([seq, e.ts, e.agent, e.tool, e.status, e.source, e.question, e.purpose,
        e.items.map((i) => i.resource).join("; "), e.items.map((i) => i.decision).join("; "), e.items.map((i) => i.outcome).join("; "), e.request_id, hash]));
      return send(res, 200, `${[line(CSV_COLUMNS), ...rows].join("\r\n")}\r\n`, "text/csv; charset=utf-8", { "Content-Disposition": 'attachment; filename="warden-audit.csv"' });
    }
    return send(res, 200, JSON.stringify({ head, complete, entries }), "application/json; charset=utf-8", { "Content-Disposition": 'attachment; filename="warden-audit.json"' });
  });
  add("api.rules", "GET", "/api/rules", "owner", async ({ res }) => json(res, 200, { rules: await admin.rules.list() }));
  add("api.rules.names", "GET", "/api/rules/names", "owner", async ({ res }) => {
    const unavailable = () => json(res, 503, { error: "Warden could not load rule names." });
    try {
      const rules = await admin.rules.list();
      const kinds = new Set(rules.map((r) => kindOf(r.resource)));
      const chats = !hosted && kinds.has("whatsapp-chat");
      const pages = kinds.has("notion-page") || kinds.has("notion-database");
      const events = kinds.has("gcal-calendar");
      const folders = kinds.has("gdrive-folder");
      const lists = superlist && kinds.has("superlist-list");
      const beepers = hasBeeper && (kinds.has("beeper-chat") || kinds.has("beeper-account"));
      const names = mergeNames(...await Promise.all([
        chats ? chatNamesOnly.forRules() : undefined,
        pages ? notionNames.forRules() : undefined,
        events ? calendars.forRules() : undefined,
        // The folder form needs suggestions even before the first rule.
        driveFolders.forRules(),
        lists ? superlistNames.forRules() : undefined,
        beepers ? beeperNames().then((read) => read.forRules()) : undefined,
      ]));
      const labels = ruleLabels(rules, names, [...await knownAgents(), ...await agentIds()], vaultDefault, hosted);
      // The bounded lookups report outages as empty results. Keep useful partial answers.
      if ((chats || pages || events || folders || lists || beepers) && !labels.folders.length && !Object.keys(labels.names).length) return unavailable();
      return json(res, 200, labels);
    } catch {
      return unavailable();
    }
  });
  add("api.audit", "GET", "/api/audit", "owner", async ({ res, url }) => {
    const list = await auditRows(url.searchParams);
    // `next` is present only when the log has older entries: pass it as `before` to read them.
    return json(res, 200, { entries: list.rows, ...(list.next !== undefined ? { next: list.next } : {}) });
  });
  add("rules", "GET", "/rules", "owner", async (c) => {
    const ok = c.url.searchParams.get("ok") ?? "";
    const flash = Object.hasOwn(FLASH, ok) ? { kind: "ok" as const, brief: true, text: FLASH[ok]! } : null;
    // ?connector=<id> shows only the rules for one connector. An unknown value shows all rules.
    const connector = c.url.searchParams.get("connector") ?? "";
    return rulesList(c, 200, flash, { query: c.url.searchParams, connector: shownConnector(connector) });
  });
  add("rules.create", "POST", "/rules", "owner", async (c) => {
    const form = c.form!;
    const kind = form.get("kind") ?? "";
    const connector = sourceConnector(c);
    const values = { kind, target: form.get("target") ?? "", ...ruleInput(form) };
    // The form without JavaScript can keep the exact target of another type, in a hidden field. It holds an ID, so it never comes back in the form.
    if (isBeeperResource(values.target) && kindOf(values.target) !== kind) values.target = "";
    try {
      if (!isTargetKind(kind) || (!superlist && kind.startsWith("superlist-")) || (kind.startsWith("beeper-") && !hasBeeper)) throw new TargetError("Choose a target type.");
      // The bridge gives no chat names to a page, so the owner gives the exact chat.
      if (bridged && kind === "whatsapp-chat") values.target = exactChat(values.target);
      // a rule target reads the calendars and folders fresh, with the failed accounts, so a name or 'primary' is never a guess.
      const resource = await resolveTarget(app, kind, values.target, { calendars: () => app.calendar.ownerCalendars(), driveFolders: folderReport });
      // The lookup can take seconds. The owner must still be the same owner when the rule is saved.
      await c.current();
      const input = ruleInput(form);
      const opened = isDriveConfirmed(c) ? undefined : newFullDriveAgent(resource, input);
      if (opened) {
        return await askFullDrive(c, opened, connector, [...keep(c, "kind", "target", "agent", "decision", "operation", "note", "opened"), DRIVE_CONFIRMED]);
      }
      const saved = await admin.rules.create(resource, input);
      return redirect(c.res, ruleReturn(connector === connectorOf(saved.resource) ? connector : undefined, "created"));
    } catch (error) {
      if (isRefusal(error)) return ruleChangeRefused(c);
      if (!ruleRefusal(error)) throw error;
      // The lookup can take seconds. The refusal page shows the rules: the owner must still be the same owner.
      await c.current();
      return rulesList(c, 400, { kind: "error", text: error.message }, { values, connector });
    }
  });
  // Only a known filter can return with the form, including the confirmation without JavaScript.
  const sourceConnector = (c: Context) => {
    const source = originPage(c.input);
    const filter = source.startsWith("/rules?") ? new URLSearchParams(source.slice("/rules".length)).get("connector") : null;
    const id = (c.form ?? c.url.searchParams).get("connector") ?? filter ?? "";
    return shownConnector(id);
  };
  // Accept only a known filter or the fixed Integrations page, never a return URL from the form.
  const ruleSource = (c: Context): RuleSource | undefined => {
    const fields = c.form ?? c.url.searchParams;
    if (fields.get("drive_from") === "/connections") return "connections";
    return sourceConnector(c) ?? (originPage(c.input).split("?")[0] === "/connections" ? "connections" : undefined);
  };
  const ruleSourceFields = (source?: RuleSource): [string, string][] =>
    source === "connections" ? [["drive_from", "/connections"]] : source ? [["connector", source]] : [];
  /** The question about full Drive access, for each form that can turn it on. */
  const askFullDrive = async (c: Context, valid: string, source: RuleSource | undefined, fields: Array<[string, string]>, status = 200, flash: Page["flash"] = null) => {
    // The same agents as on the page, so two agents with one name get the same words here.
    const nameOf = agentNames([...await knownAgents(), ...await agentIds(), ...(await admin.rules.list()).map((r) => r.agent), valid]);
    return askFirst(c, "rules", { question: fullDriveQuestion(valid, nameOf), label: "Turn on full Drive access",
      fields: [...fields, ...ruleSourceFields(source)], cancel: source ? ruleReturn(source) : originPage(c.input) }, status, flash);
  };
  // the Google Drive section of the Rules page. Both routes make an ordinary owner rule, and the change goes to the audit log.
  const driveAccessRoute = (full: boolean) => async (c: Context) => {
    const agent = c.form!.get("agent") ?? "";
    const folder = (c.form!.get("folder") ?? "").trim();
    const source = ruleSource(c);
    const { opened } = ruleInput(c.form!);
    const made = opened === undefined ? {} : { opened };
    try {
      if (!full) {
        const resource = await resolveTarget(app, "gdrive-folder", folder, { driveFolders: folderReport });
        await c.current();
        await admin.rules.create(resource, { agent, decision: "allow", operation: "*", note: "", ...made });
      } else {
        const input = { agent, decision: "allow", operation: "*", note: "Full Drive access", ...made };
        await c.current();
        if (!isConfirmed(c)) return await askFullDrive(c, checkRuleInput("gdrive:*", input).agent, source, keep(c, "agent", "opened"));
        await admin.rules.create("gdrive:*", input);
      }
    } catch (error) {
      if (isRefusal(error)) return ruleChangeRefused(c);
      if (!ruleRefusal(error)) throw error;
      await c.current();
      const drive = { agent: agent || "*", folder };
      const flash = { kind: "error" as const, text: error.message };
      if (source === "connections") {
        return connectionsView(c, 400, flash, drive);
      }
      return rulesList(c, 400, flash, { drive, connector: source === "google-drive" ? "google-drive" : undefined });
    }
    return redirect(c.res, ruleReturn(source, full ? "drive-full" : "drive-folder"));
  };
  add("drive.access.folder", "POST", "/drive/access/folder", "owner", driveAccessRoute(false));
  add("drive.access.full", "POST", "/drive/access/full", "owner", driveAccessRoute(true));

  const ruleMissing = async (c: Context) => {
    await c.current();
    return rulesList(c, 404, { kind: "error", text: "This rule does not exist." });
  };
  /** The rule of a /rules/:id route. A missing rule answers 404 here, for each method, as before. */
  const ruleOf = async (c: Context, id: string) => {
    const rule = await admin.rules.get(Number(id));
    if (!rule) await ruleMissing(c);
    return rule;
  };
  /** The confirmation page of a removal. `confirmed`: the version that the owner confirmed, when the rule or the effect is another one now. The page shows the ones of now. */
  const askRemoval = async (c: Context, rule: RuleRow, confirmed?: string) => {
    const source = ruleSource(c);
    const { now: words, version, ...ask } = ruleRemoval(rule, await admin.rules.list(), await chatNames(), vaultDefault, [...await knownAgents(), ...await agentIds()], hosted);
    const fields: [string, string][] = [["version", version], ...ruleSourceFields(source)];
    if (c.form?.get("decision") === "remove") fields.push(["decision", "remove"]);
    const cancel = source ? ruleReturn(source) : originPage(c.input);
    return askFirst(c, "rules", { ...ask, fields, cancel }, confirmed ? 409 : 200,
      confirmed ? { kind: "error", text: isRuleOf(confirmed, rule) ? "The effect of this removal changed after you opened the confirmation. Nothing was deleted. Check the question again."
        : `This rule changed after you opened the confirmation. Nothing was deleted. The rule is now: ${words}` } : null);
  };
  const deleteRule = async (c: Context, [id]: string[]) => {
    const rule = await ruleOf(c, id!);
    if (!rule) return;
    await c.current();
    // Without a version, nothing says which rule the owner confirmed.
    const version = c.form!.get("version");
    if (!isConfirmed(c) || !version) return askRemoval(c, rule);
    let removed: boolean;
    try {
      removed = await admin.rules.remove(Number(id), { version });
    } catch (error) {
      if (isRefusal(error)) return ruleChangeRefused(c);
      if (!(error instanceof RuleChangedError)) throw error;
      const changed = await ruleOf(c, id!);
      if (!changed) return;
      await c.current();
      return askRemoval(c, changed, version);
    }
    // Another change removed the rule after the read above. This request deleted nothing.
    return removed ? redirect(c.res, ruleReturn(ruleSource(c), "deleted")) : ruleMissing(c);
  };
  add("rules.delete", "POST", "/rules/:id/delete", "owner", deleteRule);
  add("rules.edit", "GET", "/rules/:id/edit", "owner", async (c, [id]) => {
    const opened = await openedOf(c);
    const rule = await ruleOf(c, id!);
    if (!rule) return;
    if (rule.source !== "owner") return redirect(c.res, "/rules");
    return c.show(200, `Edit rule ${id}`, "rules", editRulePage(rule, await agentIds(), c.csrf, undefined, await cachedRuleNames(), await admin.rules.list(), vaultDefault, await knownAgents(), ruleSource(c), hosted, opened));
  });
  add("rules.update", "POST", "/rules/:id", "owner", async (c, [id]) => {
    if (c.form!.get("decision") === "remove") return deleteRule(c, [id!]);
    const rule = await ruleOf(c, id!);
    if (!rule) return;
    const input = ruleInput(c.form!);
    const fields = [...keep(c, "agent", "decision", "operation", "note", "opened"), DRIVE_CONFIRMED];
    try {
      await c.current();
      // A new note on full Drive access that is already on for this agent opens nothing, so it needs no question.
      const confirmedDrive = isDriveConfirmed(c);
      const opened = confirmedDrive || rule.source !== "owner" ? undefined : newFullDriveAgent(rule.resource, input, rule);
      if (opened) return await askFullDrive(c, opened, ruleSource(c), fields);
      // The commit decides again: another request can change the rule after the read above.
      if (!await admin.rules.update(Number(id), { ...input, confirmedDrive })) throw new RuleInputError("Only owner rules can change.");
    } catch (error) {
      if (isRefusal(error)) return ruleChangeRefused(c);
      if (error instanceof FullDriveUnconfirmedError) {
        await c.current();
        return askFullDrive(c, checkRuleInput("gdrive:*", input).agent, ruleSource(c), fields, 409,
          { kind: "error", text: "This rule changed before Warden saved your change. Nothing was saved. Read the question before you continue." });
      }
      if (!(error instanceof RuleInputError || error instanceof RuleConflictError)) throw error;
      await c.current();
      return c.show(400, `Edit rule ${id}`, "rules", editRulePage(rule, await agentIds(), c.csrf, input, await cachedRuleNames(), await admin.rules.list(), vaultDefault, await knownAgents(), ruleSource(c), hosted, await openedOf(c, { retry: true })), { kind: "error", text: error.message });
    }
    return redirect(c.res, ruleReturn(ruleSource(c), "updated"));
  });
  // Every other method on a rule address: "This rule does not exist." for a missing rule, and the common 404 page for a rule that exists.
  const ruleFallback = async (c: Context, [id]: string[]) => (await ruleOf(c, id!)) ? PASS : undefined;
  add("rules.other", "ANY", "/rules/:id", "owner", ruleFallback);
  add("rules.other.edit", "ANY", "/rules/:id/edit", "owner", ruleFallback);
  add("rules.other.delete", "ANY", "/rules/:id/delete", "owner", ruleFallback);

  async function route(input: WebInput, res: Reply): Promise<void> {
    const host = first(input.headers.host);
    const headerFacts = { host, origin: first(input.headers.origin), fetchSite: first(input.headers["sec-fetch-site"]) };
    const hostVerdict = originPolicy.checkHost(headerFacts);
    if (!hostVerdict.ok) return refuse(input, res, hostVerdict.status, hostVerdict.message);
    // An HTTPS origin is reachable only through the local TLS proxy.
    if (httpsHosts.has((host ?? "").toLowerCase()) && !input.secure) return refuse(input, res, 421, "Use the HTTPS address.");
    // One parse of the target. An ambiguous path gets 400 before the routes and before the owner check. The Node
    // bridge gives the raw target, so the rule runs on it first. The rule runs on the parsed path too, on both paths:
    // a dot segment can make "//" ("/a/..//rules" is "//rules" after the parse), and the fetch path sees only that.
    const raw = input.target ? input.target.pathname : (input.url || "/").split("?")[0]!;
    if (ambiguousPath(raw)) return refuse(input, res, 400, "Bad request.");
    const target = input.target ?? new URL(input.url || "/", "http://localhost");
    if (ambiguousPath(target.pathname)) return refuse(input, res, 400, "Bad request.");
    const url = { pathname: target.pathname, searchParams: new URLSearchParams(target.search) };
    const path = url.pathname;
    const method = input.method;
    const isPost = method === "POST";
    if (method !== "GET" && method !== "HEAD" && !isPost) return refuse(input, res, 405, "Method not allowed.", { Allow: "GET, HEAD, POST" });
    // A state change must come from this origin. Browsers send Origin on every POST.
    if (isPost) {
      const originVerdict = originPolicy.checkOrigin({ ...headerFacts, secure: input.secure });
      if (!originVerdict.ok) throw new HttpError(originVerdict.status, originVerdict.message);
    }
    const facts: OwnerRequest = { headers: input.headers, secure: input.secure };
    const open: PublicContext = { input, res, url, path, isPost, facts };

    // A paired iPhone has its own token. The owner session is never read for this address, and an owner cookie gives nothing.
    if (opts.devices && path.startsWith(DEVICE_API)) {
      for (const { route: row, params } of table.matches("device", isPost, path)) {
        await row.handle(open as Context, params);
        return;
      }
      return json(res, 404, { error: "not_found" });
    }

    // The public context has no session and no form. A public handler reads only the PublicContext part.
    for (const { route: row, params } of table.matches("public", isPost, path)) {
      if (await row.handle(open as Context, params) !== PASS) return;
    }

    // A session of another tenant is no session. An exception of the adapter becomes AuthFailure: the fixed 500.
    const owner = async (): Promise<{ tenant: string; user: string; csrf: string } | null> => {
      try {
        const found = await ownerAuth.authenticate(facts);
        if (!found) return null;
        // Copies of the three values, read once: an adapter can give the same object again, changed.
        const copy = { tenant: found.tenant, user: found.user, csrf: found.csrf };
        return copy.tenant === tenant ? copy : null;
      } catch {
        throw new AuthFailure();
      }
    };
    const noSession = () => {
      res.response = undefined;
      if (path.startsWith("/api/")) return json(res, 401, { error: "Sign in first." });
      // After the sign-in, an approval link still opens its own request.
      const asked = input.method === "GET" && path.startsWith("/approvals/") ? path.slice("/approvals/".length) : "";
      return local ? redirect(res, REQUEST_ID.test(asked) ? `/login?request=${asked}` : "/login") : text(res, 401, "Sign in first.");
    };
    // The first check. Its tenant, user and CSRF token are the original values of this request: every later check,
    // and the CSRF check of the form, compares with these, never with a later session.
    const firstSession = await owner();
    if (!firstSession) return noSession();
    const original = Object.freeze(firstSession);
    // From here an error page has the menu. The menu has no data of the owner.
    res.csrf = original.csrf;
    const same = (again: { tenant: string; user: string; csrf: string } | null) =>
      again !== null && again.tenant === original.tenant && again.user === original.user && sameSecret(again.csrf, original.csrf);
    const form = isPost ? await readForm(input) : null;
    if (form) {
      // The form can take long to arrive. The owner is checked again before any state change.
      if (!same(await owner())) return noSession();
      checkCsrf(form, original.csrf);
    }
    const csrf = original.csrf;
    const current = async () => {
      if (!same(await owner())) throw new StaleOwner();
    };
    const context: Context = {
      ...open, session: original, form, csrf, current,
      show: async (status, title, nav, body, flash = null, pending) => page(res, status, { title, nav, csrf, body, flash, owner: hosted ? opts.hosted?.ownerEmail ?? original.user : original.user, hosted, pending: pending ?? await pendingCount() }),
    };
    try {
      let answered: string | undefined;
      for (const { route: row, params } of table.matches("owner", isPost, path)) {
        if (await row.handle(context, params) !== PASS) { answered = row.name; break; }
      }
      if (answered === undefined) {
        if (path.startsWith("/api/")) {
          json(res, 404, { error: "Not found." });
        } else {
          // The page shows the number of waiting requests, after the asynchronous route lookups: check the owner first.
          await current();
          await context.show(404, "Page not found", undefined, noticePage("Page not found", "This page does not exist.", [{ ...DASHBOARD, primary: true }]));
        }
      }
      // The last check, right before the answer leaves, for every owner answer: pages, data, the 404 answers and
      // the redirects (303). A redirect can depend on protected data (a grant rule at an id, the result of an
      // approval), and the session can end meanwhile. A change that completed stays committed: it is not retried
      // and not undone, and the answer is the normal no-session answer. The AdminApi commit is the authority check
      // of the change itself. Only the sign-out is exempt: it ends its own session.
      if (res.response && answered !== "logout") await current();
    } catch (error) {
      if (!(error instanceof StaleOwner)) throw error;
      return noSession();
    }
  }

  async function handleInput(input: WebInput): Promise<Response> {
    const res: Reply = {};
    try {
      await route(input, res);
    } catch (error) {
      if (error instanceof HttpError) {
        refuse(input, res, error.status, error.message);
        return res.response!;
      }
      // Only a fixed word and the error class reach the log, never the message: it can hold a token or a query.
      try { console.error(`[warden-web] error: ${errorClass(error)}`); } catch { /* Diagnostics must not change a request. */ }
      failure(input, res);
      return res.response!;
    }
    if (!res.response) {
      // A route that gave no answer is a defect. It must not fall through to a blank 200.
      console.error("[warden-web] error: a route gave no answer");
      failure(input, res);
    }
    return res.response!;
  }

  const handler = async (request: Request, info: WebRequestInfo = {}): Promise<Response> => {
    const url = new URL(request.url);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => { headers[name] = value; });
    const response = await handleInput({
      method: request.method, url: `${url.pathname}${url.search}`, target: { pathname: url.pathname, search: url.search },
      headers, body: () => request.body, used: () => request.bodyUsed, signal: request.signal,
      secure: info.secure ?? url.protocol === "https:", client: info.client ?? "unknown",
    });
    // A HEAD answer has the headers of the GET answer and no body.
    return request.method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response;
  };
  return Object.assign(handler, { routes: table.list(), handleInput });
}
