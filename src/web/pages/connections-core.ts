import type { ToolChange } from "../../audit.js";
import type { AgentRow } from "../../agents.js";
import type { GranolaStatus, NotionStatus, SuperlistStatus } from "../../app.js";
import { accountNames, accountParts, withoutUserId } from "../../beeper/account-names.js";
import type { BeeperStatus } from "../../beeper/manage.js";
import type { BeeperAccountChoice } from "../../ports/beeper.js";
import type { CalendarAccess } from "../../calendar/accounts.js";
import type { DriveAccess } from "../../drive/accounts.js";
import type { GmailAccess } from "../../gmail/accounts.js";
import type { EmailAccountRow } from "../../messages/email/accounts.js";
import type { CheckResult } from "../../messages/types.js";
import type { AssetUrls } from "../asset-urls.js";
import { glyph, html, type Raw } from "../html-core.js";
import { hostedConnect, hostedDisconnect } from "../hosted.js";
import { CONNECTOR_NAME, type ConnectorId } from "../services.js";
import { clockTime, when } from "../words.js";
import { command, csrfField, facts, info, pill, plural, popover, status, type PillTone } from "./shared.js";

/* ---------- Connections ---------- */
// The page with the asset URLs as an argument. No disk read. ./connections.ts keeps the old import path and calls.

export interface ConnectionsView {
  whatsapp: CheckResult | { ok: false; cause: "not_configured"; detail: string };
  accounts: EmailAccountRow[];
  /** local facts only. The page never calls Notion. */
  notion: NotionStatus;
  /** local facts only. The page never calls Granola. Absent means not connected. */
  granola?: GranolaStatus;
  /** local facts only. The page never calls Superlist. Absent: this host does not offer Superlist, and there is no row. */
  superlist?: SuperlistStatus;
  /** one entry for each Google account. Local facts only: the stored token scopes. */
  calendar: CalendarAccess[];
  /** one entry for each Google account. Local facts only: the stored token scopes. */
  drive: DriveAccess[];
  /** Self-hosted: one entry for each Google account. Absent (hosted): this Warden only reads Gmail. */
  gmail?: GmailAccess[];
  /** local facts only. Absent: this Warden has no Beeper (hosted), and the page does not name it. */
  beeper?: BeeperStatus;
  /** What the Beeper dialogs show now. `accounts`: the live list, when the owner asked for it. `retry`: the connect form that failed. */
  beeperForm?: { accounts?: BeeperAccountChoice[]; retry?: { url: string } };
  agents: AgentRow[];
  whatsappAvailable?: boolean;
  /** Only a hosted service with the WhatsApp bridge gives it. `paired`: a Mac is paired, also while it is offline. */
  whatsappBridge?: { paired: boolean };
  /** trust from config.yaml, and the newest automatic accepts from the audit log. Read-only. */
  trust?: { granola: boolean; notion: boolean; gmail: boolean; superlist?: boolean; accepted: Array<{ seq: number; ts: string; change: ToolChange }>;
    /** The settings in config.yaml: the default (auto) and each connector's own key. undefined: follows the default. */
    modes?: { auto: boolean; granola?: boolean | undefined; notion?: boolean | undefined; gmail?: boolean | undefined; superlist?: boolean | undefined } | undefined };
}

export { CONNECTOR_IDS, CONNECTOR_NAME, isConnectorId, type ConnectorId } from "../services.js";

/** The state of one connector. "new" means never set up: the row shows "Connect". "error" means set up, and now broken. */
export type State = "ok" | "error" | "off" | "new";

/** A problem with an existing connection. The repair dialog shows the steps. */
interface Problem {
  name: string; text: string; action: string; fix: Raw;
  /** true: a new sign-in repairs it. */
  reauth: boolean;
}

/** The one format of the label under each integration name. One account needs no label. The names of the accounts and other facts are in Details. */
const accountLabel = (n: number) => n > 1 ? plural(n, "account", "accounts") : null;

/** one row for each connector. */
export interface ServiceRow {
  id: ConnectorId;
  /** The file name of the icon under /static/. The row asks the AssetManifest for its URL. */
  iconFile: string;
  /** One line: what agents can do with it. */
  about: string;
  state: State;
  /** The label under the name, from accountLabel(). null: fewer than two accounts, or Warden does not know the number.
   *  Notion, Granola, Superlist and WhatsApp have one account at most. */
  count: string | null;
  /** What agents can do now, in a few words. Only for a connector that is on. */
  access?: string;
  write?: boolean;
  /** When Warden last checked it, or its newest message. */
  checked?: Raw | string;
  /** The steps to connect. The row shows them when the state is "new" or "off". */
  connect?: Raw;
  /** The steps to disconnect. */
  disconnect?: Raw;
  problems: Problem[];
  /** One Google account can need repair while another keeps the service connected. */
  hasAccountProblem?: boolean;
  /** true: a new sign-in does not repair every problem. The Google rows set it, because their problems show once, on the account. */
  review?: boolean;
  /** An extra entry in the menu of the row. `dialog`: the dialog that is on the page now. */
  manage?: { label: string; href: string };
  /** The facts in the Details dialog. */
  details?: Raw;
}

/** One broken account for the Dashboard. `anchor`: its place on the Integrations page. */
export interface AttentionItem { id: ConnectorId; anchor: string; name: string; account?: string; text: string; reauth: boolean }

/** the icon of each connector, also for the overview. Granola uses its official symbol, as on the public site. */
export const CONNECTOR_ICON: Record<ConnectorId, string> = {
  gmail: "v3-gmail.svg", "google-calendar": "v3-calendar.svg", "google-drive": "v3-drive.svg",
  notion: "v3-notion.svg", granola: "v3-granola.svg", superlist: "v3-superlist.png", whatsapp: "v3-whatsapp.svg", beeper: "v3-beeper.svg",
};
export const icon = (file: string, assets: AssetUrls) => html`<span class="tile"><img src="${assets.url(file)}" width="20" height="20" alt=""></span>`;

const rulesLink = (id: ConnectorId) =>
  html`<a class="rules-link" href="/rules?connector=${id}" aria-label="${`Rules for ${CONNECTOR_NAME[id]}`}">Rules</a>`;

