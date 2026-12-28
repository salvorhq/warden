/** The approval of a Beeper request: the chat and the message first, then the facts. It shows no ID of a chat or a request. */
import { CHAT_REQUEST, type ChatRequest, type OwnerSummary } from "../../application/connector.js";
import { BEEPER_REQUEST_ITEM } from "../../beeper/uri.js";
import { oneLine } from "../../text.js";
import { glyph, html, type Raw } from "../html-core.js";
import { exactTime, fullTime, when, type AgentNamer } from "../words.js";
import { info, plural, serviceIcon, who } from "./shared.js";

type Part = Raw | string;
interface Frame { nameOf: AgentNamer; now: number; actions: Raw }

const inChat = (r: ChatRequest) => r.chat ? ` in ${r.chat}` : "";
/** What the agent wants to do, and where. A finished request has no names, so only the action stays. `short`: for a queue row, so the name of the chat fits on a phone. */
function headingOf(r: ChatRequest, short = false): string {
  switch (r.kind) {
    case "send": return `Send a ${r.fromDraft ? "draft" : "message"}${r.chat ? ` to ${r.chat}` : ""}`;
    case "draft": return `Write a draft${r.chat ? ` for ${r.chat}` : ""}`;
    case "messages": return r.chat ? `Read ${r.older ? "older " : short ? "" : "the newest "}messages${inChat(r)}` : "Read messages";
    case "search": return `Search messages${r.query ? ` for ${r.query}` : ""}${inChat(r)}`;
    case "chats": return `List your chats${r.query ? ` with a name like ${r.query}` : ""}`;
  }
}
const people = (names: string[]) => html`<ul class="chat-people">${names.map((name) => html`<li><bdi>${name}</bdi></li>`)}</ul>`;
const row = (name: string, value: Part | null | undefined) => value ? html`<div><dt>${name}</dt><dd>${value}</dd></div>` : "";
const notice = (icon: "shield" | "agents", title: string, text: string) => html`<div class="chat-notice">${glyph(icon)}<div><h3>${title}</h3><p>${text}</p></div></div>`;

/** null: not a Beeper request. A request that this Warden cannot read has only the general words. */
export function chatHeading(request: Partial<OwnerSummary>): string | null {
  if (!request.items?.some((item) => item.resource === BEEPER_REQUEST_ITEM)) return null;
  const r = request[CHAT_REQUEST];
  return r ? headingOf(r) : "Beeper request";
}

export function chatView(request: OwnerSummary) {
  const heading = chatHeading(request);
  if (heading === null) return null;
  const r = request[CHAT_REQUEST];
  const text = request.outgoing?.text;
  const dates = r ? ([["after", r.after], ["before", r.before]] as const).flatMap(([word, time]) => time ? [html`${word} ${exactTime(time)}`] : []) : [];
  const joined = (parts: Array<Part | null | undefined | false>) => parts.filter(Boolean).map((part, i) => html`${i ? " · " : ""}${part}`);

  const type = r?.details && (r.details.type === "group" ? "Group chat" : "Direct chat");
  const active = type && (r.details?.lastActivity ? exactTime(r.details.lastActivity) : "Unknown");
  const check = r?.details?.sameName ? notice("shield", "Check which chat this is", r.details.sameName === "alike" ? "Another chat in this account can have the same name and the same details. Warden cannot tell them apart. If you are not sure, deny this."
    : "Another chat in this account has the same name. Check the participants, the chat type and the last activity before you allow this.") : "";
  const facts = (details: string | null, oneAccount: boolean) => html`<dl>
${r && (oneAccount || r.accounts.length > 1) ? row(r.accounts.length > 1 ? "Accounts" : "Account", people(r.accounts)) : ""}
${r?.total ? row("Participants", html`${r.participants.length ? people(r.participants) : "None named"}<div class="chat-total">${r.total} in all, with you</div>`) : ""}
${row("Chat type", type)}${row("Last activity", active)}
${dates.length ? row("Dates", html`${joined(dates)}`) : ""}
${row("Agent’s purpose", request.purpose)}${row("Task", request.task_id)}${row("Details", details)}
</dl>`;

  // Line 2 of a queue row: the message or the purpose, then the account. The CSS cuts only the longer part.
  const preview = text !== undefined ? oneLine(text, 160) : joined([r?.details?.sameName && `${type}${r.participants.length ? ` with ${oneLine(r.participants.join(", "), 100)}` : ""}`, ...dates, oneLine(request.purpose ?? "", 160)]);
  const line = html`<p class="lines chat-line"><span>${preview}</span>${r?.accounts.length ? html`<span>${r.accounts.join(", ")}</span>` : ""}</p>`;

  const body = ({ nameOf, now, actions }: Frame, select: Part, details: string | null, dated: boolean) => html`<div class="chat-head">
${select}${serviceIcon("beeper")}
<div class="chat-subject"><h2><bdi>${heading}</bdi></h2>
<div class="chat-account">${joined(["Beeper", r && r.accounts.length > 1 ? plural(r.accounts.length, "account", "accounts") : r?.accounts[0] && html`<bdi>${r.accounts[0]}</bdi>`])}</div></div>
<div class="chat-source">${who(request.agent, nameOf)}${when(request.created_at, now)}</div>
</div>
${text !== undefined ? html`<div class="chat-message"><h3>${r?.kind === "draft" ? "Text of the draft" : "Text to send"}</h3><div class="chat-text" role="region" aria-label="Exact text">${text}</div></div>` : ""}
${check}
${text !== undefined && r?.kind === "draft" ? notice("shield", "Nothing is sent", "Warden only writes the draft in Beeper. If an agent wants to send it, Warden asks you again.") : ""}
${text !== undefined && r?.fromDraft ? notice("shield", "The draft can stay in Beeper after the send.", "Clear it there.") : ""}
${r?.gives ? notice("agents", "What the agent gets", r.gives) : ""}
${request.unreadable ? notice("shield", "This Warden cannot read the request", "You can only deny it.") : ""}
<div class="chat-facts">${facts(details, false)}${dated ? html`<div class="chat-dates"><span>Requested ${fullTime(request.created_at)}</span><span>Expires ${fullTime(request.expires_at)}</span></div>` : ""}</div>
<div class="chat-actions">${actions}</div>`;

  return {
    line, title: r ? headingOf(r, true) : heading,
    /** All the facts of a queue row that has Allow once. The row cuts them, and the owner must not need another page. */
    about: () => r ? info(`about-${request.id}`, heading, html`<h3>${heading}</h3>${check}<div class="chat-facts">${facts(null, true)}</div>`) : "",
    /** The large card of the Dashboard and the Approvals page. app.js finds it by its classes. */
    card: (o: Frame & { select: Part }) => html`<section class="panel feature chat-review" data-request aria-label="Pending approval">
${body(o, o.select, null, false)}
</section>`,
    detail: (o: Frame & { details: string | null }) => html`<section class="panel chat-review" data-request aria-label="Beeper approval">
${body(o, "", o.details, true)}
</section>`,
  };
}
