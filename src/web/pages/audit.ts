import type { AuditEntry } from "../../audit.js";
import { activityGroups, APPROVAL_PATH, auditKind, burstSummary, eventTime, groupTag, headline, itemDecisionText, outcomeText, resultTag, statusText, toolName, type EntryKind, type WaitLookup } from "../activity.js";
import { html, raw, type Raw } from "../html-core.js";
import { agentName, fullTime, relativeTime, ruleSentence, targetPhrase, when, type ChatNames } from "../words.js";
import { selected, facts, who } from "./shared.js";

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
type AuditFilter = { kind: AuditKind; agent: string; limit: number; decision?: string; view: AuditView };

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
function auditUrl(filter: AuditFilter, view: AuditView, before?: number): string {
  const q = new URLSearchParams({ kind: filter.kind, agent: filter.agent, limit: String(filter.limit) });
  if (filter.decision) q.set("decision", filter.decision);
  if (view === "flat") q.set("view", "flat");
  if (before) q.set("before", String(before));
  return `/audit?${q.toString()}`;
}

function viewLink(filter: AuditFilter, view: AuditView, label: string): Raw {
  return html`<a href="${auditUrl(filter, view)}"${filter.view === view ? raw(' aria-current="page"') : ""}>${label}</a>`;
}

export function auditPage(rows: Array<{ seq: number; entry: AuditEntry }>, filter: AuditFilter,
  agents: string[], chain: { ok: boolean; brokenAt?: number; complete?: boolean; lastCheck?: { at: number; ok: boolean } }, now: number, names?: ChatNames, wait?: WaitLookup, older?: string): Raw {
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
  const decisions = ["allow", "ask", "deny"];
  const choice = filter.decision && decisions.includes(filter.decision) ? filter.decision : "";
  const matches = choice ? rows.filter(({ entry }) => entry.items.some((item) => item.decision === choice)) : rows;
  const visible = matches.slice(0, filter.limit);
  const next = matches.length > filter.limit ? auditUrl(filter, filter.view, visible.at(-1)!.seq)
    : older && choice ? `${older}&decision=${choice}` : older;
  const groups = flat ? visible.map((row) => ({ kind: "single", rows: [row] })) : activityGroups(visible);
  return html`<h1>Activity</h1>
<p class="${chain.ok ? "hint" : "flash error"}">${chainText}</p>
<p class="hint chain-check">${checked}</p>
<form method="get" action="/audit" class="filters">
<label>Kind <select name="kind">${Object.entries(AUDIT_KINDS).map(([k, label]) => html`<option value="${k}"${selected(filter.kind === k)}>${label}</option>`)}</select></label>
<label>Agent <select name="agent"><option value="">Everyone</option>${agents.map((a) => html`<option value="${a}"${selected(filter.agent === a)}>${agentName(a)}</option>`)}</select></label>
<label>Decision <select name="decision"><option value="">All decisions</option>${decisions.map((d) => html`<option value="${d}"${selected(choice === d)}>${d[0]!.toUpperCase() + d.slice(1)}</option>`)}</select></label>
<label>Entries <select name="limit">${[50, 100, 200, 500].map((n) => html`<option${selected(filter.limit === n)}>${n}</option>`)}</select></label>
${flat ? html`<input type="hidden" name="view" value="flat">` : ""}<div class="form-actions"><button>Show</button></div>
</form>
<p class="view-switch"><span>View</span>${viewLink(filter, "grouped", "Grouped")}${viewLink(filter, "flat", "Every entry")}</p>
${groups.length ? html`<section class="panel"><table class="data log"><thead><tr><th>Agent</th><th>Activity and result</th><th>Rule decision</th></tr></thead>
<tbody>${groups.map((g) => {
    const values = new Set(g.rows.flatMap(({ entry }) => entry.items.map((item) => item.decision)));
    return html`<tr><td>${who(g.rows[0]!.entry.agent)}</td>
<td><ol class="feed">${g.kind === "burst" ? burstRow(g.rows, now, names, wait) : groupRow(g.rows, now, names, wait)}</ol></td>
<td><div class="decisions">${[...values].map((value) => html`<span class="pill ${value}">${value}</span>`)}</div></td></tr>`;
  })}</tbody></table></section>`
    : html`<p class="panel empty">${choice ? "No entry on this page matches the decision." : "Nothing here yet."}</p>`}
${next ? html`<p class="hint"><a href="${next}">Older entries</a></p>` : ""}`;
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
