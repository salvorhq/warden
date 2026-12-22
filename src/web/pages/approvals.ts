import { NO_EXACT_RULE, type OwnerSummary } from "../../application/connector.js";
import { EVENT_URI } from "../../calendar/uri.js";
import { checkRuleInput, RuleInputError } from "../rule-changes.js";
import { glyph, html, type Raw } from "../html-core.js";
import { agentName, fullTime, when } from "../words.js";
import { csrfField, facts, plural, status, who } from "./shared.js";

/* ---------- Approvals ---------- */

const ITEM_STATE: Record<string, string> = {
  pending: "Waits for you", approved_once: "Approved one time", denied: "Denied", expired: "Expired", delivered: "Delivered",
};
const itemState = (state: string) => ITEM_STATE[state] ?? state;
const approved = (request: OwnerSummary) => request.items.filter((item) => item.state === "approved_once" || item.state === "approved_always").length;
const waits = (request: OwnerSummary) => request.items.filter((item) => item.state === "pending").length;

/** Only link to targets the form can reproduce. A query placeholder never grants access to a service. */
function allowRule(request: OwnerSummary, resource: string): string | null {
  if (request[NO_EXACT_RULE]) return null;
  const params = new URLSearchParams({ open: "add", agent: request.agent, resource });
  if (!request.operation) return resource.startsWith("vault://") ? `/rules?${params}` : null;
  const operation = request.operation.op;
  if (!operation || operation === "*" || EVENT_URI.test(resource) || resource === "gdrive:folder:root") return null;
  try {
    checkRuleInput(resource, { agent: request.agent, operation, decision: "allow", note: "" });
  } catch (error) {
    if (error instanceof RuleInputError) return null;
    throw error;
  }
  params.set("operation", operation);
  return `/rules?${params}`;
}

function answers(request: OwnerSummary, csrf: string): Raw {
  const pending = request.items.filter((item) => item.state === "pending");
  const links = pending.flatMap((item) => {
    const href = allowRule(request, item.resource);
    return href ? [html`<a href="${href}">Create allow rule${pending.length > 1 ? ` for ${item.description || item.resource}` : ""}</a>`] : [];
  });
  const once = html`<button class="gold" data-choice="once" name="decision" value="allow_once">${glyph("check")}Allow once</button>`;
  return html`<form method="post" action="/approvals/${request.id}" class="actions">
${csrfField(csrf)}
<button class="danger" name="decision" value="deny">Deny</button>
${request.unreadable ? "" : !links.length ? once : html`<div class="split">
${once}
<button type="button" class="gold" data-options aria-controls="options-${request.id}" aria-expanded="false" aria-label="More allow options">${glyph("down")}</button>
<div class="choices" id="options-${request.id}" hidden>
<button name="decision" value="allow_once">${glyph("check")}Allow once</button>
${links}
</div></div>`}</form>`;
}

const withdraw = (id: string, csrf: string) => html`<form method="post" action="/approvals/${id}/withdraw" class="inline">
${csrfField(csrf)}<button class="danger">Withdraw approval</button></form>`;

const subject = (request: OwnerSummary) => html`<a class="subject" href="/approvals/${request.id}">${request.question || request.operation?.op || "Access request"}</a>`;

export function approvalsPage(requests: OwnerSummary[], now: number, undelivered: OwnerSummary[], csrf: string, maxBulk: number): Raw {
  return html`<div class="heading between"><h1>Approvals</h1></div>
<section class="panel queue">
${requests.length ? html`<table class="data"><thead><tr>
<th><input id="all" type="checkbox" aria-label="Select all approvals"></th>
<th><label for="all">Pending requests</label></th><th>Agent</th><th>Time</th><th>Actions</th></tr></thead>
<tbody>${requests.map((r) => html`<tr data-request>
<td><input type="checkbox" name="request" form="selection" value="${r.id}" aria-label="Select ${r.id}"${r.unreadable ? html` data-deny-only` : ""}></td>
<td>${subject(r)}<p>${r.unreadable ? "You can only deny this request." : plural(waits(r), "item", "items")}${r.purpose ? ` · ${r.purpose}` : ""}</p></td>
<td>${who(r.agent)}</td><td>${when(r.created_at, now)}</td><td>${answers(r, csrf)}</td>
</tr>`)}</tbody></table>
<form method="post" action="/approvals/bulk" id="selection" data-limit="${maxBulk}" hidden>
${csrfField(csrf)}<strong id="total" aria-live="polite"></strong>
<button class="gold" name="decision" value="allow_once">Allow once</button>
<button class="danger" name="decision" value="deny">Deny</button>
<button type="button" id="clear" class="plain">Clear</button>
</form>` : html`<div class="empty">${glyph("verified")}<p>No request waits for you.</p></div>`}
</section>
<p class="hint">An answer applies once. Warden checks your rules again before it sends data.</p>
${undelivered.length ? html`<section class="card"><h2>Approved, not delivered yet</h2>
<p class="hint">You can withdraw an approval until delivery starts.</p>
<ul class="rules">${undelivered.map((r) => html`<li class="between"><div>${subject(r)}<p>${agentName(r.agent)} · ${when(r.created_at, now)}</p></div>${withdraw(r.id, csrf)}</li>`)}</ul></section>` : ""}`;
}

/**
 * One request, with the two answers. Each form posts to the same address with the CSRF token of the session.
 * A request that no connector can read shows only "Deny".
 * A request with an approved item that was not delivered shows "Withdraw approval". That form posts to its own address.
 */
export function approvalPage(request: OwnerSummary, csrf: string, now: number, details: string | null = null): Raw {
  const open = waits(request);
  const canWithdraw = approved(request);
  return html`<p class="back"><a href="/approvals">All approvals</a></p>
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
${open ? answers(request, csrf) : ""}
${canWithdraw ? html`<div class="form-actions">${withdraw(request.id, csrf)}</div>
<p class="hint">A withdrawal denies the request. It works only before the delivery starts.</p>` : ""}
</section>`;
}
