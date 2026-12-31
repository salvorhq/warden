import { calendarView } from "./calendar-approval.js";
import { chatHeading, chatView } from "./chat-approval.js";
import { eventRow, requestKey, type AuditRow } from "./audit.js";
import { activityDecision, majorEvent } from "../activity.js";
import type { AgentIdentity } from "../../agent-clients.js";
import { withdrawalVersion } from "../../application/lifecycle.js";
import { EDIT_CARD, NO_EXACT_RULE, type OwnerSummary } from "../../application/connector.js";
import { GMAIL_CARD, type GmailCard } from "../../gmail/text.js";
import { BEEPER_REQUEST_ITEM } from "../../beeper/uri.js";
import { EVENT_URI } from "../../calendar/uri.js";
import { approvalList, listReadScope, previewQuestion } from "../../superlist/summary.js";
import { listIdOf } from "../../superlist/types.js";
import { CALENDAR_REQUEST_ITEM } from "../../messages/types.js";
import { fullLine, oneLine } from "../../text.js";
import { checkRuleInput, isWriteOperation, RuleInputError, SELF_HOSTED_WRITES, SOURCE_WRITES } from "../rule-changes.js";
import { glyph, html, type Raw } from "../html-core.js";
import { SERVICE_NAME, serviceOfRequest } from "../services.js";
import { agentName, agentNames, fullTime, sentenceCase, when, type AgentNamer } from "../words.js";
import { csrfField, detailHeading, facts, flow, overflow, plural, queueState, selected, serviceIcon, status, who } from "./shared.js";

/* ---------- Approvals ---------- */

const ITEM_STATE: Record<string, string> = {
  pending: "Waits for you", approved_once: "Approved one time", approved_always: "Always approved", denied: "Denied", expired: "Expired", delivered: "Delivered", outcome_unknown: "Outcome unknown",
};
const itemState = (state: string) => ITEM_STATE[state] ?? state;
const isApproved = (item: OwnerSummary["items"][number]) => item.state === "approved_once" || item.state === "approved_always";
const approved = (request: OwnerSummary) => request.items.filter(isApproved).length;
const waits = (request: OwnerSummary) => request.items.filter((item) => item.state === "pending").length;

const callArgs = (request: OwnerSummary) => (request.operation?.args ?? {}) as Record<string, unknown>;

/** The link shows only in self-hosted Warden (answers), where a rule can also allow a new Superlist task. */
const LINK_WRITES = { ...SOURCE_WRITES, superlist: SELF_HOSTED_WRITES.superlist! };
/** Only link to targets the form can reproduce. A query placeholder never grants access to a service. */
function allowRule(request: OwnerSummary, item: string): string | null {
  if (request[NO_EXACT_RULE]) return null;
  // A Beeper request has one generic item. Its call names the exact chat, when it has one.
  const chat = item === BEEPER_REQUEST_ITEM ? callArgs(request).chat : undefined;
  const resource = typeof chat === "string" ? chat : item;
  const params = new URLSearchParams({ open: "add", agent: request.agent, resource, request: request.id });
  if (!request.operation) return resource.startsWith("vault://") ? `/rules?${params}` : null;
  const operation = request.operation.op;
  if (!operation || operation === "*" || EVENT_URI.test(resource) || resource === "gdrive:folder:root") return null;
  try {
    checkRuleInput(resource, { agent: request.agent, operation, decision: "allow", note: "" }, LINK_WRITES);
  } catch (error) {
    if (error instanceof RuleInputError) return null;
    throw error;
  }
  params.set("operation", operation);
  return `/rules?${params}`;
}

/** The first line of the question, and its other lines: the exact facts of a write. The card shows both. The queue links to the full details. */
const headline = (request: Pick<OwnerSummary, "question">): [first: string, rest: string] => {
  const text = (request.question ?? "").trim();
  const end = text.indexOf("\n");
  return end < 0 ? [text, ""] : [text.slice(0, end).trim(), text.slice(end + 1).trim()];
};
/** Everything that the owner approves in a Gmail change: the account, all recipients, the subject and the full texts. Nothing is cut, and repeated spaces stay. */
const gmailFacts = (card: GmailCard): Raw => facts([...card.rows.map((row): [string, unknown] => [row.label, html`<span class="email-header">${row.value}</span>`]),
  ...card.blocks.map((block): [string, unknown] => [block.label, html`<div class="email-text">${block.value}</div>`])]);
