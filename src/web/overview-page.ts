import type { OwnerSummary } from "../application/connector.js";
import type { AuditEntry } from "../audit.js";
import { auditKind, eventTime, headline, resultTag, type WaitLookup } from "./activity.js";
import type { AssetUrls } from "./asset-urls.js";
import { agentName, when } from "./words.js";
import { status } from "./pages/shared.js";
import { glyph, html, type Raw } from "./html-core.js";
import { attentionNoun, CONNECTOR_ICON, CONNECTOR_NAME, STATE_TEXT, type ConnectorId, type State } from "./pages/connections-core.js";

/** The Dashboard reads Approvals, Activity and Integrations without applying expiry. */
export const OVERVIEW_DAYS = 7;

/** Entries that are not an agent request: the owner's own actions, rule changes, tool changes and historical GAIA entries. */
const NOT_A_REQUEST = new Set(["rule_change", "owner_decision", "request_expired", "memory_capture", "memory_forget", "memory_correct", "memory_dedup"]);
const agentRequest = (e: AuditEntry) => !NOT_A_REQUEST.has(e.tool) && !e.tool_change && !e.trust && e.agent !== "owner";

export interface OverviewView {
  connectors: Array<{ id: ConnectorId; state: State }>;
  /** Broken accounts, as the Connections page counts them: one Google account counts once. */
  attention: { google: string[]; other: number };
  /** The newest audit entries, as the Activity page reads them. */
  audit: Array<{ seq: number; entry: AuditEntry }>;
  /** what a "pending" entry's request is now (the pending store, or the TTL). Without it, entries speak for themselves. */
  wait?: WaitLookup;
  chain?: { ok: boolean; complete?: boolean; brokenAt?: number };
  approvals: Pick<OwnerSummary, "id" | "created_at" | "question" | "purpose" | "agent">[];
  clientPending: number;
  rules: number;
  agents: number;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** A small count that links to the page with the details. */
const stat = (value: string | number, label: string, href: string, note = "", tone = "") =>
  html`<li class="stat${tone ? ` ${tone}` : ""}"><a href="${href}"><strong>${value}</strong><span class="stat-label">${label}</span>${note ? html`<span class="stat-note">${note}</span>` : ""}</a></li>`;

const CONNECTOR_TONE: Record<State, Parameters<typeof status>[0]> = { ok: "allow", error: "error", off: "", new: "" };

const GOOGLE_CONNECTORS = new Set<ConnectorId>(["gmail", "google-calendar", "google-drive"]);

function attentionLine(v: OverviewView): string {
  return attentionNoun(v.attention.google.length, v.attention.other);
}

/**
 * a broken Google account, under the Google services. The address shows once, on its own row.
 * the address only. The service rows above already say "Needs attention".
 */
const googleAccountRow = (address: string) =>
  html`<li class="status-sub"><span class="status-name"><span class="status-copy"><span class="status-account">${address}</span></span></span></li>`;

function connectionsPanel(v: OverviewView, assets: AssetUrls): Raw {
  const connected = v.connectors.filter((c) => c.state === "ok").length;
  const broken = v.attention.google.length + v.attention.other;
  return html`<section class="panel warden" aria-labelledby="connections-title">
<div class="between"><h2 id="connections-title">${glyph("integrations")}Integrations</h2><a href="/connections">Manage</a></div>
<p class="panel-note">${connected} of ${v.connectors.length} connected${broken ? html`<span class="alert"> · ${broken} ${attentionLine(v)}</span>` : ""}</p>
<ul class="status-list">${v.connectors.map((c, i) => {
    const row = html`<li><span class="status-name"><img src="${assets.url(CONNECTOR_ICON[c.id])}" width="16" height="16" alt=""><span class="status-copy">${CONNECTOR_NAME[c.id]}</span></span>${status(CONNECTOR_TONE[c.state], STATE_TEXT[c.state])}</li>`;
    // after the last Google service, one row per broken Google account, each with its own address only.
    const lastGoogle = GOOGLE_CONNECTORS.has(c.id) && !GOOGLE_CONNECTORS.has(v.connectors[i + 1]?.id as ConnectorId);
    return lastGoogle ? html`${row}${v.attention.google.map((address) => googleAccountRow(address))}` : row;
  })}</ul>
</section>`;
}

/** `assets` gives the URL of each icon. src/web/overview.ts keeps the old call with the package files as the default. */
export function overviewPage(v: OverviewView, now: number, assets: AssetUrls): Raw {
  const since = now - OVERVIEW_DAYS * 86_400_000;
  const requests = v.audit.filter(({ entry }) => agentRequest(entry));
  const recent = requests.filter(({ entry }) => Date.parse(entry.ts) >= since);
  const waiting = v.approvals.length;
  const first = v.approvals[0];
  const blocked = recent.filter(({ entry }) => auditKind(entry) === "denials").length;
  const broken = v.attention.google.length + v.attention.other;
  const warning = v.chain && !v.chain.ok ? `The audit log changed${v.chain.brokenAt ? ` near entry ${v.chain.brokenAt}` : ""}.`
    : v.chain?.complete === false ? "The full audit check is in progress." : "";
  return html`<div class="heading between"><h1>Dashboard</h1></div>
${broken ? html`<p class="flash warn">${status("error", `${broken} ${attentionLine(v)}.`)} <a href="/connections">Open Integrations</a></p>` : ""}
${warning ? html`<p class="flash ${v.chain?.ok ? "warn" : "error"}" role="alert">${warning} <a href="/settings#audit-log">Check integrity</a></p>` : ""}
<ul class="stats" aria-label="At a glance">
${stat(waiting, "Pending approvals", "/approvals", "", waiting ? "ask" : "")}
${stat(v.rules, "Active rules", "/rules")}
${stat(v.agents, "Connected agents", "/agents")}
${stat(v.audit.filter(({ entry }) => Date.parse(entry.ts) >= since).length, "Audit activity", "/audit", `Last ${OVERVIEW_DAYS} days`)}
</ul>
${first ? html`<section class="panel feature">
<svg class="contours" aria-hidden="true" viewBox="0 0 660 320" preserveAspectRatio="none">
${Array.from({ length: 44 }, (_, n) => html`<path d="M0 ${165+n*3} C150 ${290+n*2} 245 ${15+n*6} 380 ${142+n*2} S565 ${260-n*5} 690 ${60+n*4}"/>`)}
</svg>
<div class="between intro">${status("ask", `${waiting} ${plural(waiting, "request waits", "requests wait")} for you.`)}${when(first.created_at, now)}</div>
<h2>${first.question || `Access request from ${agentName(first.agent)}`}</h2><p class="purpose">${first.purpose}</p>
<a class="button gold" href="/approvals/${first.id}">Review request ${glyph("arrow")}</a>
</section>` : html`<p class="needs-none">${status("allow", "Nothing waits for you.")}</p>`}
${v.clientPending ? html`<p class="panel-note">${v.clientPending} ${plural(v.clientPending, "request awaits", "requests await")} approval in the client. <a href="/audit">View Activity</a></p>` : ""}
<div class="snapshot">
<section class="panel recent">
<div class="between"><h2>${glyph("activity")}Recent activity</h2><a href="/audit">View all activity ${glyph("arrow")}</a></div>
${v.audit.length ? html`<table><tbody>${v.audit.slice(-5).reverse().map(({ seq, entry }) => {
    const tag = resultTag(entry, v.wait);
    const label = tag?.text === "Waiting for you" && !v.approvals.some((r) => r.id === entry.request_id) ? "Pending" : tag?.text;
    return html`<tr><td><a href="/audit/${seq}">${headline(entry)}</a></td><td>${tag ? html`<span class="tag ${tag.tone}">${label}</span>` : ""}</td><td>${when(eventTime(entry), now)}</td></tr>`;
  })}</tbody></table>` : html`<p class="empty">No activity yet.</p>`}
<ul class="totals" aria-label="Last 7 days">
${stat(recent.length, "Requests", "/audit", `Last ${OVERVIEW_DAYS} days`)}
${stat(blocked, "Blocked", "/audit?kind=denials", `Last ${OVERVIEW_DAYS} days`)}
</ul>
</section>
${connectionsPanel(v, assets)}
</div>`;
}
