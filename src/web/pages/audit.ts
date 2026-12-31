import type { AgentIdentity } from "../../agent-clients.js";
import type { AuditEntry } from "../../audit.js";
import { accessChange, activityDecisions, activityGroups, activityGroupTag, activityTag, APPROVAL_PATH, askedOwner, auditKind, burstSummary, entryAgents, eventTime, groupActivity, groupKey, headline, itemDecisionText, outcomeText, statusText, partlyAllowed, partlyApproved, weakChat, type WaitLookup } from "../activity.js";
import { glyph, html, raw, type Raw } from "../html-core.js";
import { activityServices, SERVICE_NAME, serviceOfEntry, type ServiceId } from "../services.js";
import { agentNames, clockTime, fullTime, ruleSentence, targetPhrase, when, type AgentNamer, type ChatNames } from "../words.js";
import { agentIcon, detailHeading, facts, pill, plural, selected, serviceIcon } from "./shared.js";

/* ---------- Activity ---------- */

export const AUDIT_KINDS = { all: "Everything", requests: "Requests", approvals: "Approvals", denials: "Blocked", partial: "Partially allowed", rules: "Rule changes" } as const;
export type AuditKind = keyof typeof AUDIT_KINDS;
export { auditKind };

/** The "Kind" filter. An attempt of a webhook is no request of an agent, so only "Everything" has it. An answer that approved one item and denied another is an approval and a denial. A partial delivery stays one while another item waits. */
export const matchesKind = (entry: AuditEntry, kind: AuditKind, wait?: WaitLookup): boolean =>
  kind === "all" || entry.tool !== "webhook_delivery" && (auditKind(entry, wait) === kind || ((kind === "approvals" || kind === "denials") && partlyApproved(entry)) || (kind === "partial" && partlyAllowed(entry)));

/** The "Decision or status" filter. Each key is an ActivityDecision, the value behind the label of an entry. "ask" is wider: every entry that asked the owner. An entry with more than one result also matches the decisions of its items. */
export const AUDIT_DECISIONS = { allow: "Allowed by a rule", no_approval: "No approval needed", ask: "Asked you", deny: "Denied by a rule", approved: "Approved by you", refused: "Denied by you", chat: "Approved in chat", chat_denied: "Denied in chat", partial: "Partially allowed", waiting: "Waiting", expired: "Expired", denied: "Denied", mixed: "Partially approved", withdrawn: "Withdrawn", rule: "Rule changes" } as const;
export type AuditDecision = keyof typeof AUDIT_DECISIONS;
export const isAuditDecision = (value: string): value is AuditDecision => Object.hasOwn(AUDIT_DECISIONS, value);

export const matchesDecision = (entry: AuditEntry, decision: AuditDecision, wait?: WaitLookup): boolean =>
  decision === "ask" ? askedOwner(entry) : activityDecisions(entry, wait).includes(decision);

const tagOf = (entry: AuditEntry, wait?: WaitLookup) => {
  const tag = activityTag(entry, wait);
  return tag ? pill(tag.tone, tag.text) : "";
};

/** grouped is the default view. flat lists every entry on its own row, as before. */
export type AuditView = "grouped" | "flat";
export type AuditSort = "newest" | "oldest";
export type AuditFilter = { query?: string; search?: string; kind: AuditKind; agent: string; limit: number; decision?: string; integration?: ServiceId | ""; sort?: AuditSort; view: AuditView;
  /** true: this Warden has Beeper, so the integration filter offers it. */
  beeper?: boolean };

export type AuditRow = { seq: number; entry: AuditEntry };

/** A request belongs to one agent. Do not combine independent calls with a shared task ID. */
export const requestKey = (entry: AuditEntry) => entry.request_id ? JSON.stringify([entry.agent, entry.request_id]) : null;

