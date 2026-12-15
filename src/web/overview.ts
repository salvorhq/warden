import type { AuditEntry } from "../audit.js";
import type { SourceHealth } from "../memory/store.js";
import { auditKind, groupActivity, groupTag, type WaitLookup } from "./activity.js";
import { assetUrl } from "./assets.js";
import { html, type Raw } from "./html.js";
import { sourceName, GAIA_TOOLS, gaiaTool } from "./marks.js";
import { STATE_TEXT as MEMORY_STATE_TEXT, STATE_TONE as MEMORY_TONE } from "./memory-pages.js";
import { attentionNoun, CONNECTOR_ICON, CONNECTOR_NAME, STATE_TEXT, type ConnectorId, type State } from "./pages.js";
import { when } from "./words.js";

/**
 * the Salvor overview, an admin home for the owner. A row of small counts, what waits for the owner, then
 * the connections (Warden) and the memory sources (GAIA) as short lists.
 * It shows only facts that the other pages already read: the connector states, the audit log, the rules and agents,
 * and the memory source health and items. It changes nothing.
 */

export const OVERVIEW_DAYS = 7;

/** Entries that are not an agent request: the owner's own actions, rule changes, memory capture and tool changes. */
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
  memory: { health: SourceHealth[]; items: number; capped: boolean };
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** A small count that links to the page with the details. */
const stat = (value: string | number, label: string, href: string, note = "", tone = "") =>
  html`<li class="stat${tone ? ` ${tone}` : ""}"><a href="${href}"><strong>${value}</strong><span class="stat-label">${label}</span>${note ? html`<span class="stat-note">${note}</span>` : ""}</a></li>`;

/** A quiet dot and a short word, as on the Connections and Memory pages. */
const status = (tone: string, text: string) =>
  html`<span class="status${tone === "error" ? " alert" : ""}"><span class="dot ${tone}" aria-hidden="true"></span>${text}</span>`;

const CONNECTOR_TONE: Record<State, string> = { ok: "allow", error: "error", off: "", new: "" };

/** One state for a tool. Codex has three sources: it works when one of them works. */
function toolState(health: SourceHealth[], id: string): SourceHealth["state"] | null {
  const rows = health.filter((h) => gaiaTool(h.source)?.id === id);
  if (!rows.length) return null;
  for (const state of ["ok", "inaccessible", "empty", "unsupported", "off"] as const) if (rows.some((h) => h.state === state)) return state;
  return null;
}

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

function connectionsPanel(v: OverviewView): Raw {
  const connected = v.connectors.filter((c) => c.state === "ok").length;
  const broken = v.attention.google.length + v.attention.other;
  return html`<section class="panel warden" aria-labelledby="connections-title">
${sectionHead("connections-title", "Warden", "Connections", "/connections", "Open Connections")}
<p class="panel-note">${connected} of ${v.connectors.length} connected${broken ? html`<span class="alert"> · ${broken} ${attentionLine(v)}</span>` : ""}</p>
<ul class="status-list">${v.connectors.map((c, i) => {
    const row = html`<li><span class="status-name"><img src="${assetUrl(CONNECTOR_ICON[c.id])}" width="16" height="16" alt=""><span class="status-copy">${CONNECTOR_NAME[c.id]}</span></span>${status(CONNECTOR_TONE[c.state], STATE_TEXT[c.state])}</li>`;
    // after the last Google service, one row per broken Google account, each with its own address only.
    const lastGoogle = GOOGLE_CONNECTORS.has(c.id) && !GOOGLE_CONNECTORS.has(v.connectors[i + 1]?.id as ConnectorId);
    return lastGoogle ? html`${row}${v.attention.google.map((address) => googleAccountRow(address))}` : row;
  })}</ul>
</section>`;
}

function memoryPanel(health: SourceHealth[], now: number): Raw {
  const working = GAIA_TOOLS.filter((t) => toolState(health, t.id) === "ok").length;
  const last = health.map((h) => h.last_scan_at).filter((t): t is string => Boolean(t)).sort().at(-1) ?? null;
  return html`<section class="panel vault" aria-labelledby="sources-title">
${sectionHead("sources-title", "GAIA", "Memory sources", "/memory", "Open Memory")}
<p class="panel-note">${working} of ${GAIA_TOOLS.length} tools working. ${last ? html`Last scan ${when(last, now)}.` : "No scan yet."}</p>
${health.length ? html`<ul class="status-list">${health.map((h) => html`<li><span class="status-name"><img src="${assetUrl(gaiaTool(h.source)!.file)}" width="16" height="16" alt=""><span class="status-copy">${sourceName(h.source)}</span></span>${status(MEMORY_TONE[h.state], MEMORY_STATE_TEXT[h.state])}</li>`)}</ul>`
    : html`<p class="muted small">Run warden memory scan.</p>`}
</section>`;
}

export function overviewPage(v: OverviewView, now: number): Raw {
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
  // Only shipped tools: an unsupported source such as Muse Code does not show.
  const health = v.memory.health.filter((h) => gaiaTool(h.source));
  const problems = health.filter((h) => h.state === "inaccessible" || h.errors.length).length;
  const needs = [
    waiting ? html`<li class="ask">${status("ask", `${waiting} ${plural(waiting, "request waits", "requests wait")} for you.`)}<a href="/audit">Open Activity</a></li>` : "",
    broken ? html`<li>${status("error", `${broken} ${attentionLine(v)}.`)}<a href="/connections">Open Connections</a></li>` : "",
    problems ? html`<li>${status("error", `${problems} memory ${plural(problems, "source needs", "sources need")} attention.`)}<a href="/memory">Open Memory</a></li>` : "",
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
${stat(`${v.memory.items}${v.memory.capped ? "+" : ""}`, plural(v.memory.items, "Memory item", "Memory items"), "/memory")}
</ul>
<div class="panels">
${connectionsPanel(v)}
${memoryPanel(health, now)}
</div>`;
}
