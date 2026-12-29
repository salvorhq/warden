/**
 * The approval text of a change of an existing event. The web app, the CLI and the MCP form all show the same rows.
 * No text of the event or of the agent is cut, and none can make a row of its own.
 */
import { normalizeAddress } from "../google/address.js";
import type { EditCard } from "../application/connector.js";
import { after, codePoint, extraGuests, fraction, hasGuest, ownEntry, type Attendee, type EditOperation, type EventView, type Moment } from "./edit-event.js";
import { formatDays, validTimeZone } from "./summary.js";

/** The two sides of a change are different but the approval shows the same words for both. */
export class UnshowableChange extends Error {}

/**
 * One line with the whole text. Every space, emoji, joiner and variation selector stays as it is. A line break is \n, a carriage return
 * is \r, a tab is \t, and a backslash of the text itself is \\. A space that is not the usual one, a control character, a direction sign
 * and another character without a visible form is its code, such as \u{00A0}. So no text can look like a code, and two different texts
 * never give the same line. It never refuses a text. The tags of a flag, such as the flag of England, are a part of the emoji.
 */
export function visible(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t")
    .replace(/\p{RGI_Emoji_Tag_Sequence}|(?! )[\p{Zs}\p{Zl}\p{Zp}\p{Cc}\p{Cs}\u2800\ufff9-\ufffb[\p{Default_Ignorable_Code_Point}--[\u200c\u200d\p{Variation_Selector}]]]/gv,
      (found) => found.startsWith("🏴") ? found : `\\u{${codePoint(found)}}`);
}
/** Each quotation mark stays as it is: 12" is not 12'. The value is the whole row, so a mark in it cannot end the row. */
const quote = (value: string): string => `“${value}”`;
const text = (value: string, none: string): string => value ? quote(visible(value)) : none;
/**
 * The name of a person, inside a row with more facts. A name with an address in it could look like one more guest, so there a
 * backslash comes before each quotation mark. A backslash of the name itself is \\ already. All signs of the name stay.
 */