function actionText(entry: AuditEntry, nameOf: AgentNamer, names?: ChatNames, hosted = false, summary = accessChange(entry) ?? headline(entry, names, nameOf, hosted)) {
  const prefix = nameOf(entry.agent) + " ";
  if (!summary.startsWith(prefix)) return summary;
  const action = summary.slice(prefix.length).replace(/^wants to /, "asked to ").replace(/^wants /, "asked for ");
  return action.charAt(0).toUpperCase() + action.slice(1);
}

function eventCopy(entry: AuditEntry, nameOf: AgentNamer, label: string, detail?: string | Raw) {
  const service = serviceOfEntry(entry);
  return html`${serviceIcon(service)}<span class="event-copy"><strong>${label}</strong>
<small>${detail ? agentIcon(entry.agent, nameOf.client?.(entry.agent)) : ""}${nameOf(entry.agent)} · ${SERVICE_NAME[service]}${detail ? html` · ${detail}` : ""}</small></span>`;
}

export function eventRow(query: string, { seq, entry }: AuditRow, now: number, nameOf: AgentNamer, names?: ChatNames, wait?: WaitLookup,
  kind: "full" | "recent" | "request" = "full", hosted = false): Raw {
  const label = kind === "request" && entry.question ? entry.question : actionText(entry, nameOf, names, hosted);
  return html`<li class="entry"><a class="event ${kind}" href="/audit/${seq}${query}">
${eventCopy(entry, nameOf, label, kind === "full" ? entry.purpose || statusText(entry.status) : undefined)}
${tagOf(entry, wait) || pill("", statusText(entry.status))}${clockTime(eventTime(entry), now)}${glyph("right")}</a></li>`;
}

