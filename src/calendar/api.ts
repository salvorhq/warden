import { z } from "zod";
import { retryAfterMillis } from "../upstream/mcp.js";
import { SourceUnavailableError, type NewEvent } from "../messages/types.js";
import { untilAborted, waitFor, type ReadOptions } from "../google/wait.js";

/** Google refused the call because the token lacks a calendar scope. The owner must sign in again. */
export class CalendarScopeError extends Error {
  constructor(readonly account: string) {
    super(`Google Calendar is not enabled for the Google account "${account}". Ask the owner to run: warden google reconsent ${account}`);
    this.name = "CalendarScopeError";
  }
}

const calendarSchema = z.object({
  id: z.string().min(1), summary: z.string().optional(), summaryOverride: z.string().optional(),
  primary: z.boolean().optional(), accessRole: z.string().optional(), timeZone: z.string().optional(),
});
const timeSchema = z.object({ dateTime: z.string().optional(), date: z.string().optional(), timeZone: z.string().optional() });
const personSchema = z.object({ email: z.string().optional(), displayName: z.string().optional(), self: z.boolean().optional() });
const eventSchema = z.object({
  id: z.string().min(1), status: z.string().optional(), htmlLink: z.string().optional(),
  summary: z.string().optional(), description: z.string().optional(), location: z.string().optional(),
  start: timeSchema.optional(), end: timeSchema.optional(),
  attendees: z.array(personSchema.extend({ responseStatus: z.string().optional(), organizer: z.boolean().optional(), optional: z.boolean().optional() })).optional(),
  organizer: personSchema.optional(), recurringEventId: z.string().optional(), recurrence: z.array(z.string()).optional(), hangoutLink: z.string().optional(),
  attachments: z.array(z.object({ fileUrl: z.string().optional(), title: z.string().optional(), mimeType: z.string().optional(), fileId: z.string().optional() })).optional(),
});
export type ApiCalendar = z.infer<typeof calendarSchema>;
export type ApiEvent = z.infer<typeof eventSchema>;

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new SourceUnavailableError("Google Calendar returned an invalid response.");
  return result.data;
}