/** What the table needs to know of the page around it. */
interface TableContext { assets: AssetUrls; hosted: boolean; csrf: string | undefined; googleDisconnect?: string | undefined; whatsappAvailable?: boolean | undefined; whatsappBridge?: ConnectionsView["whatsappBridge"]; beeper?: ConnectionsView["beeperForm"] }

const connectLink = (id: ConnectorId, label: string, tone = "") => html`<a class="button small ${tone}" href="${hostedConnect(id)}">${label}</a>`;

/** The hosted page has no server commands. A lost sign-in starts again. For a changed tool the owner opens the tool settings, and for another failure the account facts. */
const hostedFix = (s: ConnectorId, p: Problem) => p.reauth ? connectLink(s, "Reauthenticate", "ghost")
  : p.action === "Review" ? html`<a class="button small ghost" href="/settings#tool-changes">Review</a>`
    : html`<a class="button small ghost" href="${s === "gmail" ? "#google" : `#${s}`}">Manage</a>`;

function problemList(s: ServiceRow["id"], problems: Problem[], hosted: boolean): Raw | "" {
  return problems.length ? html`<ul class="problems">${problems.map((p) => html`<li>
<span class="dot error" aria-hidden="true"></span>
<p><span class="problem-name">${p.name}</span> <span class="problem-text">${p.text}</span></p>
${hosted ? hostedFix(s, p) : popover(p.reauth ? "Reauthenticate" : p.action, " ghost", p.fix)}
</li>`)}</ul>` : "";
}

const idle = (s: ServiceRow) => s.state === "new" || s.state === "off";
const needsRepair = (s: ServiceRow) => s.state === "error" || s.hasAccountProblem === true;
const googleService = (s: ServiceRow) => s.id === "gmail" || s.id === "google-calendar" || s.id === "google-drive";
const offersWhatsApp = (c: Pick<TableContext, "hosted" | "whatsappAvailable" | "whatsappBridge">) => c.hosted ? !!c.whatsappBridge : c.whatsappAvailable !== false;
const rank = (s: ServiceRow, c: Parameters<typeof offersWhatsApp>[0]) => s.id === "whatsapp" && !offersWhatsApp(c) ? 2 : Number(idle(s));
/** The hosted root owns the pair, the state and the revocation of the bridge. This page only names it and links to it. */
const bridged = (s: ServiceRow, c: Pick<TableContext, "hosted">) => c.hosted && s.id === "whatsapp";

const resource: Record<ConnectorId, string> = {
  gmail: "Email", "google-calendar": "Calendar events", "google-drive": "Files",
  notion: "Shared pages", granola: "Meeting notes and transcripts", superlist: "Lists and tasks", whatsapp: "Chats", beeper: "Chats",
};

function statePill(s: ServiceRow): Raw | "" {
  if (idle(s)) return "";
  const [tone, text]: [PillTone, string] = !needsRepair(s) ? ["allow", "Healthy"]
    : ["ask", s.review || s.problems.some((p) => !p.reauth) ? "Needs attention" : "Needs reauth"];
  return pill(tone, text);
}

const GOOGLE_DISCONNECT_WARNING = "Gmail, Google Calendar and Google Drive share one sign-in. Your agents lose access to all three at once.";

const dialog = (id: string, title: string, body: unknown, className = "") => html`<dialog id="${id}"${className ? html` class="${className}"` : ""} aria-labelledby="title-${id}">
<div class="between"><h2 id="title-${id}">${title}</h2>
<button class="plain svc-close" type="button" data-dismiss aria-label="Close">${glyph("close")}</button></div>
${body}</dialog>`;

const connectAttributes = (id: ConnectorId, hosted: boolean) => hosted && id === "whatsapp" ? html`href="${hostedConnect(id)}"` :
  html`data-open="connect-${id}" aria-haspopup="dialog" href="${hosted ? hostedConnect(id) : `#connect-${id}`}"`;

function disconnectAction(s: ServiceRow, c: TableContext) {
  return googleService(s) ? c.googleDisconnect : hostedDisconnect(s.id);
}

function serviceDialogs(s: ServiceRow, c: TableContext): Raw | "" {
  if (rank(s, c) === 2 || (bridged(s, c) && idle(s))) return "";
  if (s.id === "beeper") return beeperDialogs(s, c);
  const name = CONNECTOR_NAME[s.id];
  if (idle(s)) return dialog(`connect-${s.id}`, `Connect ${name}`, c.hosted
    ? html`<p>Review the permissions for ${resource[s.id].toLowerCase()} before you connect.</p>
<div class="actions"><button type="button" class="ghost" data-dismiss>Cancel</button>${connectLink(s.id, "Continue", "secondary")}</div>` : html`<p>${s.about}</p>${s.connect}`);
  const google = googleService(s);
  if (google && s.id !== "gmail") return "";
  const action = disconnectAction(s, c);
  const disconnect = !c.hosted ? s.disconnect : action && c.csrf ? html`<form method="post" action="${action}">
${csrfField(c.csrf)}<p>${google ? GOOGLE_DISCONNECT_WARNING : `Your agents lose access to ${name} at once.`}</p>
<div class="actions"><button type="button" class="ghost" data-dismiss>Cancel</button><button class="danger">Disconnect</button></div></form>` : "";
  return html`${!google ? dialog(`${s.id}-details`, name, html`${problemList(s.id, s.problems, c.hosted)}${s.details}${s.checked ? html`<p>${s.checked}</p>` : ""}`) : ""}
${disconnect ? dialog(`disconnect-${google ? "google" : s.id}`, `Disconnect ${google ? "Google" : name}?`, disconnect, google ? "svc-dialog" : "") : ""}`;
}

