import type { OwnerSummary } from "../../application/connector.js";
import { html, type Raw } from "../html-core.js";
import { agentName, fullTime, when } from "../words.js";
import { csrfField, facts, plural, status } from "./shared.js";

/* ---------- Approvals ---------- */

const ITEM_STATE: Record<string, string> = {
  pending: "Waits for you", approved_once: "Approved one time", denied: "Denied", expired: "Expired", delivered: "Delivered",
};
const itemState = (state: string) => ITEM_STATE[state] ?? state;
const approved = (request: OwnerSummary) => request.items.filter((item) => item.state === "approved_once" || item.state === "approved_always").length;
const waits = (request: OwnerSummary) => request.items.filter((item) => item.state === "pending").length;

/**
 * The requests that wait for the owner. The page makes no decision.
 * The read behind it applies an expiry that is due, as `warden approval list` does: a request past its time becomes
 * "expired" and gets its audit entry. That is the only change that a GET of this page can cause.
 */
export function approvalsPage(requests: OwnerSummary[], now: number, undelivered: OwnerSummary[] = []): Raw {
  return html`<h1>Approvals</h1>
<p class="hint">These requests wait for your answer. An answer works one time. Warden reads your rules again before it sends data.</p>
${requests.length ? html`<ol class="feed">${requests.map((request) => html`<li class="entry"><a href="/approvals/${request.id}">
<span class="dot ask" aria-hidden="true"></span>
<span class="what">${agentName(request.agent)}: ${request.question ?? request.operation?.op ?? "a request"}</span>
<span class="meta">${when(request.created_at, now)}<span class="tag ask">${plural(waits(request), "item", "items")}</span></span></a></li>`)}</ol>`
    : html`<p class="muted empty">No request waits for you.</p>`}
${undelivered.length ? html`<h2>Approved, not delivered yet</h2>
<p class="hint">You approved these requests. The agent did not get the data yet. You can withdraw an approval until the delivery starts.</p>
<ol class="feed">${undelivered.map((request) => html`<li class="entry"><a href="/approvals/${request.id}">
<span class="dot allow" aria-hidden="true"></span>
<span class="what">${agentName(request.agent)}: ${request.question ?? request.operation?.op ?? "a request"}</span>
<span class="meta">${when(request.created_at, now)}<span class="tag allow">Approved</span></span></a></li>`)}</ol>` : ""}`;
}

/**
 * One request, with the two answers. Each form posts to the same address with the CSRF token of the session.
 * A request that no connector can read shows only "Deny".
 * A request with an approved item that was not delivered shows "Withdraw approval". That form posts to its own address.
 */
export function approvalPage(request: OwnerSummary, csrf: string, now: number, details: string | null = null): Raw {
  const open = waits(request);
  const canWithdraw = approved(request);
  const form = (decision: "allow_once" | "deny", label: string, danger: boolean) => html`<form method="post" action="/approvals/${request.id}" class="inline">
${csrfField(csrf)}<input type="hidden" name="decision" value="${decision}"><button${danger ? html` class="danger"` : ""}>${label}</button></form>`;
  return html`<p><a href="/approvals">All approvals</a></p>
<h1>Approval request</h1>
<section class="card">
<p>${status(open ? "ask" : "", open ? `${plural(open, "item waits", "items wait")} for your answer.` : "No item waits for an answer.")}</p>
${canWithdraw ? html`<p>${status("allow", `${plural(canWithdraw, "item is", "items are")} approved and not delivered yet.`)}</p>` : ""}
${facts([
    ["Agent", agentName(request.agent)],
    ["Question", request.question],
    // Hosted only: the names read again from the upstream for this page. They are not stored.
    ["Details", details],
    ["Purpose", request.purpose],
    ["Task", request.task_id],
    ["Request", request.id],
    ["Asked", fullTime(request.created_at)],
    ["Expires", fullTime(request.expires_at)],
    ["Call", request.operation ? request.operation.op : null],
    ["Arguments", request.operation ? JSON.stringify(request.operation.args) : null],
  ])}
${request.unreadable ? html`<p class="flash error">This Warden cannot read the request. You can only deny it.</p>` : ""}
<h2>What it covers</h2>
<ul class="rules">${request.items.map((item) => html`<li><span class="rule-text">${item.description || item.resource}${item.count !== null ? ` (${item.count})` : ""}</span>
<span class="meta">${item.resource} · ${itemState(item.state)}${item.reason ? ` · ${item.reason}` : ""}</span></li>`)}</ul>
${open ? html`<div class="form-actions">${request.unreadable ? "" : form("allow_once", "Approve one time", false)} ${form("deny", "Deny", true)}</div>` : ""}
${canWithdraw ? html`<div class="form-actions"><form method="post" action="/approvals/${request.id}/withdraw" class="inline">
${csrfField(csrf)}<button class="danger">Withdraw approval</button></form></div>
<p class="hint">A withdrawal denies the request. It works only before the delivery starts.</p>` : ""}
</section>`;
}
