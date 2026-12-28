/**
 * What Warden can show and change of an existing event (version 1). `inspect` reads an event from Google and refuses each event
 * outside the version 1 limits. It never refuses an event for the characters of a text: the approval shows an unusual one as a code.
 * The same function runs before the approval and again before each try of the write.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson, type AuditArgs } from "../audit.js";
import { normalizeAddress } from "../google/address.js";
import type { RawEvent } from "./edit-api.js";
import { eventUri } from "./uri.js";

export type EditTool = "gcal_update_event" | "gcal_delete_event" | "gcal_respond_event";
export type Answer = "accepted" | "declined" | "tentative";
export type Moment = { dateTime: string; timeZone?: string } | { date: string };

const moment = z.union([
  z.strictObject({ dateTime: z.string(), timeZone: z.string().optional() }),
  z.strictObject({ date: z.string() }),
]);
/** A real day of the calendar, as YYYY-MM-DD. Date.parse takes 30 February with a time as 2 March, so it cannot judge a date. */
export function validDate(value: string): boolean {
  const [, year, month, date] = (/^(\d{4})-(\d{2})-(\d{2})$/.exec(value) ?? []).map(Number);
  if (!year || !month || !date || month > 12) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return date <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}
/** A real day, a time from 00:00 to 23:59:59 and an offset. */
export function validDateTime(value: string): boolean {
  const parts = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  return parts !== null && validDate(parts[1]!) && Number.isFinite(Date.parse(value));
}

/** The part of a second as Google or the agent gave it, without zeros at the end. A Date keeps three digits only. */
export const fraction = (dateTime: string): string => (/\.(\d+)/.exec(dateTime)?.[1] ?? "").replace(/0+$/, "");
const wholeSeconds = (dateTime: string): number => Date.parse(dateTime.replace(/\.\d+/, ""));
type RawMoment = { date?: string; dateTime?: string; timeZone?: string };
const rawMoment = z.looseObject({ date: z.string().optional(), dateTime: z.string().optional(), timeZone: z.string().optional() });
/** Exactly one of `date` and `dateTime`. With both, Warden cannot know which one Google uses. */
const momentOf = (t: RawMoment): Moment | null => {
  if (t.date !== undefined) return t.dateTime === undefined && validDate(t.date) ? { date: t.date } : null;
  return t.dateTime !== undefined && validDateTime(t.dateTime) ? { dateTime: t.dateTime, ...(t.timeZone ? { timeZone: t.timeZone } : {}) } : null;
};
/** The end of an all-day event is the day after the last day, so it comes after the start. A timed event can have no length. */
function inOrder(start: Moment, end: Moment): boolean {
  if ("date" in start || "date" in end) return "date" in start && "date" in end && start.date < end.date;
  const [from, to] = [wholeSeconds(start.dateTime), wholeSeconds(end.dateTime)];
  return from < to || from === to && fraction(start.dateTime).padEnd(9, "0") <= fraction(end.dateTime).padEnd(9, "0");
}
/** The start and the end of an event from Google. null: a date does not exist, the two forms are mixed, or the end comes before the start. */
export function timesOf(raw: Record<string, unknown>): { start: Moment; end: Moment } | null {
  const [from, to] = [rawMoment.safeParse(raw.start), rawMoment.safeParse(raw.end)];
  const start = from.success ? momentOf(from.data) : null;
  const end = to.success ? momentOf(to.data) : null;
  return start && end && inOrder(start, end) ? { start, end } : null;
}

/**
 * The name of the first character that an agent must not write, such as "U+202E": a control character other than a line break or a
 * tab, or a character that changes the direction of the text. null: there is none. It is only for the text of the agent. An event can
 * have these characters already, and Warden shows them as codes.
 */