/** The default address of the Beeper API. The form shows no scheme: a page holds no URL of another server. */
const BEEPER_URL = "127.0.0.1:23373";
/** Beeper has a form here, because its API is on the same machine and needs no sign-in page. The token goes only to this Warden. */
function beeperDialogs(s: ServiceRow, c: TableContext): Raw | "" {
  if (!c.csrf) return "";
  const cancel = html`<button type="button" class="ghost" data-dismiss>Cancel</button>`;
  const retry = c.beeper?.retry;
  if (idle(s)) return html`<dialog id="connect-beeper"${retry ? html` data-retry` : ""} aria-labelledby="title-connect-beeper">
<div class="between"><div class="info-title"><h2 id="title-connect-beeper">Connect Beeper</h2>${info("beeper-token-info", "the Beeper token", html`<p>In Beeper Desktop, open Settings, then Integrations. Turn on the API and make a token that can read and write.</p><p>Beeper Server has no such page. Use the session token that the Beeper CLI gives when you sign in. It can read and write.</p><p>Warden talks to Beeper only on this Mac.</p>`)}</div>
<button class="plain svc-close" type="button" data-dismiss aria-label="Close">${glyph("close")}</button></div>
<form method="post" action="/beeper/connect">${csrfField(c.csrf)}
<label>Token <input type="password" name="token" required maxlength="4096" autocomplete="off" spellcheck="false"></label>
<label>Address <input name="url" value="${retry?.url ?? BEEPER_URL}" required maxlength="200" autocomplete="off" spellcheck="false"></label>
<div class="actions">${cancel}<button class="gold">Connect</button></div></form></dialog>`;
  const accounts = c.beeper?.accounts;
  return html`${dialog("beeper-details", "Beeper", html`${problemList(s.id, s.problems, false)}${s.details}`)}
${accounts ? html`<dialog id="beeper-accounts" data-retry aria-labelledby="title-beeper-accounts">
<div class="between"><div class="info-title"><h2 id="title-beeper-accounts">Beeper accounts</h2>${info("beeper-accounts-info", "Beeper accounts", html`<p>Agents can use only the accounts that you choose. Each read still follows your rules, and each send asks you.</p>`)}</div>
<button class="plain svc-close" type="button" data-dismiss aria-label="Close">${glyph("close")}</button></div>
<form method="post" action="/beeper/accounts">${csrfField(c.csrf)}${accounts[0] ? html`<input type="hidden" name="connection" value="${accounts[0].connection}">` : ""}
${accounts.length ? html`<div class="account-choices">${accountParts(accounts.map(withoutUserId)).map(({ account: a, network, user }) => html`<label><input type="checkbox" name="account" value="${a.id}"${a.selected ? html` checked` : ""}><span>${network}<span class="count">${user ?? a.id}</span></span></label>`)}</div>` : html`<p>Beeper has no connected account. Add one in Beeper first.</p>`}
<div class="actions">${cancel}${accounts.length ? html`<button class="gold">Save accounts</button>` : ""}</div></form></dialog>` : ""}
${dialog("disconnect-beeper", "Disconnect Beeper?", html`<form method="post" action="/beeper/disconnect">${csrfField(c.csrf)}<input type="hidden" name="confirmed" value="1">
<p>${BEEPER_DISCONNECT_WARNING}</p><div class="actions">${cancel}<button class="danger">Disconnect</button></div></form>`, "svc-dialog")}`;
}
export const BEEPER_DISCONNECT_WARNING = "Your agents lose access to Beeper at once. Warden deletes its token and every Allow rule for Beeper, and ends every open Beeper request. Your Deny rules stay.";

function serviceRow(s: ServiceRow, c: TableContext): Raw {
  const panel = googleService(s) ? "google-details" : `${s.id}-details`;
  const macOnly = rank(s, c) === 2;
  const name = CONNECTOR_NAME[s.id];
  const hasDetails = !macOnly && !idle(s);
  const title = hasDetails
    ? html`<button type="button" class="svc-open" data-row-open="${panel}" aria-haspopup="dialog" aria-label="${needsRepair(s) ? `Repair ${name}` : `${name} details`}">${name}</button>`
    : name;
  const count = s.count ? html`<span class="count">${s.count}</span>` : "";
  const meta = macOnly ? "Self-hosted macOS only" : count;
  const access = idle(s) || macOnly ? "" : s.state === "error" ? "Check access" : s.write
    ? html`<div class="info-title">Read and write${info(`access-${s.id}`, name, html`<p>${s.access}</p>`)}</div>` : "Read-only";
  const disconnectId = googleService(s) ? "disconnect-google" : `disconnect-${s.id}`;
  const canDisconnect = c.hosted ? c.csrf && disconnectAction(s, c) : s.disconnect;
  const actions = macOnly ? "" : idle(s)
    ? html`<a class="button ghost connect-button" ${connectAttributes(s.id, c.hosted)} aria-label="Connect ${name}">Connect</a>${connectInfo(s.id, c.hosted)}`
    : html`<details class="svc-menu" name="services"><summary class="button" aria-label="Actions for ${name}">${glyph("ellipsis")}</summary>
<div class="svc-options">
<a data-open="${panel}" aria-haspopup="dialog" href="#${panel}">${needsRepair(s) ? "Repair" : "Details"}</a>
${c.hosted && !needsRepair(s) && !bridged(s, c) ? connectLink(s.id, "Reauthenticate") : ""}
${s.manage ? html`<a${c.beeper?.accounts ? html` data-open="beeper-accounts" aria-haspopup="dialog"` : ""} href="${s.manage.href}">${s.manage.label}</a>` : ""}
${rulesLink(s.id)}
${canDisconnect ? html`<a class="danger" data-open="${disconnectId}" aria-haspopup="dialog" href="#${disconnectId}">Disconnect</a>` : ""}
</div></details>`;
  return html`<tr class="svc${macOnly ? " unavailable" : ""}" id="${s.id}"${macOnly ? html` aria-disabled="true"` : ""}>
<td><div class="svc-name">${icon(s.iconFile, c.assets)}<div><h3>${title}</h3>${meta ? html`<p>${meta}</p>` : ""}</div></div></td>
<td>${macOnly ? "" : googleService(s) ? "Google" : s.id === "whatsapp" ? c.hosted ? "Local bridge" : "Desktop" : s.id === "beeper" ? "Local API" : name}</td>
<td><div class="access">${access}</div></td>
<td>${macOnly || idle(s) || bridged(s, c) ? "" : s.checked ?? "Unknown"}</td>
<td><div class="svc-actions">${macOnly || bridged(s, c) ? "" : statePill(s)}${actions}</div></td>
</tr>`;
}

