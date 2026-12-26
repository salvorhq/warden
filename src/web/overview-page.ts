import type { AgentIdentity } from "../agent-clients.js";
import type { OwnerSummary } from "../application/connector.js";
import type { AuditEntry } from "../audit.js";
import { accessChange, activityTag, approvedItem, entryAgents, eventTime, GIVEN, headline, itemDenial, majorEvent, type WaitLookup } from "./activity.js";
import type { AssetUrls } from "./asset-urls.js";
import { glyph, html, type Raw } from "./html-core.js";
import { hostedConnect } from "./hosted.js";
import { heroCard } from "./pages/approvals.js";
import { CONNECTOR_ICON, icon, type AttentionItem, type State } from "./pages/connections-core.js";
import { flow, pill } from "./pages/shared.js";
import { CONNECTOR_NAME, serviceOfEntry, type ConnectorId } from "./services.js";
import { agentNames, when } from "./words.js";

/** The Dashboard reads Approvals, Activity and Integrations without applying expiry. */

/** Entries that are not an agent request: the owner's own actions, rule changes, tool changes and historical GAIA entries. */
const NOT_A_REQUEST = new Set(["rule_change", "owner_decision", "request_expired", "memory_capture", "memory_forget", "memory_correct", "memory_dedup"]);
const agentRequest = (e: AuditEntry) => !NOT_A_REQUEST.has(e.tool) && !e.tool_change && !e.trust && e.agent !== "owner";
/** How many entries the Dashboard shows. */
const RECENT = 5;

export interface OverviewView {
  connectors: Array<{ id: ConnectorId; state: State }>;
  /** Broken accounts, as the Integrations page counts them: one Google account is one item. */
  attention: AttentionItem[];
  /** The newest audit entries, as the Activity page reads them. */
  audit: Array<{ seq: number; entry: AuditEntry }>;
  /** what a "pending" entry's request is now (the pending store, or the TTL). Without it, entries speak for themselves. */
  wait?: WaitLookup;
  chain?: { ok: boolean; complete?: boolean; brokenAt?: number };
  /** The requests that wait for the owner. */
  approvals: OwnerSummary[];
  agents: number;
  /** The agents of this Warden, for the names and the icons. */
  known?: readonly AgentIdentity[];
  /** The CSRF token of the session, for the answer forms of the approval card. */
  csrf: string;
  /** true: the hosted links. Default: the self-hosted links. */
  hosted?: boolean;
}

/** WhatsApp needs the desktop app on the owner's Mac, so the hosted service does not offer it. */
const offered = (v: OverviewView) => v.connectors.filter((c) => !v.hosted || c.id !== "whatsapp");
const hasConnectedIntegration = (v: OverviewView) => offered(v).some((c) => c.state === "ok");

/* ---------- Getting started ---------- */

function step(n: number, done: boolean, title: string, body: Raw): Raw {
  return html`<li class="step${done ? " done" : ""}"><span class="step-mark">${done ? html`${glyph("check")}<span class="sr">Done: </span>` : n}</span>
<div><h3>${title}</h3>${done ? "" : body}</div></li>`;
}