const personName = (value: string): string => {
  const name = visible(value);
  return quote(name.normalize("NFKC").includes("@") ? name.replace(/["\p{Pi}\p{Pf}\u201e\u2033\u2036\u3003\u02dd\u02ba\u275d-\u2760\u276e\u276f\u301d-\u301f\uff02]/gu, "\\$&") : name);
};

const day = (d: Date, timeZone: string) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone }).format(d).replace(/^(\w+),/, "$1");
/** "UTC+01:00". The same clock time comes two times in the night when the clock goes back, and only the offset tells them apart. */
const offset = (d: Date, timeZone: string) => {
  const name = new Intl.DateTimeFormat("en-US", { timeZoneName: "longOffset", timeZone }).formatToParts(d).find((p) => p.type === "timeZoneName")!.value;
  return `UTC${name.replace(/^(GMT|UTC)/, "") || "+00:00"}`;
};
/** "10:00 AM UTC+01:00". Seconds show only when there are some. */
function clock(dateTime: string, timeZone: string): string {
  const d = new Date(dateTime);
  const part = fraction(dateTime);
  const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", ...(part || d.getTime() % 60_000 ? { second: "2-digit" as const } : {}), hour12: true, timeZone })
    .format(d).replace(/\s/g, " ");
  return `${part ? time.replace(" ", `.${part} `) : time} ${offset(d, timeZone)}`;
}
/** "Fri 16 Oct 2026, 10:00 AM UTC+01:00 to 11:30 AM UTC+01:00 (Europe/Lisbon time)", or the days of an all-day event. */
function when(start: Moment, end: Moment, fallback: string): string {
  if ("date" in start || "date" in end) return "date" in start && "date" in end ? formatDays(start.date, end.date) : "";
  const zoneOf = (t: { timeZone?: string }) => t.timeZone && validTimeZone(t.timeZone) ? t.timeZone : fallback;
  /** An event can have no zone, or one that Warden does not know. The words say so, because a change gives it a zone. */
  const wordsOf = (t: { timeZone?: string }) => zoneOf(t) === t.timeZone ? `(${t.timeZone} time)`
    : `(${fallback} time, the zone of the calendar${t.timeZone ? `; the event has the unknown zone ${quote(visible(t.timeZone))}` : ""})`;
  const [zone, endZone] = [zoneOf(start), zoneOf(end)];
  const [words, endWords] = [wordsOf(start), wordsOf(end)];
  const [first, last] = [day(new Date(start.dateTime), zone), day(new Date(end.dateTime), endZone)];
  const [from, to] = [`${first}, ${clock(start.dateTime, zone)}`, clock(end.dateTime, endZone)];
  return words === endWords ? `${from} to ${first === last ? "" : `${last}, `}${to} ${words}` : `${from} ${words} to ${last}, ${to} ${endWords}`;
}
/** The facts of a time: the exact instant and the zone. Two notations of one instant are the same time. */
const momentFacts = (t: Moment): string => "date" in t ? t.date : JSON.stringify([Date.parse(t.dateTime.replace(/\.\d+/, "")), fraction(t.dateTime), t.timeZone ?? null]);

const RESPONSE: Record<string, string> = { accepted: "accepted", declined: "declined", tentative: "maybe", needsAction: "no answer yet" };
const ANSWER = { accepted: "Yes (accepted)", declined: "No (declined)", tentative: "Maybe (tentative)" } as const;
function guest(a: Attendee, owner: string): string {
  const details = [normalizeAddress(a.email) === owner ? "you" : "", a.displayName ? personName(a.displayName) : "",
    a.responseStatus ? RESPONSE[a.responseStatus] ?? visible(a.responseStatus) : "new", a.optional ? "optional" : ""].filter(Boolean);
  const extra = extraGuests(a);
  return `${normalizeAddress(a.email) ?? visible(a.email)} (${details.join(", ")})${extra ? ` (+${extra} additional ${extra === 1 ? "guest" : "guests"})` : ""}`;
}

/** Google: with more than 200 guests, "response status is not propagated to the guests". */
const MANY_GUESTS = 200;
function notifications(op: EditOperation): string {
  const { change: c, before } = op;
  // The request has sendUpdates=all. That is a request to Google, and no proof that an email arrives.
  if (c.kind === "respond") {
    const organizer = `The organizer, ${before.organizer.email},`;
    return `Warden asks Google to notify all guests of your answer. ${before.attendees.length > MANY_GUESTS
      ? `${organizer} can see it. The event has more than ${MANY_GUESTS} guests, so Google does not share it with the other guests.`
      : `${organizer} and the other guests can see it.`} Google decides who gets an email.`;
  }
  if (!hasGuest(op)) return "There are no guests, so Google notifies nobody.";
  if (c.notify) return c.kind === "delete" ? "Warden asks Google to notify the guests that the event is canceled. Google decides who gets an email."
    : "Warden asks Google to notify the guests about this change. Google decides who gets an email.";
  return `Warden does not ask Google to notify the guests. The ${c.kind === "delete" ? "removal" : "change"} can still appear in their calendars.`;
}

export function editCard(op: EditOperation): EditCard {
  const { before, change: c, calendar, account } = op;
  const then = after(before, c);
  const owner = normalizeAddress(account.address) ?? account.address;
  const guests = before.attendees.map((a) => guest(a, owner));
  const nextGuests = then === before ? guests : then.attendees.map((a) => guest(a, owner));
  const changes: NonNullable<EditCard["display"]>["changes"] = [];
  const words = `your calendar ${quote(visible(calendar.name))}`;
  const rows: EditCard["rows"] = [["Calendar", `${quote(visible(calendar.name))} (${visible(calendar.id)}), in the Google account ${account.address} (${account.id})`]];
  /** One row for a field that stays, and a row for each side of a field that changes. */
  const field = (label: string, show: (v: EventView) => string, raw: (v: EventView) => string) => {
    const [a, b] = [show(before), show(then)];
    if (a !== b) {
      rows.push([`${label} before`, a], [`${label} after`, b]);
      changes.push([label, a, b]);
    } else if (raw(before) !== raw(then)) throw new UnshowableChange(label);
    else rows.push([label, a]);
  };
  if (c.kind === "respond") {
    const current = RESPONSE[ownEntry(before)?.responseStatus ?? "needsAction"] ?? "unknown";
    rows.push(["Your answer now", current], ["Your new answer", ANSWER[c.answer]]);
    changes.push(["Your reply", current, ANSWER[c.answer]]);
  }
  field("Title", (v) => text(v.title, "(no title)"), (v) => v.title);
  field("Time", (v) => when(v.start, v.end, calendar.zone), (v) => `${momentFacts(v.start)} ${momentFacts(v.end)}`);
  field("Location", (v) => text(v.location, "(no location)"), (v) => v.location);
  field("Description", (v) => text(v.description, "(no description)"), (v) => v.description);
  field("Guests", (v) => (v === before ? guests : nextGuests).join(", ") || "none", (v) => JSON.stringify(v.attendees));
  rows.push(["Organizer", `${before.organizer.email}${before.organizer.name ? ` (${personName(before.organizer.name)})` : ""}`], ["Repeats", "No"]);
  if (before.meeting) rows.push(["Video meeting", `${visible(before.meeting)}${c.kind === "delete" ? "" : " (stays the same)"}`]);
  rows.push(["Notifications", notifications(op)]);
  const headline = c.kind === "respond" ? `Answer ${ANSWER[c.answer]} to an invitation in ${words}.` : c.kind === "delete" ? `Delete an event from ${words}.` : `Change an event in ${words}.`;
  const action = c.kind === "respond" ? { accepted: "Accept", declined: "Decline", tentative: "Reply maybe to" }[c.answer]
    : c.kind === "delete" ? "Delete" : "Update";
  return { headline, rows, display: {
    action, calendar: quote(visible(calendar.name)) + (calendar.id === account.address ? "" : ` (${visible(calendar.id)})`),
    account: `${visible(account.address)} (${visible(account.id)})`,
    changes, guests, nextGuests,
    notify: c.kind === "respond" || (c.notify && hasGuest(op)),
  } };
}
/** True when the owner would see a difference between the two sides of an update. */
export const showsChange = (card: EditCard): boolean => card.rows.some(([label]) => label.endsWith(" after"));
/** The card as lines. Each value is one line, so no value can look like another row. */
export const cardText = (card: EditCard): string => [card.headline, ...card.rows.map(([label, value]) => `${label}: ${value}`)].join("\n");