/* Google: one sign-in for Gmail, Calendar and Drive. The page lists each account once. */

/**
 * the read-only rule. It is the same for Google Calendar and Google Drive, and for the summary counts.
 * - "full": read and write scopes. The account counts as connected.
 * - "read": the read scope only. The account counts as connected. The page shows a quiet "read only" note, never "Needs attention".
 * - "none": no read scope. The service is "Not turned on" for this account. It is not a problem.
 * - "broken": the sign-in is gone (needs_reconnect, no token). That is an account problem, and it shows once, on the account.
 * Calendar read and write come from calendarAccessOf, the helper that also decides the MCP Calendar tools.
 * Drive reads need drive.readonly or drive.
 */
type Access = "full" | "read" | "none" | "broken";
function accessOf(problem: CalendarAccess["problem"], read: boolean, write: boolean): Access {
  if (problem === "needs_reconnect" || problem === "no_token") return "broken";
  return read ? (write ? "full" : "read") : "none";
}
const calendarAccessLevel = (c: CalendarAccess | undefined): Access => !c ? "none" : accessOf(c.problem, c.read, c.write);
const driveAccessLevel = (d: DriveAccess | undefined): Access => !d ? "none" : accessOf(d.problem, d.read, d.write);
const usable = (a: Access) => a === "full" || a === "read";

/** `gmailWrites`: this Warden has the Gmail write tools. `mcpPath`: the sign-in can write, but the account uses the Gmail MCP path. */
interface GoogleAccount { row: EmailAccountRow; problem: Problem | null; gmail: Access; gmailWrites: boolean; mcpPath: boolean; calendar: Access; drive: Access }

function accountProblem(a: EmailAccountRow, tokenMissing: boolean): Problem | null {
  const fix = (cmd: string, words: string) => html`<p>Run this on the server:</p><p>${command(cmd)}</p><p class="hint">${words}</p>`;
  const reconnect = fix(`warden google reconsent ${a.id}`, "Sign in to Google again with this account. Then Warden checks it.");
  if (a.status === "needs_reconnect") return { name: a.address, text: "Google signed this account out.", action: "Reconnect", fix: reconnect, reauth: true };
  if (tokenMissing) return { name: a.address, text: "Warden has no sign-in for this account.", action: "Reconnect", fix: reconnect, reauth: true };
  if (a.status === "unavailable") return { name: a.address, text: "Warden cannot reach this account.", action: "Check", reauth: false, fix: fix(`warden google check ${a.id}`, "Warden tries the account again.") };
  // The block is about the tools of the Gmail MCP server. The API path does not use them, and the block stays for a switch back.
  if (a.path === "mcp" && a.tool_blocked) return { name: a.address, text: "Warden paused this account because Gmail changed.", action: "Review", reauth: false,
    fix: fix(`warden google check ${a.id}`, "Look at the changed tools. To accept them, run the same command with --accept.") };
  return null;
}

function googleAccounts(view: Omit<ConnectionsView, "agents" | "whatsapp">): GoogleAccount[] {
  return view.accounts.map((row) => {
    const calendar = calendarAccessLevel(view.calendar.find((c) => c.account.id === row.id));
    const drive = driveAccessLevel(view.drive.find((d) => d.account.id === row.id));
    const problem = accountProblem(row, calendar === "broken" && row.status !== "needs_reconnect");
    // Each Google sign-in of Warden reads Gmail, so a healthy account always has it. The write access comes from the token.
    const access = view.gmail?.find((g) => g.account.id === row.id);
    return { row, problem, gmail: problem !== null ? "none" : access?.write ? "full" : "read", gmailWrites: view.gmail !== undefined, mcpPath: access?.problem === "mcp_path", calendar, drive };
  });
}

/** A Google service is on when one account can use it. It is broken only when an account that had it is broken. */
function googleState(list: GoogleAccount[], pick: (a: GoogleAccount) => Access): Pick<ServiceRow, "state" | "count" | "checked"> & { full: boolean } {
  const on = list.filter((a) => usable(pick(a)));
  const shown = on.length ? on : list.filter((a) => a.problem);
  const count = accountLabel(shown.length);
  const full = on.some((a) => pick(a) === "full");
  if (!list.length) return { state: "new", count, full };
  return { state: on.length ? "ok" : shown.length ? "error" : "off", count, full };
}

/** `hosted`: Warden there cannot change or delete an event. */
const SCOPE_WORDS: Array<[string, (a: GoogleAccount, hosted: boolean) => string | null]> = [
  ["Gmail", (a, hosted) => !a.gmailWrites || a.problem ? null : a.gmail === "full" ? `Read email, save new drafts without approval (an Ask rule for drafts${hosted ? "" : ", or a purpose check that fails or is not available,"} can still ask you), and change drafts, labels and email (each send asks you)` : "Read email only"],
  ["Calendar", (a, hosted) => a.calendar === "full" ? `See events, and ${hosted ? "add" : "add or change"} events (each one asks you, unless a custom rule allows it)` : a.calendar === "read" ? "See events only" : "Off"],
  ["Drive", (a) => a.drive === "full" ? "Read files, and change files (each change asks you, unless a custom rule allows it)" : a.drive === "read" ? "Read files only" : "Off"],
];

