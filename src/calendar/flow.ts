import { createHash } from "node:crypto";
import { safeName } from "../attachments.js";
import type { AuditEntry, AuditItem, AuditLog } from "../audit.js";
import type { Config } from "../config.js";
import { approvalPath, assertAuthorized, type CallContext } from "../core.js";
import { commandIdFor, isUnsettled, newCommandId, WRITE_DONE_MESSAGE, WRITE_UNKNOWN_NOTE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage,
  type WriteExecution, type WriteExecutionStore, type WriteOutcome } from "../executions.js";
import { FinalizationQueues } from "../finalization.js";
import { canonicalJson } from "../audit.js";
import { NeedsReconnectError } from "../google/oauth.js";
import type { TokenStore } from "../google/tokens.js";
import type { EmailAccountRow, EmailAccountStore } from "../messages/email/accounts.js";
import { ACCOUNT_ID, normalizeAddress } from "../messages/email/uri.js";
import { CALENDAR_REQUEST_ITEM, isCalendarOperation, SourceUnavailableError, type CalendarCall, type CalendarOperation,
  type CalendarOperationName, type NewEvent } from "../messages/types.js";
import type { PendingRequest, PendingStore } from "../pending.js";
import { ResolverUnavailableError, type ItemAnswer, type PendingInfo, type ResourceDecision, type Resolver, type Status, type ToolName } from "../types.js";
import { calendarAccess, type CalendarAccess } from "./accounts.js";
import { CalendarScopeError, type ApiCalendar, type ApiEvent, type CalendarApi } from "./api.js";
import type { CalendarPolicy } from "./policy.js";
import { calendarWords, createSummary, formatRange, guestsOf, validTimeZone } from "./summary.js";
import { oneLine } from "../text.js";
import { ALL_CALENDARS, CALENDAR_ID, calendarUri, eventUri, parseEventUri } from "./uri.js";
import { chatApprovalText, nativeApprovalText } from "../approvals/wording.js";

export interface CalendarOut { uri: string; id: string; name: string; primary: boolean; access: string; time_zone: string | null; account: string }
export interface EventOut {
  uri: string; calendar: string; id: string; title: string; start: string | null; end: string | null; all_day: boolean;
  location: string | null; description: string | null; description_truncated: boolean; status: string | null;
  organizer: string | null; attendees: Array<{ email: string; name: string | null; response: string | null; organizer: boolean; optional: boolean }>;
  meeting_link: string | null; html_link: string | null; recurring: boolean;
  /** files on the event. The event's approval covers them. Warden lists the Drive link; it does not download the file. */
  attachments: Array<{ title: string; type: string | null; url: string | null }>;
}
export interface CalendarResponse {
  status: Status; source: "gcal"; untrusted: true; account: string | null;
  calendars: CalendarOut[]; events: EventOut[]; more: boolean; created: boolean;
  pending: PendingInfo | null; message: string | null;
}

export interface ListCalendarsInput { account?: string; purpose: string; task_id?: string | null }
export interface ListEventsInput { calendar?: string; account?: string; time_min?: string; time_max?: string; query?: string; limit?: number; purpose: string; task_id?: string | null }
export interface GetEventInput { event: string; account?: string; purpose: string; task_id?: string | null }
export interface CreateEventInput {
  calendar?: string; account?: string; title: string; start: string; end?: string; time_zone?: string;
  description?: string; location?: string; attendees?: string[]; send_invitations?: boolean;
  attachments?: Array<{ url: string; title?: string; mime_type?: string }>; purpose: string; task_id?: string | null;
}

interface Dependencies {
  accounts: EmailAccountStore;
  tokens: Pick<TokenStore, "load">;
  apiFor: (account: EmailAccountRow) => CalendarApi;
  policy: CalendarPolicy; resolver: Resolver; pending: PendingStore; executions: WriteExecutionStore; audit: AuditLog; config: Config;
  now?: () => Date; transaction: <T>(work: () => T) => T;
}
/** One provider write, from the intent transaction to the result transaction. */
interface WriteStep {
  commandId: string;
  /** The approval was claimed in the intent transaction. False on the rule path, which has no approval. */
  claimed: boolean;
  intentSeq: number;
  /** True from the moment before the request that adds the event. An error before it proves that Google made no change. */
  sent: boolean;
  outcome?: WriteOutcome;
}
type CallResult = { calendars: CalendarOut[]; events: EventOut[]; more: boolean; created: boolean };
interface Frame {
  ctx: CallContext; entry: AuditEntry; op?: CalendarOperation; requestId?: string;
  answer?: ItemAnswer; answerChanged?: boolean; finalizationTurn?: Promise<() => void>;
  /** One audit entry for each call. */
  audited?: boolean;
  /** Set by the intent transaction of a write. */
  write?: WriteStep;
}
class Refusal extends Error {
  constructor(readonly status: Status, readonly note: string, readonly agentMessage: string | null) { super(note); }
}

/** The refusal notes that mean: Google Calendar is not connected for this call. The agent gets a tool error. */
const NOT_CONNECTED = new Set(["missing_calendar_scope", "needs_reconnect", "no_token", "no_account"]);
/** Responses that the MCP layer must turn into a tool error. A WeakSet keeps the response shape as it is. */
const notConnectedResponses = new WeakSet<CalendarResponse>();
export const isCalendarNotConnected = (r: CalendarResponse): boolean => notConnectedResponses.has(r);

/**
 * One message for every missing scope, missing token and missing account. It names the Connections page.
 * it never names the Google account ID. `account` true means that an account exists but lacks Calendar access.
 */
export function calendarNotConnectedMessage(account = false): string {
  if (!account) return "Google Calendar access is not connected. Tell the owner to connect a Google account and Google Calendar " +
    "on the Connections page of the Warden web app, or to run: warden google connect. Then try again.";
  return "Google Calendar access is not connected for a Google account. " +
    "Tell the owner to connect Google Calendar again (sign in and allow the calendar permissions) on the Connections page of the Warden web app, " +
    "or to run: warden google reconsent <account>. Then try again.";
}

/**
 * a new event on an account that can read Google Calendar but has no calendar.events scope.
 * Warden refuses it before any Google call. Like the not-connected message, it never names the account ID.
 */
export function calendarReadOnlyMessage(): string {
  return "Google Calendar is read only for this Google account. Warden can read its events but cannot add an event. " +
    "Tell the owner to allow the calendar events permission (sign in again and tick the calendar boxes) on the Connections page of the Warden web app, " +
    "or to run: warden google reconsent <account>. Then try again.";
}