/** Google reports a missing scope and a rate limit with HTTP 403. The reason tells them apart. */
async function reasonsOf(res: Response): Promise<string[]> {
  const body = (await res.json().catch(() => ({}))) as { error?: { status?: unknown; errors?: Array<{ reason?: unknown }>; details?: Array<{ reason?: unknown }> } };
  return [body.error?.status, ...(body.error?.errors ?? []).map((e) => e.reason), ...(body.error?.details ?? []).map((d) => d.reason)]
    .filter((r): r is string => typeof r === "string");
}
const SCOPE_REASONS = new Set(["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]);
const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED"]);

export interface CalendarApi {
  /**
   * `signal`: the caller stops the read, the token wait and a retry wait too (the hosted approval display at its
   * deadline). `readOnly`: the token comes from bearer({ readOnly }), and a 401 fails instead of a refresh.
   */
  calendars(o?: ReadOptions): Promise<ApiCalendar[]>;
  /** The calendars with their access roles, for a new event. Absent: calendars() gives the roles. */
  calendarsForWrite?(): Promise<ApiCalendar[]>;
  events(calendar: string, q: { timeMin: string; timeMax: string; query: string | null; limit: number }): Promise<{ events: ApiEvent[]; more: boolean }>;
  event(calendar: string, id: string): Promise<ApiEvent | null>;
  /** "exists" means that an event with this ID is already there. An earlier try can have added it, but only its content can show that. */
  insert(calendar: string, event: NewEvent): Promise<ApiEvent | "exists">;
}

/** the Google Calendar REST API v3 with Warden's bearer token. Same pattern as the Gmail API adapter. */
export class GoogleCalendarApi implements CalendarApi {
  constructor(private readonly o: { base: string; account: string; bearer: (o?: ReadOptions) => Promise<string>; refresh: () => Promise<void>; fetchImpl?: typeof fetch }) {}

  private async call(method: "GET" | "POST", path: string, params: Record<string, string>, body?: unknown, read?: ReadOptions): Promise<{ status: number; json: unknown }> {
    const url = new URL(`${this.o.base}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const stop = read?.signal;
    for (let attempt = 1; ; attempt++) {
      // The 30 second timeout starts before the token wait, as on main: it covers the token and the response (review round 3, finding 20).
      const res = await (this.o.fetchImpl ?? fetch)(url, {
        method, signal: stop ? AbortSignal.any([stop, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
        headers: { Authorization: `Bearer ${await (read ? untilAborted(this.o.bearer(read), stop) : this.o.bearer())}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }).catch((error: unknown) => { throw new SourceUnavailableError("Google Calendar unreachable", { cause: error }); });
      // A display read makes no token maintenance: no refresh after a 401.
      if (res.status === 401 && attempt === 1 && !read?.readOnly) { await this.o.refresh(); continue; }
      if (res.status === 403) {
        const reasons = await reasonsOf(res);
        if (reasons.some((r) => SCOPE_REASONS.has(r))) throw new CalendarScopeError(this.o.account);
        if (attempt === 1 && reasons.some((r) => RATE_REASONS.has(r))) { await this.wait(res, stop); continue; }
        throw new SourceUnavailableError("Google Calendar HTTP 403", { status: 403 });
      }
      if (res.status === 429 && attempt === 1) { await this.wait(res, stop); continue; }
      if (res.status === 404 || res.status === 410 || res.status === 409) return { status: res.status, json: null };
      if (!res.ok) throw new SourceUnavailableError(`Google Calendar HTTP ${res.status}`, { status: res.status });
      try { return { status: res.status, json: await res.json() }; }
      catch (error) { throw new SourceUnavailableError("Google Calendar returned invalid JSON.", { cause: error }); }
    }
  }
  private wait(res: Response, signal?: AbortSignal): Promise<void> {
    return waitFor(retryAfterMillis(res.headers.get("retry-after")), signal);
  }

  async calendars(o?: ReadOptions): Promise<ApiCalendar[]> {
    const out: ApiCalendar[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page++) {
      const { json } = await this.call("GET", "/users/me/calendarList", { maxResults: "250", ...(pageToken ? { pageToken } : {}) }, undefined, o);
      const list = parse(z.object({ items: z.array(calendarSchema).optional(), nextPageToken: z.string().optional() }), json);
      out.push(...(list.items ?? []));
      if (!list.nextPageToken) break;
      pageToken = list.nextPageToken;
    }
    return out;
  }

  async events(calendar: string, q: { timeMin: string; timeMax: string; query: string | null; limit: number }): Promise<{ events: ApiEvent[]; more: boolean }> {
    const out: ApiEvent[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 5 && out.length < q.limit; page++) {
      const { status, json } = await this.call("GET", `/calendars/${encodeURIComponent(calendar)}/events`, {
        timeMin: q.timeMin, timeMax: q.timeMax, singleEvents: "true", orderBy: "startTime",
        maxResults: String(Math.min(250, q.limit - out.length)), ...(q.query ? { q: q.query } : {}), ...(pageToken ? { pageToken } : {}),
      });
      if (status !== 200) throw new SourceUnavailableError(`Google Calendar HTTP ${status}`);
      const list = parse(z.object({ items: z.array(eventSchema).optional(), nextPageToken: z.string().optional() }), json);
      out.push(...(list.items ?? []));
      pageToken = list.nextPageToken;
      if (!pageToken) break;
    }
    return { events: out.slice(0, q.limit), more: out.length > q.limit || pageToken !== undefined };
  }

  async event(calendar: string, id: string): Promise<ApiEvent | null> {
    const { status, json } = await this.call("GET", `/calendars/${encodeURIComponent(calendar)}/events/${encodeURIComponent(id)}`, {});
    if (status !== 200) return null;
    const event = parse(eventSchema, json);
    if (event.id !== id) throw new SourceUnavailableError("Google Calendar returned another event.");
    return event;
  }

  async insert(calendar: string, event: NewEvent): Promise<ApiEvent | "exists"> {
    const body = {
      id: event.id, summary: event.title, ...(event.description ? { description: event.description } : {}),
      ...(event.location ? { location: event.location } : {}), start: event.start, end: event.end,
      ...(event.attendees.length ? { attendees: event.attendees.map((email) => ({ email })) } : {}),
      ...(event.attachments.length ? { attachments: event.attachments.map((a) => ({ fileUrl: a.fileUrl, title: a.title, ...(a.mimeType ? { mimeType: a.mimeType } : {}) })) } : {}),
    };
    const { status, json } = await this.call("POST", `/calendars/${encodeURIComponent(calendar)}/events`, {
      sendUpdates: event.sendUpdates ? "all" : "none", ...(event.attachments.length ? { supportsAttachments: "true" } : {}),
    }, body);
    if (status === 409) return "exists";
    if (status !== 200) throw new SourceUnavailableError(`Google Calendar HTTP ${status}`);
    const created = parse(eventSchema, json);
    if (created.id !== event.id) throw new SourceUnavailableError("Google Calendar created another event ID.");
    return created;
  }
}
