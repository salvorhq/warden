import { agentUsage } from "./pages/agents.js";
import { eventRow, requestKey } from "./pages/audit.js";
import type { AgentIdentity } from "../agent-clients.js";
import type { OwnerSummary } from "../application/connector.js";
import type { AuditEntry } from "../audit.js";
import { activityDecision, activityTag, approvedItem, entryAgents, GIVEN, itemDenial, majorEvent, type WaitLookup } from "./activity.js";
import { PURPOSE_CHECK_WORDS, type PurposeCheckState } from "../resolver/purpose-check.js";
import type { AssetUrls } from "./asset-urls.js";
import { glyph, html, type Raw } from "./html-core.js";
import { hostedConnect } from "./hosted.js";
import { heroCard } from "./pages/approvals.js";
import { CONNECTOR_ICON, icon, type AttentionItem, type State } from "./pages/connections-core.js";
import { info, plural, queueState, serviceIcon, who } from "./pages/shared.js";
import { CONNECTOR_NAME, type ConnectorId } from "./services.js";
import { agentNames, clockTime, fullTime, todayAt, type AgentNamer } from "./words.js";

/** The Dashboard reads Approvals, Activity and Integrations without applying expiry. */

/** Entries that are not an agent request: the owner's own actions, rule changes, tool changes and historical GAIA entries. */
const NOT_A_REQUEST = new Set(["rule_change", "owner_decision", "request_expired", "beeper_draft_ended", "webhook_delivery", "memory_capture", "memory_forget", "memory_correct", "memory_dedup"]);
const agentRequest = (e: AuditEntry) => !NOT_A_REQUEST.has(e.tool) && !e.tool_change && !e.trust && e.agent !== "owner";
/** How many entries the Dashboard shows. */
const RECENT = 6;
const dashboardEvent = (e: AuditEntry) => majorEvent(e) ||
  (e.tool !== "check_request" && e.write?.phase !== "intent" && e.write?.phase !== "receipt" && activityDecision(e) === "allow");

export interface OverviewView {
  connectors: Array<{ id: ConnectorId; state: State; hasAccountProblem?: boolean }>;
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
  active?: readonly AgentIdentity[];
  /** The CSRF token of the session, for the answer forms of the approval card. */
  csrf: string;
  /** true: the hosted links. Default: the self-hosted links. */
  hosted?: boolean;
  /** true: the hosted service has the WhatsApp bridge (HostedWebOptions.whatsappBridge). */
  whatsappBridge?: boolean;
  /** The latest result of the purpose check. A failing one is an item in Needs attention. */
  purposeCheck?: PurposeCheckState | null;
}

/** WhatsApp needs the desktop app on the owner's Mac, so the hosted service offers it only through the bridge. */
const offered = (v: OverviewView) => v.connectors.filter((c) => !v.hosted || v.whatsappBridge || c.id !== "whatsapp");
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
  const links = offered(v).map((c) => html`<a class="button ghost" href="${(v.hosted && hostedConnect(c.id)) || `/connections#${c.id}`}">${icon(CONNECTOR_ICON[c.id], assets)}${CONNECTOR_NAME[c.id]}</a>`);
  return html`<section class="panel onboarding" id="getting-started" aria-labelledby="start-title">
<div class="between"><div><h2 id="start-title">Getting started</h2><p>${steps.filter(Boolean).length} of 3 steps done</p></div>
<button type="button" class="plain" data-dismiss-onboarding aria-label="Dismiss Getting started">${glyph("close")}</button></div>
<ol class="steps">
${step(1, connected, "Connect your first integration", html`<p>Choose where your private data is. Your agents get nothing until you allow it.</p>
<div class="connect-links">${links}</div>${v.hosted && !v.whatsappBridge ? html`<p class="hint">WhatsApp works only with self-hosted Warden on macOS.</p>` : ""}`)}
${step(2, v.agents > 0, "Connect your first AI agent", html`<p>Give Claude Code, Codex or another MCP client its own token.</p>
<a class="button secondary" href="/agents?add=1">Connect an agent</a>`)}
${step(3, called, "See your first protected call", html`<p>Ask your agent to check your inbox or calendar. Warden pauses the call until you approve it. The request shows on this Dashboard. A client that supports forms also asks you there.</p>`)}
</ol></section>`;
}

/* ---------- Needs attention ---------- */

/** The purpose check while it fails. It has no link: no page of Warden repairs it, and the next successful check clears it. */
function purposeCheckItem(state: OverviewView["purposeCheck"]): Raw | "" {
  return state?.status === "failing" ? html`<li>${serviceIcon("warden")}
<div class="attention-text"><strong>Purpose check</strong><p>Failing since ${fullTime(state.failing_since)}: ${PURPOSE_CHECK_WORDS[state.reason]}. Clears after the next successful check.</p></div></li>` : "";
}