/**
 * one refusal for a calendar that does not exist, that the account cannot see, or that is read-only for a new event.
 * Same status, message and shape, so an agent cannot use it to find out which calendars exist. Only the audit note differs.
 */
export const CALENDAR_UNAVAILABLE = "This calendar is not available for this request. Use a calendar ID from gcal_list_calendars, or primary. " +
  "To add an event, use a calendar with owner or writer access.";
const calendarUnavailable = (note: "unknown_calendar" | "read_only_calendar") => new Refusal("not_available", note, CALENDAR_UNAVAILABLE);

const ITEM = { uri: CALENDAR_REQUEST_ITEM, description: "Google Calendar request", reason: "Approval required." };
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DRIVE_HOSTS = new Set(["drive.google.com", "docs.google.com"]);
const DAY = 86_400_000;
const textWithin = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
const intWithin = (v: unknown, max: number) => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= max;
const CHAT_WRITE = "A new Google Calendar event needs the owner's own answer. The chat approval path and approve_request cannot approve it. " +
  "Ask the owner to answer in an approval form, or to make a rule for this calendar.";
const EVENT_DELETED = "An event with these exact details was added before and then deleted in Google Calendar. " +
  "Warden does not add the same event again. Tell the owner.";
const PROVIDER = "Google Calendar";
/**
 * Proof that Google added no event, also after Warden sent the request: Google refused it (rate limit, sign-in, permission, scope),
 * or the event ID was taken by an event that the owner deleted. A time-out, a lost connection, a server error or an answer
 * that Warden cannot read is NOT proof.
 */
const refusedByCalendar = (error: unknown): boolean =>
  error instanceof CalendarScopeError || error instanceof NeedsReconnectError || (error instanceof Refusal && error.note === "event_deleted") ||
  (error instanceof SourceUnavailableError && (error.status === 429 || error.status === 401 || error.status === 403));
const approved = (state: string) => state === "approved_once" || state === "approved_always";
const sha256 = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const validDate = (d: string) => DATE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
/**
 * Google event IDs use base32hex: 0-9 and a-v. The ID comes from the agent, the calendar and the event content.
 * So a repeat of the same call, also after a time-out on the rule path, finds the first event (409) and never adds a second one.
 */
const eventIdOf = (agent: string, calendar: string, event: Omit<NewEvent, "id">) =>
  [...createHash("sha256").update(canonicalJson({ agent, calendar, event })).digest()].map((b) => "0123456789abcdefghijklmnopqrstuv"[b & 31]).join("");
const nameOf = (c: ApiCalendar) => oneLine(c.summaryOverride ?? c.summary ?? c.id, 200);

/** one calendar for the owner's rule form. */
export interface OwnerCalendar { resource: string; name: string; detail: string | null; primary: boolean }
/** the owner's calendars, the addresses of the accounts with calendar access, and the addresses whose list failed. */
export interface OwnerCalendars { calendars: OwnerCalendar[]; accounts: string[]; failed: string[] }

/**
 * Google Calendar for agents. Same approval model as email: Warden authorizes the exact call before it reads
 * or writes any event. A calendar request has one generic approval item. Creating an event always asks, unless an owner
 * rule allows 'create' on that one calendar. Warden picks the event ID before the approval, so a retry never adds a second event.
 */
export class CalendarFlow {
  private readonly now: () => Date;
  private readonly queues = new FinalizationQueues();
  constructor(private readonly deps: Dependencies) { this.now = deps.now ?? (() => new Date()); }

  /** True when at least one Google account has a token with calendar scopes. */
  available(): boolean { return this.access().some((a) => this.usable(a, "search")); }
  access(): CalendarAccess[] { return calendarAccess(this.deps.accounts, this.deps.tokens); }

  listCalendars(ctx: CallContext, input: ListCalendarsInput): Promise<CalendarResponse> {
    const frame = this.frame(ctx, "gcal_list_calendars", input.purpose, input.task_id ?? null);
    return this.safe(frame, async () => {
      this.common(input);
      const account = this.pickAccount(input.account, "search", true);
      return this.start(frame, { tool: "gcal_list_calendars", op: "search", account, calendar: null, call: { kind: "calendars" },
        publicArgs: { account: input.account ?? null }, summary: "List your Google calendars (names only).", need: "the list of the owner's calendars" });
    });
  }

  listEvents(ctx: CallContext, input: ListEventsInput): Promise<CalendarResponse> {
    const frame = this.frame(ctx, "gcal_list_events", input.purpose, input.task_id ?? null);
    return this.safe(frame, async () => {
      this.common(input);
      const now = this.now();
      const min = input.time_min === undefined ? now : this.time(input.time_min);
      const max = input.time_max === undefined ? new Date(min.getTime() + 7 * DAY) : this.time(input.time_max);
      const limit = input.limit ?? 50;
      if (max <= min || max.getTime() - min.getTime() > this.deps.config.calendar.max_range_days * DAY) throw this.bad(`Give a time range of at most ${this.deps.config.calendar.max_range_days} days.`);
      if (!intWithin(limit, 250) || (input.query !== undefined && !textWithin(input.query, 200))) throw this.bad();
      const { account, calendar } = await this.pickCalendar(input.calendar, input.account, "search");
      const call: CalendarCall = { kind: "events", timeMin: min.toISOString(), timeMax: max.toISOString(), query: input.query?.trim() ?? null, limit };
      const zone = calendar.timeZone && validTimeZone(calendar.timeZone) ? calendar.timeZone : "UTC";
      return this.start(frame, { tool: "gcal_list_events", op: "search", account, calendar: calendar.id, calendarName: nameOf(calendar), call,
        publicArgs: { calendar: calendar.id, account: account.id, time_min: call.timeMin, time_max: call.timeMax, query: call.query, limit },
        summary: `List the events in ${calendarWords(nameOf(calendar))}, from ${formatRange(call.timeMin, call.timeMax, zone)}` +
          (call.query ? `, that match ${JSON.stringify(oneLine(call.query, 200))}.` : "."),
        need: `the owner's calendar events from ${call.timeMin} to ${call.timeMax}${call.query ? ` that match "${call.query}"` : ""}` });
    });
  }

