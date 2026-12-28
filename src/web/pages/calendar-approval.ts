import { EDIT_CARD, type OwnerSummary } from "../../application/connector.js";
import { glyph, html, type Raw } from "../html-core.js";
import { fullTime, when, type AgentNamer } from "../words.js";
import { serviceIcon, who } from "./shared.js";

// Compact only an unambiguous single-day range. Keep both offsets across clock changes,
// and keep the original words for different zones, unknown zones and all-day events.
function eventTime(value: string) {
  const match = /^(\w+ \d+ \w+ \d{4}), ([\d:.]+ [AP]M) (UTC[+-]\d\d:\d\d) to ([\d:.]+ [AP]M) \3 \(([\w/+-]+) time\)$/.exec(value);
  if (!match) return value;
  const [, date, from, offset, to, zone] = match;
  const city = zone!.startsWith("Europe/") ? zone!.slice(7).replaceAll("_", " ") : zone;
  return html`${date} · ${from} to ${to}<span class="event-zone">${city} time (${offset})</span>`;
}

function guests(list: string[], other?: string[], added = false) {
  if (!list.length) return "None";
  const same = new Set(other);
  return html`<ul class="event-guests">${list.map((guest) => {
    const different = other && !same.has(guest);
    const person = added && different ? guest.replace(/ \(new\)$/, "") : guest;
    return html`<li><bdi class="exact">${person}</bdi>${different ? html` <strong class="${added ? "green" : "red"}">${added ? "Added" : "Removed"}</strong>` : ""}</li>`;
  })}</ul>`;
}

const row = (name: string, value: string | Raw) => html`<div><dt>${name}</dt><dd class="exact">${value}</dd></div>`;

/** Only an intact, single event has a comparison. The normal approval page handles all other states. */
export function calendarView(request: OwnerSummary) {
  const card = request[EDIT_CARD];
  const view = card?.display;
  if (!card || !view || request.unreadable || request.items.length !== 1) return null;
  const values = new Map(card.rows);
  const title = values.get("Title before") ?? values.get("Title");
  if (!title || !values.has("Notifications")) return null;
  const heading = `${view.action} ${title}`;
  const reply = values.has("Your new answer");
  const notice = view.notify ? "Notify guests" : "No notification request";
  const summary = view.changes.length && !reply
    ? new Intl.ListFormat("en").format(view.changes.map(([field]) => field.toLowerCase())) : notice;

  const cell = (field: string, value: string, after: boolean) => {
    if (field === "Guests") return after ? guests(view.nextGuests, view.guests, true) : guests(view.guests, view.nextGuests);
    return html`<bdi class="exact">${field === "Time" ? eventTime(value) : value}</bdi>`;
  };
  const context = (key: string) => {
    const value = values.get(key);
    return value === undefined ? "" : row(key, key === "Time" ? eventTime(value) : value);
  };
  const sameGuests = values.has("Guests");
  const body = (nameOf: AgentNamer, now: number, select: Raw | null, actions: Raw, details?: string | null) => html`
<section class="panel${select ? " feature" : ""} event-review" data-request aria-label="Calendar approval">
<div class="event-head">
  ${select}${serviceIcon("google-calendar")}
  <div class="event-subject">
    <h2>${view.action === "Delete" ? html`<span class="red">Delete</span>` : view.action} <bdi class="exact">${title}</bdi></h2>
    <div class="event-account">Google Calendar · <bdi class="exact">${view.calendar}</bdi> · <bdi class="exact">${view.account}</bdi></div>
  </div>
  <div class="event-source">${who(request.agent, nameOf)}${when(request.created_at, now)}</div>
</div>
${view.changes.length ? html`<div class="event-diff">
  <div class="event-columns" aria-hidden="true"><span>Change</span><span>Before</span><span>After</span></div>
  ${view.changes.map(([field, before, after]) => html`<div class="event-pair"><h3>${field}</h3><div><span class="event-side">Before</span>${cell(field, before, false)}</div><div><span class="event-side">After</span>${cell(field, after, true)}</div></div>`)}
</div>` : ""}
<div class="event-context">
  <dl>${["Time", "Location", "Description", "Video meeting"].map(context)}${sameGuests ? context("Repeats") : ""}</dl>
  <dl>${context("Organizer")}${sameGuests ? row(reply ? "Guests now" : "Guests", guests(view.guests)) : context("Repeats")}</dl>
</div>
<div class="event-notice">${glyph("agents")}<div><h3>${notice}</h3><p>${values.get("Notifications")}</p></div></div>
<div class="event-meta"><dl>
  ${request.purpose ? row("Agent’s purpose", request.purpose) : ""}
  ${request.task_id ? row("Task", request.task_id) : ""}${details ? row("Details", details) : ""}
  </dl>
  ${!select ? html`<div class="event-dates"><span>Requested ${fullTime(request.created_at)}</span><span>Expires ${fullTime(request.expires_at)}</span></div>` : ""}
</div>
<div class="event-actions">${actions}</div>
</section>`;
  return { heading, summary: html`<span class="exact">${view.calendar}</span> · ${summary}`, body };
}