function accountLine(a: GoogleAccount, now: number, hosted: boolean): Raw {
  const chip = (name: string, access: Access) => access === "full" ? html`<li>${name}</li>`
    : access === "read" ? html`<li>${name} <span class="note">read only</span></li>` : "";
  const off = [a.gmailWrites && a.gmail === "read" && !a.mcpPath ? "email changes" : "", a.calendar === "none" ? "Calendar" : a.calendar === "read" ? "new events" : "", a.drive === "none" ? "Drive" : a.drive === "read" ? "file changes" : ""].filter(Boolean);
  const more = a.problem === null && off.length && !hosted
    ? html`<p class="hint">To turn on ${off.join(" and ")}, run ${command(`warden google reconsent ${a.row.id}`)} on the server. Tick the boxes on the Google page. Gmail keeps working.</p>` : "";
  const path = a.problem === null && a.gmailWrites && a.mcpPath && !hosted
    ? html`<p class="hint">Gmail through MCP only reads. To turn on email changes, run ${command(`warden google path ${a.row.id} api`)} on the server.</p>` : "";
  return html`<li class="account">
<p class="account-name">${a.row.address}</p>
${a.problem ? html`<p class="account-problem">${pill("ask", a.problem.reauth ? "Needs reauth" : "Needs attention")}<span class="problem-text">${a.problem.text}</span></p>` : html`<ul class="chips" aria-label="On for this account">${a.gmailWrites ? chip("Gmail", a.gmail) : html`<li>Gmail</li>`}${chip("Calendar", a.calendar)}${chip("Drive", a.drive)}</ul>`}
<details class="more"><summary>Details</summary>
${facts([["Account name", a.row.id], ["Gmail connection", a.row.path === "api" ? "Gmail API" : "Gmail through MCP"], ...SCOPE_WORDS.map(([k, f]): [string, unknown] => [k, f(a, hosted)]),
    ["Last checked", when(a.row.checked_at, now)], ["Added", when(a.row.created_at, now)],
    ["Problem", a.row.status === "ok" ? null : a.row.status.replace(/_/g, " ")], ["More information", a.row.status_detail]])}
${more}${path}
</details>
</li>`;
}

const GMAIL_CONNECT = html`<p>Run this on the server:</p><p>${command("warden google connect <address> --id <name>")}</p>
<p class="hint">Give the Gmail address and a short name for the account. Over SSH, add ${command("--paste")}. One Google sign-in also asks for Google Calendar and Google Drive.</p>`;
const upstreamConnect = (id: string) => html`<p>Run this on the server:</p><p>${command(`warden ${id} connect`)}</p>
<p class="hint">Warden opens the sign-in page in the browser. Over SSH, add ${command("--paste")}.</p>`;
const upstreamDisconnect = (id: "notion" | "granola") => html`<p>Run this on the server:</p><p>${command(`warden ${id} disconnect`)}</p>
<p class="hint">This deletes the sign-in that Warden stored and all Always allow rules for ${CONNECTOR_NAME[id]}. Deny and ask rules stay.</p>`;

function googleServices(list: GoogleAccount[], now: number, gmailWrites: boolean, hosted: boolean): ServiceRow[] {
  const checked = list.map((a) => a.row.checked_at).filter((at) => at !== null).sort().at(-1);
  const last = checked ? clockTime(checked, now) : undefined;
  const disconnect = list.length ? html`<p>${GOOGLE_DISCONNECT_WARNING}</p><p>Run this on the server:</p>${list.map((a) => html`<p>${command(`warden google disconnect ${a.row.id}`)}</p>`)}
<p class="hint">${list.length > 1 ? "This also deletes the Always allow rules for that account. With the last account, it deletes" : "This also deletes"} all Always allow rules for Gmail, Google Calendar and Google Drive. Deny and ask rules stay.</p>` : undefined;
  // The account exists, but the owner did not tick this service on the Google page.
  const consent = list.filter((a) => !a.problem).map((a) => html`<p>${command(`warden google reconsent ${a.row.id}`)}</p>`);
  const connect = consent.length ? html`<p>Run this on the server. Then tick the boxes on the Google page:</p>${consent}` : GMAIL_CONNECT;
  const hasAccountProblem = list.some((a) => a.problem !== null);
  const review = list.some((a) => a.problem && !a.problem.reauth);
  const row = (id: ConnectorId, about: string, pick: (a: GoogleAccount) => Access, full: string, read: string): ServiceRow => {
    const { full: all, ...state } = googleState(list, pick);
    return { id, iconFile: CONNECTOR_ICON[id], about, ...state, write: all, access: all ? full : read, connect, problems: [], hasAccountProblem, review,
      ...(last ? { checked: last } : {}), ...(disconnect ? { disconnect } : {}) };
  };
  return [
    row("gmail", gmailWrites ? "Search and read email. Each send asks you." : "Search and read email. Warden never sends email.", (a) => a.gmail,
      `Read email. A new draft needs no approval, unless an Ask rule for drafts covers it${hosted ? "" : " or the purpose does not fit"}. Each send, each move to Trash and each deleted draft asks you. Other changes ask you, unless a custom rule allows them.`, gmailWrites ? "Read email only" : "Read only"),
    row("google-calendar", hosted ? "See events. Each new event asks you, unless a custom rule allows it." : "See events. Each new event and each change asks you, unless a custom rule allows it.", (a) => a.calendar,
      `Read events, ${hosted ? "add" : "add or change"} with approval unless a custom rule allows it`, "Read events only"),
    row("google-drive", "Read files. Each change asks you, unless a folder rule allows it.", (a) => a.drive, "Read files, change with approval unless a custom rule allows it", "Read files only"),
  ];
}

/** The Google accounts, each one time, with the services that are on for it. */
function googleDetails(list: GoogleAccount[], now: number, hosted: boolean): Raw | "" {
  if (!list.length) return "";
  const broken = list.flatMap((a) => a.problem ? [a.problem] : []);
  return dialog("google-details", "Google accounts", html`<div id="google">
${problemList("gmail", broken, hosted)}
<ul class="accounts" id="google-accounts">${list.map((a) => accountLine(a, now, hosted))}</ul>
${hosted ? connectLink("gmail", "Add account", "ghost") : popover("Add account", " ghost", GMAIL_CONNECT, "Add a Google account")}</div>`);
}

/* Notion, Granola, Superlist and WhatsApp: one connection each. */

const NOTION_PROBLEM: Record<Exclude<NotionStatus["state"], "ok" | "not_connected">, string> = {
  unreadable: "Warden cannot read its Notion sign-in.",
  not_checked: "Warden has not checked Notion's tools yet.",
  blocked: "Warden paused Notion because one of its tools changed.",
};