/** The owner approves the exact words of a Superlist request, so its line breaks and its spaces stay. Other sources keep their own format. */
const isSuperlist = (request: OwnerSummary): boolean => serviceOfRequest(request) === "superlist";
/** Emphasize the list field without changing identical text in the task title or notes. */
function listText(request: OwnerSummary, text?: string, resource = request.items[0]?.resource): Raw | string {
  const list = approvalList(resource, request.question);
  const value = text ?? list?.label ?? resource ?? "";
  if (!list?.name) return value;
  const start = value.indexOf(list.label);
  if (start < 0) return value;
  return html`${value.slice(0, start)}<strong class="list-name">${list.name}</strong> <bdi class="list-id">(${list.id})</bdi>${value.slice(start + list.label.length)}`;
}

const moreLines = (request: OwnerSummary): Raw | "" => {
  const card = request[GMAIL_CARD];
  if (card) return gmailFacts(card);
  const rest = headline(request)[1];
  return rest ? html`<p class="${request[EDIT_CARD] || isSuperlist(request) ? "lines exact" : "lines"}">${listText(request, rest)}</p>` : "";
};

/** No card lists more items than this. The text says how many are missing, and the details page has them all. */
const SHOWN_ITEMS = 5;
/** No description is longer than this. fullLine says how much is missing. */
const ITEM_CHARS = 2000;
/** The target and the effect of each item that waits. The question of a Notion change names neither, so this comes before the answers. */
function pendingItems(request: OwnerSummary): Raw | "" {
  const pending = request.items.filter((item) => item.state === "pending");
  const more = pending.length - SHOWN_ITEMS;
  return pending.length ? html`${pending.slice(0, SHOWN_ITEMS).map((item) => html`<p class="lines">${fullLine(item.description || item.resource, ITEM_CHARS)}</p>`)}${more > 0 ? html`<p class="lines">And ${plural(more, "more item", "more items")}. Open Details to see all of them.</p>` : ""}` : "";
}

/**
 * The large card does not show the whole change: it cuts a description or leaves out an item. An approval then needs the Details
 * page, which cuts nothing. A read has no such limit: its card says what is missing, and it changes nothing.
 */
function cutChange(request: OwnerSummary): boolean {
  if ((!isWriteOperation(request.operation?.op) && !request[EDIT_CARD]) || request[GMAIL_CARD]) return false;
  const pending = request.items.filter((item) => item.state === "pending");
  return pending.length > SHOWN_ITEMS || pending.some((item) => queueLine(item.description || item.resource, ITEM_CHARS).cut);
}

export type ApprovalSort = "newest" | "oldest";
/** The pages that an answer can go back to. The server takes only these two values. */
export type AnswerReturn = "/" | "/approvals";
const returnField = (to: AnswerReturn) => to === "/approvals" ? "" : html`<input type="hidden" name="return_to" value="${to}">`;
/** Keep the chosen order after an answer. The newest first is the default, so it needs no field. */
const sortField = (sort: ApprovalSort) => sort === "oldest" ? html`<input type="hidden" name="sort" value="oldest">` : "";
const sortQuery = (sort: ApprovalSort) => sort === "oldest" ? "?sort=oldest" : "";

/** The question in plain words, or the name of the call when the request has no question. */
const questionTitle = (request: Pick<OwnerSummary, "question" | "operation" | "agent">, nameOf: AgentNamer = agentName): string =>
  sentenceCase(headline(request)[0] || (request.operation ? request.operation.op.replaceAll("_", " ") : `Access request from ${nameOf(request.agent)}`));