  getEvent(ctx: CallContext, input: GetEventInput): Promise<CalendarResponse> {
    const frame = this.frame(ctx, "gcal_get_event", input.purpose, input.task_id ?? null);
    return this.safe(frame, async () => {
      this.common(input);
      const target = typeof input.event === "string" ? parseEventUri(input.event) : null;
      if (!target) throw this.bad("Give an event URI from an earlier result, such as gcal:event:<calendar>:<event>.");
      const { account, calendar } = await this.pickCalendar(target.calendar, input.account, "read");
      return this.start(frame, { tool: "gcal_get_event", op: "read", account, calendar: calendar.id, calendarName: nameOf(calendar),
        call: { kind: "event", eventId: target.id }, publicArgs: { calendar: calendar.id, account: account.id, event: eventUri(calendar.id, target.id) },
        summary: `Read one event in ${calendarWords(nameOf(calendar))}.`, need: "one event in the owner's calendar" });
    });
  }

  createEvent(ctx: CallContext, input: CreateEventInput): Promise<CalendarResponse> {
    const frame = this.frame(ctx, "gcal_create_event", input.purpose, input.task_id ?? null);
    return this.safe(frame, async () => {
      this.common(input);
      const draft = this.newEvent(input);
      const { account, calendar } = await this.pickCalendar(input.calendar, input.account, "create");
      const event: NewEvent = { ...draft, id: eventIdOf(ctx.agent.id, calendar.id, { ...draft, id: undefined } as Omit<NewEvent, "id">) };
      // a read-only calendar gets the same refusal as an unknown one, so an agent cannot learn which calendars exist.
      // A deny wins first. start() gives it the same answer.
      if (this.deps.policy.calendar({ agent: ctx.agent.id, operation: "create", calendar: calendar.id, purposeFit: 1 }).kind !== "deny" &&
        !["owner", "writer"].includes(calendar.accessRole ?? "")) throw calendarUnavailable("read_only_calendar");
      const zone = input.time_zone ?? (calendar.timeZone && validTimeZone(calendar.timeZone) ? calendar.timeZone : "UTC");
      const timed = "dateTime" in event.start;
      return this.start(frame, { tool: "gcal_create_event", op: "create", account, calendar: calendar.id, calendarName: nameOf(calendar),
        call: { kind: "create", event },
        // Spec: the audit holds a hash of the event, not its title, text, place or guests.
        publicArgs: { calendar: calendar.id, account: account.id, event: eventUri(calendar.id, event.id), all_day: !timed,
          start: timed ? (event.start as { dateTime: string }).dateTime : (event.start as { date: string }).date,
          end: timed ? (event.end as { dateTime: string }).dateTime : (event.end as { date: string }).date,
          attendee_count: event.attendees.length, attachment_count: event.attachments.length, send_invitations: event.sendUpdates,
          content_sha256: sha256({ ...event, id: undefined }) },
        summary: createSummary(nameOf(calendar), event, zone, account.address), need: "create one event in the owner's calendar" });
    });
  }

  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<CalendarResponse> {
    const frame = this.frame(ctx, answer === undefined ? "check_request" : "approve_request", null, null);
    return this.safe(frame, async () => {
      if (!textWithin(requestId, 100) || answer !== undefined && (!ctx.agent.chat_approval || !["allow_once", "deny"].includes(answer))) throw this.bad();
      const request = this.deps.pending.get(requestId);
      if (!request?.operation || !isCalendarOperation(request.operation) || request.agent !== ctx.agent.id ||
        request.approval_mode !== ctx.agent.approval_mode || answer !== undefined && request.approval_mode === "owner") throw new Refusal("not_available", "unknown_request", null);
      frame.op = request.operation; frame.requestId = request.id;
      Object.assign(frame.entry, { request_id: request.id, purpose: request.purpose, task_id: request.task_id, args: request.operation.publicArgs });
      // In client mode, approve_request carries the agent's word, not the owner's, on every route (form or chat). It cannot approve a new event.
      if (request.operation.op === "create" && (answer === "allow_once" && request.approval_mode === "client" || answer !== undefined && this.selfApproved(ctx))) {
        throw new Refusal("not_available", "chat_approval_not_for_writes", CHAT_WRITE);
      }
      if (answer !== undefined) {
        frame.entry.approval_path = "chat"; frame.entry.weak = true;
        this.answer(frame, answer);
      } else await this.prompt(frame, request);
      return this.complete(frame);
    });
  }

  /**
   * Owner only: the web app lists calendars to name rule targets. No agent path calls this.
   * Each calendar has the generic picker shape: a resource URI, a name and a detail line.
   * the result also names the accounts whose list failed, and every account with calendar access,
   * so the web app can refuse 'primary' when it cannot be sure which account the owner means.
   */
  async ownerCalendars(): Promise<OwnerCalendars> {
    const calendars: OwnerCalendar[] = [];
    const accounts = this.access().filter((a) => this.usable(a, "search")).map((a) => a.account);
    const failed: string[] = [];
    for (const account of accounts) {
      try {
        for (const c of await this.deps.apiFor(account).calendars()) {
          if (CALENDAR_ID.test(c.id)) calendars.push({ resource: calendarUri(c.id), name: nameOf(c), detail: account.address, primary: c.primary === true });
        }
      } catch { failed.push(account.address); /* One account fails alone. The others still list. */ }
    }
    return { calendars, accounts: accounts.map((a) => a.address), failed };
  }

  /* ---------- Input ---------- */