export function prohibitedSign(value: string): string | null {
  const found = /(?![\n\t])[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.exec(value);
  return found ? `U+${codePoint(found[0])}` : null;
}
export const codePoint = (char: string): string => char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");

/** All fields of a guest stay, so a change of the guest list sends the other guests back as Google gave them. */
const attendee = z.looseObject({ email: z.string(), displayName: z.string().optional(), responseStatus: z.string().optional(), self: z.boolean().optional(),
  organizer: z.boolean().optional(), optional: z.boolean().optional(),
  /** The people that a guest brings, without an address. */
  additionalGuests: z.number().int().min(0).optional() });
export type Attendee = z.infer<typeof attendee>;

const view = z.strictObject({
  id: z.string(), etag: z.string().min(1), title: z.string(), description: z.string(), location: z.string(), start: moment, end: moment,
  attendees: z.array(attendee), organizer: z.strictObject({ email: z.string(), name: z.string().nullable(), self: z.boolean() }), meeting: z.string().nullable(),
});
/** The facts of an event that the approval shows. The write runs only when a fresh read gives exactly the same view. */
export type EventView = z.infer<typeof view>;

const change = z.discriminatedUnion("kind", [
  /** Only the given fields change. "" clears the description or the location. */
  z.strictObject({ kind: z.literal("update"), title: z.string().optional(), description: z.string().optional(), location: z.string().optional(),
    time: z.strictObject({ start: moment, end: moment }).optional(), add: z.array(z.string()), remove: z.array(z.string()), notify: z.boolean() }),
  z.strictObject({ kind: z.literal("delete"), notify: z.boolean() }),
  z.strictObject({ kind: z.literal("respond"), answer: z.enum(["accepted", "declined", "tentative"]) }),
]);
export type EventChange = z.infer<typeof change>;

const operation = z.strictObject({
  version: z.literal(1), source: z.literal("gcal"), tool: z.enum(["gcal_update_event", "gcal_delete_event", "gcal_respond_event"]),
  /** The rule operation. An answer to an invitation changes the event, so it uses "update". */
  op: z.enum(["update", "delete"]),
  /** The approval binds to this account identity. */
  account: z.strictObject({ id: z.string(), address: z.string(), created_at: z.string() }),
  calendar: z.strictObject({ id: z.string(), name: z.string(), zone: z.string() }),
  before: view, change, publicArgs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])), purposeFit: z.number().min(0).max(1).nullable(),
});
/** One stored change. The card of the approval and the body of the request both come from `before` and `change`. */
export type EditOperation = z.infer<typeof operation>;

const KIND = Object.freeze({ gcal_update_event: "update", gcal_delete_event: "delete", gcal_respond_event: "respond" });
/** A stored operation counts only when it is complete and its hash fits its content. */
export function isStoredEdit(value: unknown): value is EditOperation {
  const parsed = operation.safeParse(value);
  if (!parsed.success) return false;
  const op = parsed.data;
  return op.change.kind === KIND[op.tool] && op.op === (op.tool === "gcal_delete_event" ? "delete" : "update") && canonicalJson(op.publicArgs) === canonicalJson(argsOf(op));
}

/** The audit holds IDs, counts, the names of the changed fields and a hash. It never holds a text, a time or a guest. */
export function argsOf(op: Pick<EditOperation, "account" | "calendar" | "before" | "change">): AuditArgs {
  const { change: c, before } = op;
  return { calendar: op.calendar.id, account: op.account.id, event: eventUri(op.calendar.id, before.id), attendee_count: before.attendees.length,
    ...(c.kind === "update" ? { fields: fieldsOf(c).join(","), notify_guests: c.notify } : c.kind === "delete" ? { notify_guests: c.notify } : { response: c.answer }),
    content_sha256: createHash("sha256").update(canonicalJson({ before, change: c })).digest("hex") };
}
/** The fields that the agent named. */
export const fieldsOf = (c: Extract<EventChange, { kind: "update" }>): string[] => [
  ...(c.title === undefined ? [] : ["title"]), ...(c.time ? ["time"] : []), ...(c.location === undefined ? [] : ["location"]),
  ...(c.description === undefined ? [] : ["description"]), ...(c.add.length || c.remove.length ? ["guests"] : [])];

/* ---------- The event now ---------- */

const google = z.looseObject({
  id: z.string(), etag: z.string().min(1), status: z.string().optional(), eventType: z.string().optional(), summary: z.string().optional(), description: z.string().optional(),
  location: z.string().optional(),
  attendees: z.array(attendee).optional(), organizer: z.looseObject({ email: z.string(), displayName: z.string().optional(), self: z.boolean().optional() }),
});
const filled = (value: unknown): boolean => Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== false && value !== "";
const addressOf = (value: unknown): string | null => {
  const email = value !== null && typeof value === "object" ? (value as { email?: unknown }).email : undefined;
  return typeof email === "string" ? normalizeAddress(email) : null;
};

export interface Inspection {
  /** Each guest and the organizer, for the deny rules. Also when Warden refuses the event for another reason. */
  people: string[];
  /** Why Warden cannot change this event. null: it can. */
  problem: string | null;
  view: EventView | null;
}

/** The reason in words, after "Warden cannot change this event: ". */
function problemOf(raw: RawEvent, people: Array<string | null>): string | null {
  if (filled(raw.eventType) && raw.eventType !== "default") return "it is a special event, such as out of office, focus time, a working location or a birthday";
  if (filled(raw.recurringEventId) || filled(raw.recurrence) || filled(raw.originalStartTime)) return "it repeats, or it is one date of an event that repeats";
  if (filled(raw.attachments)) return "it has attachments";
  if (filled(raw.locked)) return "it is locked";
  if (filled(raw.endTimeUnspecified)) return "it has no end time";
  const organizer = raw.organizer as { self?: unknown } | undefined;
  if (filled(raw.attendeesOmitted) || (raw.guestsCanSeeOtherGuests === false && organizer?.self !== true)) return "Google Calendar does not show its whole guest list";
  if (people.includes(null)) return "Warden cannot read the address of its organizer or of a guest";
  return null;
}