function attentionPanel(v: OverviewView, assets: AssetUrls): Raw | "" {
  const purposeCheck = purposeCheckItem(v.purposeCheck);
  if (!v.attention.length && !purposeCheck) return "";
  const body = html`<ul class="attention">${purposeCheck}${v.attention.map((a) => html`<li>${icon(CONNECTOR_ICON[a.id], assets)}
<div class="attention-text"><strong>${a.name}</strong><p>${a.account ? html`<span class="attention-account">${a.account}</span> ` : ""}${a.text}</p></div>
<a class="button small ghost" href="${(v.hosted && a.reauth && hostedConnect(a.id)) || `/connections#${a.anchor}`}">${a.reauth ? "Reauthenticate" : "Review"}</a></li>`)}</ul>`;
  return html`<section class="panel needs-attention" aria-labelledby="attention-title">
<h2 id="attention-title">${glyph("alert")}Needs attention</h2>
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
  const counts = new Map<string, { count: number; label: string; tone: string }>();
  const isToday = todayAt(now);
  const seen = new Set<string>();
  for (const { entry } of audit.toReversed()) {
    const request = requestKey(entry);
    if (request && seen.has(request)) continue;
    const decision = activityDecision(entry);
    const tag = activityTag(entry);
    if (!decision || !tag || decision === "rule" || decision === "waiting" || !dashboardEvent(entry)) continue;
    if (request) seen.add(request);
    if (!isToday(entry.ts)) continue;
    const item = counts.get(decision) ?? { count: 0, label: tag.text, tone: decision === "approved" ? "info" : tag.tone };
    item.count++;
    counts.set(decision, item);
  }
  const total = [...counts.values()].reduce((sum, item) => sum + item.count, 0);
  let offset = 0;
  const slices = [...counts.values()].map(({ count, tone }) => {
    const length = count / total * 100;
    const gap = Math.min(length / 4, counts.size === 1 ? 0 : 1);
    const slice = html`<circle class="${tone}" cx="60" cy="60" r="52" pathLength="100" stroke-dasharray="${length - gap} ${100 - length + gap}" stroke-dashoffset="-${offset}"/>`;
    offset += length;
    return slice;
  });
  const details = html`<p>Each request counts once in the chart. These totals count individual items.</p>
${windowSize ? html`<p>Last ${windowSize} audit entries</p>` : ""}
<dl class="facts"><dt>Approved today (UTC)</dt><dd>${approvedToday}</dd>
<dt>Denied</dt><dd>${denied.size}</dd><dt>Total approved</dt><dd>${approved.size}</dd></dl>`;
  return html`<section class="panel breakdown"><div class="section-head"><div class="info-title"><h2>Decisions today</h2>
${info("decision-info", "Decisions today", details)}</div></div>
<div class="ring"><svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="52"/>${slices}</svg>
<strong>${total}</strong><small>${total === 1 ? "Request" : "Requests"}</small></div>
${[...counts].map(([key, item]) => html`<a href="/audit?decision=${key}"><span class="outcome ${item.tone}"><i></i>${item.label}</span><strong>${item.count}</strong></a>`)}
</section>`;
}

/** The live response omits the integration count. The browser keeps it from the full page. */
export function dashboardPending(v: Pick<OverviewView, "approvals" | "csrf" | "hosted">, now: number, nameOf: AgentNamer, healthy?: number): Raw {
  const waiting = v.approvals.length;
  // The same order as the Approvals page: the newest request is the large card.
  const first = [...v.approvals].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  const integrations = healthy === undefined ? "" : html`<a href="/connections"><span class="queue-state">${glyph("shield")}${plural(healthy, "healthy integration", "healthy integrations")}</span>${glyph("right")}</a>`;
  return html`<div class="panel health"><a href="/approvals">${queueState(waiting)}${glyph("right")}</a>${integrations}</div>
${first ? heroCard(first, v.csrf, now, { total: waiting, nameOf, returnTo: "/", hosted: v.hosted }) : ""}`;
}

/** `assets` gives the URL of each icon. src/web/overview.ts keeps the old call with the package files as the default. */
export function overviewPage(v: OverviewView, now: number, assets: AssetUrls): Raw {
  const healthy = offered(v).filter(c => c.state === "ok" && !c.hasAccountProblem).length;
  const usage = agentUsage(v.audit, now);
  const active = v.active ?? v.known ?? [];
  const major = v.audit.filter(({ entry }) => dashboardEvent(entry));
  const recent = major.slice(-RECENT).reverse();
  const nameOf = agentNames([...v.known ?? [], ...v.approvals.map((r) => r.agent), ...recent.flatMap(({ entry }) => entryAgents(entry))]);
  const warning = v.chain && !v.chain.ok ? `The audit log changed${v.chain.brokenAt ? ` near entry ${v.chain.brokenAt}` : ""}.`
    : v.chain?.complete === false ? "The full audit check is in progress." : "";
  return html`<div class="heading between"><h1>Dashboard</h1><div class="date-line">${glyph("clock")}${fullTime(new Date(now).toISOString())}</div></div>
${warning ? html`<p class="flash ${v.chain?.ok ? "warn" : "error"}" role="alert">${warning} <a href="/settings#audit-log">Check integrity</a></p>` : ""}
${dashboardPending(v, now, nameOf, healthy)}
<div class="overview">
${attentionPanel(v, assets)}
${gettingStarted(v, assets)}
<section class="panel events" aria-labelledby="recent-title">
<div class="section-head"><h2 id="recent-title">Recent activity</h2><a href="/audit">View all ${glyph("arrow")}</a></div>
${recent.length ? html`<ul class="recent-list">${recent.map(row => eventRow("", row, now, nameOf, undefined, v.wait, "recent", v.hosted))}</ul>` : html`<p class="empty">${v.audit.length ? "No major events yet." : "No activity yet."}</p>`}
</section>
<div>${statsPanel(v.audit, now, (v.audit[0]?.seq ?? 0) > 1 ? v.audit.length : 0)}
<section class="panel live"><div class="section-head"><h2>Active agents</h2><a href="/agents" aria-label="View agents">${glyph("arrow")}</a></div>
${active.map(({ id }) => html`<a href="/audit?agent=${encodeURIComponent(id)}">${who(id, nameOf)}${usage.has(id) ? clockTime(usage.get(id)!.last, now) : ""}</a>`)}
${!active.length ? html`<p class="empty">No active agents</p>` : ""}
</section></div></div>`;
}