/** The title that the owner sees. A Beeper request has a shorter one, with no ID. */
export const requestTitle = (request: Pick<OwnerSummary, "question" | "operation" | "agent"> & Partial<OwnerSummary>, nameOf: AgentNamer = agentName): string => chatHeading(request) ?? questionTitle(request, nameOf);

/** The title on a page. The title of an event card keeps every space. */
const titleText = (request: OwnerSummary, title: string): Raw | string => request[EDIT_CARD] ? html`<span class="exact">${title}</span>` : listText(request, title);

/**
 * The real answer forms: one POST with the CSRF token of the session. "Always allow" is never an answer. It opens the
 * rule form with the agent, the target and the operation filled in. It shows only when a rule can cover the request.
 * `hosted`: the link does not show on the hosted approval pages.
 * `cut`: the card does not show the whole change, so the link to the Details page takes the place of each approval.
 */
function answers(request: OwnerSummary, csrf: string, sort: ApprovalSort, row?: { label: string; review: boolean }, returnTo: AnswerReturn = "/approvals", hosted = false, cut = false): Raw {
  const pending = request.items.filter((item) => item.state === "pending");
  const links = hosted || request.unreadable || cut ? [] : pending.flatMap((item) => {
    const href = allowRule(request, item.resource);
    return href ? [html`<a href="${href}">Always allow${pending.length > 1 ? ` ${row ? oneLine(item.description || item.resource, 80) : item.description || item.resource}` : ""}</a>`] : [];
  });
  const primary = request[EDIT_CARD]?.display && returnTo === "/approvals" && !hosted;
  const once = html`<button class="${row ? "small" : primary || chatHeading(request) !== null ? "gold" : "quiet"}" data-choice="once" name="decision" value="allow_once">${glyph("check")}Allow once</button>`;
  const deny = html`<button class="danger" data-choice="deny" name="decision" value="deny">Deny</button>`;
  const options = row ? overflow(row.label, html`${row.review ? "" : detailsLink(request, sort)}${links}${deny}`) : !links.length ? "" : html`
<button type="button" class="small" data-options aria-controls="options-${request.id}" aria-expanded="false" aria-label="More allow options">${glyph("down")}</button>
<div class="choices" id="options-${request.id}" hidden>${links}</div>`;
  return html`<form method="post" action="/approvals/${request.id}" class="actions answers">
${csrfField(csrf)}${sortField(sort)}${returnField(returnTo)}
${row?.review || cut ? detailsLink(request, sort) : request.unreadable ? "" : once}${options}${row ? "" : deny}</form>`;
}

// Finished edits no longer have an event card. Reads and new events use the same resource.
const calendarEdit = (r: OwnerSummary, hosted = false) => !hosted && r.items.length === 1 && r.items[0]?.resource === CALENDAR_REQUEST_ITEM &&
  (r[EDIT_CARD] !== undefined || r.unreadable || r.operation?.op === "update" || r.operation?.op === "delete");
const pickBox = (r: OwnerSummary, review: boolean, hosted = false, heading?: string) => {
  const label = heading ?? chatHeading(r) ?? (calendarEdit(r, hosted) ? requestTitle(r) : r.id);
  return html`<input type="checkbox" name="request" form="selection" value="${r.id}" aria-label="Select ${label}"${r.unreadable || review ? html` data-deny-only` : ""}>`;
};
const detailsLink = (r: OwnerSummary, sort: ApprovalSort) => html`<a class="details-link" href="/approvals/${r.id}${sortQuery(sort)}">Details ${glyph("right")}</a>`;

/** Decoration only: gold lines that cross. Static SVG paths, so the CSP needs no change. */
const waves = html`<svg class="contours" aria-hidden="true" viewBox="0 0 660 320" preserveAspectRatio="none">
${Array.from({ length: 34 }, (_, n) => html`<path d="M0 ${200 + n * 3.4} C130 ${268 + n * 1.6} 210 ${36 + n * 7} 330 ${96 + n * 3.6} S500 ${268 - n * 5.6} 580 ${120 + n * 1.2} S640 ${150 - n * 3} 662 ${60 + n * 3.4}"/>`)}
</svg>`;