  private bad(message: string | null = null): Refusal { return new Refusal("not_available", "invalid_input", message); }
  private common(input: { purpose: unknown; task_id?: unknown; account?: unknown }): void {
    if (!textWithin(input.purpose, 2000) || !(input.task_id === undefined || input.task_id === null || typeof input.task_id === "string" && input.task_id.length <= 200) ||
      !(input.account === undefined || typeof input.account === "string" && ACCOUNT_ID.test(input.account))) throw this.bad();
  }
  private time(value: string): Date {
    if (typeof value !== "string" || !ISO_WITH_ZONE.test(value) || Number.isNaN(Date.parse(value))) throw this.bad("Use ISO 8601 with a time zone, such as 2026-10-16T09:00:00Z.");
    return new Date(value);
  }
  private newEvent(input: CreateEventInput): NewEvent {
    const max = this.deps.config.calendar.max_description_chars;
    if (!textWithin(input.title, 300) || (input.description !== undefined && (typeof input.description !== "string" || input.description.length > max)) ||
      (input.location !== undefined && !textWithin(input.location, 500)) || (input.time_zone !== undefined && !(textWithin(input.time_zone, 64) && validTimeZone(input.time_zone))) ||
      (input.send_invitations !== undefined && typeof input.send_invitations !== "boolean")) throw this.bad();
    const attendees = (input.attendees ?? []).map((a) => typeof a === "string" ? normalizeAddress(a) : null);
    if (!Array.isArray(input.attendees ?? []) || attendees.length > 50 || attendees.some((a) => a === null) || new Set(attendees).size !== attendees.length) {
      throw this.bad("Give each guest as one email address, at most 50.");
    }
    const files = input.attachments ?? [];
    if (!Array.isArray(files) || files.length > 10) throw this.bad("Give at most 10 files.");
    const attachments = files.map((f) => {
      let url: URL | null = null;
      try { url = new URL(f.url); } catch { /* invalid below */ }
      if (!url || url.protocol !== "https:" || !DRIVE_HOSTS.has(url.hostname) || url.username || url.password || f.url.length > 2000 ||
        (f.title !== undefined && !textWithin(f.title, 200)) || (f.mime_type !== undefined && !textWithin(f.mime_type, 100))) {
        throw this.bad("A file must be a Google Drive link (https://drive.google.com/… or https://docs.google.com/…).");
      }
      return { fileUrl: url.toString(), title: safeName(f.title ?? "Attachment"), mimeType: f.mime_type ?? null };
    });
    const zone = input.time_zone ? { timeZone: input.time_zone } : {};
    let start: NewEvent["start"]; let end: NewEvent["end"];
    if (typeof input.start === "string" && validDate(input.start)) {
      // All-day: the agent gives the last day. Google wants the day after it.
      const last = input.end ?? input.start;
      if (typeof last !== "string" || !validDate(last) || last < input.start || Date.parse(last) - Date.parse(input.start) > 366 * DAY) throw this.bad("For an all-day event, give start and end as dates (YYYY-MM-DD). end is the last day.");
      start = { date: input.start }; end = { date: new Date(Date.parse(`${last}T00:00:00Z`) + DAY).toISOString().slice(0, 10) };
    } else {
      const from = this.time(input.start);
      if (input.end === undefined) throw this.bad("Give an end time.");
      const to = this.time(input.end);
      if (to <= from || to.getTime() - from.getTime() > 366 * DAY) throw this.bad("The end must come after the start.");
      start = { dateTime: input.start, ...zone }; end = { dateTime: input.end, ...zone };
    }
    return { id: "", title: input.title.trim(), description: input.description?.trim() || null, location: input.location?.trim() ?? null,
      start, end, attendees: attendees as string[], sendUpdates: input.send_invitations ?? false, attachments };
  }

  /* ---------- Accounts and calendars (Warden only; nothing reaches the agent before authorization) ---------- */

  /** reads need the read scope; a new event also needs the write scope. Warden checks this before any Google call. */
  private usable(a: CalendarAccess, op: CalendarOperationName): boolean {
    return op === "create" ? a.write : a.read;
  }
  private refuseAccess(a: CalendarAccess, op: CalendarOperationName): Refusal {
    return new Refusal("not_available", a.problem === "missing_scopes" ? "missing_calendar_scope" : a.problem === "no_token" ? "no_token" : "needs_reconnect",
      op === "create" && a.read ? calendarReadOnlyMessage() : calendarNotConnectedMessage(true));
  }
  private candidates(account: string | undefined, op: CalendarOperationName): EmailAccountRow[] {
    const all = this.access();
    if (account !== undefined) {
      const found = all.find((a) => a.account.id === account);
      if (!found) throw new Refusal("not_available", "unknown_account", "No Google account has this name.");
      if (!this.usable(found, op)) throw this.refuseAccess(found, op);
      return [found.account];
    }
    const usable = all.filter((a) => this.usable(a, op));
    if (!usable.length) {
      if (all.length) throw this.refuseAccess(all.find((a) => a.read) ?? all[0]!, op);
      throw new Refusal("not_available", "no_account", calendarNotConnectedMessage());
    }
    return usable.map((a) => a.account);
  }
  private pickAccount(account: string | undefined, op: CalendarOperationName, single: boolean): EmailAccountRow {
    const list = this.candidates(account, op);
    if (single && list.length > 1) throw new Refusal("clarify", "several_accounts", `Several Google accounts are connected. Give account: ${list.map((a) => a.id).join(", ")}.`);
    return list[0]!;
  }
  private async calendarsOf(account: EmailAccountRow): Promise<ApiCalendar[]> {
    try { return await this.deps.apiFor(account).calendars(); }
    catch (error) { throw this.sourceRefusal(error, account); }
  }
  private sourceRefusal(error: unknown, account: EmailAccountRow): Refusal {
    if (error instanceof CalendarScopeError) return new Refusal("not_available", "missing_calendar_scope", calendarNotConnectedMessage(true));
    if (error instanceof NeedsReconnectError) {
      // The token went away or broke during the call. A token that is still usable means a refresh race: a retry can work.
      const access = this.access().find((a) => a.account.id === account.id);
      if (!access || !access.read) return this.refuseAccess(access ?? { account, read: false, write: false, missing: [], problem: "no_token" }, "search");
      return new Refusal("not_available", "source_unavailable", "Google Calendar is not available now. Try again later.");
    }
    if (error instanceof Refusal) return error;
    if (error instanceof SourceUnavailableError) return new Refusal("not_available", "source_unavailable", "Google Calendar is not available now. Try again later.");
    throw error;
  }
  /**
   * "primary" (the default) needs one account. Another calendar ID uses the first account that has it.
   * Warden reads the calendar list of every candidate account, also after a match, so a known and an unknown
   * calendar make the same Google calls. An unknown calendar gets the same refusal as a read-only one.
   */
  private async pickCalendar(calendar: string | undefined, account: string | undefined, op: CalendarOperationName): Promise<{ account: EmailAccountRow; calendar: ApiCalendar }> {
    const wanted = calendar?.trim() || "primary";
    if (wanted !== "primary" && !CALENDAR_ID.test(wanted)) throw this.bad("Give a calendar ID from gcal_list_calendars, or primary.");
    const list = this.candidates(account, op);
    if (wanted === "primary" && list.length > 1) throw new Refusal("clarify", "several_accounts", `Several Google accounts are connected. Give account: ${list.map((a) => a.id).join(", ")}.`);
    const lists = await Promise.allSettled(list.map((row) => this.calendarsOf(row)));
    for (const [i, row] of list.entries()) {
      const result = lists[i]!;
      const found = result.status === "fulfilled" ? result.value.find((c) => wanted === "primary" ? c.primary === true : c.id === wanted) : undefined;
      if (found) return { account: row, calendar: found };
    }
    // No match. A failed list could hold the calendar, so the source error wins over "unknown".
    const failed = lists.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
    throw calendarUnavailable("unknown_calendar");
  }

