import type { AgentIdentity } from "../../agent-clients.js";
import type { AuditEntry } from "../../audit.js";
import { activityDecisions, activityGroups, activityGroupTag, activityTag, APPROVAL_PATH, askedOwner, auditKind, burstSummary, entryAgents, eventTime, groupActivity, groupKey, headline, itemDecisionText, outcomeText, statusText, partlyAllowed, partlyApproved, toolName, weakChat, type EntryKind, type WaitLookup } from "../activity.js";
import { glyph, html, raw, type Raw } from "../html-core.js";
import { ACTIVITY_SERVICES, SERVICE_NAME, serviceOfEntry, type ServiceId } from "../services.js";
import { agentNames, fullTime, relativeTime, ruleSentence, targetPhrase, when, type AgentNamer, type ChatNames } from "../words.js";
import { facts, flow, pill, selected } from "./shared.js";

/* ---------- Activity ---------- */

export const AUDIT_KINDS = { all: "Everything", requests: "Requests", approvals: "Approvals", denials: "Blocked", partial: "Partially allowed", rules: "Rule changes" } as const;
export type AuditKind = keyof typeof AUDIT_KINDS;
export { auditKind };

/** The "Kind" filter. An answer that approved one item and denied another is an approval and a denial. A partial delivery stays one while another item waits. */
export const matchesKind = (entry: AuditEntry, kind: AuditKind, wait?: WaitLookup): boolean =>
  kind === "all" || auditKind(entry, wait) === kind || ((kind === "approvals" || kind === "denials") && partlyApproved(entry)) || (kind === "partial" && partlyAllowed(entry));

/** The "Decision or status" filter. Each key is an ActivityDecision, the value behind the label of an entry. "ask" is wider: every entry that asked the owner. An entry with more than one result also matches the decisions of its items. */
export const AUDIT_DECISIONS = { allow: "Allowed by a rule", ask: "Asked you", deny: "Denied by a rule", approved: "Approved by you", refused: "Denied by you", chat: "Approved in chat", chat_denied: "Denied in chat", partial: "Partially allowed", waiting: "Waiting", expired: "Expired", rule: "Rule changes" } as const;
export type AuditDecision = keyof typeof AUDIT_DECISIONS;
export const isAuditDecision = (value: string): value is AuditDecision => Object.hasOwn(AUDIT_DECISIONS, value);

export const matchesDecision = (entry: AuditEntry, decision: AuditDecision, wait?: WaitLookup): boolean =>
  decision === "ask" ? askedOwner(entry) : activityDecisions(entry, wait).includes(decision);

const TONE: Record<EntryKind, string> = { requests: "", approvals: "allow", denials: "deny", partial: "ask", rules: "ask" };
const tagOf = (entry: AuditEntry, wait?: WaitLookup) => {
  const tag = activityTag(entry, wait);
  return tag ? pill(tag.tone, tag.text) : "";
};

/** grouped is the default view. flat lists every entry on its own row, as before. */
export type AuditView = "grouped" | "flat";
export type AuditSort = "newest" | "oldest";
export type AuditFilter = { kind: AuditKind; agent: string; limit: number; decision?: string; integration?: ServiceId | ""; sort?: AuditSort; view: AuditView };

const entryRow = ({ seq, entry }: { seq: number; entry: AuditEntry }, now: number, nameOf: AgentNamer, names?: ChatNames, wait?: WaitLookup) => html`<li class="entry"><a href="/audit/${seq}">
<span class="dot ${TONE[auditKind(entry, wait)]}" aria-hidden="true"></span>
${flow(entry.agent, serviceOfEntry(entry), nameOf)}
<span class="what">${headline(entry, names, nameOf)}</span>
<span class="meta">${tagOf(entry, wait)}${when(eventTime(entry), now)}</span>${glyph("right")}</a></li>`;