/** The first request that waits, large. The Dashboard and the Approvals page show the same card. `nameOf`: the agent names of that page. */
export function heroCard(request: OwnerSummary, csrf: string, now: number, options: { total?: number; select?: boolean; sort?: ApprovalSort; nameOf?: AgentNamer; returnTo?: AnswerReturn; hosted?: boolean } = {}): Raw {
  const sort = options.sort ?? "newest";
  const items = waits(request);
  const total = options.total ? html`<a class="view-all" href="/approvals">${options.total === 1 ? "View approval" : `View all ${options.total} approvals`} ${glyph("arrow")}</a>` : "";
  const calendar = options.select && !options.hosted ? calendarView(request) : null;
  const select = options.select ? pickBox(request, queuePreview(request, options.nameOf).review, options.hosted, calendar?.heading) : null;
  const chat = chatView(request);
  if (chat) return chat.card({ nameOf: options.nameOf ?? agentName, now, select: select ?? "",
    actions: html`${answers(request, csrf, sort, undefined, options.returnTo, options.hosted)}${detailsLink(request, sort)}${total}` });
  if (calendar && items) return calendar.body(options.nameOf ?? agentName, now, select,
    html`${answers(request, csrf, sort, undefined, options.returnTo, options.hosted)}${detailsLink(request, sort)}`);
  // The calendar card above shows every value whole, so only this card can cut one.
  const cut = !request.unreadable && cutChange(request);
  return html`<section class="panel feature" data-request aria-label="Pending approval">
${waves}
<div class="hero-top">${select}${flow(request.agent, serviceOfRequest(request), options.nameOf)}<span class="hero-time">${when(request.created_at, now)}</span></div>
<h2>${titleText(request, requestTitle(request, options.nameOf))}</h2>
${moreLines(request)}${request[GMAIL_CARD] ? "" : pendingItems(request)}
${request.purpose ? html`<p class="purpose">${request.purpose}</p>` : ""}
${items > 1 ? html`<p class="purpose">This approval covers ${items} items.</p>` : ""}
${request.unreadable ? html`<p class="purpose">This Warden cannot read the request. You can only deny it.</p>` : ""}
${cut ? html`<p class="purpose">This card does not show the whole change. Open Details to read all of it and approve it there.</p>` : ""}
<div class="hero-foot">${answers(request, csrf, sort, undefined, options.returnTo, options.hosted, cut)}${cut ? "" : detailsLink(request, sort)}
${total}</div>
</section>`;
}