  /* ---------- Authorization ---------- */

  private frame(ctx: CallContext, tool: ToolName, purpose: string | null, taskId: string | null): Frame {
    return { ctx, entry: { ts: this.now().toISOString(), agent: ctx.agent.id, tool, question: null, purpose, task_id: taskId, jev: null,
      items: [], approval_path: "none", weak: false, status: "not_available", request_id: null, source: "gcal" } };
  }
  private async start(frame: Frame, base: Omit<CalendarOperation, "version" | "source" | "purposeFit" | "calendarName"> & { calendarName?: string | null }): Promise<CalendarResponse> {
    const op: CalendarOperation = { version: 2, source: "gcal", calendarName: null, ...base, purposeFit: null,
      account: { id: base.account.id, address: base.account.address, created_at: base.account.created_at } };
    frame.op = op; frame.entry.args = op.publicArgs;
    frame.entry.question = op.call.kind === "events" ? op.call.query : null;
    const agent = frame.ctx.agent.id;
    // A current deny ends the call before Jev sees anything. a deny on a named calendar gives the same answer as an unknown calendar.
    if (this.deps.policy.calendar({ agent, operation: op.op, calendar: op.calendar, purposeFit: 1 }).kind === "deny") {
      return this.finish(frame, "denied", op.calendar === null ? null : CALENDAR_UNAVAILABLE);
    }
    try {
      const fit = await this.deps.resolver.checkPurpose({ need: op.need, purpose: frame.entry.purpose! });
      op.purposeFit = typeof fit.fit === "number" && Number.isFinite(fit.fit) && fit.fit >= 0 && fit.fit <= 1 ? fit.fit : null;
      frame.entry.jev = { model: fit.model ?? null, need: op.need, purpose_fit: op.purposeFit };
    } catch (error) {
      if (!(error instanceof ResolverUnavailableError)) throw error;
      frame.entry.jev = { model: null, need: op.need, purpose_fit: null, error: "resolver_unavailable" };
    }
    assertAuthorized(frame.ctx);
    if (!this.needsApproval(agent, op)) return this.execute(frame, false);
    if (approvalPath(frame.ctx) === "none") return this.finish(frame, "no_approval_path");
    if (op.op === "create" && this.selfApproved(frame.ctx)) return this.finish(frame, "chat_approval_not_for_writes", CHAT_WRITE);
    const request = this.deps.pending.create({ agent, question: op.summary, purpose: frame.entry.purpose!, taskId: frame.entry.task_id,
      items: [ITEM], operation: op, approvalMode: frame.ctx.agent.approval_mode }, this.deps.config.approval_ttl_hours);
    frame.requestId = request.id; frame.entry.request_id = request.id;
    await this.prompt(frame, request);
    return this.complete(frame);
  }

  /**
   * The rules decide, but a new event with a guest (anyone besides the account owner) always asks the owner, also with an exact
   * create allow and also without invitations. Google shows the event and its details in each guest's calendar even when
   * it sends no email, so the event reaches people outside Warden. Only the owner's own answer may do that.
   */
  private needsApproval(agent: string, op: CalendarOperation): boolean {
    if (op.call.kind === "create" && hasGuests(op.call.event, op.account.address)) return true;
    return this.deps.policy.requiresApproval({ agent, operation: op.op, calendar: op.calendar, purposeFit: op.purposeFit });
  }

  /**
   * in client mode, chat approval lets the agent pass the answer itself. A new event is a change, and a prompt-injected
   * agent could approve its own change. Native mode is the owner's explicit choice and stays, like the owner queue (same rule as Drive).
   */
  private selfApproved(ctx: CallContext): boolean {
    return ctx.agent.approval_mode === "client" && approvalPath(ctx) === "chat";
  }