/** related entries behind one summary row. `all`: every entry of the request, also the ones that a filter hides, for the label. A native details element opens it, so it needs no script. */
function groupRow(rows: Array<{ seq: number; entry: AuditEntry }>, now: number, nameOf: AgentNamer, names?: ChatNames, wait?: WaitLookup, all = rows): Raw {
  if (rows.length === 1) return entryRow(rows[0]!, now, nameOf, names, wait);
  const newest = rows[0]!.entry;
  const oldest = rows[rows.length - 1]!.entry;
  const tag = activityGroupTag(all.map((r) => r.entry), wait);
  const tools = [...new Set(rows.map((r) => toolName(r.entry.tool)).reverse())].join(", ");
  const started = relativeTime(eventTime(oldest), now) !== relativeTime(eventTime(newest), now) ? html`<span>started ${when(eventTime(oldest), now)}</span>` : "";
  return html`<li class="entry thread"><details><summary>
<span class="dot ${tag?.tone ?? ""}" aria-hidden="true"></span>
${flow(newest.agent, serviceOfEntry(oldest), nameOf)}
<span class="what">${headline(oldest, names, nameOf)}</span>
<span class="meta">${tag ? pill(tag.tone, tag.text) : ""}${when(eventTime(newest), now)}</span>${glyph("right")}
<span class="meta sub"><span class="count">${rows.length} entries</span><span>${nameOf(newest.agent)}</span><span>${tools}</span>${started}</span>
</summary>
<ol class="feed">${rows.map((r) => entryRow(r, now, nameOf, names, wait))}</ol>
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
function burstRow(rows: Array<{ seq: number; entry: AuditEntry }>, now: number, nameOf: AgentNamer, names?: ChatNames, wait?: WaitLookup): Raw {
  const newest = rows[0]!.entry;
  const oldest = rows[rows.length - 1]!.entry;
  const tag = activityGroupTag(rows.map((r) => r.entry), wait);
  // One label when both ends read the same, such as "4 days ago".
  const range = relativeTime(eventTime(oldest), now) === relativeTime(eventTime(newest), now)
    ? when(eventTime(newest), now)
    : html`${when(eventTime(oldest), now)} to ${when(eventTime(newest), now)}`;
  return html`<li class="entry thread burst"><details><summary>
<span class="dot ${tag?.tone ?? ""}" aria-hidden="true"></span>
${flow(newest.agent, serviceOfEntry(newest), nameOf)}
<span class="what">${burstSummary(rows.map((r) => r.entry), nameOf)}</span>
<span class="meta">${tag ? pill(tag.tone, tag.text) : ""}${when(eventTime(newest), now)}</span>${glyph("right")}
<span class="meta sub"><span class="count">${rows.length} entries</span><span class="span">${range}</span><span>${spanText(rows)}</span></span>
</summary>
<ol class="feed">${rows.map((r) => entryRow(r, now, nameOf, names, wait))}</ol>
</details></li>`;
}

/**
 * A link to the list with these filters. The other view, the older entries and the newer entries use it. `cursor`: the
 * entry where the next page starts, below it for the newest first and above it for the oldest first.
 */
export function auditUrl(filter: AuditFilter, view: AuditView = filter.view, cursor?: number): string {
  const q = new URLSearchParams({ kind: filter.kind, agent: filter.agent, limit: String(filter.limit) });
  if (filter.decision) q.set("decision", filter.decision);
  if (filter.integration) q.set("integration", filter.integration);
  if (filter.sort === "oldest") q.set("sort", "oldest");
  if (view === "flat") q.set("view", "flat");
  if (cursor) q.set(filter.sort === "oldest" ? "after" : "before", String(cursor));
  return `/audit?${q.toString()}`;
}

function viewLink(filter: AuditFilter, view: AuditView, label: string): Raw {
  return html`<a href="${auditUrl(filter, view)}"${filter.view === view ? raw(' aria-current="page"') : ""}>${label}</a>`;
}

export function auditPage(rows: Array<{ seq: number; entry: AuditEntry }>, filter: AuditFilter,
  agents: string[], chain: { ok: boolean; brokenAt?: number; complete?: boolean; lastCheck?: { at: number; ok: boolean } }, now: number, names?: ChatNames, wait?: WaitLookup, older?: string, scan = rows, known: readonly (string | AgentIdentity)[] = []): Raw {
  const nameOf = agentNames([...known, ...agents, ...scan.flatMap(({ entry }) => entryAgents(entry))]);
  // A long log is checked in parts. Until the first full check ends, the page says so and claims no more.
  const chainText = !chain.ok ? (chain.brokenAt === undefined ? "Warning: the log was changed." : `Warning: the log was changed near entry ${chain.brokenAt}.`)
    : chain.complete === false ? "Everything your agents did is listed here. The newest entries passed the check. The check of the full log runs now."
      : "Everything your agents did is listed here. Nobody has changed the log.";
  // When the log was last verified, and the result of that check.
  const at = chain.lastCheck ? new Date(chain.lastCheck.at) : null;
  const checked = chain.lastCheck
    ? html`Last verified at ${at && !Number.isNaN(at.getTime()) ? fullTime(at.toISOString()) : "unknown"}. Result: ${chain.lastCheck.ok ? "no change found" : "the log was changed"}.`
    : "Last verified at: no full check has ended yet.";
  const flat = filter.view === "flat";
  const oldest = filter.sort === "oldest";
  const choice = filter.decision && isAuditDecision(filter.decision) ? filter.decision : "";
  const matches = rows.filter(({ entry }) => (!choice || matchesDecision(entry, choice, wait)) && (!filter.integration || serviceOfEntry(entry) === filter.integration));
  const visible = matches.slice(0, filter.limit);
  const next = matches.length > filter.limit ? auditUrl(filter, filter.view, visible.at(-1)!.seq) : older;
  // The groups need the newest entry first. The oldest first only turns the finished list around.
  const newestFirst = oldest ? [...visible].reverse() : visible;
  const groups = flat ? newestFirst.map((row) => ({ kind: "single", rows: [row] })) : activityGroups(newestFirst);
  if (oldest) groups.reverse();
  // `scan` holds the entries before the filters, so the label of a group tells the result of its whole request.
  const whole = new Map(flat ? [] : groupActivity([...scan].sort((a, b) => b.seq - a.seq)).map((group) => [groupKey(group[0]!.entry), group]));
  const narrowed = Boolean(choice || filter.integration);
  return html`<div class="heading between"><h1>Activity</h1></div>
${chain.ok ? "" : html`<p class="flash error" role="alert">${chainText}</p>`}
<form method="get" action="/audit" class="filters">
<label>Agent <select name="agent" data-autosubmit><option value="">All agents</option>${agents.map((a) => html`<option value="${a}"${selected(filter.agent === a)}>${nameOf(a)}</option>`)}</select></label>
<label>Integration <select name="integration" data-autosubmit><option value="">All integrations</option>${ACTIVITY_SERVICES.map((id) => html`<option value="${id}"${selected(filter.integration === id)}>${SERVICE_NAME[id]}</option>`)}</select></label>
<label>Decision or status <select name="decision" data-autosubmit><option value="">All decisions</option>${Object.entries(AUDIT_DECISIONS).map(([d, label]) => html`<option value="${d}"${selected(choice === d)}>${label}</option>`)}</select></label>
<label>Sort by <select name="sort" data-autosubmit><option value="newest"${selected(!oldest)}>Newest first</option><option value="oldest"${selected(oldest)}>Oldest first</option></select></label>
<details class="more-filters"${filter.kind !== "all" || filter.limit !== 100 ? raw(" open") : ""}><summary>More filters</summary><div>
<label>Kind <select name="kind">${Object.entries(AUDIT_KINDS).map(([k, label]) => html`<option value="${k}"${selected(filter.kind === k)}>${label}</option>`)}</select></label>
<label>Entries <select name="limit">${[50, 100, 200, 500].map((n) => html`<option${selected(filter.limit === n)}>${n}</option>`)}</select></label>
<button>Show</button></div></details>
${flat ? html`<input type="hidden" name="view" value="flat">` : ""}<button class="no-script">Show</button>
</form>
<p class="view-switch"><span>View</span>${viewLink(filter, "grouped", "Grouped")}${viewLink(filter, "flat", "Every entry")}</p>
${groups.length ? html`<section class="panel"><ol class="feed log">${groups.map((g) => g.kind === "burst" ? burstRow(g.rows, now, nameOf, names, wait) : groupRow(g.rows, now, nameOf, names, wait, whole.get(groupKey(g.rows[0]!.entry))))}</ol></section>`
    : html`<p class="panel empty">${narrowed && rows.length ? "No entry on this page matches the filters." : "Nothing here yet."}</p>`}
${next ? html`<p class="hint"><a href="${next}">${oldest ? "Newer" : "Older"} entries</a></p>` : ""}
${chain.ok ? html`<p class="hint">${chainText}</p>` : ""}
<p class="hint chain-check">${checked}</p>`;
}

function snapshotLine(label: string, s: { agent: string; resource: string; operation: string; decision: "allow" | "ask" | "deny"; note: string | null }, nameOf: AgentNamer, names?: ChatNames): Raw {
  return html`<dt>${label}</dt><dd>${ruleSentence(s, names, nameOf)}.${s.note ? html`<br><span class="muted">Note: ${s.note}</span>` : ""}</dd>`;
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

export function auditEntryPage(seq: number, entry: AuditEntry, now: number, names?: ChatNames, wait?: WaitLookup, known: readonly (string | AgentIdentity)[] = []): Raw {
  const nameOf = agentNames([...known, ...entryAgents(entry)]);
  const r = entry.rule;
  const args = entry.args ?? {};
  const search = typeof args.query === "string" && args.query ? args.query : null;
  const from = typeof args.from === "string" && args.from ? args.from : null;
  return html`<p class="back"><a href="/audit">← Back to activity</a></p>
<h1 class="sentence-title">${headline(entry, names, nameOf)}</h1>
<p class="meta-line">${when(eventTime(entry), now)}${tagOf(entry, wait)}</p>
<section class="card">
<dl class="facts wide">
<dt>Who</dt><dd>${nameOf(entry.agent)}</dd>
${eventTime(entry) !== entry.ts ? html`<dt>Expired</dt><dd>${fullTime(eventTime(entry))}</dd>
<dt>Recorded</dt><dd>${fullTime(entry.ts)}</dd>` : html`<dt>When</dt><dd>${fullTime(entry.ts)}</dd>`}
${r ? html`${r.before ? snapshotLine("Before", r.before, nameOf, names) : ""}${r.after ? snapshotLine("Now", r.after, nameOf, names) : ""}` : html`
${entry.question ? html`<dt>It asked</dt><dd>${entry.question}</dd>` : ""}
${search ? html`<dt>Search words</dt><dd>${search}</dd>` : ""}
${from ? html`<dt>From</dt><dd>${from}</dd>` : ""}
${entry.purpose ? html`<dt>Reason given</dt><dd>${entry.purpose}</dd>` : ""}
<dt>Result</dt><dd>${statusText(entry.status)}</dd>
${entry.approval_path !== "none" ? html`<dt>Approval</dt><dd>${APPROVAL_PATH[entry.approval_path]}${entry.weak ? " The agent could answer for you." : ""}</dd>` : ""}`}
</dl>
${entry.items.length ? html`<h2>What it covers</h2>
<ul class="parts">${entry.items.map((i) => html`<li><strong>${targetPhrase(i.resource, names)}</strong>
<span class="muted">${itemDecisionText(i, weakChat(entry))}. ${outcomeText(i.outcome, weakChat(entry))}.</span></li>`)}</ul>` : ""}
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
