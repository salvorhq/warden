import type { AuditEntry, ToolChange } from "../audit.js";
import type { AgentRow } from "../agents.js";
import type { GranolaStatus, NotionStatus } from "../app.js";
import type { CalendarAccess } from "../calendar/accounts.js";
import type { DriveAccess } from "../drive/accounts.js";
import { ALL_DRIVE, FOLDER_URI } from "../drive/uri.js";
import type { EmailAccountRow } from "../messages/email/accounts.js";
import type { CheckResult } from "../messages/types.js";
import type { RuleRow } from "../rules.js";
import { activityGroups, APPROVAL_PATH, auditKind, burstSummary, eventTime, groupTag, headline, itemDecisionText, outcomeText, resultTag, statusText, toolName, type EntryKind, type WaitLookup } from "./activity.js";
import { assetUrl } from "./assets.js";
import { html, raw, salvorMark, type Raw } from "./html.js";
import { kindOf, TARGET_FORM, TARGET_KINDS, takesOperation } from "./targets.js";
import { agentName, DECISION_PHRASE, fullTime, relativeTime, ruleSentence, targetPhrase, verbPhrase, verbSourceOf, verbTable, when, type ChatNames, type VerbSource } from "./words.js";

const csrfField = (csrf: string) => html`<input type="hidden" name="csrf" value="${csrf}">`;
const selected = (on: boolean) => (on ? raw(" selected") : "");

export function loginPage(loginCsrf: string, error: string | null): { title: string; body: Raw; flash: { kind: "error"; text: string } | null } {
  return {
    title: "Log in",
    flash: error ? { kind: "error", text: error } : null,
    body: html`<div class="login-wrap">
<p class="login-brand">${salvorMark(true)}</p>
<form method="post" action="/login" class="card login">
<h1>Log in</h1>
<p class="hint">Run <code>warden token show web</code> on the server to show the access token. Paste it here.</p>
<input type="hidden" name="csrf" value="${loginCsrf}">
<label>Access token <input type="password" name="token" autocomplete="current-password" required autofocus></label>
<button>Log in</button>
</form>
</div>`,
  };
}

/* ---------- Connections ---------- */

export interface ConnectionsView {
  whatsapp: CheckResult | { ok: false; cause: "not_configured"; detail: string };
  accounts: EmailAccountRow[];
  /** local facts only. The page never calls Notion. */
  notion: NotionStatus;
  /** local facts only. The page never calls Granola. Absent means not connected. */
  granola?: GranolaStatus;
  /** one entry for each Google account. Local facts only: the stored token scopes. */
  calendar: CalendarAccess[];
  /** one entry for each Google account. Local facts only: the stored token scopes. */
  drive: DriveAccess[];
  agents: AgentRow[];
  /** trust from config.yaml, and the newest automatic accepts from the audit log. Read-only. */
  trust?: { granola: boolean; notion: boolean; gmail: boolean; accepted: Array<{ seq: number; ts: string; change: ToolChange }>;
    /** The settings in config.yaml: the default (auto) and each connector's own key. undefined: follows the default. */
    modes?: { auto: boolean; granola?: boolean | undefined; notion?: boolean | undefined; gmail?: boolean | undefined } | undefined };
}

/** the connectors that Warden supports, in a fixed order. The ids are also the /rules?connector= values. */
export const CONNECTOR_IDS = ["gmail", "google-calendar", "google-drive", "notion", "granola", "whatsapp"] as const;
export type ConnectorId = typeof CONNECTOR_IDS[number];
export const isConnectorId = (value: string): value is ConnectorId => (CONNECTOR_IDS as readonly string[]).includes(value);
export const CONNECTOR_NAME: Record<ConnectorId, string> = {
  gmail: "Gmail", "google-calendar": "Google Calendar", "google-drive": "Google Drive", notion: "Notion", granola: "Granola", whatsapp: "WhatsApp",
};

/** The state of one connector. "new" means never set up: the row shows "Connect". "error" means set up, and now broken. */
export type State = "ok" | "error" | "off" | "new";
export const STATE_TEXT: Record<State, string> = { ok: "Connected", error: "Needs attention", off: "Not turned on", new: "Not set up" };
/** a quiet dot and a short word. No box. */
const status = (dot: "allow" | "ask" | "error" | "", text: string) =>
  html`<span class="status${dot === "error" ? " alert" : ""}"><span class="dot ${dot}" aria-hidden="true"></span>${text}</span>`;
const stateStatus = (s: State) => status(s === "ok" ? "allow" : s === "error" ? "error" : "", STATE_TEXT[s]);
const facts = (rows: Array<[string, unknown]>) => html`<dl class="facts">${rows.filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>`;
const command = (cmd: string) => html`<code>${cmd}</code>`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** An exception: something that was set up and is now broken. It shows under the connector, also when the accounts are collapsed. */
interface Problem { name: unknown; text: string; action: string; fix: Raw }

/** one row for each connector. Healthy accounts get no sentence. */
interface Service {
  id: ConnectorId;
  icon: Raw;
  /** One line: what agents can do with it. */
  about: string;
  state: State;
  /** Such as "3 accounts". */
  count: string | null;
  /** The steps to connect. The row shows them when the state is "new". */
  connect?: Raw;
  problems: Problem[];
  /** The facts behind the count. The count becomes the toggle button. */
  details?: Raw;
}

/** the icon of each connector, also for the overview. Granola uses its official symbol, as on the public site. */
export const CONNECTOR_ICON: Record<ConnectorId, string> = {
  gmail: "gmail-simple.svg", "google-calendar": "googlecalendar-simple.svg", "google-drive": "googledrive-simple.svg",
  notion: "notion-simple.svg", granola: "granola.svg", whatsapp: "whatsapp-simple.svg",
};
const icon = (file: string) => html`<span class="tile"><img src="${assetUrl(file)}" width="20" height="20" alt=""></span>`;

