import { z } from "zod";
import { GoogleMcpReader, UnsupportedWriteError, type GoogleMcpOptions } from "../google/mcp-read.js";
import type { ReadOptions } from "../google/wait.js";
import { SourceUnavailableError, type NewEvent } from "../messages/types.js";
import { CalendarScopeError, type ApiCalendar, type ApiEvent, type CalendarApi } from "./api.js";

/**
 * The only Calendar MCP tools that Warden may call. All are read only. search_events reads the primary calendar only and
 * takes no time range, so Warden sends every search to list_events, which takes a calendar, a range and the search text.
 */
export const CALENDAR_MCP_ALLOWLIST = ["list_calendars", "list_events", "search_events", "get_event"] as const;

const SERVICE = "Google Calendar";
const MAX_PAGES = 5;
/** Without a filter list_events leaves out birthdays and working locations. The REST path gives them, so ask for each type. */
const EVENT_TYPES = ["DEFAULT", "OUT_OF_OFFICE", "FOCUS_TIME", "WORKING_LOCATION", "BIRTHDAY", "FROM_GMAIL"];

const calendarsSchema = z.object({
  calendars: z.array(z.object({ id: z.string().min(1), summary: z.string().optional(), timeZone: z.string().optional() })).optional(),
  nextPageToken: z.string().optional(),
});
const timeSchema = z.object({ dateTime: z.string().optional(), date: z.string().optional(), timeZone: z.string().optional() })
  // Both or none is not a time. Warden does not guess one.
  .refine((t) => (t.dateTime === undefined) !== (t.date === undefined));
const personSchema = z.object({ email: z.string().optional(), displayName: z.string().optional(), self: z.boolean().optional() });
const eventSchema = z.object({
  id: z.string().min(1), status: z.string().optional(), htmlLink: z.string().optional(),
  summary: z.string().optional(), description: z.string().optional(), location: z.string().optional(),
  start: timeSchema.optional(), end: timeSchema.optional(),
  attendees: z.array(personSchema.extend({ responseStatus: z.string().optional(), organizer: z.boolean().optional(), optionalAttendee: z.boolean().optional() })).optional(),
  organizer: personSchema.optional(), recurringEventId: z.string().optional(), recurrence: z.array(z.string()).optional(),
  conferenceData: z.object({ videoEntryPoint: z.object({ uri: z.string().optional() }).optional() }).optional(),
  /** Deprecated by Google. Warden reads it only when conferenceData gives no address. */
  conferenceUrl: z.string().optional(),
  attachments: z.array(z.object({ fileUrl: z.string().optional(), title: z.string().optional() })).optional(),
});
const eventsSchema = z.object({ events: z.array(eventSchema).optional(), nextPageToken: z.string().optional() });

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new SourceUnavailableError("Google Calendar MCP returned an invalid response.");
  return result.data;
}
function toEvent(e: z.infer<typeof eventSchema>): ApiEvent {
  const { conferenceData, conferenceUrl, attendees, recurringEventId, ...rest } = e;
  const link = conferenceData?.videoEntryPoint?.uri ?? conferenceUrl;
  // A series that Google gives as one event with its rule has no recurringEventId. It is still a recurring event.
  const series = recurringEventId ?? (e.recurrence?.length ? e.id : undefined);
  return { ...rest, ...(link ? { hangoutLink: link } : {}), ...(series ? { recurringEventId: series } : {}),
    ...(attendees ? { attendees: attendees.map(({ optionalAttendee, ...a }) => ({ ...a, ...(optionalAttendee === undefined ? {} : { optional: optionalAttendee }) })) } : {}) };
}

/** Google Calendar through Google's Calendar MCP server. Warden Cloud uses it for reads. Self-hosted Warden uses GoogleCalendarApi. */
export class CalendarMcpApi implements CalendarApi {
  private readonly mcp: GoogleMcpReader<(typeof CALENDAR_MCP_ALLOWLIST)[number]>;
  constructor(private readonly o: GoogleMcpOptions) {
    this.mcp = new GoogleMcpReader(o, { name: SERVICE, allowlist: CALENDAR_MCP_ALLOWLIST, timeoutMs: 30_000, scopeError: (account) => new CalendarScopeError(account) });
  }

  /** The answer has no access role and no primary mark. The primary calendar has the address of the account as its ID. */
  async calendars(read?: ReadOptions): Promise<ApiCalendar[]> {
    const out: ApiCalendar[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const list = parse(calendarsSchema, await this.mcp.call("list_calendars", { pageSize: 250, ...(pageToken ? { pageToken } : {}) }, read ? { read } : {}));
      out.push(...(list.calendars ?? []).map((c) => ({ ...c, ...(c.id.toLowerCase() === this.o.address.toLowerCase() ? { primary: true } : {}) })));
      if (!list.nextPageToken) break;
      pageToken = list.nextPageToken;
    }
    return out;
  }

  async events(calendar: string, q: { timeMin: string; timeMax: string; query: string | null; limit: number }): Promise<{ events: ApiEvent[]; more: boolean }> {
    const out: ApiEvent[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES && out.length < q.limit; page++) {
      const list = parse(eventsSchema, await this.mcp.call("list_events", { calendarId: calendar, startTime: q.timeMin, endTime: q.timeMax, orderBy: "startTime",
        eventType: EVENT_TYPES, pageSize: Math.min(250, q.limit - out.length), ...(q.query ? { fullText: q.query } : {}), ...(pageToken ? { pageToken } : {}) }));
      // The REST list leaves out cancelled events (showDeleted is off). The MCP tool has no such option.
      out.push(...(list.events ?? []).filter((e) => e.status !== "cancelled").map(toEvent));
      pageToken = list.nextPageToken || undefined;
      if (!pageToken) break;
    }
    return { events: out.slice(0, q.limit), more: out.length > q.limit || pageToken !== undefined };
  }

  async event(calendar: string, id: string): Promise<ApiEvent | null> {
    const found = await this.mcp.call("get_event", { calendarId: calendar, eventId: id }, { target: id });
    if (found === null) return null;
    const event = toEvent(parse(eventSchema, found));
    if (event.id !== id) throw new SourceUnavailableError("Google Calendar returned another event.");
    return event;
  }

  /** The one write method of CalendarApi. It sends nothing here. Warden Cloud writes through GoogleCalendarApi (readsAndWritesCalendar). */
  async insert(_calendar: string, _event: NewEvent): Promise<never> { throw new UnsupportedWriteError(SERVICE, "create event"); }
}