  private request(frame: Frame): PendingRequest | undefined {
    assertAuthorized(frame.ctx);
    if (!frame.requestId) return undefined;
    const request = this.deps.pending.get(frame.requestId);
    if (!request || request.agent !== frame.ctx.agent.id || !request.operation || JSON.stringify(request.operation) !== JSON.stringify(frame.op)) {
      throw new Error("The approval authority changed.");
    }
    return request;
  }
  private async prompt(frame: Frame, request: PendingRequest): Promise<void> {
    const path = approvalPath(frame.ctx);
    if (path === "none") return;
    frame.entry.approval_path = path; frame.entry.weak = path === "chat";
    if (request.approval_mode !== "client" || request.items[0]?.state !== "pending") return;
    const result = await frame.ctx.approver.request({ requestId: request.id, agent: request.agent, question: frame.op!.summary,
      purpose: request.purpose, items: [ITEM], calendar: { create: frame.op!.op === "create" } });
    if (result.kind === "answered" && result.answers[CALENDAR_REQUEST_ITEM] !== undefined) {
      this.answer(frame, result.answers[CALENDAR_REQUEST_ITEM] === "allow_once" ? "allow_once" : "deny");
    }
  }
  private answer(frame: Frame, answer: ItemAnswer): void {
    frame.answer = answer;
    frame.answerChanged = this.deps.pending.answer(frame.requestId!, { [CALENDAR_REQUEST_ITEM]: answer }).length > 0;
    if (!frame.finalizationTurn) frame.finalizationTurn = this.queues.reserve(frame.requestId!);
  }
  private async complete(frame: Frame): Promise<CalendarResponse> {
    if (!frame.finalizationTurn && frame.requestId) frame.finalizationTurn = this.queues.reserve(frame.requestId);
    const release = frame.finalizationTurn ? await frame.finalizationTurn : undefined;
    try {
      const state = this.request(frame)?.items[0]?.state ?? "expired";
      if (approved(state)) return await this.execute(frame, true);
      // A retry of a write reads the first result. It does not claim again and it does not call Google.
      const earlier = state === "delivered" && frame.op?.op === "create" ? this.deps.executions.get(commandIdFor(frame.requestId!, CALENDAR_REQUEST_ITEM)) : undefined;
      if (earlier) return this.receipt(frame, earlier);
      return this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state);
    } finally { release?.(); }
  }

  /** The answer to a retry of a write that already started. An unknown result is refused until the owner reconciles it. */
  private receipt(frame: Frame, execution: WriteExecution): CalendarResponse {
    const unknown = isUnsettled(execution);
    const outcome = unknown ? "outcome_unknown" : execution.state === "reconciled" ? execution.resolution ?? "applied" : execution.state as WriteOutcome;
    frame.entry.write = { command_id: execution.command_id, phase: "receipt", outcome, intent_seq: execution.intent_seq };
    if (unknown) return this.finish(frame, WRITE_UNKNOWN_NOTE, writeUnknownMessage(PROVIDER));
    return this.finish(frame, "already_delivered", outcome === "succeeded" || outcome === "applied" ? WRITE_DONE_MESSAGE : null);
  }

  /**
   * Step 1 of a write (plan 3.6): in ONE transaction, read the approval, the rules and the account again, claim the execution,
   * append the write-intent entry and store the command. When any part fails, the transaction rolls back and Google is not called.
   * The rule decision is made here, inside the transaction. No decision from before an await is used.
   */
  private begin(frame: Frame, viaApproval: boolean): { decision: ResourceDecision } | { response: CalendarResponse } {
    const op = frame.op!; const agent = frame.ctx.agent.id;
    return this.deps.transaction(() => {
      const request = this.request(frame);
      const commandId = request ? commandIdFor(request.id, CALENDAR_REQUEST_ITEM) : newCommandId();
      const earlier = this.deps.executions.get(commandId);
      // Another call or another process started this command. Only a call that Google provably did not make can start again.
      if (earlier && earlier.state !== "failed_before_send") return { response: this.receipt(frame, earlier) };
      const decision = this.deps.policy.calendar({ agent, operation: op.op, calendar: op.calendar, purposeFit: op.purposeFit });
      if (decision.kind === "deny") {
        if (frame.requestId) this.deps.pending.deny(frame.requestId, [CALENDAR_REQUEST_ITEM]);
        return { response: this.finish(frame, "denied") };
      }
      if (!viaApproval && this.needsApproval(agent, op)) return { response: this.finish(frame, "rules_changed") };
      const row = this.deps.accounts.get(op.account.id);
      if (!row || row.address !== op.account.address || row.created_at !== op.account.created_at) {
        return { response: this.finish(frame, "stale_calendar_request", "The Google account changed. Submit a new request.") };
      }
      let claimed = false;
      if (viaApproval) {
        // Single use: a guarded update. The second caller changes no row.
        claimed = !!request && this.deps.pending.claimDelivery(request.id, [CALENDAR_REQUEST_ITEM]).length > 0;
        if (!claimed) {
          const state = (frame.requestId ? this.deps.pending.get(frame.requestId) : undefined)?.items[0]?.state ?? "expired";
          return { response: this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state) };
        }
      }
      const resource = this.resourceOf(op);
      const items: AuditItem[] = [{ resource, rule: decision.reason, rule_source: decision.ruleSource, decision: decision.kind, account: op.account.id, outcome: "intent" }];
      if (claimed) items.push({ resource: CALENDAR_REQUEST_ITEM, rule: "query approval", decision: "ask", outcome: "claimed" });
      const { seq } = this.deps.audit.append({ ...frame.entry, items, args: op.publicArgs, status: "intent", ts: this.now().toISOString(), write: { command_id: commandId, phase: "intent" } });
      this.deps.executions.begin({ commandId, requestId: request?.id ?? null, agent, source: "gcal", tool: op.tool, resource, intentSeq: seq });
      frame.write = { commandId, claimed, intentSeq: seq, sent: false };
      return { decision };
    });
  }

  /**
   * Step 3 of a write: the result transaction. When it fails, the agent never hears "created". The claim stays, the command
   * stays in the intent state, and a retry is refused as unknown.
   */
  private result(frame: Frame, record: () => CalendarResponse): CalendarResponse {
    try { return record(); }
    catch {
      frame.audited = true;
      return { status: "not_available", source: "gcal", untrusted: true, account: null, calendars: [], events: [], more: false, created: false,
        pending: null, message: WRITE_UNRECORDED_MESSAGE };
    }
  }

  private resourceOf(op: CalendarOperation): string {
    return op.call.kind === "create" ? eventUri(op.calendar!, op.call.event.id) : op.call.kind === "event" ? eventUri(op.calendar!, op.call.eventId)
      : op.calendar ? calendarUri(op.calendar) : ALL_CALENDARS;
  }

  /** Current rules and the bound account identity decide again right before the Google call. */
  private async execute(frame: Frame, viaApproval: boolean): Promise<CalendarResponse> {
    const op = frame.op!; const agent = frame.ctx.agent.id;
    const write = op.op === "create";
    // This early decision keeps the order of the refusals and saves a Google call. It never releases anything:
    // a write decides again in its intent transaction, and a read decides again in its delivery transaction (plan 2.7).
    const early = this.deps.policy.calendar({ agent, operation: op.op, calendar: op.calendar, purposeFit: op.purposeFit });
    if (early.kind === "deny") {
      if (frame.requestId) this.deps.pending.deny(frame.requestId, [CALENDAR_REQUEST_ITEM]);
      return this.finish(frame, "denied");
    }
    if (!viaApproval && this.needsApproval(agent, op)) return this.finish(frame, "rules_changed");
    const row = this.deps.accounts.get(op.account.id);
    const access = this.access().find((a) => a.account.id === op.account.id);
    if (!row || row.address !== op.account.address || row.created_at !== op.account.created_at) {
      return this.finish(frame, "stale_calendar_request", "The Google account changed. Submit a new request.");
    }
    if (!access || !this.usable(access, op.op)) return this.refused(frame, this.refuseAccess(access ?? { account: row, read: false, write: false, missing: [], problem: "no_token" }, op.op));
    const api = this.deps.apiFor(row);
    let decision: ResourceDecision | undefined;
    if (write) {
      const begun = this.begin(frame, viaApproval);
      if ("response" in begun) return begun.response;
      decision = begun.decision;
    }
    let result: CallResult;
    try {
      result = await this.call(frame, api, row, viaApproval);
    } catch (error) {
      if (write) return this.writeFailed(frame, error, row);
      const refusal = this.sourceRefusal(error, row);
      // A current deny on the event uses up the approval: a retry cannot work. A source failure of a read leaves the approval for a retry.
      if (refusal.note === "denied" && frame.requestId) this.deps.pending.deny(frame.requestId, [CALENDAR_REQUEST_ITEM]);
      return this.refused(frame, refusal);
    }
    if (write) frame.write!.outcome = "succeeded";
    if (frame.ctx.signal?.aborted || frame.ctx.isAuthorized?.() === false) {
      // The event exists now. The audit must say so, but no data goes to a caller that is gone or no longer authorized.
      if (result.created) this.result(frame, () => this.finish(frame, "returned", null, result, viaApproval, decision, "caller_gone"));
      throw new Error("The call is no longer authorized");
    }
    if (write) return this.result(frame, () => this.finish(frame, "returned", null, result, viaApproval, decision));
    return this.finish(frame, "returned", null, result, viaApproval);
  }

  /** The provider call of a write failed. Only proof that Google added no event gives the approval back (plan decision 6). */
  private writeFailed(frame: Frame, error: unknown, account: EmailAccountRow): CalendarResponse {
    const step = frame.write!;
    const unsent = !step.sent || refusedByCalendar(error);
    step.outcome = unsent ? "failed_before_send" : "outcome_unknown";
    let refusal: Refusal;
    try { refusal = this.sourceRefusal(error, account); } catch { refusal = new Refusal("not_available", "operation_failed", null); }
    if (!unsent) return this.result(frame, () => this.finish(frame, WRITE_UNKNOWN_NOTE, writeUnknownMessage(PROVIDER)));
    return this.result(frame, () => this.mark(this.finish(frame, refusal.note, refusal.agentMessage), refusal));
  }

  private async call(frame: Frame, api: CalendarApi, account: EmailAccountRow, viaApproval: boolean) {
    const op = frame.op!; const agent = frame.ctx.agent.id; const call = op.call;
    const delivers = (d: ResourceDecision) => d.kind !== "deny" && (viaApproval || d.kind === "allow");
    const max = this.deps.config.calendar.max_description_chars;
    const empty = { calendars: [] as CalendarOut[], events: [] as EventOut[], more: false, created: false };
    switch (call.kind) {
      case "calendars": {
        const calendars = (await api.calendars()).filter((c) => CALENDAR_ID.test(c.id) &&
          delivers(this.deps.policy.calendar({ agent, operation: op.op, calendar: c.id, purposeFit: op.purposeFit })));
        return { ...empty, calendars: calendars.map((c) => ({ uri: calendarUri(c.id), id: c.id, name: nameOf(c), primary: c.primary === true,
          access: c.accessRole ?? "unknown", time_zone: c.timeZone ?? null, account: account.id })) };
      }
      case "events": {
        const found = await api.events(op.calendar!, { timeMin: call.timeMin, timeMax: call.timeMax, query: call.query, limit: call.limit });
        const events = found.events.filter((e) => delivers(this.deps.policy.event({ agent, operation: op.op, calendar: op.calendar!, event: e.id, purposeFit: op.purposeFit })));
        return { ...empty, events: events.map((e) => eventOut(op.calendar!, e, max)), more: found.more };
      }
      case "event": {
        if (!delivers(this.deps.policy.event({ agent, operation: op.op, calendar: op.calendar!, event: call.eventId, purposeFit: op.purposeFit }))) throw new Refusal("not_available", "denied", null);
        const event = await api.event(op.calendar!, call.eventId);
        return { ...empty, events: event ? [eventOut(op.calendar!, event, max)] : [] };
      }
      case "create": {
        // Only an approved or allowed request reaches this point. The fixed ID makes a repeat call find the first event.
        // From here an error does not prove that Google added no event.
        if (frame.write) frame.write.sent = true;
        const created = await api.insert(op.calendar!, call.event);
        const event = created === "exists" ? await api.event(op.calendar!, call.event.id) : created;
        if (!event) throw new SourceUnavailableError("Google Calendar did not return the new event.");
        // Google keeps a deleted event as "cancelled", and its ID stays taken (HTTP 409). The owner removed it, so it is not created.
        if (event.status === "cancelled") throw new Refusal("not_available", "event_deleted", EVENT_DELETED);
        return { ...empty, events: [eventOut(op.calendar!, event, max)], created: true };
      }
    }
  }

  /* ---------- Delivery and audit ---------- */

  /**
   * One transaction: the delivery claim of a read, or the result of a write, with its audit entry.
   * `decision` is given only for a write: the decision of its intent transaction, under which Google was called.
   * A read is judged again here by the current rules, so a deny that the owner added during the Google call stops the delivery.
   */
  private finish(frame: Frame, outcome: string, message: string | null = null,
    result?: CallResult, viaApproval = false, decision?: ResourceDecision, note?: string): CalendarResponse {
    const response = this.deps.transaction((): CalendarResponse => {
      const op = frame.op;
      const step = frame.write?.outcome ? frame.write : undefined;
      if (step?.outcome === "failed_before_send" && step.claimed && frame.requestId) {
        // The only give-back: proof that Google added no event. An unknown result keeps the claim.
        this.deps.pending.cancelIfUnsent(frame.requestId, [CALENDAR_REQUEST_ITEM]);
        // An event that the owner deleted uses up the approval, as before: a retry cannot work.
        if (outcome === "event_deleted") this.deps.pending.deny(frame.requestId, [CALENDAR_REQUEST_ITEM]);
      }
      const fresh = op && !decision ? this.deps.policy.calendar({ agent: frame.ctx.agent.id, operation: op.op, calendar: op.calendar, purposeFit: op.purposeFit }) : undefined;
      if (result && op && fresh && !step) {
        if (fresh.kind === "deny") {
          if (frame.requestId) this.deps.pending.deny(frame.requestId, [CALENDAR_REQUEST_ITEM]);
          result = undefined; outcome = "denied";
        } else if (!viaApproval && this.needsApproval(frame.ctx.agent.id, op)) {
          result = undefined; outcome = "rules_changed";
        }
      }
      let request = frame.requestId ? this.deps.pending.get(frame.requestId) : undefined;
      // One approval allows one delivery, also an empty one. A source failure of a read leaves the approval unused.
      // A write claimed its approval in the intent transaction, before the Google call.
      const claimed = result && viaApproval && request ? (step ? step.claimed : this.deps.pending.claimDelivery(request.id, [CALENDAR_REQUEST_ITEM]).length > 0) : false;
      const delivered = !!result && (!viaApproval || claimed);
      request = frame.requestId ? this.deps.pending.get(frame.requestId) : undefined;
      const count = delivered ? result!.events.length + result!.calendars.length : 0;
      if (op) {
        const current = decision ?? fresh!;
        const item: AuditItem = { resource: this.resourceOf(op), rule: current.reason, rule_source: current.ruleSource, decision: current.kind, account: op.account.id,
          outcome: delivered ? (result!.created ? "created" : "returned") : outcome === "already_delivered" ? outcome : outcome === "denied" ? "denied" : "not_returned",
          delivered_count: count };
        frame.entry.items.push(item);
      }
      if (request) {
        const state = request.items[0]!.state;
        const item: AuditItem = { resource: CALENDAR_REQUEST_ITEM, rule: "query approval", decision: "ask",
          outcome: claimed ? (result!.created ? "created" : "returned") : step?.claimed && step.outcome === "outcome_unknown" ? "outcome_unknown"
            : state === "delivered" ? "already_delivered" : state, delivered_count: count };
        if (frame.answer) { if (frame.answerChanged) item.approval = frame.answer; else item.ignored_answer = frame.answer; }
        frame.entry.items.push(item);
      }
      const pending = request && op ? this.pendingInfo(frame, request) : null;
      const status: Status = delivered || request?.items[0]?.state === "pending" ? "ok" : "not_available";
      if (!delivered && !["pending", "returned"].includes(outcome)) frame.entry.note = outcome;
      if (op && result?.created && delivered) frame.entry.args = { ...op.publicArgs, created: true };
      if (note) frame.entry.note = note;
      frame.entry.status = status; frame.entry.ts = this.now().toISOString();
      if (step) frame.entry.write = { command_id: step.commandId, phase: "result", outcome: step.outcome, intent_seq: step.intentSeq };
      const { seq } = this.deps.audit.append(frame.entry);
      // The result entry and the stored result commit together. When the command is no longer in the intent state
      // (the owner reconciled it during the call), everything rolls back, also a give-back.
      if (step && !this.deps.executions.finish(step.commandId, step.outcome!, seq)) throw new Error("The write command is not open.");
      // a denial names no account, like a refusal for an unknown calendar.
      return { status, source: "gcal", untrusted: true, account: delivered || outcome !== "denied" ? op?.account.id ?? null : null,
        calendars: delivered ? result!.calendars : [], events: delivered ? result!.events : [], more: delivered ? result!.more : false,
        created: delivered && result!.created, pending,
        message: message ?? (outcome === "already_delivered" ? "This request was already used. Submit a new request." : null) };
    });
    // Set only after the transaction returned: a rollback leaves the call without an entry, and safe() then writes one.
    frame.audited = true;
    return response;
  }

  private refused(frame: Frame, refusal: Refusal): CalendarResponse {
    return this.mark(this.finish(frame, refusal.note, refusal.agentMessage), refusal);
  }
  private mark(response: CalendarResponse, refusal: Refusal): CalendarResponse {
    if (NOT_CONNECTED.has(refusal.note)) notConnectedResponses.add(response);
    return response;
  }

  private pendingInfo(frame: Frame, request: PendingRequest): PendingInfo | null {
    const state = request.items[0]?.state;
    if (state !== "pending" && !(state && approved(state))) return null;
    // The chat path cannot approve a new event, so it gets no instruction to call approve_request.
    if (frame.op!.op === "create" && this.selfApproved(frame.ctx)) return null;
    const action = request.approval_mode === "owner" ? `Ask the owner to run warden approval show ${request.id}. Then call check_request.` :
      request.approval_mode === "native" ? nativeApprovalText(request.id) : approvalPath(frame.ctx) === "chat" ?
        chatApprovalText() :
        approved(state!) ? "Call check_request to retry this approved request." : "Call check_request to request approval again.";
    return { request_id: request.id, expires_at: request.expires_at, items: ["Google Calendar request"],
      message: ["Warden needs the owner's approval for this calendar request.", `Request: ${request.id}`, frame.op!.summary,
        `Purpose: ${oneLine(request.purpose, 2000)}`, action].join("\n") };
  }

  private async safe(frame: Frame, work: () => Promise<CalendarResponse>): Promise<CalendarResponse> {
    try { assertAuthorized(frame.ctx); return await work(); }
    catch (error) {
      if (error instanceof Refusal && !(frame.ctx.signal?.aborted || frame.ctx.isAuthorized?.() === false)) {
        try {
          const response = this.refused(frame, error);
          return error.status === "clarify" ? { ...response, status: "clarify" } : response;
        } catch { /* fall through to the failure entry */ }
      }
      if (frame.audited) return { status: "not_available", source: "gcal", untrusted: true, account: null, calendars: [], events: [], more: false, created: false, pending: null, message: null };
      frame.entry.status = "not_available"; frame.entry.note = "operation_failed"; frame.entry.items = [];
      try { this.deps.transaction(() => this.deps.audit.append(frame.entry)); } catch { /* Never return private data without an audit. */ }
      return { status: "not_available", source: "gcal", untrusted: true, account: null, calendars: [], events: [], more: false, created: false, pending: null, message: null };
    }
  }
}

