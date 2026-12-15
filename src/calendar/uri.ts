/**
 * calendar resources use the generic shape `<source>:<kind>:<id>` and `<source>:*`.
 * A later Drive or Notion picker uses the same shape (gdrive:folder:<id>, notion:page:<id>).
 */
export const ALL_CALENDARS = "gcal:*";
/** Google calendar IDs: an email address, `…@group.calendar.google.com`, or `en.x#holiday@group.v.calendar.google.com`. */
export const CALENDAR_ID = /^[A-Za-z0-9._%+#@-]{1,254}$/;
/** Google event IDs, including recurring instances such as `abc_20261016T100000Z`. */
export const EVENT_ID = /^[A-Za-z0-9_-]{1,256}$/;
export const CALENDAR_URI = /^gcal:calendar:([A-Za-z0-9._%+#@-]{1,254})$/;
export const EVENT_URI = /^gcal:event:([A-Za-z0-9._%+#@-]{1,254}):([A-Za-z0-9_-]{1,256})$/;

export const calendarUri = (id: string): string => `gcal:calendar:${id}`;
export const eventUri = (calendar: string, id: string): string => `gcal:event:${calendar}:${id}`;

export function parseEventUri(uri: string): { calendar: string; id: string } | null {
  const match = EVENT_URI.exec(uri);
  return match ? { calendar: match[1]!, id: match[2]! } : null;
}

/** A rule target for the calendar: all calendars, one calendar, or one event. */
export function isCalendarResource(resource: string): boolean {
  return resource === ALL_CALENDARS || CALENDAR_URI.test(resource) || EVENT_URI.test(resource);
}