function notionService(n: NotionStatus, now: number): ServiceRow {
  const base = { id: "notion" as const, iconFile: CONNECTOR_ICON["notion"], about: "Read pages. Every change asks you, unless a custom rule allows it.", connect: upstreamConnect("notion"), disconnect: upstreamDisconnect("notion"),
    write: true, access: "Read pages, change with approval unless a custom rule allows it" };
  if (n.state === "not_connected") return { ...base, state: "new", count: null, problems: [] };
  const review = n.hidden.length ? `${plural(n.hidden.length, "new tool is", "new tools are")} hidden until you review ${n.hidden.length === 1 ? "it" : "them"}` : "No new tools";
  const details = facts([["Workspace", n.workspace ?? "not named"], ["Tools that agents can use", n.tools], ["Tool review", review],
    ["Changed tools", n.changed.length ? n.changed.join(", ") : null], ["Hidden tools", n.hidden.length ? n.hidden.join(", ") : null], ["Last review", n.reviewedAt ? when(n.reviewedAt, now) : null]]);
  if (n.state === "ok") return { ...base, state: "ok", count: null, problems: [], details,
    ...(n.reviewedAt ? { checked: clockTime(n.reviewedAt, now) } : {}) };
  const fix = n.state === "unreadable" ? html`<p>Run this on the server:</p><p>${command("warden notion connect")}</p>`
    : html`<p>Run this on the server:</p><p>${command("warden notion check")}</p><p class="hint">To accept the tools, run ${command("warden notion check --accept")}.</p>`;
  return { ...base, state: "error", count: null, problems: [{ name: n.workspace ?? "Notion", text: NOTION_PROBLEM[n.state], action: n.state === "unreadable" ? "Reconnect" : "Review", reauth: n.state === "unreadable", fix }] };
}

function granolaService(g: GranolaStatus): ServiceRow {
  const base = { id: "granola" as const, iconFile: CONNECTOR_ICON.granola, about: "Read meeting notes and transcripts. Read only.", connect: upstreamConnect("granola"), disconnect: upstreamDisconnect("granola"),
    access: "Read meetings" };
  if (g.state === "not_connected") return { ...base, state: "new", count: null, problems: [] };
  if (g.state === "ok") return { ...base, state: "ok", count: null, problems: [], details: facts([["Tools", "Checked and pinned"]]) };
  const problem: Problem = g.state === "unreadable"
    ? { name: "Granola", text: "Warden cannot read its Granola sign-in.", action: "Reconnect", reauth: true, fix: html`<p>Run this on the server:</p><p>${command("warden granola connect")}</p>` }
    : { name: "Granola", text: "Warden has not checked Granola's tools yet.", action: "Review", reauth: false,
      fix: html`<p>Run this on the server:</p><p>${command("warden granola check")}</p><p class="hint">To accept the tools, run ${command("warden granola check --accept")}.</p>` };
  return { ...base, state: "error", count: null, problems: [problem] };
}

const SUPERLIST_PROBLEM: Record<Exclude<SuperlistStatus["state"], "ok" | "not_connected">, string> = {
  unreadable: "Warden cannot read its Superlist sign-in.",
  not_checked: "Warden has not checked Superlist's tools yet.",
  blocked: "Warden paused Superlist because one of its tools changed.",
};

/** `hosted`: Warden only reads Superlist there, unless the owner turned on the new tasks (`writes`), and the page has no server command. A new sign-in checks and pins the tools again. */
function superlistService(s: SuperlistStatus, hosted: boolean): ServiceRow {
  if (hosted) {
    const base = { id: "superlist" as const, iconFile: CONNECTOR_ICON.superlist, about: "Read lists and tasks. Read only.", account: null,
      ...(s.writes ? { write: true, access: "Read lists and tasks, add a task with approval unless a custom rule allows it" } : { access: "Read lists and tasks" }) };
    if (s.state === "not_connected") return { ...base, state: "new", count: null, problems: [] };
    if (s.state === "ok") return { ...base, state: "ok", count: "1 account", problems: [], details: facts([["Tools", "Checked and pinned"]]) };
    return { ...base, state: "error", count: null, problems: [{ name: "Superlist", text: SUPERLIST_PROBLEM[s.state], action: "Reconnect", reauth: true, fix: html`` }] };
  }
  const base = { id: "superlist" as const, iconFile: CONNECTOR_ICON.superlist, about: "Read lists and tasks. Each new task asks you, unless a custom rule allows it.", connect: upstreamConnect("superlist"),
    disconnect: html`<p>Run this on the server:</p><p>${command("warden superlist disconnect")}</p>
<p class="hint">This deletes the sign-in that Warden stored, and every rule that allows Superlist. Your Deny and Ask rules stay.</p>`,
    write: true, access: "Read lists and tasks, add a task with approval unless a custom rule allows it" };
  if (s.state === "not_connected") return { ...base, state: "new", count: null, problems: [] };
  if (s.state === "ok") return { ...base, state: "ok", count: null, problems: [], details: facts([["Tools", "Checked and pinned"]]) };
  const reauth = s.state === "unreadable";
  const fix = reauth ? html`<p>Run this on the server:</p><p>${command("warden superlist connect")}</p>
<p class="hint">For another account, Warden deletes every rule that allows Superlist and closes the open requests. Your Deny and Ask rules stay.</p>`
    : html`<p>Run this on the server:</p><p>${command("warden superlist check")}</p><p class="hint">To accept the tools, run ${command("warden superlist check --accept")}.</p>`;
  return { ...base, state: "error", count: null, problems: [{ name: "Superlist", text: SUPERLIST_PROBLEM[s.state], action: reauth ? "Reconnect" : "Review", reauth, fix }] };
}

const WHATSAPP_PROBLEM: Record<string, string> = {
  missing: "Warden cannot find your WhatsApp messages.",
  permission: "Warden is not allowed to read your WhatsApp messages.",
  unreadable: "Warden cannot read your WhatsApp messages right now.",
  schema: "Warden cannot read this version of WhatsApp.",
  reader_unavailable: "Warden’s WhatsApp reader is not running.",
};

const BRIDGE_ABOUT = "The bridge reads WhatsApp messages and attachments from your Mac. Your Mac opens the connection. You can pause or revoke access at any time.";