function meetingOf(raw: RawEvent): string | null {
  if (typeof raw.hangoutLink === "string" && raw.hangoutLink) return raw.hangoutLink;
  if (!filled(raw.conferenceData)) return null;
  const points = (raw.conferenceData as { entryPoints?: unknown }).entryPoints;
  const uri = Array.isArray(points) ? points.map((p) => (p as { uri?: unknown } | null)?.uri).find((u) => typeof u === "string") : undefined;
  return typeof uri === "string" ? uri : "yes, without a link";
}

export function inspect(raw: RawEvent): Inspection {
  const found = [raw.organizer, ...(Array.isArray(raw.attendees) ? raw.attendees : [])].map(addressOf);
  const people = [...new Set(found.filter((p): p is string => p !== null))];
  const problem = problemOf(raw, found);
  if (problem) return { people, problem, view: null };
  const parsed = google.safeParse(raw);
  const times = timesOf(raw);
  if (!parsed.success || !times) return { people, problem: "Warden cannot read all of its details", view: null };
  const e = parsed.data;
  const view: EventView = { id: e.id, etag: e.etag, title: e.summary ?? "", description: e.description ?? "", location: e.location ?? "", ...times,
    attendees: e.attendees ?? [], organizer: { email: normalizeAddress(e.organizer.email)!, name: e.organizer.displayName ?? null, self: e.organizer.self === true }, meeting: meetingOf(raw) };
  return { people, problem: null, view };
}
/** Google keeps a deleted event as "cancelled". */
export const isGone = (raw: RawEvent | null): raw is null => raw === null || raw.status === "cancelled";
export const sameView = (a: EventView, b: EventView): boolean => canonicalJson(a) === canonicalJson(b);

/* ---------- The event after the change ---------- */

const emailOf = (a: Attendee): string => normalizeAddress(a.email) ?? a.email;
export function guestsAfter(before: EventView, c: EventChange): Attendee[] {
  if (c.kind !== "update") return before.attendees;
  const kept = before.attendees.filter((a) => !c.remove.includes(emailOf(a)));
  return [...kept, ...c.add.filter((email) => !kept.some((a) => emailOf(a) === email)).map((email) => ({ email }))];
}
export function after(before: EventView, c: EventChange): EventView {
  if (c.kind !== "update") return before;
  return { ...before, title: c.title ?? before.title, description: c.description ?? before.description, location: c.location ?? before.location,
    ...(c.time ?? {}), attendees: guestsAfter(before, c) };
}
/** Every person of the change: the organizer, the guests now and the new guests. */
export const peopleOf = (op: Pick<EditOperation, "before" | "change">): string[] =>
  [...new Set([op.before.organizer.email, ...op.before.attendees.map(emailOf), ...(op.change.kind === "update" ? op.change.add : [])])];
export const extraGuests = (a: Attendee): number => a.additionalGuests ?? 0;
/** True when a guest is in the event before or after the change. The owner of the account is not a guest, but the people that they bring are. */
export function hasGuest(op: Pick<EditOperation, "before" | "change" | "account">): boolean {
  const owner = normalizeAddress(op.account.address) ?? op.account.address.toLowerCase();
  return [...op.before.attendees, ...guestsAfter(op.before, op.change)].some((a) => emailOf(a) !== owner || extraGuests(a) > 0);
}
/** The entry of the owner in the guest list of their own calendar. */
export const ownEntry = (before: EventView): Attendee | undefined => before.attendees.find((a) => a.self === true);

/**
 * The body of the PATCH: only the approved fields. Google keeps every field that is not in it, also the meeting link and the
 * reminders. Warden sends no conferenceData, no attachments and no recurrence.
 */
export function patchOf(before: EventView, c: EventChange): Record<string, unknown> | undefined {
  if (c.kind === "delete") return undefined;
  if (c.kind === "respond") {
    const { email, displayName, optional, comment, additionalGuests } = ownEntry(before)!;
    // attendeesOmitted: Google changes only the answer of this one guest, and it keeps the other guests.
    return { attendeesOmitted: true, attendees: [{ email, displayName, optional, comment, additionalGuests, responseStatus: c.answer }] };
  }
  // null removes the other form of a time, for a change between a timed event and an all-day event.
  const time = (t: Moment) => "date" in t ? { date: t.date, dateTime: null, timeZone: null } : { date: null, dateTime: t.dateTime, timeZone: t.timeZone };
  return { ...(c.title === undefined ? {} : { summary: c.title }), ...(c.description === undefined ? {} : { description: c.description }),
    ...(c.location === undefined ? {} : { location: c.location }), ...(c.time ? { start: time(c.time.start), end: time(c.time.end) } : {}),
    ...(c.add.length || c.remove.length ? { attendees: guestsAfter(before, c) } : {}) };
}
