/**
 * The check of an event that Google Calendar already has under the ID of a new event. Such an event can be the result of an
 * earlier try, but the owner can have changed it since, or it can be another event. The agent gets it only when it is the
 * approved event, and then only with the approved content.
 */
import { safeName } from "../attachments.js";
import { normalizeAddress } from "../google/address.js";
import type { NewEvent } from "../messages/types.js";
import type { ApiEvent } from "./api.js";

/** Google can change the line ends and the outer spaces, and it omits an empty field. */
const textOf = (value: string | null | undefined): string => (value ?? "").replace(/\r\n?/g, "\n").normalize("NFC").trim();
const sameText = (a: string | null | undefined, b: string | null | undefined): boolean => textOf(a) === textOf(b);

const ZONED = /(?:Z|[+-]\d{2}:\d{2})$/;
/** The digits of an explicit fraction of a second without the zeros at the end, or null when the time has no fraction. */
const fractionOf = (time: string): string | null => /\.(\d+)/.exec(time)?.[1]?.replace(/0+$/, "") ?? null;
/**
 * Google can give the same time in another zone and without a fraction of a second. So the fraction counts only when both
 * times have one. A time without a zone proves nothing.
 */
function sameMoment(found: ApiEvent["start"], wanted: NewEvent["start"]): boolean {
  if ("date" in wanted) return found?.date === wanted.date && !found.dateTime;
  if (!found?.dateTime || found.date || !ZONED.test(found.dateTime)) return false;
  const seconds = (time: string) => Math.floor(Date.parse(time) / 1000);
  const [a, b] = [fractionOf(found.dateTime), fractionOf(wanted.dateTime)];
  return seconds(found.dateTime) === seconds(wanted.dateTime) && (a === null || b === null || a === b);
}

const addressOf = (email: string): string => normalizeAddress(email) ?? email.trim().toLowerCase();
/** Where Warden added the event. The calendar can belong to another person than the connected Google account. */
export interface EventPlace { calendar: string; account: string }
/**
 * Two entries are not guests: the connected account, and the calendar when Google names it as the organizer. Google adds the
 * organizer itself. The calendar without that proof is a guest like any other. `self` is no proof: it names the calendar.
 */
function sameGuests(found: ApiEvent, wanted: string[], place: EventPlace): boolean {
  const approved = new Set(wanted.map(addressOf));
  const calendar = addressOf(place.calendar);
  const account = addressOf(place.account);
  const organizer = found.organizer?.email;
  const calendarOrganizes = organizer === undefined || addressOf(organizer) === calendar;
  const guests = (found.attendees ?? []).map((a) => ({ address: a.email === undefined ? null : addressOf(a.email), organizer: a.organizer === true }));
  return guests.every(({ address, organizer: flagged }) => address !== null &&
    (approved.has(address) || address === account || (address === calendar && flagged && calendarOrganizes))) &&
    [...approved].every((address) => guests.some((a) => a.address === address));
}

/** One Drive file can have several links. Another link counts only as itself. */
function fileOf(link: string): string {
  let url: URL;
  try { url = new URL(link); } catch { return link; }
  if (url.protocol !== "https:" || !["drive.google.com", "docs.google.com"].includes(url.hostname)) return link;
  const id = /\/(?:d\/e|d|folders)\/([\w-]+)/.exec(url.pathname)?.[1] ?? url.searchParams.get("id");
  return id ? `file:${id}` : url.toString();
}
/** Google can give its own type of a file, and the real name of a file that the agent did not name. */
function sameFiles(found: ApiEvent["attachments"], wanted: NewEvent["attachments"]): boolean {
  const files = found ?? [];
  const same = (a: (typeof files)[number], b: NewEvent["attachments"][number]) => a.fileUrl !== undefined && fileOf(a.fileUrl) === fileOf(b.fileUrl) &&
    (a.title === undefined || b.title === "Attachment" || safeName(a.title) === safeName(b.title));
  return files.every((a) => wanted.some((b) => same(a, b))) && wanted.every((b) => files.some((a) => same(a, b)));
}

/**
 * The approved event as Google Calendar has it, or null when `found` differs from it. The content is that of `approved`.
 * A detail that the approval does not have, such as a meeting link or the answer of a guest, is left out: the agent can ask
 * for it with a read.
 */
export function approvedEventOf(found: ApiEvent, approved: NewEvent, place: EventPlace): ApiEvent | null {
  if (found.id !== approved.id || (found.status !== undefined && found.status !== "confirmed") || found.recurringEventId || found.recurrence?.length ||
    !sameText(found.summary, approved.title) || !sameText(found.description, approved.description) || !sameText(found.location, approved.location) ||
    !sameMoment(found.start, approved.start) || !sameMoment(found.end, approved.end) ||
    !sameGuests(found, approved.attendees, place) || !sameFiles(found.attachments, approved.attachments)) return null;
  const organizer = found.organizer?.email;
  return {
    id: found.id, status: found.status, htmlLink: found.htmlLink, summary: approved.title, description: approved.description || undefined, location: approved.location || undefined,
    start: approved.start, end: approved.end, attendees: approved.attendees.map((email) => ({ email })),
    ...(organizer !== undefined && [place.calendar, place.account].map(addressOf).includes(addressOf(organizer)) ? { organizer: { email: organizer } } : {}),
    attachments: approved.attachments.map((a) => ({ fileUrl: a.fileUrl, title: a.title, ...(a.mimeType ? { mimeType: a.mimeType } : {}) })),
  };
}
