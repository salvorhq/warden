import type { ToolChange } from "../../audit.js";
import type { AgentRow } from "../../agents.js";
import type { GranolaStatus, NotionStatus } from "../../app.js";
import type { CalendarAccess } from "../../calendar/accounts.js";
import type { DriveAccess } from "../../drive/accounts.js";
import type { EmailAccountRow } from "../../messages/email/accounts.js";
import type { CheckResult } from "../../messages/types.js";
import type { AssetUrls } from "../asset-urls.js";
import { html, type Raw } from "../html-core.js";
import { agentName, when } from "../words.js";
import { selected, status, facts, command, plural } from "./shared.js";

/* ---------- Connections ---------- */
// The page with the asset URLs as an argument. No disk read. ./connections.ts keeps the old import path and calls.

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
const stateStatus = (s: State) => status(s === "ok" ? "allow" : s === "error" ? "error" : "", STATE_TEXT[s]);

/** An exception: something that was set up and is now broken. It shows under the connector, also when the accounts are collapsed. */
interface Problem { name: unknown; text: string; action: string; fix: Raw }

/** one row for each connector. Healthy accounts get no sentence. */
export interface ServiceRow {
  id: ConnectorId;
  /** The file name of the icon under /static/. The row asks the AssetManifest for its URL. */
  iconFile: string;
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
  gmail: "v3-gmail.svg", "google-calendar": "v3-calendar.svg", "google-drive": "v3-drive.svg",
  notion: "v3-notion.svg", granola: "v3-granola.svg", whatsapp: "v3-whatsapp.svg",
};
export const icon = (file: string, assets: AssetUrls) => html`<span class="tile"><img src="${assets.url(file)}" width="20" height="20" alt=""></span>`;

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
<p>${p.action === "Reconnect" ? html`<span class="pill amber">Sign in again</span> ` : ""}<span class="problem-name">${p.name}</span> <span class="problem-text">${p.text}</span></p>
${popover(p.action, true, p.fix)}
</li>`)}</ul>` : "";
}