function whatsappService(wa: ConnectionsView["whatsapp"], now: number, bridge?: ConnectionsView["whatsappBridge"]): ServiceRow {
  // Pairing decides the row. The page makes no request to the Mac.
  if (bridge) return { id: "whatsapp", iconFile: CONNECTOR_ICON["whatsapp"], about: BRIDGE_ABOUT, access: "Read only", count: null,
    state: bridge.paired ? "ok" : "new", problems: [], details: html`<p>${BRIDGE_ABOUT}</p>` };
  const base = { id: "whatsapp" as const, iconFile: CONNECTOR_ICON["whatsapp"], about: "Search and read chats on this Mac. Read only.", access: "Read only",
    connect: html`<p>WhatsApp uses the WhatsApp desktop app on the server. Run this on the server:</p><p>${command("warden setup")}</p>
<p class="hint">Give the WhatsApp reader Full Disk Access in System Settings. Then run ${command("warden service restart")} and ${command("warden whatsapp check")}.</p>` };
  // never set up is "Not set up" with Connect. Only a reader that was set up and now fails needs attention.
  if (!wa.ok && wa.cause === "not_configured") return { ...base, state: "new", count: null, problems: [] };
  if (wa.ok) return { ...base, state: "ok", count: null, problems: [],
    details: facts([["Chats", wa.chats], ["Newest message", wa.lastMessageAt ? when(wa.lastMessageAt, now) : "none yet"]]) };
  return { ...base, state: "error", count: null, problems: [{ name: "WhatsApp", text: WHATSAPP_PROBLEM[wa.cause] ?? "Warden cannot read WhatsApp.", action: "Check", reauth: false,
    fix: html`<p>Run this on the server:</p><p>${command("warden whatsapp check")}</p>${wa.detail ? html`<p class="hint">${wa.detail}</p>` : ""}` }] };
}

function beeperService(b: BeeperStatus, now: number): ServiceRow {
  const chosen = b.accounts.map(withoutUserId);
  const base = { id: "beeper" as const, iconFile: CONNECTOR_ICON.beeper, about: "Read chats, write drafts and send messages. Every send asks you.", write: true,
    access: b.drafts ? "Read chats with approval, unless a rule allows it. A new draft needs no approval, unless an Ask rule for drafts covers it or the purpose does not fit. Each send always asks you."
      : "Read chats with approval, unless a rule allows it. Each send always asks you. This version of Beeper has no drafts for Warden.",
    // The accounts of an unreadable connection are not known.
    count: b.state === "ok" ? accountLabel(chosen.length) : null };
  if (b.state === "not_connected") return { ...base, state: "new", problems: [] };
  const again = html`<p>Disconnect Beeper, then connect it again. On the server, you can also run ${command("warden connect beeper")}.</p>`;
  if (b.problem) return { ...base, state: "error", problems: [{ name: "Beeper", text: `${b.problem.detail}.`, action: "Check", reauth: false, fix: html`<p>${b.problem.fix}</p>` }] };
  if (b.state === "unreadable") return { ...base, state: "error", problems: [{ name: "Beeper", text: "Warden cannot read its Beeper token.", action: "Reconnect", reauth: true, fix: again }], disconnect: html`${BEEPER_DISCONNECT_WARNING}` };
  const details = facts([["Accounts", [...accountNames(chosen).values()].join(", ") || "None"], ["App", [b.app, b.version].filter(Boolean).join(" ")], ["Address", b.url?.replace("http://", "")],
    ["Drafts", b.drafts ? "On" : "Beeper 4.2.808 or later is needed"], ["Connected", b.connectedAt ? when(b.connectedAt, now) : null]]);
  const manage = { label: "Accounts", href: "/connections?beeper=accounts" };
  const on = { ...base, details, manage, disconnect: html`${BEEPER_DISCONNECT_WARNING}`, ...(b.connectedAt ? { checked: clockTime(b.connectedAt, now) } : {}) };
  if (chosen.length) return { ...on, state: "ok", problems: [] };
  return { ...on, state: "error", problems: [{ name: "Beeper", text: "Choose the accounts that agents can use.", action: "Choose accounts", reauth: false,
    fix: html`<p><a class="button small ghost" href="${manage.href}">Choose accounts</a></p>` }] };
}

/** Rules needs only the local account and credential state of these services. */
export function cloudConnectors(view: Omit<ConnectionsView, "agents" | "whatsapp">, now: number, hosted = false): ServiceRow[] {
  return [...googleServices(googleAccounts(view), now, view.gmail !== undefined, hosted), notionService(view.notion, now), granolaService(view.granola ?? { state: "not_connected" }),
    ...(view.superlist ? [superlistService(view.superlist, hosted)] : []), ...(view.beeper ? [beeperService(view.beeper, now)] : [])];
}

/** the connectors of this host, in a fixed order. Beeper only when this Warden has it. */
export function connectors(view: Omit<ConnectionsView, "agents">, now: number, hosted = false): ServiceRow[] {
  return [...cloudConnectors(view, now, hosted), whatsappService(view.whatsapp, now, view.whatsappBridge)];
}

const UPSTREAM_NAME: Record<ToolChange["upstream"], string> = { granola: "Granola", notion: "Notion", gmail: "Gmail (MCP)", superlist: "Superlist" };

/**
 * the tool change settings. A form writes config.yaml (POST /tool-changes, CSRF-checked). Strict by default.
 * `returnTo`: the page that a saved setting goes back to. Absent: the Integrations page.
 */