/** Three steps. The card goes away when all are done. app.js can also hide it in this browser. */
function gettingStarted(v: OverviewView, assets: AssetUrls): Raw | "" {
  const connected = hasConnectedIntegration(v);
  const called = v.approvals.length > 0 || v.audit.some(({ entry }) => agentRequest(entry));
  const steps = [connected, v.agents > 0, called];
  if (steps.every(Boolean)) return "";
  const links = offered(v).map((c) => html`<a class="button" href="${(v.hosted && hostedConnect(c.id)) || `/connections#${c.id}`}">${icon(CONNECTOR_ICON[c.id], assets)}${CONNECTOR_NAME[c.id]}</a>`);
  return html`<section class="panel onboarding" id="getting-started" aria-labelledby="start-title">
<div class="between"><div><h2 id="start-title">Getting started</h2><p>${steps.filter(Boolean).length} of 3 steps done</p></div>
<button type="button" class="plain" data-dismiss-onboarding aria-label="Dismiss Getting started">${glyph("close")}</button></div>
<ol class="steps">
${step(1, connected, "Connect your first integration", html`<p>Choose where your private data is. Your agents get nothing until you allow it.</p>
<div class="connect-links">${links}</div>${v.hosted ? html`<p class="hint">WhatsApp works only with self-hosted Warden on macOS.</p>` : ""}`)}
${step(2, v.agents > 0, "Connect your first AI agent", html`<p>Give Claude Code, Codex or another MCP client its own token.</p>
<a class="button${!v.approvals.length && (connected || v.attention.length) ? " gold" : ""}" href="/agents?add=1">Connect an agent</a>`)}
${step(3, called, "See your first protected call", html`<p>Ask your agent to check your inbox or calendar. Warden pauses the call until you approve it. The request shows on this Dashboard. A client that supports forms also asks you there.</p>`)}
</ol></section>`;
}

/* ---------- Needs attention ---------- */

function attentionPanel(v: OverviewView, assets: AssetUrls): Raw {
  const body = v.attention.length ? html`<ul class="attention">${v.attention.map((a) => html`<li>${icon(CONNECTOR_ICON[a.id], assets)}
<div class="attention-text"><strong>${a.name}</strong><p>${a.account ? html`<span class="attention-account">${a.account}</span> ` : ""}${a.text}</p></div>
<a class="button small" href="${(v.hosted && a.reauth && hostedConnect(a.id)) || `/connections#${a.anchor}`}">${a.reauth ? "Reauthenticate" : "Review"}</a></li>`)}</ul>`
    : hasConnectedIntegration(v) ? html`<div class="calm">${glyph("verified")}<p>All connected integrations are healthy</p></div>`
      : html`<div class="calm">${glyph("integrations")}<p>Connect your first integration. Then your agents can ask for its data.</p><a class="button${v.approvals.length ? "" : " gold"}" href="/connections">Connect integration</a></div>`;
  return html`<section class="panel needs-attention" aria-labelledby="attention-title">
<h2 id="attention-title">${glyph(v.attention.length ? "alert" : "clock")}Needs attention</h2>
${body}</section>`;
}

function statsPanel(audit: OverviewView["audit"], now: number, windowSize: number): Raw {
  const day = 86_400_000;
  const today = Math.floor(now / day);
  // One decision can be in two entries: the owner's answer, and the call that waited for it. Each request and resource has one
  // final result, and the newest one wins: a deny rule can stop an approval before its delivery. An entry without a request
  // counts by itself.
  const approved = new Map<string, string>();
  const denied = new Map<string, number>();
  // The denials that only a poll found. Such a denial does not count by itself, but it replaces an older approval.
  const polled = new Set<string>();
  // Read all withdrawals first. An owner can withdraw just one resource. The entry of a held call can come after the
  // withdrawal and show the item as denied: that is the withdrawal, not one more denial. A calendar entry shows the same
  // result for the calendar too, as "denied" with no answer and no rule. Each real denial has its own answer or rule.
  const withdrawn = new Map<string, Set<string>>();
  for (const { entry } of audit) {
    if (!entry.withdrawal || !entry.request_id) continue;
    const resources = withdrawn.get(entry.request_id) ?? new Set<string>();
    for (const item of entry.items) resources.add(item.resource);
    withdrawn.set(entry.request_id, resources);
  }
  // The requests that a rule denied in full after the approval. One approval can cover many items (such as granola:meetings),
  // and the denials then name the items, not the approval. true: those denials count already.
  const blocked = new Map<string, boolean>();
  for (const { seq, entry } of audit.toReversed()) {
    if (entry.tool === "rule_change" || entry.write?.phase === "intent" || entry.write?.phase === "receipt") continue;
    const poll = entry.tool === "check_request" && !(entry.approval_path === "elicitation" && entry.items.some((i) => i.approval !== undefined));
    if (entry.withdrawal) continue;
    const revoked = entry.request_id ? withdrawn.get(entry.request_id) : undefined;
    if (entry.request_id && entry.tool !== "owner_decision") {
      // The agent got an item before the newer denial. That denial did not stop this approval.
      if (entry.items.some((item) => GIVEN.has(item.outcome))) blocked.delete(entry.request_id);
      else if (entry.items.length && entry.items.every((item) => itemDenial(item) === "rule")) blocked.set(entry.request_id, !poll || blocked.get(entry.request_id) === true);
    }
    const stopped = entry.request_id ? blocked.get(entry.request_id) : undefined;
    for (const [index, item] of entry.items.entries()) {
      if (item.outcome === "pending") continue;
      const key = JSON.stringify(entry.request_id ? [entry.request_id, item.resource] : [seq, index]);
      if (GIVEN.has(item.outcome)) {
        // The agent got the item before a newer entry refused it. That denial did not stop this approval.
        polled.delete(key);
        if (denied.get(key) !== seq) denied.delete(key);
      }
      if (poll) {
        if (item.outcome === "denied" && itemDenial(item) !== null) polled.add(key);
      } else if (itemDenial(item) !== null) {
        const echo = revoked && (revoked.has(item.resource) || (item.decision !== "deny" && item.approval === undefined));
        if (!approved.has(key) && !echo) denied.set(key, seq);
      } else if (approvedItem(item) && !revoked?.has(item.resource) && !denied.has(key)) {
        // The oldest entry comes last. Its time is the time of the decision.
        if (polled.has(key) || stopped === false) denied.set(key, seq);
        else if (stopped) continue;
        else approved.set(key, entry.ts);
      }
    }
  }
  const approvedToday = [...approved.values()].filter((ts) => Math.floor(Date.parse(ts) / day) === today).length;
  return html`<section class="panel stats" aria-labelledby="stats-title">
<div><h2 id="stats-title">Stats</h2>${windowSize ? html`<p>Last ${windowSize} audit entries</p>` : ""}</div>
<dl><div><dt>Approved today (UTC)</dt><dd>${approvedToday}</dd></div>
<div><dt>Denied</dt><dd>${denied.size}</dd></div>
<div><dt>Total approved</dt><dd>${approved.size}</dd></div></dl>
</section>`;
}

/* ---------- The page ---------- */

/** `assets` gives the URL of each icon. src/web/overview.ts keeps the old call with the package files as the default. */
export function overviewPage(v: OverviewView, now: number, assets: AssetUrls): Raw {
  const waiting = v.approvals.length;
  const setupDone = v.agents > 0 && hasConnectedIntegration(v);
  const major = v.audit.filter(({ entry }) => majorEvent(entry));
  const recent = major.slice(-RECENT).reverse();
  const nameOf = agentNames([...v.known ?? [], ...v.approvals.map((r) => r.agent), ...recent.flatMap(({ entry }) => entryAgents(entry))]);
  // The same order as the Approvals page: the newest request is the large card.
  const first = [...v.approvals].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  const warning = v.chain && !v.chain.ok ? `The audit log changed${v.chain.brokenAt ? ` near entry ${v.chain.brokenAt}` : ""}.`
    : v.chain?.complete === false ? "The full audit check is in progress." : "";
  return html`<div class="heading between"><h1>Dashboard</h1></div>
${warning ? html`<p class="flash ${v.chain?.ok ? "warn" : "error"}" role="alert">${warning} <a href="/settings#audit-log">Check integrity</a></p>` : ""}
${gettingStarted(v, assets)}
${first ? heroCard(first, v.csrf, now, { total: waiting, nameOf, returnTo: "/", hosted: v.hosted })
    : setupDone ? html`<section class="panel"><div class="empty">${glyph("verified")}<p>No pending requests.</p></div></section>` : ""}
${statsPanel(v.audit, now, (v.audit[0]?.seq ?? 0) > 1 ? v.audit.length : 0)}
<div class="snapshot">
<section class="panel recent" aria-labelledby="recent-title">
<div class="between"><h2 id="recent-title">${glyph("activity")}Recent activity</h2><a href="/audit">View all activity ${glyph("arrow")}</a></div>
${recent.length ? html`<ul class="recent-list">${recent.map(({ seq, entry }) => {
    const tag = activityTag(entry, v.wait);
    return html`<li>${flow(entry.agent, serviceOfEntry(entry), nameOf)}<span class="recent-tag">${tag ? pill(tag.tone, tag.text) : ""}</span>
<a class="recent-text" href="/audit/${seq}">${accessChange(entry) ?? headline(entry, undefined, nameOf)}</a>${when(eventTime(entry), now)}</li>`;
  })}</ul>` : html`<p class="empty">${v.audit.length ? "No major events yet." : "No activity yet."}</p>`}
</section>
${attentionPanel(v, assets)}
</div>`;
}