/** Keep the outcome of the whole request even when a filter hides the answer. */
function groupRow(query: string, rows: AuditRow[], now: number, nameOf: AgentNamer, names?: ChatNames, wait?: WaitLookup, all = rows, burst = false, hosted = false): Raw {
  if (rows.length === 1) return eventRow(query, rows[0]!, now, nameOf, names, wait, undefined, hosted);
  const newest = rows[0]!.entry;
  const oldest = rows.at(-1)!.entry;
  const tag = activityGroupTag(all.map(r => r.entry), wait);
  const label = actionText(oldest, nameOf, names, hosted, burst ? burstSummary(rows.map(r => r.entry), nameOf) : undefined);
  return html`<li class="entry thread${burst ? " burst" : ""}"><details><summary class="event full">
${eventCopy(oldest, nameOf, label, html`<span class="count">${rows.length} entries</span>`)}
${tag ? pill(tag.tone, tag.text) : pill("", statusText(newest.status))}${clockTime(eventTime(newest), now)}${glyph("right")}
</summary>
<ol class="feed">${rows.map((r) => eventRow(query, r, now, nameOf, names, wait, undefined, hosted))}</ol>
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
 * A link to the list with these filters. The other view, the older entries and the newer entries use it. `cursor`: the
 * entry where the next page starts, below it for the newest first and above it for the oldest first.
 */
export function auditUrl(filter: AuditFilter, view: AuditView = filter.view, cursor?: number): string {
  const q = new URLSearchParams({ kind: filter.kind, agent: filter.agent, limit: String(filter.limit) });
  if (filter.search) q.set("q", filter.search);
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
  agents: string[], chain: { ok: boolean; brokenAt?: number; complete?: boolean; lastCheck?: { at: number; ok: boolean } }, now: number, names?: ChatNames, wait?: WaitLookup, older?: string, scan = rows, known: readonly (string | AgentIdentity)[] = [], hosted = false, superlist = !hosted): Raw {
  const nameOf = agentNames([...known, ...agents, ...scan.flatMap(({ entry }) => entryAgents(entry))]);
  const warning = chain.brokenAt === undefined ? "Warning: the log was changed." : `Warning: the log was changed near entry ${chain.brokenAt}.`;
  const flat = filter.view === "flat";
  const oldest = filter.sort === "oldest";
  const choice = filter.decision && isAuditDecision(filter.decision) ? filter.decision : "";
  const search = filter.search?.trim().toLowerCase();
  const found = (entry: AuditEntry) => !search || [actionText(entry, nameOf, names, hosted), headline(entry, names, nameOf, hosted), nameOf(entry.agent), SERVICE_NAME[serviceOfEntry(entry)],
    entry.question, entry.purpose, entry.tool, statusText(entry.status), activityTag(entry, wait)?.text].join(" ").toLowerCase().includes(search);
  const matches = rows.filter(({ entry }) => found(entry) && (!choice || matchesDecision(entry, choice, wait)) && (!filter.integration || serviceOfEntry(entry) === filter.integration));
  const visible = matches.slice(0, filter.limit);
  const next = matches.length > filter.limit ? auditUrl(filter, filter.view, visible.at(-1)!.seq) : older;
  const narrowed = Boolean(search || filter.kind !== "all" || filter.agent || choice || filter.integration);
  const more = Number(filter.kind !== "all") + Number(filter.limit !== 100);
  const query = filter.query ?? "";
  // Partition first. Two integrations in the same task must have separate headings.
  const sections = Map.groupBy(visible, ({ entry }) => flat ? "Every entry" : SERVICE_NAME[serviceOfEntry(entry)]);
  const whole = new Map(flat ? [] : groupActivity([...scan].sort((a, b) => b.seq - a.seq)).map(group => [groupKey(group[0]!.entry), group]));
  function render(entries: AuditRow[]) {
    if (flat) return entries.map(row => eventRow(query, row, now, nameOf, names, wait, undefined, hosted));
    const groups = activityGroups(oldest ? entries.toReversed() : entries);
    if (oldest) groups.reverse();
    return groups.map(({ kind, rows }) => {
      const first = rows[0]!.entry;
      const all = kind === "id" ? whole.get(groupKey(first)) : undefined;
      const related = first.request_id ? all : all?.filter(row => serviceOfEntry(row.entry) === serviceOfEntry(first));
      return groupRow(query, rows, now, nameOf, names, wait, related, kind === "burst", hosted);
    });
  }
  return html`<div class="heading between"><h1>Activity</h1>
<nav class="view-switch" aria-label="Activity view">${viewLink(filter, "grouped", "Grouped")}${viewLink(filter, "flat", "Every entry")}</nav></div>
${chain.ok ? "" : html`<p class="flash error" role="alert">${warning}</p>`}
<form method="get" action="/audit" class="filters" role="search">
<input type="search" name="q" value="${filter.search}" placeholder="Search activity" aria-label="Search activity" maxlength="160">
<select name="agent" aria-label="Agent" data-autosubmit><option value="">All agents</option>${agents.map((a) => html`<option value="${a}"${selected(filter.agent === a)}>${nameOf(a)}</option>`)}</select>
<select name="integration" aria-label="Integration" data-autosubmit><option value="">All integrations</option>${activityServices(superlist).filter((id) => id !== "beeper" || filter.beeper).map((id) => html`<option value="${id}"${selected(filter.integration === id)}>${SERVICE_NAME[id]}</option>`)}</select>
<select name="decision" aria-label="Decision or status" data-autosubmit><option value="">All decisions</option>${Object.entries(AUDIT_DECISIONS).map(([d, label]) => html`<option value="${d}"${selected(choice === d)}>${label}</option>`)}</select>
<select name="sort" aria-label="Sort by" data-autosubmit><option value="newest"${selected(!oldest)}>Newest first</option><option value="oldest"${selected(oldest)}>Oldest first</option></select>
<details class="more-filters"><summary class="button">${glyph("rules")}More filters${more ? html`<span class="badge">${more}<span class="sr"> on</span></span>` : ""}</summary><div class="menu-panel">
<label>Kind of entry <select name="kind" aria-label="Kind of entry" data-autosubmit>${Object.entries(AUDIT_KINDS).map(([k, label]) => html`<option value="${k}"${selected(filter.kind === k)}>${label}</option>`)}</select></label>
<label>Entries on a page <select name="limit" aria-label="Entries on a page" data-autosubmit>${[50, 100, 200, 500].map((n) => html`<option${selected(filter.limit === n)}>${n}</option>`)}</select></label>
</div></details>
${flat ? html`<input type="hidden" name="view" value="flat">` : ""}<button class="no-script">Show</button>
</form>
${sections.size ? [...sections].map(([title, section]) => html`<section class="panel events"><div class="section-head"><h2>${title}</h2><span class="total">${plural(section.length, "entry", "entries")}</span></div><ol class="feed log">${render(section)}</ol></section>`)
    : html`<p class="panel empty">${narrowed && scan.length ? "No entry on this page matches the filters." : "Nothing here yet."}</p>`}
${next ? html`<p class="hint"><a href="${next}">${oldest ? "Newer" : "Older"} entries</a></p>` : ""}`;
}

function snapshotLine(label: string, s: { agent: string; resource: string; operation: string; decision: "allow" | "ask" | "deny"; note: string | null }, nameOf: AgentNamer, names?: ChatNames, hosted = false): Raw {
  return html`<dt>${label}</dt><dd>${ruleSentence(s, names, nameOf, hosted)}.${s.note ? html`<br><span class="muted">Note: ${s.note}</span>` : ""}</dd>`;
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

export function auditEntryPage(seq: number, entry: AuditEntry, now: number, names?: ChatNames, wait?: WaitLookup, known: readonly (string | AgentIdentity)[] = [], query = "", hosted = false): Raw {
  const nameOf = agentNames([...known, ...entryAgents(entry)]);
  const r = entry.rule;
  const args = entry.args ?? {};
  const search = typeof args.query === "string" && args.query ? args.query : null;
  const from = typeof args.from === "string" && args.from ? args.from : null;
  return html`${detailHeading(headline(entry, names, nameOf, hosted), `/audit${query}`, "Back to activity")}
<p class="meta-line">${when(eventTime(entry), now)}${tagOf(entry, wait)}</p>
<section class="card">
<dl class="facts wide">
<dt>Who</dt><dd>${nameOf(entry.agent)}</dd>
${eventTime(entry) !== entry.ts ? html`<dt>Expired</dt><dd>${fullTime(eventTime(entry))}</dd>
<dt>Recorded</dt><dd>${fullTime(entry.ts)}</dd>` : html`<dt>When</dt><dd>${fullTime(entry.ts)}</dd>`}
${r ? html`${r.before ? snapshotLine("Before", r.before, nameOf, names, hosted) : ""}${r.after ? snapshotLine("Now", r.after, nameOf, names, hosted) : ""}` : html`
${entry.question ? html`<dt>It asked</dt><dd>${entry.question}</dd>` : ""}
${search ? html`<dt>Search words</dt><dd>${search}</dd>` : ""}
${from ? html`<dt>From</dt><dd>${from}</dd>` : ""}
${entry.purpose ? html`<dt>Reason given</dt><dd>${entry.purpose}</dd>` : ""}
<dt>Result</dt><dd>${statusText(entry.status)}</dd>
${entry.approval_path !== "none" ? html`<dt>Approval</dt><dd>${APPROVAL_PATH[entry.approval_path]}${entry.weak ? " The agent could answer for you." : ""}</dd>` : ""}`}
</dl>
${entry.items.length ? html`<h2>What it covers</h2>
<ul class="parts">${entry.items.map((i) => html`<li><strong>${targetPhrase(i.resource, names)}</strong>
<span class="muted">${itemDecisionText(i, weakChat(entry))}. ${outcomeText(i.outcome, weakChat(entry), entry.source)}.</span></li>`)}</ul>` : ""}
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