/** No request name in a question is longer than this. */
const NAME_CHARS = 200;
/** The name of one item in a question. Two items can show the same name, also when only their cut parts differ. Then the address tells them apart. */
function itemName(request: OwnerSummary, item: OwnerSummary["items"][number]): string {
  const name = item.description || item.resource;
  const shown = fullLine(name, NAME_CHARS);
  const same = request.items.some((other) => other !== item && fullLine(other.description || other.resource, NAME_CHARS) === shown);
  return `"${shown}"${same && name !== item.resource ? ` (${fullLine(item.resource, NAME_CHARS)})` : ""}`;
}
/** What a withdrawal of the whole request does. When only some items are approved, it denies only these, so the text names them. */
function withdrawEffect(request: OwnerSummary): string {
  const items = request.items.filter(isApproved);
  if (items.length === request.items.length) return "This denies the request.";
  const names = items.slice(0, SHOWN_ITEMS).map((item) => itemName(request, item));
  if (items.length > SHOWN_ITEMS) names.push(plural(items.length - SHOWN_ITEMS, "more item", "more items"));
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
  const pending = waits(request);
  return `This denies only the approved ${items.length === 1 ? "item" : "items"} ${list}. ${pending ? `${plural(pending, "pending item stays", "pending items stay")} pending.` : "The other items in the request do not change."}`;
}
/** The question before a withdrawal: which request, and what the withdrawal does. `resource`: the withdrawal is only for this item of the request. */
export function withdrawQuestion(request: OwnerSummary, nameOf: AgentNamer = agentName, resource?: string): string {
  // Without a question or a call, the title has the name of the agent already.
  const list = approvalList(request.items[0]?.resource, request.question);
  const heading = requestTitle(request, nameOf);
  const shown = list ? (request.operation?.op === "create" ? `${heading} in ${list.label}` : heading)
    : request[EDIT_CARD] ? heading : fullLine(heading, NAME_CHARS);
  const title = `"${shown}"${headline(request)[0] || request.operation ? ` from ${nameOf(request.agent)}` : ""}`;
  const item = resource ? request.items.find((i) => i.resource === resource) : undefined;
  const what = item ? `${itemName(request, item)} in the request ${title}` : title;
  const effect = !item ? withdrawEffect(request) : `This denies only this item.${request.items.length > 1 ? " The other items in the request do not change." : ""}`;
  return `Withdraw the approval for ${what}? ${effect} It works only before the delivery starts.`;
}
const withdraw = (request: OwnerSummary, csrf: string, sort: ApprovalSort, nameOf: AgentNamer) => html`<form method="post" action="/approvals/${request.id}/withdraw" class="inline" data-confirm-style="danger" data-confirm="${withdrawQuestion(request, nameOf)}">
${csrfField(csrf)}${sortField(sort)}<input type="hidden" name="version" value="${withdrawalVersion(request.items.filter(isApproved))}"><button class="danger">Withdraw approval</button></form>`;

const subject = (request: OwnerSummary, sort: ApprovalSort, nameOf: AgentNamer) => html`<a class="subject" href="/approvals/${request.id}${sortQuery(sort)}">${titleText(request, requestTitle(request, nameOf))}</a>`;

/** Count the normalized text so that joining whitespace alone does not require review. */
function queueLine(value: string, limit: number) {
  const full = oneLine(value, Number.MAX_SAFE_INTEGER);
  const cut = full.length > limit;
  return { text: cut ? oneLine(full, limit) : full, cut };
}

