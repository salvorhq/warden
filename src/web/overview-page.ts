import type { AuditEntry } from "../audit.js";
import { auditKind, groupActivity, groupTag, type WaitLookup } from "./activity.js";
import type { AssetUrls } from "./asset-urls.js";
import { html, type Raw } from "./html-core.js";
import { attentionNoun, CONNECTOR_ICON, CONNECTOR_NAME, STATE_TEXT, type ConnectorId, type State } from "./pages/connections-core.js";

/**
 * the Salvor overview, an admin home for the owner. A row of small counts, what waits for the owner, then
 * the connections (Warden) as a short list.
 * It shows only facts that the other pages already read: the connector states, the audit log, the rules and agents.
 * It changes nothing.
 */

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
  rules: number;
  agents: number;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** A small count that links to the page with the details. */
const stat = (value: string | number, label: string, href: string, note = "", tone = "") =>
  html`<li class="stat${tone ? ` ${tone}` : ""}"><a href="${href}"><strong>${value}</strong><span class="stat-label">${label}</span>${note ? html`<span class="stat-note">${note}</span>` : ""}</a></li>`;

/** A quiet dot and a short word, as on the Connections page. */
const status = (tone: string, text: string) =>
  html`<span class="status${tone === "error" ? " alert" : ""}"><span class="dot ${tone}" aria-hidden="true"></span>${text}</span>`;

const CONNECTOR_TONE: Record<State, string> = { ok: "allow", error: "error", off: "", new: "" };

const sectionHead = (id: string, product: string, title: string, href: string, link: string) =>
  html`<div class="panel-head"><h2 id="${id}"><span class="product-label">${product}</span>${title}</h2><a class="panel-link" href="${href}">${link}</a></div>`;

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
${sectionHead("connections-title", "Warden", "Connections", "/connections", "Open Connections")}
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
  // still-waiting requests show at any age. Include owner_decision so a later answer replaces "Waiting for you".
  // Requests and Blocked stay a 7-day historical count of entries. Waiting counts requests (Activity groups), not entries.
  // an expired request never counts, also when the audit log has no expiry entry for it (the lookup reads the pending store).
  const forWaiting = v.audit.filter(({ entry }) => agentRequest(entry) || entry.tool === "owner_decision" || entry.tool === "request_expired");
  const waiting = groupActivity([...forWaiting].reverse())
    .filter((g) => groupTag(g.map((r) => r.entry), v.wait)?.text === "Waiting for you").length;
  const blocked = recent.filter(({ entry }) => auditKind(entry) === "denials").length;
  const broken = v.attention.google.length + v.attention.other;
  const needs = [
    waiting ? html`<li class="ask">${status("ask", `${waiting} ${plural(waiting, "request waits", "requests wait")} for you.`)}<a href="/audit">Open Activity</a></li>` : "",
    broken ? html`<li>${status("error", `${broken} ${attentionLine(v)}.`)}<a href="/connections">Open Connections</a></li>` : "",
  ].filter(Boolean);
  return html`<h1>Overview</h1>
${needs.length ? html`<section class="needs" aria-labelledby="needs-title"><h2 class="sr" id="needs-title">Needs you</h2><ul>${needs}</ul></section>`
    : html`<p class="needs-none">${status("allow", "Nothing waits for you.")}</p>`}
<ul class="stats" aria-label="At a glance">
${stat(recent.length, plural(recent.length, "Request", "Requests"), "/audit", `Last ${OVERVIEW_DAYS} days`)}
${stat(waiting, "Waiting for you", "/audit", waiting ? "Open now" : "", waiting ? "ask" : "")}
${stat(blocked, "Blocked", "/audit?kind=denials", `Last ${OVERVIEW_DAYS} days`)}
${stat(v.rules, plural(v.rules, "Rule", "Rules"), "/rules")}
${stat(v.agents, plural(v.agents, "Agent", "Agents"), "/connections#agents-title")}
</ul>
<div class="panels">
${connectionsPanel(v, assets)}
</div>`;
}