function serviceRow(s: ServiceRow, assets: AssetUrls): Raw {
  const panel = `${s.id}-details`;
  return html`<li class="svc" id="${s.id}">
<div class="svc-head">${icon(s.iconFile, assets)}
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

function googleServices(list: GoogleAccount[]): ServiceRow[] {
  return [
    { id: "gmail", iconFile: CONNECTOR_ICON["gmail"], about: "Search and read email. Warden never sends email.", ...googleState(list, (a) => a.gmail), problems: [] },
    { id: "google-calendar", iconFile: CONNECTOR_ICON["google-calendar"], about: "See events. Each new event asks you first.", ...googleState(list, (a) => a.calendar), problems: [] },
    { id: "google-drive", iconFile: CONNECTOR_ICON["google-drive"], about: "Read files. Each change asks you, unless a folder rule allows it.", ...googleState(list, (a) => a.drive), problems: [] },
  ];
}

function googleGroup(list: GoogleAccount[], now: number, assets: AssetUrls): Raw {
  return html`<section class="group" id="google" aria-labelledby="google-title">
<div class="group-head"><h2 class="section" id="google-title">Google</h2>
<div class="svc-actions">${list.length ? toggle(plural(list.length, "account", "accounts"), "google-accounts") : ""}${popover(list.length ? "Add account" : "Connect", list.length > 0, GMAIL_CONNECT, list.length ? "Add a Google account" : "Connect Google")}</div></div>
<ul class="svcs">${googleServices(list).map((row) => serviceRow(row, assets))}</ul>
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

function notionService(n: NotionStatus, now: number): ServiceRow {
  const base = { id: "notion" as const, iconFile: CONNECTOR_ICON["notion"], about: "Read pages. Every change asks you first.", connect: upstreamConnect("notion") };
  if (n.state === "not_connected") return { ...base, state: "new", count: null, problems: [] };
  const review = n.hidden.length ? `${plural(n.hidden.length, "new tool is", "new tools are")} hidden until you review ${n.hidden.length === 1 ? "it" : "them"}` : "No new tools";
  const details = facts([["Workspace", n.workspace ?? "not named"], ["Tools that agents can use", n.tools], ["Tool review", review],
    ["Changed tools", n.changed.length ? n.changed.join(", ") : null], ["Hidden tools", n.hidden.length ? n.hidden.join(", ") : null], ["Last review", n.reviewedAt ? when(n.reviewedAt, now) : null]]);
  if (n.state === "ok") return { ...base, state: "ok", count: plural(n.tools, "tool", "tools"), problems: [], details };
  const fix = n.state === "unreadable" ? html`<p>Run this on the server:</p><p>${command("warden notion connect")}</p>`
    : html`<p>Run this on the server:</p><p>${command("warden notion check")}</p><p class="hint">To accept the tools, run ${command("warden notion check --accept")}.</p>`;
  return { ...base, state: "error", count: null, problems: [{ name: n.workspace ?? "Notion", text: NOTION_PROBLEM[n.state], action: n.state === "unreadable" ? "Reconnect" : "Review", fix }] };
}

function granolaService(g: GranolaStatus): ServiceRow {
  const base = { id: "granola" as const, iconFile: CONNECTOR_ICON.granola, about: "Read meeting notes and transcripts. Read only.", connect: upstreamConnect("granola") };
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

function whatsappService(wa: ConnectionsView["whatsapp"], now: number): ServiceRow {
  const base = { id: "whatsapp" as const, iconFile: CONNECTOR_ICON["whatsapp"], about: "Search and read chats on this Mac. Read only.",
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
export function connectors(view: ConnectionsView, now: number): ServiceRow[] {
  return [...googleServices(googleAccounts(view)), notionService(view.notion, now), granolaService(view.granola ?? { state: "not_connected" }), whatsappService(view.whatsapp, now)];
}

const AGENT_APPROVAL: Record<string, string> = {
  owner: "You answer its requests in this app.",
  client: "It asks you in its own app.",
  native: "It asks you with its own prompt.",
};

const UPSTREAM_NAME: Record<ToolChange["upstream"], string> = { granola: "Granola", notion: "Notion", gmail: "Gmail (MCP)" };

/** the tool change settings. A form writes config.yaml (POST /tool-changes, CSRF-checked). Strict by default. */
export function trustControls(t: Omit<NonNullable<ConnectionsView["trust"]>, "accepted">, csrf?: string): Raw {
  const choice = (target: string, options: Array<[string, string]>, current: string) => csrf ? html`<form method="post" action="/tool-changes" class="inline">
<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="target" value="${target}">
<select name="mode" aria-label="Tool changes for ${target}">${options.map(([v, label]) => v === current ? html`<option value="${v}" selected>${label}</option>` : html`<option value="${v}">${label}</option>`)}</select>
<button>Save</button></form>` : html``;
  const own = (value: boolean | undefined) => value === undefined ? "default" : value ? "auto" : "strict";
  const row = (upstream: ToolChange["upstream"], trusted: boolean) => html`<dt>${UPSTREAM_NAME[upstream]}</dt><dd>${trusted
    ? status("allow", "Trusted: changes auto-accepted") : status("ask", "Strict pinning")}${t.modes ? choice(upstream, [["default", "Use the default"], ["auto", "Auto-accept"], ["strict", "Strict"]], own(t.modes[upstream])) : ""}</dd>`;
  return html`<section class="trust">
<p class="hint">When a trusted service changes one of its tools, Warden accepts the change and writes it to the audit log. A missing tool pauses the service, except for Granola, where only the tools that need it pause. New tools stay hidden.</p>
${t.modes ? html`<dl class="facts"><dt>Default for all connectors</dt><dd>${choice("all", [["strict", "Strict"], ["auto", "Auto-accept"]], t.modes.auto ? "auto" : "strict")}</dd></dl>` : ""}
<dl class="facts">${row("granola", t.granola)}${row("notion", t.notion)}${row("gmail", t.gmail)}</dl>
<p class="hint">Tool changes are strict by default: a changed tool blocks until you accept it with <code>warden &lt;connector&gt; check --accept</code>. Choose auto-accept for all connectors or for one. The same settings are <code>tool_changes.auto_accept</code> and <code>&lt;connector&gt;.trusted</code> in config.yaml, or <code>warden trust set</code>. Strict works at once. Auto-accept works after <code>warden service restart</code>. Auto-accept applies only to the publisher's own server address.</p>
</section>`;
}

function trustHistory(t: NonNullable<ConnectionsView["trust"]>, now: number): Raw {
  return html`<h3>Tool changes accepted automatically</h3>
${t.accepted.length ? html`<ul class="tool-changes">${t.accepted.map(({ seq, ts, change }) => html`<li><a href="/audit/${seq}">${when(ts, now)}</a>: ${UPSTREAM_NAME[change.upstream]}${change.account ? ` (${change.account})` : ""} changed ${change.changed.join(", ")}${change.hidden_new.length ? `. New hidden tools: ${change.hidden_new.join(", ")}` : ""}</li>`)}</ul>`
    : html`<p class="muted">None yet.</p>`}`;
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
/** `assets` gives the URL of each icon. ./connections.ts keeps the old call with the package files as the default. */
export function connectionsPage(view: ConnectionsView, now: number, csrf: string | undefined, assets: AssetUrls, drive?: Raw): Raw {
  const google = googleAccounts(view);
  const others = [notionService(view.notion, now), granolaService(view.granola ?? { state: "not_connected" }), whatsappService(view.whatsapp, now)];
  const all = [...googleServices(google), ...others];
  const connected = all.filter((s) => s.state === "ok").length;
  const attention = attentionFacts(view, now);
  const broken = attention.google.length + attention.other;
  return html`<h1>Integrations</h1>
<ul class="tally" aria-label="Summary"><li>${status("allow", "")}<strong>${connected}</strong> of ${all.length} connected</li>${broken
    ? html`<li>${status("error", "")}<strong>${broken}</strong> ${attentionNoun(attention.google.length, attention.other)}</li>` : ""}</ul>
${googleGroup(google, now, assets)}
${drive ? html`<details class="card drive"><summary>Manage Google Drive access</summary>${drive}</details>` : ""}
<section class="group" aria-labelledby="more-title">
<h2 class="section" id="more-title">Other integrations</h2>
<ul class="svcs">${others.map((row) => serviceRow(row, assets))}</ul>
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
${trustControls(view.trust, csrf)}${trustHistory(view.trust, now)}</section>` : ""}`;
}
