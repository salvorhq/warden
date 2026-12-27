import type { NewEvent } from "../messages/types.js";
import { normalizeAddress } from "../messages/email/uri.js";
import { fullLine, oneLine, quotedName } from "../text.js";

export function validTimeZone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: zone }); return true; } catch { return false; }
}

const dayFormatter = (zone: string) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: zone });
/** "Fri 16 Oct 2026". en-GB puts a comma after the weekday; the prompt reads better without it. */
const dayFormat = (zone: string) => ({ format: (d: Date) => dayFormatter(zone).format(d).replace(/^(\w+),/, "$1") });
const hourFormat = (zone: string) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: zone });

/** "Fri 16 Oct 2026, 10:00". */
export function formatTime(iso: string, zone: string): string {
  const d = new Date(iso);
  return `${dayFormat(zone).format(d)}, ${hourFormat(zone).format(d)}`;
}

/** "Fri 16 Oct 2026, 10:00 to 11:30" on one day, or "Fri 16 Oct 2026, 10:00 to Sat 17 Oct 2026, 09:00". */
export function formatRange(startIso: string, endIso: string, zone: string): string {
  const sameDay = dayFormat(zone).format(new Date(startIso)) === dayFormat(zone).format(new Date(endIso));
  return `${formatTime(startIso, zone)} to ${sameDay ? hourFormat(zone).format(new Date(endIso)) : formatTime(endIso, zone)} (${zone} time)`;
}

/** All-day dates. `endExclusive` is Google's end date: the day after the last day. */
export function formatDays(start: string, endExclusive: string): string {
  const zone = "UTC";
  const last = new Date(Date.parse(`${endExclusive}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const first = dayFormat(zone).format(new Date(`${start}T00:00:00Z`));
  return last === start ? `${first}, all day` : `${first} to ${dayFormat(zone).format(new Date(`${last}T00:00:00Z`))}, all day`;
}

export const quoted = quotedName;
/** The form from before quotedName: a quotation mark or an apostrophe inside a name stays as it is. Only to recognize an older stored summary. */
export const olderQuoted = (text: string): string => `“${text}”`;

export function calendarWords(name: string | null, quote = quoted): string {
  return name ? `your calendar ${quote(oneLine(name, 100))}` : "your calendar";
}

/** the guests of an event: every attendee besides the owner of the Google account. Attendees are already normalized. */
export function guestsOf(attendees: string[], ownerAddress: string | null): string[] {
  const owner = ownerAddress === null ? null : normalizeAddress(ownerAddress) ?? ownerAddress.toLowerCase();
  return attendees.filter((a) => a !== owner);
}

/**
 * the owner sees the whole event: no part of the title, place, description or file names is cut. A guest (anyone besides
 * `ownerAddress`) sees the event and its details in their own calendar, also when Google sends no invitation email. The text says so.
 */
export function createSummary(calendarName: string | null, event: NewEvent, zone: string, ownerAddress: string | null = null, quote = quoted): string {
  const when = "date" in event.start && "date" in event.end ? formatDays(event.start.date, event.end.date)
    : formatRange((event.start as { dateTime: string }).dateTime, (event.end as { dateTime: string }).dateTime, zone);
  const guests = guestsOf(event.attendees, ownerAddress);
  return [
    `Add an event to ${calendarWords(calendarName, quote)}.`,
    `Title: ${quote(fullLine(event.title))}`,
    `When: ${when}`,
    event.location ? `Where: ${fullLine(event.location)}` : "Where: no place given",
    guests.length
      ? `Guests: ${event.attendees.join(", ")}. ${event.sendUpdates ? "Google emails each guest an invitation." : "Google sends no invitation email."} ` +
        "Each guest can see this event and its details (title, time, place, description and files) in their own calendar."
      : event.attendees.length ? `Guests: ${event.attendees.join(", ")} (only you)` : "Guests: none",
    event.description ? `Description: ${fullLine(event.description)}` : null,
    event.attachments.length ? `Files: ${event.attachments.map((a) => `${quote(fullLine(a.title))} (${a.fileUrl})`).join(", ")}` : null,
  ].filter((line): line is string => line !== null).join("\n");
}