/** true when the event has a guest: an attendee besides the owner of the Google account. */
export const hasGuests = (event: Pick<NewEvent, "attendees">, ownerAddress: string): boolean => guestsOf(event.attendees, ownerAddress).length > 0;

function timeOf(t: ApiEvent["start"]): string | null {
  return t?.dateTime ?? t?.date ?? null;
}

/** Titles, text, places and names come from third parties. They stay as given, cut to the configured size. */
export function eventOut(calendar: string, e: ApiEvent, maxChars: number): EventOut {
  const description = e.description ?? null;
  return {
    uri: eventUri(calendar, e.id), calendar, id: e.id, title: e.summary ?? "", start: timeOf(e.start), end: timeOf(e.end),
    all_day: !!e.start?.date && !e.start?.dateTime, location: e.location ?? null,
    description: description === null ? null : description.slice(0, maxChars), description_truncated: description !== null && description.length > maxChars,
    status: e.status ?? null, organizer: e.organizer?.email ?? null,
    attendees: (e.attendees ?? []).filter((a) => typeof a.email === "string").map((a) => ({ email: a.email!, name: a.displayName ?? null,
      response: a.responseStatus ?? null, organizer: a.organizer === true, optional: a.optional === true })),
    meeting_link: e.hangoutLink ?? null, html_link: e.htmlLink ?? null, recurring: !!e.recurringEventId,
    attachments: (e.attachments ?? []).map((a) => ({ title: safeName(a.title ?? "attachment"), type: a.mimeType ?? null, url: a.fileUrl ?? null })),
  };
}
