/**
 * The Google Calendar requests of gcal_update_event, gcal_delete_event and gcal_respond_event. Self-hosted only.
 * Each write is conditional: it carries the ETag of a read that came right before it, in If-Match. When somebody changes the
 * event in between, Google answers HTTP 412 and makes no change.
 */
import { z } from "zod";
import { SourceUnavailableError } from "../messages/types.js";
import { CalendarScopeError } from "./api.js";
import { timesOf } from "./edit-event.js";

/** An event as Google gives it. src/calendar/edit-event.ts decides what Warden can show and change. */
export type RawEvent = Record<string, unknown> & { id: string };
const rawEvent = z.looseObject({ id: z.string().min(1) });

/** Google answered a request with an HTTP error. */
export class CalendarHttpError extends SourceUnavailableError {
  constructor(status: number, /** Google limits the number of requests now. */ readonly limited: boolean) {
    super(`Google Calendar HTTP ${status}`, { status });
    this.name = "CalendarHttpError";
  }
}
/** Google answered HTTP 401 to a write, so it made no change, and the second try stopped before its write. `cause`: why. */
export class NotSentError extends Error {
  constructor(cause: unknown) { super("Warden did not send the change.", { cause }); this.name = "NotSentError"; }
}

/** The change that a check permits: the ETag of the event that it read, and the body of a PATCH. */
export interface CheckedWrite { etag: string; body?: Record<string, unknown> }
/**
 * Runs on a fresh read before each try of a write. It throws when the change is not permitted any more. It is synchronous, so
 * no request and no wait comes between the check and the write.
 */
export type WriteCheck = (event: RawEvent | null) => CheckedWrite;

const SCOPE_REASONS = new Set(["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]);
const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "RATE_LIMIT_EXCEEDED"]);
async function reasonsOf(res: Response): Promise<string[]> {
  const body = (await res.json().catch(() => null)) as { error?: { status?: unknown; errors?: Array<{ reason?: unknown }>; details?: Array<{ reason?: unknown }> } } | null;
  const lists = [body?.error?.errors, body?.error?.details].flatMap((list) => Array.isArray(list) ? list.map((e) => e?.reason) : []);
  return [body?.error?.status, ...lists].filter((r): r is string => typeof r === "string");
}

export interface CalendarEditApiOptions {
  base: string; account: string;
  /** The one transport. There is no default, so no context gets these writes by accident. */
  fetchImpl: typeof fetch;
  bearer: () => Promise<string>; refresh: () => Promise<void>;
}

export class CalendarEditApi {
  constructor(private readonly o: CalendarEditApiOptions) {}

  private url(calendar: string, id: string, params: Record<string, string> = {}): URL {
    const url = new URL(`${this.o.base}/calendars/${encodeURIComponent(calendar)}/events/${encodeURIComponent(id)}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url;
  }
  private send(url: URL, token: string, init: { method: string; headers?: Record<string, string>; body?: string; ms: number }): Promise<Response> {
    return this.o.fetchImpl(url, { method: init.method, redirect: "error", signal: AbortSignal.timeout(init.ms),
      headers: { Authorization: `Bearer ${token}`, ...init.headers }, ...(init.body === undefined ? {} : { body: init.body }) })
      .catch((error: unknown) => { throw new SourceUnavailableError("Google Calendar unreachable", { cause: error }); });
  }
  private async refusal(res: Response): Promise<Error> {
    const reasons = res.status === 403 ? await reasonsOf(res) : [];
    if (reasons.some((r) => SCOPE_REASONS.has(r))) return new CalendarScopeError(this.o.account);
    return new CalendarHttpError(res.status, res.status === 429 || reasons.some((r) => RATE_REASONS.has(r)));
  }

  /** One read with this token. It does not refresh: the caller decides what an HTTP 401 means. */
  private async read(calendar: string, id: string, token: string): Promise<RawEvent | null> {
    const res = await this.send(this.url(calendar, id), token, { method: "GET", ms: 30_000 });
    if (res.status === 404 || res.status === 410) return null;
    if (!res.ok) throw await this.refusal(res);
    const event = rawEvent.safeParse(await res.json().catch(() => null));
    if (!event.success || event.data.id !== id) throw new SourceUnavailableError("Google Calendar returned an invalid response.");
    return event.data;
  }

  /** null: Google does not have the event. */
  async event(calendar: string, id: string): Promise<RawEvent | null> {
    try { return await this.read(calendar, id, await this.o.bearer()); }
    catch (error) {
      if (!(error instanceof CalendarHttpError) || error.status !== 401) throw error;
      await this.o.refresh();
      return this.read(calendar, id, await this.o.bearer());
    }
  }

  /** `check` gives the ETag and the body of each try. `sending` runs right before the request that changes the event. */
  async patch(calendar: string, id: string, sendUpdates: "all" | "none", check: WriteCheck, sending: () => void): Promise<void> {
    const res = await this.write("PATCH", calendar, id, sendUpdates, check, sending);
    // An answer that Warden cannot read, or with times that cannot exist, is no proof. The change can be done.
    const event = rawEvent.safeParse(await res.json().catch(() => null));
    if (!event.success || event.data.id !== id || !timesOf(event.data)) throw new SourceUnavailableError("Google Calendar returned an invalid response.");
  }
  async remove(calendar: string, id: string, sendUpdates: "all" | "none", check: WriteCheck, sending: () => void): Promise<void> {
    await this.write("DELETE", calendar, id, sendUpdates, check, sending);
  }

  /**
   * A write never repeats after a time-out, a lost connection, a rate limit or a server error. It repeats one time after HTTP 401,
   * because Google then did nothing. The second try is a complete new one: a new token, a new read and a new check.
   */
  private async write(method: "PATCH" | "DELETE", calendar: string, id: string, sendUpdates: "all" | "none", check: WriteCheck, sending: () => void): Promise<Response> {
    /** True after Google answered HTTP 401 to the write itself. */
    let refused = false;
    for (let attempt = 1; ; attempt++) {
      let token: string;
      let checked: CheckedWrite;
      try {
        token = await this.o.bearer();
        checked = check(await this.read(calendar, id, token));
      } catch (error) {
        if (attempt === 1 && error instanceof CalendarHttpError && error.status === 401) { await this.o.refresh(); continue; }
        throw refused ? new NotSentError(error) : error;
      }
      sending();
      const res = await this.send(this.url(calendar, id, { sendUpdates }), token, { method, ms: 60_000,
        headers: { "If-Match": checked.etag, ...(checked.body ? { "Content-Type": "application/json" } : {}) },
        ...(checked.body ? { body: JSON.stringify(checked.body) } : {}) });
      if (res.status === 401 && attempt === 1) {
        refused = true;
        try { await this.o.refresh(); } catch (error) { throw new NotSentError(error); }
        continue;
      }
      if (!res.ok) throw await this.refusal(res);
      return res;
    }
  }
}