export function trustControls(t: Omit<NonNullable<ConnectionsView["trust"]>, "accepted">, csrf?: string, hosted = false, compact = false, returnTo?: "/settings"): Raw {
  const choice = (target: string, options: Array<[string, string]>, current: string) => csrf ? html`<form method="post" action="/tool-changes" class="inline">
<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="target" value="${target}">${returnTo ? html`<input type="hidden" name="return_to" value="${returnTo}">` : ""}
<select name="mode" aria-label="Tool changes for ${target}">${options.map(([v, label]) => v === current ? html`<option value="${v}" selected>${label}</option>` : html`<option value="${v}">${label}</option>`)}</select>
<button class="ghost">Save</button></form>` : html``;
  const own = (value: boolean | undefined) => value === undefined ? "default" : value ? "auto" : "strict";
  const row = (upstream: ToolChange["upstream"], trusted: boolean) => html`<dt>${UPSTREAM_NAME[upstream]}</dt><dd>${trusted
    ? status("allow", "Trusted: changes auto-accepted") : status("ask", "Strict pinning")}${t.modes ? choice(upstream, [["default", "Use the default"], ["auto", "Auto-accept"], ["strict", "Strict"]], own(t.modes[upstream])) : ""}</dd>`;
  const intro = html`<p class="hint">When a trusted service changes one of its tools, Warden accepts the change and writes it to the audit log. A missing tool pauses the service, except for Granola, where only the tools that need it pause. New tools stay hidden.</p>`;
  const details = hosted ? "" : html`<p class="hint">Tool changes are strict by default: a changed tool blocks until you accept it with <code>warden &lt;connector&gt; check --accept</code>. Choose auto-accept for all connectors or for one. The same settings are <code>tool_changes.auto_accept</code> and <code>&lt;connector&gt;.trusted</code> in config.yaml, or <code>warden trust set</code>. Strict works at once. Auto-accept works after <code>warden service restart</code>. Auto-accept applies only to the publisher's own server address.</p>`;
  return html`${compact ? html`<div class="info-title"><h2 id="trust-title">Tool changes</h2>
${info("trust-info", "Tool changes", html`${intro}${details}`)}</div>` : ""}
<section class="trust">
${returnTo === "/settings" && !t.modes ? html`<p class="hint">The settings cannot be read.</p>` : ""}
${compact ? "" : intro}
${t.modes ? html`<dl class="facts"><dt>Default for all connectors</dt><dd>${choice("all", [["strict", "Strict"], ["auto", "Auto-accept"]], t.modes.auto ? "auto" : "strict")}</dd></dl>` : ""}
<dl class="facts">${row("granola", t.granola)}${row("notion", t.notion)}${row("gmail", t.gmail)}${hosted || t.superlist === undefined ? "" : row("superlist", t.superlist)}</dl>
${compact ? "" : details}
</section>`;
}

export function trustHistory(t: NonNullable<ConnectionsView["trust"]>, now: number): Raw {
  return html`<h3>Tool changes accepted automatically</h3>
${t.accepted.length ? html`<ul class="tool-changes">${t.accepted.map(({ seq, ts, change }) => html`<li><a href="/audit/${seq}">${when(ts, now)}</a>: ${UPSTREAM_NAME[change.upstream]}${change.account ? ` (${change.account})` : ""} changed ${change.changed.join(", ")}${change.hidden_new.length ? `. New hidden tools: ${change.hidden_new.join(", ")}` : ""}</li>`)}</ul>`
    : html`<p class="muted">None yet.</p>`}`;
}

/** Broken accounts, for the Dashboard. One Google account is one item, not one for each of Gmail, Calendar and Drive. */
export function attentionItems(view: ConnectionsView, now: number, hosted = false): AttentionItem[] {
  const google = googleAccounts(view).flatMap((a): AttentionItem[] => a.problem
    ? [{ id: "gmail", anchor: "google-problems", name: "Google", account: a.row.address, text: a.problem.text, reauth: a.problem.reauth }] : []);
  const others = connectors(view, now, hosted).slice(3).filter((s) => (!hosted && view.whatsappAvailable !== false) || s.id !== "whatsapp");
  return [...google, ...others.flatMap((s) => s.problems.map((p): AttentionItem => ({ id: s.id, anchor: s.id, name: CONNECTOR_NAME[s.id], text: p.text, reauth: p.reauth })))];
}

/** The number of broken accounts. One Google account counts once, not under Gmail, Calendar and Drive. */
export const needAttention = (view: ConnectionsView, now: number): number => attentionItems(view, now).length;

export function connectInfo(id: ConnectorId, hosted: boolean) {
  if (hosted && id === "whatsapp") return info(`connect-info-${id}`, CONNECTOR_NAME[id], html`${BRIDGE_ABOUT}`);
  const readOnly = ["granola", "whatsapp"].includes(id) || (id === "gmail" && hosted);
  if (id === "beeper") return info(`connect-info-${id}`, CONNECTOR_NAME[id], html`Chats on this Mac. Agents see only the accounts that you choose. Every send asks you.`);
  const scope = id === "superlist" ? `Superlist gives access to your full account. Warden only reads lists and tasks${hosted ? "." : ", and adds a task when you or a custom rule allow it."}` : readOnly ? "Warden requests read-only access." : hosted
    ? "Check the permissions before you connect. Choose read-only access if you do not want changes."
    : "Check the read and write permissions before you connect.";
  return info(`connect-info-${id}`, CONNECTOR_NAME[id], html`${resource[id]}. ${scope}`);
}

/** `assets` gives the URL of each icon. ./connections.ts keeps the old call with the package files as the default. */
export function connectionsPage(view: ConnectionsView, now: number, csrf: string | undefined, assets: AssetUrls, drive?: Raw, hosted = false, googleDisconnect?: string, openDrive = false): Raw {
  const google = googleAccounts(view);
  const context: TableContext = { assets, hosted, csrf, googleDisconnect, whatsappAvailable: view.whatsappAvailable, whatsappBridge: view.whatsappBridge, beeper: view.beeperForm };
  const rows = connectors(view, now, hosted).sort((a, b) => rank(a, context) - rank(b, context));
  const connected = rows.filter(s => rank(s, context) === 0);
  return html`<div class="heading between"><h1>Integrations</h1><span class="total">${connected.length} connected</span></div>
<section class="panel integrations" id="google-problems"><div class="scroll" tabindex="0" role="region" aria-label="Integrations"><table class="svcs"><thead><tr><th>Integration</th><th>Connection</th><th>Access</th><th>Last check</th><th>Status</th></tr></thead>
<tbody>${rows.map((row) => serviceRow(row, context))}</tbody></table></div></section>
${rows.map((row) => serviceDialogs(row, context))}
${googleDetails(google, now, hosted)}
${drive && (openDrive || connected.some(s => s.id === "google-drive")) ? html`<details class="card drive"${openDrive ? html` open` : ""}><summary>Manage Google Drive access</summary>${drive}</details>` : ""}`;
}