const popover = (label: string, quiet: boolean, steps: Raw, aria?: string) => html`<details class="connect">
<summary class="button small${quiet ? " quiet" : ""}"${aria ? html` aria-label="${aria}"` : ""}>${label}</summary>
<div class="connect-panel">${steps}</div>
</details>`;
/** an accessible disclosure. The panel starts hidden; app.js opens and closes it. */
const toggle = (label: string, panel: string) =>
  html`<button type="button" class="toggle" aria-expanded="false" aria-controls="${panel}">${label}</button>`;
const rulesLink = (id: ConnectorId) =>
  html`<a class="rules-link" href="/rules?connector=${id}" aria-label="${`Rules for ${CONNECTOR_NAME[id]}`}">Rules</a>`;

function problemList(problems: Problem[]): Raw | "" {
  return problems.length ? html`<ul class="problems">${problems.map((p) => html`<li>
<span class="dot error" aria-hidden="true"></span>
<p><span class="problem-name">${p.name}</span> <span class="problem-text">${p.text}</span></p>
${popover(p.action, true, p.fix)}
</li>`)}</ul>` : "";
}

function serviceRow(s: Service): Raw {
  const panel = `${s.id}-details`;
  return html`<li class="svc" id="${s.id}">
<div class="svc-head">${s.icon}
<div class="svc-text"><h3>${CONNECTOR_NAME[s.id]}</h3><p class="about">${s.about}</p></div>
<p class="svc-state">${stateStatus(s.state)}${s.count ? (s.details ? toggle(s.count, panel) : html`<span class="count">${s.count}</span>`) : ""}</p>
<div class="svc-actions">${rulesLink(s.id)}${s.state === "new" && s.connect ? popover("Connect", false, s.connect, `Connect ${CONNECTOR_NAME[s.id]}`) : ""}</div>
</div>
${problemList(s.problems)}
${s.details ? html`<div class="svc-panel" id="${panel}" hidden>${s.details}</div>` : ""}
</li>`;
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

interface GoogleAccount { row: EmailAccountRow; problem: Problem | null; gmail: boolean; calendar: Access; drive: Access }

function accountProblem(a: EmailAccountRow, tokenMissing: boolean): Problem | null {
  const fix = (cmd: string, words: string) => html`<p>Run this on the server:</p><p>${command(cmd)}</p><p class="hint">${words}</p>`;
  const reconnect = fix(`warden google reconsent ${a.id}`, "Sign in to Google again with this account. Then Warden checks it.");
  if (a.status === "needs_reconnect") return { name: a.address, text: "Google signed this account out.", action: "Reconnect", fix: reconnect };
  if (tokenMissing) return { name: a.address, text: "Warden has no sign-in for this account.", action: "Reconnect", fix: reconnect };
  if (a.status === "unavailable") return { name: a.address, text: "Warden cannot reach this account.", action: "Check", fix: fix(`warden google check ${a.id}`, "Warden tries the account again.") };
  if (a.tool_blocked) return { name: a.address, text: "Warden paused this account because Gmail changed.", action: "Review",
    fix: fix(`warden google check ${a.id}`, "Look at the changed tools. To accept them, run the same command with --accept.") };
  return null;
}

function googleAccounts(view: ConnectionsView): GoogleAccount[] {
  return view.accounts.map((row) => {
    const calendar = calendarAccessLevel(view.calendar.find((c) => c.account.id === row.id));
    const drive = driveAccessLevel(view.drive.find((d) => d.account.id === row.id));
    const problem = accountProblem(row, calendar === "broken" && row.status !== "needs_reconnect");
    return { row, problem, gmail: problem === null, calendar, drive };
  });
}

/** A Google service: "Connected" when one account can use it. "Needs attention" only when an account that had it is broken. */
function googleState(list: GoogleAccount[], pick: (a: GoogleAccount) => Access | boolean): { state: State; count: string | null } {
  if (!list.length) return { state: "new", count: null };
  const on = list.filter((a) => { const v = pick(a); return v === true || (typeof v === "string" && usable(v)); }).length;
  if (on) return { state: "ok", count: plural(on, "account", "accounts") };
  return { state: list.some((a) => a.problem) ? "error" : "off", count: null };
}

const SCOPE_WORDS: Array<[string, (a: GoogleAccount) => string]> = [
  ["Calendar", (a) => a.calendar === "full" ? "See events, and add events (each one asks you)" : a.calendar === "read" ? "See events only" : "Off"],
  ["Drive", (a) => a.drive === "full" ? "Read files, and change files (each change asks you)" : a.drive === "read" ? "Read files only" : "Off"],
];

function accountLine(a: GoogleAccount, now: number): Raw {
  const chip = (name: string, access: Access | boolean) => access === true || access === "full" ? html`<li>${name}</li>`
    : access === "read" ? html`<li>${name} <span class="note">read only</span></li>` : "";
  const off = [a.calendar === "none" ? "Calendar" : a.calendar === "read" ? "new events" : "", a.drive === "none" ? "Drive" : a.drive === "read" ? "file changes" : ""].filter(Boolean);
  const more = a.problem === null && off.length
    ? html`<p class="hint">To turn on ${off.join(" and ")}, run ${command(`warden google reconsent ${a.row.id}`)} on the server. Tick the boxes on the Google page. Gmail keeps working.</p>` : "";
  return html`<li class="account">
<p class="account-name">${a.row.address}</p>
${a.problem ? html`<p class="account-problem">${stateStatus("error")}<span class="problem-text">${a.problem.text}</span></p>${popover(a.problem.action, true, a.problem.fix)}` : html`<ul class="chips" aria-label="On for this account">${chip("Gmail", a.gmail)}${chip("Calendar", a.calendar)}${chip("Drive", a.drive)}</ul>`}
<details class="more"><summary>Details</summary>
${facts([["Account name", a.row.id], ["Gmail connection", a.row.path === "api" ? "Gmail API" : "Gmail through MCP"], ...SCOPE_WORDS.map(([k, f]): [string, unknown] => [k, f(a)]),
    ["Last checked", when(a.row.checked_at, now)], ["Added", when(a.row.created_at, now)],
    ["Problem", a.row.status === "ok" ? null : a.row.status.replace(/_/g, " ")], ["More information", a.row.status_detail]])}
${more}
</details>
</li>`;
}

const GMAIL_CONNECT = html`<p>Run this on the server:</p><p>${command("warden google connect <address> --id <name>")}</p>
<p class="hint">Give the Gmail address and a short name for the account. Over SSH, add ${command("--paste")}. One Google sign-in also asks for Google Calendar and Google Drive.</p>`;
const upstreamConnect = (id: string) => html`<p>Run this on the server:</p><p>${command(`warden ${id} connect`)}</p>
<p class="hint">Warden opens the sign-in page in the browser. Over SSH, add ${command("--paste")}.</p>`;

function googleServices(list: GoogleAccount[]): Service[] {
  return [
    { id: "gmail", icon: icon("gmail-simple.svg"), about: "Search and read email. Warden never sends email.", ...googleState(list, (a) => a.gmail), problems: [] },
    { id: "google-calendar", icon: icon("googlecalendar-simple.svg"), about: "See events. Each new event asks you first.", ...googleState(list, (a) => a.calendar), problems: [] },
    { id: "google-drive", icon: icon("googledrive-simple.svg"), about: "Read files. Each change asks you, unless a folder rule allows it.", ...googleState(list, (a) => a.drive), problems: [] },
  ];
}

function googleGroup(list: GoogleAccount[], now: number): Raw {
  return html`<section class="group" id="google" aria-labelledby="google-title">
<div class="group-head"><h2 class="section" id="google-title">Google</h2>
<div class="svc-actions">${list.length ? toggle(plural(list.length, "account", "accounts"), "google-accounts") : ""}${popover(list.length ? "Add account" : "Connect", list.length > 0, GMAIL_CONNECT, list.length ? "Add a Google account" : "Connect Google")}</div></div>
<ul class="svcs">${googleServices(list).map(serviceRow)}</ul>
${problemList(list.flatMap((a) => (a.problem ? [a.problem] : [])))}
${list.length ? html`<ul class="accounts" id="google-accounts" hidden>${list.map((a) => accountLine(a, now))}</ul>` : ""}
</section>`;
}

/* Notion, Granola and WhatsApp: one connection each. */

const NOTION_PROBLEM: Record<Exclude<NotionStatus["state"], "ok" | "not_connected">, string> = {
  unreadable: "Warden cannot read its Notion sign-in.",
  not_checked: "Warden has not checked Notion's tools yet.",
  blocked: "Warden paused Notion because one of its tools changed.",
};

function notionService(n: NotionStatus, now: number): Service {
  const base = { id: "notion" as const, icon: icon("notion-simple.svg"), about: "Read pages. Every change asks you first.", connect: upstreamConnect("notion") };
  if (n.state === "not_connected") return { ...base, state: "new", count: null, problems: [] };
  const review = n.hidden.length ? `${plural(n.hidden.length, "new tool is", "new tools are")} hidden until you review ${n.hidden.length === 1 ? "it" : "them"}` : "No new tools";
  const details = facts([["Workspace", n.workspace ?? "not named"], ["Tools that agents can use", n.tools], ["Tool review", review],
    ["Changed tools", n.changed.length ? n.changed.join(", ") : null], ["Hidden tools", n.hidden.length ? n.hidden.join(", ") : null], ["Last review", n.reviewedAt ? when(n.reviewedAt, now) : null]]);
  if (n.state === "ok") return { ...base, state: "ok", count: plural(n.tools, "tool", "tools"), problems: [], details };
  const fix = n.state === "unreadable" ? html`<p>Run this on the server:</p><p>${command("warden notion connect")}</p>`
    : html`<p>Run this on the server:</p><p>${command("warden notion check")}</p><p class="hint">To accept the tools, run ${command("warden notion check --accept")}.</p>`;
  return { ...base, state: "error", count: null, problems: [{ name: n.workspace ?? "Notion", text: NOTION_PROBLEM[n.state], action: n.state === "unreadable" ? "Reconnect" : "Review", fix }] };
}

function granolaService(g: GranolaStatus): Service {
  const base = { id: "granola" as const, icon: icon(CONNECTOR_ICON.granola), about: "Read meeting notes and transcripts. Read only.", connect: upstreamConnect("granola") };
  if (g.state === "not_connected") return { ...base, state: "new", count: null, problems: [] };
  if (g.state === "ok") return { ...base, state: "ok", count: "1 account", problems: [], details: facts([["Tools", "Checked and pinned"]]) };
  const problem: Problem = g.state === "unreadable"
    ? { name: "Granola", text: "Warden cannot read its Granola sign-in.", action: "Reconnect", fix: html`<p>Run this on the server:</p><p>${command("warden granola connect")}</p>` }
    : { name: "Granola", text: "Warden has not checked Granola's tools yet.", action: "Review",
      fix: html`<p>Run this on the server:</p><p>${command("warden granola check")}</p><p class="hint">To accept the tools, run ${command("warden granola check --accept")}.</p>` };
  return { ...base, state: "error", count: null, problems: [problem] };
}

const WHATSAPP_PROBLEM: Record<string, string> = {
  missing: "Warden cannot find your WhatsApp messages.",
  permission: "Warden is not allowed to read your WhatsApp messages.",
  unreadable: "Warden cannot read your WhatsApp messages right now.",
  schema: "Warden cannot read this version of WhatsApp.",
  reader_unavailable: "Warden’s WhatsApp reader is not running.",
};

function whatsappService(wa: ConnectionsView["whatsapp"], now: number): Service {
  const base = { id: "whatsapp" as const, icon: icon("whatsapp-simple.svg"), about: "Search and read chats on this Mac. Read only.",
    connect: html`<p>WhatsApp uses the WhatsApp desktop app on the server. Run this on the server:</p><p>${command("warden setup")}</p>
<p class="hint">Give the WhatsApp reader Full Disk Access in System Settings. Then run ${command("warden service restart")} and ${command("warden whatsapp check")}.</p>` };
  // never set up is "Not set up" with Connect. Only a reader that was set up and now fails needs attention.
  if (!wa.ok && wa.cause === "not_configured") return { ...base, state: "new", count: null, problems: [] };
  if (wa.ok) return { ...base, state: "ok", count: plural(wa.chats, "chat", "chats"), problems: [],
    details: facts([["Newest message", wa.lastMessageAt ? when(wa.lastMessageAt, now) : "none yet"]]) };
  return { ...base, state: "error", count: null, problems: [{ name: "WhatsApp", text: WHATSAPP_PROBLEM[wa.cause] ?? "Warden cannot read WhatsApp.", action: "Check",
    fix: html`<p>Run this on the server:</p><p>${command("warden whatsapp check")}</p>${wa.detail ? html`<p class="hint">${wa.detail}</p>` : ""}` }] };
}

/** the six connectors, in a fixed order. */
export function connectors(view: ConnectionsView, now: number): Service[] {
  return [...googleServices(googleAccounts(view)), notionService(view.notion, now), granolaService(view.granola ?? { state: "not_connected" }), whatsappService(view.whatsapp, now)];
}

const AGENT_APPROVAL: Record<string, string> = {
  owner: "You answer its requests in this app.",
  client: "It asks you in its own app.",
  native: "It asks you with its own prompt.",
};

const UPSTREAM_NAME: Record<ToolChange["upstream"], string> = { granola: "Granola", notion: "Notion", gmail: "Gmail (MCP)" };

/** the tool change settings. A form writes config.yaml (POST /tool-changes, CSRF-checked). Strict by default. */
function trustCard(t: NonNullable<ConnectionsView["trust"]>, now: number, csrf?: string): Raw {
  const choice = (target: string, options: Array<[string, string]>, current: string) => csrf ? html`<form method="post" action="/tool-changes" class="inline">
<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="target" value="${target}">
<select name="mode" aria-label="Tool changes">${options.map(([v, label]) => v === current ? html`<option value="${v}" selected>${label}</option>` : html`<option value="${v}">${label}</option>`)}</select>
<button>Save</button></form>` : html``;
  const own = (value: boolean | undefined) => value === undefined ? "default" : value ? "auto" : "strict";
  const row = (upstream: ToolChange["upstream"], trusted: boolean) => html`<dt>${UPSTREAM_NAME[upstream]}</dt><dd>${trusted
    ? status("allow", "Trusted: changes auto-accepted") : status("ask", "Strict pinning")}${t.modes ? choice(upstream, [["default", "Use the default"], ["auto", "Auto-accept"], ["strict", "Strict"]], own(t.modes[upstream])) : ""}</dd>`;
  return html`<section class="trust">
<p class="hint">When a trusted service changes one of its tools, Warden accepts the change and writes it to the audit log. A missing tool pauses the service, except for Granola, where only the tools that need it pause. New tools stay hidden.</p>
${t.modes ? html`<dl class="facts"><dt>Default for all connectors</dt><dd>${choice("all", [["strict", "Strict"], ["auto", "Auto-accept"]], t.modes.auto ? "auto" : "strict")}</dd></dl>` : ""}
<dl class="facts">${row("granola", t.granola)}${row("notion", t.notion)}${row("gmail", t.gmail)}</dl>
<h3>Tool changes accepted automatically</h3>
${t.accepted.length ? html`<ul class="tool-changes">${t.accepted.map(({ seq, ts, change }) => html`<li><a href="/audit/${seq}">${when(ts, now)}</a>: ${UPSTREAM_NAME[change.upstream]}${change.account ? ` (${change.account})` : ""} changed ${change.changed.join(", ")}${change.hidden_new.length ? `. New hidden tools: ${change.hidden_new.join(", ")}` : ""}</li>`)}</ul>`
    : html`<p class="muted">None yet.</p>`}
<p class="hint">Tool changes are strict by default: a changed tool blocks until you accept it with <code>warden &lt;connector&gt; check --accept</code>. Choose auto-accept for all connectors or for one. The same settings are <code>tool_changes.auto_accept</code> and <code>&lt;connector&gt;.trusted</code> in config.yaml, or <code>warden trust set</code>. Strict works at once. Auto-accept works after <code>warden service restart</code>. Auto-accept applies only to the publisher's own server address.</p>
</section>`;
}

/** Broken accounts: Google addresses, and how many of Notion, Granola and WhatsApp need attention. One Google account counts once. */
export function attentionFacts(view: ConnectionsView, now: number): { google: string[]; other: number } {
  const google = googleAccounts(view).filter((a) => a.problem).map((a) => a.row.address);
  const others = [notionService(view.notion, now), granolaService(view.granola ?? { state: "not_connected" }), whatsappService(view.whatsapp, now)];
  return { google, other: others.filter((s) => s.state === "error").length };
}

/** The number of broken accounts. One Google account counts once, not under Gmail, Calendar and Drive. the overview uses it too. */
export function needAttention(view: ConnectionsView, now: number): number {
  const a = attentionFacts(view, now);
  return a.google.length + a.other;
}

/** "1 Google account needs attention" when every broken account is a Google account; otherwise "N account(s) need attention". */
export function attentionNoun(google: number, other: number): string {
  const n = google + other;
  if (other === 0 && google > 0) return n === 1 ? "Google account needs attention" : "Google accounts need attention";
  return n === 1 ? "account needs attention" : "accounts need attention";
}

/** a summary, the Google group, the other connectors, then the agents. */
export function connectionsPage(view: ConnectionsView, now: number, csrf?: string): Raw {
  const google = googleAccounts(view);
  const others = [notionService(view.notion, now), granolaService(view.granola ?? { state: "not_connected" }), whatsappService(view.whatsapp, now)];
  const all = [...googleServices(google), ...others];
  const connected = all.filter((s) => s.state === "ok").length;
  const attention = attentionFacts(view, now);
  const broken = attention.google.length + attention.other;
  return html`<h1>Connections</h1>
<p class="lead">The places your agents can look, and the agents that ask.</p>
<ul class="tally" aria-label="Summary"><li>${status("allow", "")}<strong>${connected}</strong> of ${all.length} connected</li>${broken
    ? html`<li>${status("error", "")}<strong>${broken}</strong> ${attentionNoun(attention.google.length, attention.other)}</li>` : ""}</ul>
${googleGroup(google, now)}
<section class="group" aria-labelledby="more-title">
<h2 class="section" id="more-title">More connections</h2>
<ul class="svcs">${others.map(serviceRow)}</ul>
</section>
<section class="group" aria-labelledby="agents-title">
<h2 class="section" id="agents-title">Agents</h2>
${view.agents.length ? html`<ul class="agents">${view.agents.map((a) => html`<li class="agent">
<p class="account-name">${agentName(a.id)}</p>
<p class="about">${AGENT_APPROVAL[a.approval_mode] ?? "It asks before it gets anything."}${a.chat_approval ? " It can also ask in the chat." : ""}</p>
<details class="more"><summary>Details</summary>
${facts([["Agent ID", a.id], ["Approval mode", a.approval_mode], ["Chat approval", a.chat_approval ? "on" : "off"], ["Added", when(a.created_at, now)]])}
</details></li>`)}</ul>` : html`<p class="muted">No agent has connected yet.</p>`}
</section>
${view.trust ? html`<section class="group" aria-labelledby="trust-title"><h2 class="section" id="trust-title">Tool changes</h2>
${trustCard(view.trust, now, csrf)}</section>` : ""}`;
}

/* ---------- Activity ---------- */

export const AUDIT_KINDS = { all: "Everything", requests: "Requests", approvals: "Approvals", denials: "Blocked", rules: "Rule changes" } as const;
export type AuditKind = keyof typeof AUDIT_KINDS;
export { auditKind };

const TONE: Record<EntryKind, string> = { requests: "", approvals: "allow", denials: "deny", rules: "ask" };
const tagOf = (entry: AuditEntry, wait?: WaitLookup) => {
  const tag = resultTag(entry, wait);
  return tag ? html`<span class="tag ${tag.tone}">${tag.text}</span>` : "";
};

/** grouped is the default view. flat lists every entry on its own row, as before. */
export type AuditView = "grouped" | "flat";
type AuditFilter = { kind: AuditKind; agent: string; limit: number; view: AuditView };

const entryRow = ({ seq, entry }: { seq: number; entry: AuditEntry }, now: number, names?: ChatNames, wait?: WaitLookup) => html`<li class="entry"><a href="/audit/${seq}">
<span class="dot ${TONE[auditKind(entry)]}" aria-hidden="true"></span>
<span class="what">${headline(entry, names)}</span>
<span class="meta">${when(eventTime(entry), now)}${tagOf(entry, wait)}</span></a></li>`;

/** related entries behind one summary row. A native details element opens it, so it needs no script. */
function groupRow(rows: Array<{ seq: number; entry: AuditEntry }>, now: number, names?: ChatNames, wait?: WaitLookup): Raw {
  if (rows.length === 1) return entryRow(rows[0]!, now, names, wait);
  const newest = rows[0]!.entry;
  const oldest = rows[rows.length - 1]!.entry;
  const tag = groupTag(rows.map((r) => r.entry), wait);
  const tools = [...new Set(rows.map((r) => toolName(r.entry.tool)).reverse())].join(", ");
  const started = relativeTime(eventTime(oldest), now) !== relativeTime(eventTime(newest), now) ? html`<span>started ${when(eventTime(oldest), now)}</span>` : "";
  return html`<li class="entry thread"><details><summary>
<span class="dot ${tag?.tone ?? ""}" aria-hidden="true"></span>
<span class="what">${headline(oldest, names)}</span>
<span class="meta">${when(eventTime(newest), now)}${tag ? html`<span class="tag ${tag.tone}">${tag.text}</span>` : ""}</span>
<span class="meta sub"><span class="count">${rows.length} entries</span><span>${agentName(newest.agent)}</span><span>${tools}</span>${started}</span>
</summary>
<ol class="feed">${rows.map((r) => entryRow(r, now, names, wait))}</ol>
</details></li>`;
}

/**
 * how long a burst took, from its oldest to its newest entry. Whole minutes round down. Below 1 minute it says
 * "under 1 min". An exact number of minutes says "5 min" or "1h 30 min". Any time past the whole minutes adds "over":
 * "over 5 min", "over 1h 30 min".
 */
export function spanText(rows: Array<{ entry: AuditEntry }>): string {
  const ms = Date.parse(eventTime(rows[0]!.entry)) - Date.parse(eventTime(rows[rows.length - 1]!.entry));
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "under 1 min";
  const h = Math.floor(min / 60);
  const text = h ? (min % 60 ? `${h}h ${min % 60} min` : `${h}h`) : `${min} min`;
  return ms > min * 60_000 ? `over ${text}` : text;
}

/**
 * a burst of repeat entries behind one summary row. The line names only the agent, the action and the source
 * type. The row shows the count and the span from the oldest to the newest entry. The details element is as.
 */
function burstRow(rows: Array<{ seq: number; entry: AuditEntry }>, now: number, names?: ChatNames, wait?: WaitLookup): Raw {
  const newest = rows[0]!.entry;
  const oldest = rows[rows.length - 1]!.entry;
  const tag = groupTag(rows.map((r) => r.entry), wait);
  // One label when both ends read the same, such as "4 days ago".
  const range = relativeTime(eventTime(oldest), now) === relativeTime(eventTime(newest), now)
    ? when(eventTime(newest), now)
    : html`${when(eventTime(oldest), now)} to ${when(eventTime(newest), now)}`;
  return html`<li class="entry thread burst"><details><summary>
<span class="dot ${tag?.tone ?? ""}" aria-hidden="true"></span>
<span class="what">${burstSummary(rows.map((r) => r.entry))}</span>
<span class="meta">${when(eventTime(newest), now)}${tag ? html`<span class="tag ${tag.tone}">${tag.text}</span>` : ""}</span>
<span class="meta sub"><span class="count">${rows.length} entries</span><span class="span">${range}</span><span>${spanText(rows)}</span></span>
</summary>
<ol class="feed">${rows.map((r) => entryRow(r, now, names, wait))}</ol>
</details></li>`;
}

/** the link to the other view keeps the filters. */
function viewLink(filter: AuditFilter, view: AuditView, label: string): Raw {
  const q = new URLSearchParams({ kind: filter.kind, agent: filter.agent, limit: String(filter.limit) });
  if (view === "flat") q.set("view", "flat");
  return html`<a href="/audit?${q.toString()}"${filter.view === view ? raw(' aria-current="page"') : ""}>${label}</a>`;
}

export function auditPage(rows: Array<{ seq: number; entry: AuditEntry }>, filter: AuditFilter,
  agents: string[], chain: { ok: boolean; brokenAt?: number }, now: number, names?: ChatNames, wait?: WaitLookup): Raw {
  const flat = filter.view === "flat";
  return html`<h1>Activity</h1>
<p class="${chain.ok ? "hint" : "flash error"}">${chain.ok ? "Everything your agents did is listed here. Nobody has changed the log." : `Warning: the log was changed near entry ${chain.brokenAt}.`}</p>
<form method="get" action="/audit" class="filters">
<label>Show <select name="kind">${Object.entries(AUDIT_KINDS).map(([k, label]) => html`<option value="${k}"${selected(filter.kind === k)}>${label}</option>`)}</select></label>
<label>Who <select name="agent"><option value="">Everyone</option>${agents.map((a) => html`<option value="${a}"${selected(filter.agent === a)}>${agentName(a)}</option>`)}</select></label>
<label>How many <select name="limit">${[50, 100, 200, 500].map((n) => html`<option${selected(filter.limit === n)}>${n}</option>`)}</select></label>
${flat ? html`<input type="hidden" name="view" value="flat">` : ""}<div class="form-actions"><button>Show</button></div>
</form>
<p class="view-switch"><span>View</span>${viewLink(filter, "grouped", "Grouped")}${viewLink(filter, "flat", "Every entry")}</p>
${rows.length ? html`<ol class="feed">${flat ? rows.map((r) => entryRow(r, now, names, wait)) : activityGroups(rows).map((g) => g.kind === "burst" ? burstRow(g.rows, now, names, wait) : groupRow(g.rows, now, names, wait))}</ol>`
    : html`<p class="muted empty">Nothing here yet.</p>`}`;
}

function snapshotLine(label: string, s: { agent: string; resource: string; operation: string; decision: "allow" | "ask" | "deny"; note: string | null }, names?: ChatNames): Raw {
  return html`<dt>${label}</dt><dd>${ruleSentence(s, names)}.${s.note ? html`<br><span class="muted">Note: ${s.note}</span>` : ""}</dd>`;
}

/**
 * the entry page already shows Expired and Recorded when expired_at is set, so the raw
 * "Expired at <ISO>" note is hidden. An older expiry entry with that note and no expired_at still
 * shows a readable time. Any other note is unchanged.
 */
function entryNote(entry: AuditEntry): Raw | string {
  if (!entry.note) return "";
  const match = /^Expired at (\S+)$/.exec(entry.note);
  const iso = match?.[1];
  if (iso && !Number.isNaN(Date.parse(iso))) {
    if (entry.expired_at) return "";
    return html`<p class="muted">Expired at ${fullTime(iso)}</p>`;
  }
  return html`<p class="muted">${entry.note}</p>`;
}

export function auditEntryPage(seq: number, entry: AuditEntry, now: number, names?: ChatNames, wait?: WaitLookup): Raw {
  const r = entry.rule;
  const args = entry.args ?? {};
  const search = typeof args.query === "string" && args.query ? args.query : null;
  const from = typeof args.from === "string" && args.from ? args.from : null;
  return html`<p class="back"><a href="/audit">← Back to activity</a></p>
<h1 class="sentence-title">${headline(entry, names)}</h1>
<p class="meta-line">${when(eventTime(entry), now)}${tagOf(entry, wait)}</p>
<section class="card">
<dl class="facts wide">
<dt>Who</dt><dd>${agentName(entry.agent)}</dd>
${eventTime(entry) !== entry.ts ? html`<dt>Expired</dt><dd>${fullTime(eventTime(entry))}</dd>
<dt>Recorded</dt><dd>${fullTime(entry.ts)}</dd>` : html`<dt>When</dt><dd>${fullTime(entry.ts)}</dd>`}
${r ? html`${r.before ? snapshotLine("Before", r.before, names) : ""}${r.after ? snapshotLine("Now", r.after, names) : ""}` : html`
${entry.question ? html`<dt>It asked</dt><dd>${entry.question}</dd>` : ""}
${search ? html`<dt>Search words</dt><dd>${search}</dd>` : ""}
${from ? html`<dt>From</dt><dd>${from}</dd>` : ""}
${entry.purpose ? html`<dt>Reason given</dt><dd>${entry.purpose}</dd>` : ""}
<dt>Result</dt><dd>${statusText(entry.status)}</dd>
${entry.approval_path !== "none" ? html`<dt>Approval</dt><dd>${APPROVAL_PATH[entry.approval_path]}${entry.weak ? " The agent could answer for you." : ""}</dd>` : ""}`}
</dl>
${entry.items.length ? html`<h2>What it covers</h2>
<ul class="parts">${entry.items.map((i) => html`<li><strong>${targetPhrase(i.resource, names)}</strong>
<span class="muted">${itemDecisionText(i)}. ${outcomeText(i.outcome)}.</span></li>`)}</ul>` : ""}
${entryNote(entry)}
<details class="more"><summary>Details</summary>
${facts([["Entry", seq], ["Tool", entry.tool], ["Status code", entry.status], ["Request", entry.request_id], ["Task", entry.task_id], ["Agent ID", entry.agent],
      ["Source", entry.source], ["Approval path", entry.approval_path],
      ...Object.entries(args).filter(([k]) => k !== "query" && k !== "from").map(([k, v]): [string, unknown] => [`Option ${k}`, v === null ? null : String(v)]),
      ...entry.items.map((i, n): [string, unknown] => [`Item ${n + 1}`, `${i.resource} · ${i.decision} · ${i.outcome} · ${i.rule}${i.rule_source ? ` (${i.rule_source})` : ""}`]),
      ...(r ? [["Rule", r.id] as [string, unknown]] : [])])}
</details>
</section>`;
}

/* ---------- Rules ---------- */

const OPERATIONS = [["*", "Any kind of request"], ["search", "Searching"], ["read", "Opening and reading"], ["digest", "Getting a digest"], ["transcript", "Reading transcripts"], ["private_notes", "Reading private notes"],
  ["create", "Adding (Notion pages, calendar events or Drive files)"], ["update", "Changing (Notion or Drive files)"], ["move", "Moving (Notion or Drive files)"], ["comment", "Commenting (Notion)"], ["delete", "Deleting (Notion)"]] as const;

interface RuleFormValues { agent: string; decision: string; operation: string; note: string }
type Decision = "allow" | "deny" | "ask";
const asDecision = (value: string): Decision => (value === "deny" || value === "ask" ? value : "allow");

const decisionSelect = (value: string) => html`<label class="word"><span class="sr">What Warden does</span><select name="decision">${(["allow", "deny", "ask"] as const).map((d) => html`<option value="${d}"${selected(value === d)}>${DECISION_PHRASE[d]}</option>`)}</select></label>`;
const agentSelect = (value: string, agents: string[]) => html`<label class="word"><span class="sr">Which agent</span><select name="agent">
<option value="*"${selected(value === "*" || value === "")}>any agent</option>${[...new Set([...agents, ...(value && value !== "*" ? [value] : [])])].map((a) => html`<option value="${a}"${selected(value === a)}>${agentName(a)}</option>`)}</select></label>`;
/** the verb between the agent and the target. app.js changes it when the decision, the operation or the target type changes. */
const verbGlue = (decision: string, operation: string, vault: boolean, source: VerbSource | null = null) =>
  html`<span class="glue" id="verb" data-verbs="${JSON.stringify(verbTable())}"${vault ? raw(" data-vault") : ""}${source ? raw(` data-source="${source}"`) : ""}>${verbPhrase(asDecision(decision), vault ? "*" : operation, vault, source)}</span>`;

function extraFields(rule: RuleFormValues, withOperation: boolean): Raw {
  return html`<label><span>Note <span class="optional">(optional)</span></span><input name="note" value="${rule.note}" maxlength="200" placeholder="A reminder for yourself, such as Bank"></label>
${withOperation ? html`<details class="more options"${rule.operation !== "*" ? raw(" open") : ""}><summary>More options</summary>
<label id="op-field">Only apply when the agent is <select name="operation">${OPERATIONS.map(([o, label]) => html`<option value="${o}"${selected(rule.operation === o)}>${label}</option>`)}</select></label></details>`
    : html`<input type="hidden" name="operation" value="*">`}`;
}

/**
 * the Google Drive access section. Without a rule an agent has no access to Drive.
 * "Allow a folder" makes an allow rule for the folder (any kind of request). It covers the folder and every subfolder.
 * "Full Drive access" makes an allow rule for all of Drive. It is off until the owner turns it on.
 */
function driveAccess(rules: RuleRow[], agents: string[], csrf: string, names: ChatNames, deleteForm: (r: RuleRow) => Raw, state: DriveForm): Raw {
  const owner = rules.filter((r) => r.source === "owner");
  const folders = owner.filter((r) => FOLDER_URI.test(r.resource) && r.operation === "*" && r.decision === "allow");
  const full = owner.filter((r) => r.resource === ALL_DRIVE && r.operation === "*" && r.decision === "allow");
  const known = [...names].filter(([resource, v]) => FOLDER_URI.test(resource) && v.kind === "folder").map(([, v]) => v.name);
  const who = (r: RuleRow) => (r.agent === "*" ? "Any agent" : agentName(r.agent));
  return html`<h2 class="section">Google Drive access</h2>
<p class="lead">Agents have no access to your Google Drive until you allow a folder here. An allowed folder includes every folder inside it.
A folder that you do not allow stays closed, and so do its subfolders, unless you allow a subfolder too. Changes to files still ask you.</p>
<form method="post" action="/drive/access/folder" class="card builder">${csrfField(csrf)}
<h3>Allow a folder</h3>
<div class="sentence">
${agentSelect(state.agent, agents)}
<label class="word grow"><span class="sr">Folder name or link</span><input name="folder" value="${state.folder}" placeholder="Folder name or link, such as Finance" list="drive-folders" autocomplete="off"></label>
<datalist id="drive-folders">${known.map((n) => html`<option value="${n}">`)}</datalist>
</div>
<div class="form-actions"><button>Allow this folder</button></div>
</form>
${folders.length ? html`<ul class="rules">${folders.map((r) => html`<li class="rule">
<span class="dot allow" aria-hidden="true"></span>
<div class="rule-text"><p class="sentence-line">${who(r)} can use ${targetPhrase(r.resource, names)}, and the folders inside it.</p></div>
<div class="actions">${deleteForm(r)}</div></li>`)}</ul>`
    : html`<p class="muted empty">No folder is allowed. No agent can use your Google Drive.</p>`}
<section class="card" id="drive-full">
<h3>Full Drive access <span class="tag ${full.length ? "deny" : "ok"}">${full.length ? "On" : "Off"}</span></h3>
<p class="hint">This is an option. It is off by default. When it is on, the agent can reach every file and folder in your Google Drive, including shared drives and files that others shared with you.
Folders that you block with a “never” rule stay blocked. Changes to files still ask you.</p>
${full.length ? html`<ul class="rules">${full.map((r) => html`<li class="rule">
<span class="dot allow" aria-hidden="true"></span>
<div class="rule-text"><p class="sentence-line">Full Drive access is on for ${who(r).toLowerCase()}.</p></div>
<div class="actions"><form method="post" action="/rules/${r.id}/delete" class="inline" data-confirm="Turn off full Drive access for ${who(r)}?">${csrfField(csrf)}<button>Turn off</button></form></div></li>`)}</ul>` : ""}
<form method="post" action="/drive/access/full" class="inline-form" data-confirm="Give this agent access to all of your Google Drive?">${csrfField(csrf)}
${agentSelect(state.agent, agents)}
<button class="danger">Turn on full Drive access</button>
</form>
</section>
<p class="hint">A rule for one file never opens it. It only changes what Warden does with a file inside an allowed folder.</p>`;
}

export interface DriveForm { agent: string; folder: string }

/** the connector of a rule target, for the Rules page filter. Labels and vault items belong to no connector. */
const CONNECTOR_OF_KIND: Array<[string, ConnectorId]> = [["email-", "gmail"], ["gcal-", "google-calendar"], ["gdrive-", "google-drive"], ["notion-", "notion"], ["granola-", "granola"], ["whatsapp-", "whatsapp"]];
export const connectorOf = (resource: string): ConnectorId | null => {
  const kind = kindOf(resource);
  return CONNECTOR_OF_KIND.find(([prefix]) => kind.startsWith(prefix))?.[1] ?? null;
};
/** The first target type in the rule form when the page shows one connector. */
const FIRST_KIND: Record<ConnectorId, string> = { gmail: "email-address", "google-calendar": "gcal-calendar", "google-drive": "gdrive-folder", notion: "notion-page", granola: "granola-folder", whatsapp: "whatsapp-chat" };

export function rulesPage(rules: RuleRow[], agents: string[], csrf: string, now: number,
  form?: { kind: string; target: string; agent: string; decision: string; operation: string; note: string }, names?: ChatNames, drive: DriveForm = { agent: "*", folder: "" },
  connector?: ConnectorId): Raw {
  // /rules?connector=<id> shows only the rules of one connector. The Connections page links here.
  const shown = connector ? rules.filter((r) => connectorOf(r.resource) === connector) : rules;
  const owner = shown.filter((r) => r.source === "owner");
  const grants = shown.filter((r) => r.source === "grant");
  const f = form ?? { kind: connector ? FIRST_KIND[connector] : "email-address", target: "", agent: "*", decision: "allow", operation: "*", note: "" };
  const deleteForm = (r: RuleRow) => html`<form method="post" action="/rules/${r.id}/delete" class="inline" data-confirm="${`Delete this rule? ${ruleSentence(r, names)}.`}">${csrfField(csrf)}<button class="danger">Delete</button></form>`;
  return html`<h1>Rules</h1>
<p class="lead">Rules decide what your agents get without asking you. Agents can only ask for a one-time OK. They cannot make rules.</p>
${connector ? html`<p class="filter-note" role="status">${status("ask", "")}Only the rules for <strong>${CONNECTOR_NAME[connector]}</strong>. <a href="/rules">Show all rules</a></p>` : ""}
${!connector || connector === "google-drive" ? driveAccess(rules, agents, csrf, names ?? new Map(), deleteForm, drive) : ""}
<h2 class="section">Add a rule</h2>
<form method="post" action="/rules" class="card builder">${csrfField(csrf)}
<div class="sentence">
${decisionSelect(f.decision)}
${agentSelect(f.agent, agents)}
${verbGlue(f.decision, f.operation, f.kind === "vault", f.kind.startsWith("gcal-") ? "gcal" : f.kind.startsWith("gdrive-") ? "gdrive" : null)}
<label class="word"><span class="sr">What it covers</span><select name="kind" id="kind">${Object.entries(TARGET_FORM).map(([k, v]) => html`<option value="${k}" data-ask="${v.ask}" data-placeholder="${v.placeholder}"${selected(f.kind === k)}>${v.phrase}</option>`)}</select></label>
<label class="word grow" id="target-field"><span class="sr">Which one</span><input name="target" value="${f.target}" placeholder="${TARGET_FORM[f.kind as keyof typeof TARGET_FORM]?.placeholder ?? ""}" autocomplete="off"></label>
</div>
${extraFields(f, true)}
<div class="form-actions"><button>Add rule</button></div>
</form>
<h2 class="section">Your rules</h2>
${owner.length ? html`<ul class="rules">${owner.map((r) => html`<li class="rule">
<span class="dot ${r.decision}" aria-hidden="true"></span>
<div class="rule-text"><p class="sentence-line">${ruleSentence(r, names)}.</p>
<p class="muted small">${r.note ? html`${r.note} · ` : ""}Added ${when(r.created_at, now)}</p></div>
<div class="actions"><a class="button quiet" href="/rules/${r.id}/edit">Edit</a>${deleteForm(r)}</div></li>`)}</ul>`
    : html`<p class="muted empty">${connector ? `No rules for ${CONNECTOR_NAME[connector]} yet.` : "No rules yet."} Warden asks you every time.</p>`}
${grants.length ? html`<h2 class="section">Older permissions</h2>
<p class="hint">Earlier versions of Warden saved these when you chose “Always allow”. Warden no longer does this. You can remove them.</p>
<ul class="rules">${grants.map((r) => html`<li class="rule">
<span class="dot ${r.decision}" aria-hidden="true"></span>
<div class="rule-text"><p class="sentence-line">${ruleSentence(r, names)}.</p><p class="muted small">Added ${when(r.created_at, now)}</p></div>
<div class="actions">${deleteForm(r)}</div></li>`)}</ul>` : ""}`;
}

export function editRulePage(rule: RuleRow, agents: string[], csrf: string, input?: RuleFormValues, names?: ChatNames): Raw {
  const v = input ?? { agent: rule.agent, decision: rule.decision, operation: rule.operation, note: rule.note ?? "" };
  const withOperation = takesOperation(rule.resource);
  return html`<p class="back"><a href="/rules">← Back to rules</a></p>
<h1>Change a rule</h1>
<p class="lead">Now: ${ruleSentence(rule, names)}.</p>
<form method="post" action="/rules/${rule.id}" class="card builder">${csrfField(csrf)}
<div class="sentence">
${decisionSelect(v.decision)}
${agentSelect(v.agent, agents)}
${verbGlue(v.decision, v.operation, !withOperation, verbSourceOf(rule.resource))}
<span class="phrase">${targetPhrase(rule.resource, names)}</span>
</div>
${extraFields(v, withOperation)}
<p class="hint">To cover something else, add a new rule and delete this one.</p>
<div class="form-actions"><button>Save</button> <a class="button quiet" href="/rules">Cancel</a></div>
</form>`;
}