/** The same for an event card: only the end can be missing. Every space and sign before it stays, and no emoji splits. */
function exactLine(value: string, limit: number) {
  if (value.length <= limit) return { text: value, cut: false };
  let text = "";
  for (const { segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(value)) {
    if (text.length + segment.length >= limit) break;
    text += segment;
  }
  return { text: `${text}…`, cut: true };
}

/** The longest list name in the row of a hosted read. The full ID is always next to it, and Details has the whole name. */
const ROW_NAME_CHARS = 80;
/**
 * The texts in the row of a request for one Superlist list. `complete`: the title is short, and the row says what a read covers.
 * `byId`: the owner approves the list by its ID, and the name only helps. A long name is then cut, and it needs no review.
 */
function listPreview(r: OwnerSummary, resource: string | undefined, summary: string, byId: boolean) {
  const list = r.unreadable ? null : approvalList(resource, r.question);
  if (!list) return null;
  const create = r.operation?.op === "create";
  const name = byId && list.name ? `“${oneLine(list.name.slice(1, -1), ROW_NAME_CHARS)}”` : list.name;
  const title = `${create ? "Create task in" : "Read"} ${name ?? "a Superlist list"}`;
  const scope = listReadScope(r.question);
  // The first two lines of a create question already appear above the task details. The purpose has its own line, so long notes cannot hide it.
  const lines = create ? [queueLine(r.question?.split("\n").slice(2).join(" · ") ?? "", 160).text, queueLine(r.purpose ?? "", 160).text]
    : [scope ? sentenceCase(scope) : "", summary];
  return { id: list.id, title, lines: lines.filter(Boolean), complete: title.length <= 100 && (create || scope !== null) };
}

/** The queue and the bulk handler must agree on what the owner can see before allowing a request. */
export function queuePreview(r: OwnerSummary, nameOf: AgentNamer = agentName) {
  const first = r.items.find((item) => item.state === "pending");
  const shown = { ...r, question: previewQuestion(first?.resource, r.question) };
  const [question, details] = headline(shown);
  const line = r[EDIT_CARD] ? exactLine : queueLine;
  const title = line(questionTitle(shown, nameOf), 100);
  // The item of a hosted list read repeats the question. The row already shows all of it: the name, the full ID and the scope.
  const repeats = first !== undefined && first.description === r.question && listReadScope(r.question) !== null && approvalList(first.resource, r.question) !== null;
  const summary = line([r[EDIT_CARD] ? details.replaceAll("\n", " · ") : details, repeats ? "" : first?.description || first?.resource, r.purpose].filter(Boolean).join(" · "), 160);
  const list = listPreview(r, first?.resource, summary.text, repeats);
  // The row of a list does not show the title above. It shows its own title, the ID and the scope.
  const review = isWriteOperation(r.operation?.op) || r.operation?.op === "send" || r[GMAIL_CARD] !== undefined || r.items.length > 1 || (list ? !list.complete : title.cut) || summary.cut;
  const label = question || r.operation ? `${title.text.replace(/\.$/, "")} from ${nameOf(r.agent)}` : title.text;
  return { title: title.text, summary: summary.text, review, label, list };
}

/** The ID has its own grid row and is never cut. The other texts wrap too, but a row that needs Details can end them in an ellipsis. */
function listRow(r: OwnerSummary, sort: ApprovalSort, { list, review }: { list: NonNullable<ReturnType<typeof listPreview>>; review: boolean }): Raw {
  return html`<div class="request list-row${review ? " review-required" : ""}">${serviceIcon("superlist")}<div>
<span class="request-title"><span class="sr">Superlist </span><a class="subject" href="/approvals/${r.id}${sortQuery(sort)}">${list.title}</a></span>
<bdi class="list-id">${list.id}</bdi>
${list.lines.map((line) => html`<p class="lines">${line}</p>`)}</div></div>`;
}

function requestRow(r: OwnerSummary, now: number, csrf: string, sort: ApprovalSort, nameOf: AgentNamer, hosted: boolean): Raw {
  const service = serviceOfRequest(r);
  const pending = r.items.filter((item) => item.state === "pending");
  const { title, summary, review, label, list } = queuePreview(r, nameOf);
  const calendar = hosted ? null : calendarView(r);
  const chat = chatView(r);
  const heading = calendar?.heading ?? chat?.title;
  const actions = answers(r, csrf, sort, { label: heading !== undefined ? `${heading} from ${nameOf(r.agent)}` : label, review }, undefined, hosted);
  const count = r.unreadable ? "Deny only" : pending.length > 1 ? plural(pending.length, "item", "items") : "";
  return html`<tr data-request>
<td>${pickBox(r, review, hosted, calendar?.heading)}</td>
<td>${list ? listRow(r, sort, { list, review }) : calendar ? html`<div class="request calendar-row">${serviceIcon(service)}<div>
<span class="request-title"><span class="sr">Google Calendar </span><a class="subject exact" href="/approvals/${r.id}${sortQuery(sort)}">${calendar.heading}</a></span>
<p class="lines">${calendar.summary}</p></div></div>` : html`<div class="request${review ? " review-required" : ""}${chat ? " chat-row" : ""}">${serviceIcon(service)}<div><span class="request-title">${chat ? html`<span class="sr">${SERVICE_NAME[service]} </span>` : `${SERVICE_NAME[service]} · `}<a class="subject" href="/approvals/${r.id}${sortQuery(sort)}">${chat?.title ?? titleText(r, title)}</a></span>
${count ? html`<span class="count">${count}</span>` : ""}${chat && !review ? chat.about() : ""}${chat?.line ?? html`<p class="${r[EDIT_CARD] ? "lines exact" : "lines"}">${summary}</p>`}</div></div>`}</td>
<td>${who(r.agent, nameOf)}</td><td>${when(r.created_at, now)}</td><td><div class="row-actions">${actions}</div></td>
</tr>`;
}

/** Hosted only: the item text already shows the full ID of the list, so the line under it does not repeat the ID. */
function showsListId(item: OwnerSummary["items"][number], hosted: boolean): boolean {
  const id = hosted && listIdOf(item.resource);
  return !!id && (item.description || item.resource).includes(id);
}

/** The first request is the large card. The table has the others, and its header selects all of them, also the card. `known`: the agents of this Warden, for the names. */
export function approvalsPage(requests: OwnerSummary[], now: number, undelivered: OwnerSummary[], csrf: string, maxBulk: number, sort: ApprovalSort = "newest", known: readonly (string | AgentIdentity)[] = [], hosted = false, history: AuditRow[] | null = []): Raw {
  const decided = (history ?? []).filter(({ entry }) => majorEvent(entry) && ["approved", "refused", "mixed", "chat", "chat_denied", "withdrawn"].includes(activityDecision(entry) ?? ""));
  const recent = [...new Map(decided.map(row => [requestKey(row.entry) ?? row.seq, row])).values()].sort((a, b) => b.seq - a.seq).slice(0, 3);
  const nameOf = agentNames([...known, ...decided.map(r => r.entry.agent), ...requests.map((r) => r.agent), ...undelivered.map((r) => r.agent)]);
  const time = (r: OwnerSummary) => Date.parse(r.created_at) || 0;
  const ordered = [...requests].sort((a, b) => sort === "oldest" ? time(a) - time(b) : time(b) - time(a));
  const [first, ...rest] = ordered;
  return html`<div class="heading between"><h1>Approvals</h1><div id="approval-order">${first ? html`<form method="get" action="/approvals" class="inline sort"><select name="sort" aria-label="Sort approvals" data-autosubmit>
<option value="newest"${selected(sort === "newest")}>Newest first</option><option value="oldest"${selected(sort === "oldest")}>Oldest first</option></select><button class="no-script">Sort</button></form>` : ""}</div></div>
${first ? heroCard(first, csrf, now, { select: true, sort, nameOf, hosted }) : html`<section class="panel health">${queueState(0)}</section>`}
${rest.length ? html`<section class="panel queue"><table class="data"><thead><tr>
<th><input id="all" type="checkbox" aria-label="Select all approvals"></th>
<th><label for="all">Integration and request</label></th><th>Agent</th><th>Time</th><th>Actions</th></tr></thead>
<tbody>${rest.map((r) => requestRow(r, now, csrf, sort, nameOf, hosted))}</tbody></table></section>` : ""}
${first ? html`<form method="post" action="/approvals/bulk" id="selection" data-limit="${maxBulk}" hidden>
${csrfField(csrf)}${sortField(sort)}<strong id="total" aria-live="polite"></strong>
<button class="quiet" name="decision" value="allow_once">Allow once</button>
<button class="danger" name="decision" value="deny">Deny</button>
<button type="button" id="clear" class="plain" aria-label="Clear the selection">${glyph("close")}</button>
</form>` : ""}
${undelivered.length ? html`<section class="card"><h2>Approved, not delivered yet</h2>
<p class="hint">You can withdraw an approval until delivery starts.</p>
<ul class="rules">${undelivered.map((r) => html`<li class="between"><div>${subject(r, sort, nameOf)}${chatView(r)?.line ?? (r[GMAIL_CARD] ? "" : moreLines(r))}<p>${nameOf(r.agent)} · ${when(r.created_at, now)}</p></div>${withdraw(r, csrf, sort, nameOf)}</li>`)}</ul></section>` : ""}
<section class="panel events decisions"><div class="section-head"><h2>Recent decisions</h2><a href="/audit">View activity ${glyph("arrow")}</a></div>
${recent.length ? html`<ol>${recent.map(row => eventRow("", row, now, nameOf, undefined, undefined, "request"))}</ol>` : html`<p class="empty">${history ? "No recent decisions." : "Recent decisions are unavailable."}</p>`}</section>`;
}

/**
 * One request, with the two answers. Each form posts to the same address with the CSRF token of the session.
 * A request that no connector can read shows only "Deny".
 * A request with an approved item that was not delivered shows "Withdraw approval". That form posts to its own address.
 */
export function approvalPage(request: OwnerSummary, csrf: string, now: number, details: string | null = null, sort: ApprovalSort = "newest", known: readonly (string | AgentIdentity)[] = [], hosted = false): Raw {
  const nameOf = agentNames([...known, request.agent]);
  const open = waits(request);
  const canWithdraw = approved(request);
  const chat = chatView(request);
  if (chat) return html`${detailHeading("Approvals", `/approvals${sortQuery(sort)}`, "All approvals")}${chat.detail({ nameOf, now, details, actions: html`${open ? answers(request, csrf, sort, undefined, undefined, hosted)
    : status(canWithdraw ? "allow" : "", canWithdraw ? "Approved, not delivered yet" : itemState(request.items[0]!.state))}${canWithdraw ? withdraw(request, csrf, sort, nameOf) : ""}` })}`;
  const calendar = hosted ? null : calendarView(request);
  if (calendar) {
    const actions = open ? answers(request, csrf, sort, undefined, undefined, hosted)
      : html`${itemState(request.items[0]!.state)}${canWithdraw ? withdraw(request, csrf, sort, nameOf) : ""}`;
    return html`${detailHeading("Approvals", `/approvals${sortQuery(sort)}`, "All approvals")}${calendar.body(nameOf, now, null, actions, details)}`;
  }
  const calendarFallback = calendarEdit(request, hosted);
  return html`${detailHeading("Approval request", `/approvals${sortQuery(sort)}`, "All approvals")}
<section class="card" data-request>
<div class="detail-flow">${flow(request.agent, serviceOfRequest(request), nameOf)}</div>
<p>${status(open ? "ask" : "", open ? `${plural(open, "item waits", "items wait")} for your answer.` : "No item waits for an answer.")}</p>
${canWithdraw ? html`<p>${status("allow", `${plural(canWithdraw, "item is", "items are")} approved and not delivered yet.`)}</p>` : ""}
${facts([
    ["Agent", nameOf(request.agent)],
    ["Question", request[EDIT_CARD] ? titleText(request, request[EDIT_CARD].headline) : request[GMAIL_CARD]?.headline ?? (request.question && isSuperlist(request) ? html`<p class="lines exact">${listText(request, request.question)}</p>` : request.question)],
    // Hosted only: the names read again from the upstream for this page. They are not stored.
    ["Details", details],
    ["Purpose", request.purpose],
    ["Task", request.task_id],
    ["Request", calendarFallback ? null : request.id],
    ["Asked", fullTime(request.created_at)],
    ["Expires", fullTime(request.expires_at)],
    ["Call", !calendarFallback && request.operation ? request.operation.op : null],
    ["Arguments", !calendarFallback && request.operation?.args ? JSON.stringify(request.operation.args) : null],
  ])}
${request[EDIT_CARD] ? html`<h2>${request[EDIT_CARD].title ?? "Event"}</h2><div class="exact">${facts(request[EDIT_CARD].rows)}</div>` : ""}
${request[GMAIL_CARD] ? html`<h2>Email</h2>${gmailFacts(request[GMAIL_CARD])}` : ""}
${request.unreadable ? html`<p class="flash error">This Warden cannot read the request. You can only deny it.</p>` : ""}
<h2>What it covers</h2>
<ul class="rules">${request.items.map((item) => html`<li><span class="rule-text">${item.description || item.resource}${item.count !== null ? ` (${item.count})` : ""}</span>
<span class="meta">${calendarFallback || showsListId(item, hosted) ? "" : html`${listText(request, undefined, item.resource)} · `}${itemState(item.state)}${item.reason ? ` · ${item.reason}` : ""}</span></li>`)}</ul>
${open ? answers(request, csrf, sort, undefined, undefined, hosted) : ""}
${canWithdraw ? html`<div class="form-actions">${withdraw(request, csrf, sort, nameOf)}</div>` : ""}
</section>`;
}
