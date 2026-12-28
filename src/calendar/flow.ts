import { safeName } from "../attachments.js";
import type { AuditArgs, AuditEntry, AuditItem } from "../audit.js";
import type { Connector } from "../application/connector.js";
import { approvalPath, approved, changePath, intWithin, textWithin, type CallContext } from "../application/context.js";
import type { Call, CallOpening, Lifecycle } from "../application/lifecycle.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../application/owner.js";
import type { Config } from "../config.js";
import { WRITE_DONE_MESSAGE, WRITE_UNKNOWN_NOTE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage, type WriteExecution } from "../executions.js";
import { eventIdOf, WARDEN_EVENT_ID } from "../event-id.js";
import { GOOGLE_CONNECT } from "../google/account-id.js";
import { NeedsReconnectError } from "../google/oauth.js";
import { hostedConnectionOf, NO_CONNECTION_ID_MESSAGE, sameHostedConnection, type GoogleTokenSource } from "../ports/google-tokens.js";
import type { EmailAccountRow, EmailAccountStore } from "../messages/email/accounts.js";
import type { WriteChange } from "../write-keys.js";
import { ACCOUNT_ID, normalizeAddress } from "../messages/email/uri.js";
import { CALENDAR_REQUEST_ITEM, HOSTED_OPERATION_FORMAT, SourceUnavailableError, type CalendarCall, type CalendarOperation,
  type CalendarOperationName, type NewEvent } from "../messages/types.js";
import type { PendingRequest } from "../pending.js";
import type { ApprovalItem, ItemAnswer, PendingInfo, ResourceDecision, Status } from "../types.js";
import { calendarAccess, type CalendarAccess } from "./accounts.js";
import { CalendarScopeError, type ApiCalendar, type ApiEvent, type CalendarApi } from "./api.js";
import { approvedEventOf } from "./approved-event.js";
import { auditArgsOf, clearNewEvent, isFinishedFormOf, isFinishedWrite, type FinishedWrite } from "./finished.js";
import type { CalendarPolicy } from "./policy.js";
import { calendarWords, createSummary, formatRange, guestsOf, olderQuoted, quoted, validTimeZone } from "./summary.js";
import { calendarArgsOf, calendarNeedOf, isStoredCalendarOperation } from "./stored-operation.js";
import { oneLine } from "../text.js";
import { ALL_CALENDARS, CALENDAR_ID, calendarUri, eventUri, parseEventUri } from "./uri.js";
import { chatApprovalText } from "../approvals/wording.js";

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
  tokens: Pick<GoogleTokenSource, "load" | "peek">;
  apiFor: (account: EmailAccountRow) => CalendarApi;
  policy: CalendarPolicy; config: Config;
  now?: () => Date;
  /** The shared request lifecycle: the approval store, the audit log, the purpose check and the write protocol. */
  lifecycle: Lifecycle;
  /**
   * The hosted profile (review B1): a pending request stores selectors only. Its summary names the calendar by its ID,
   * and the stored call holds no calendar name and no account address. The approval page reads the names again from
   * Google (ownerDisplay). Default false: the summary and the stored call of self-hosted Warden, as before.
   */
  hosted?: boolean;
}
type CallResult = { calendars: CalendarOut[]; events: EventOut[]; more: boolean; created: boolean };
/** One tool call. `call` is the lifecycle's handle; `ctx` and `entry` are its context and its audit entry. */
interface Frame {
  call: Call; ctx: CallContext; entry: AuditEntry; op?: CalendarOperation;
  /** In place of `op`: check_request or approve_request on a finished new event. Warden removed the event details, so nothing can run. */
  done?: FinishedWrite;
  answer?: ItemAnswer; answerChanged?: boolean;
}
const EMPTY = (): CalendarResponse => ({ status: "not_available", source: "gcal", untrusted: true, account: null, calendars: [], events: [], more: false, created: false, pending: null, message: null });
export class Refusal extends Error {
  constructor(readonly status: Status, readonly note: string, readonly agentMessage: string | null) { super(note); }
}

/** The refusal notes that mean: Google Calendar is not connected for this call. The agent gets a tool error. */
export const NOT_CONNECTED: ReadonlySet<string> = new Set(["missing_calendar_scope", "needs_reconnect", "no_token", "no_account"]);
/** Responses that the MCP layer must turn into a tool error. A WeakSet keeps the response shape as it is. */
const notConnectedResponses = new WeakSet<CalendarResponse>(); // module-state-ok: keyed by one response object; only the caller that holds it can look it up.
export const isCalendarNotConnected = (r: CalendarResponse): boolean => notConnectedResponses.has(r);

/**
 * One message for every missing scope, missing token and missing account. It names the Connections page.
 * it never names the Google account ID. `account` true means that an account exists but lacks Calendar access.
 */
export function calendarNotConnectedMessage(account = false, hosted = false): string {
  if (!account) return "Google Calendar access is not connected. Tell the owner to connect a Google account and Google Calendar " +
    "on the Connections page of the Warden web app, or to run: " + (hosted ? "warden google connect" : GOOGLE_CONNECT) + ". Then try again.";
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

/** The read-only refusal of a tool that changes an event which exists already. */
const editWording = (error: unknown): unknown => error instanceof Refusal && error.agentMessage === calendarReadOnlyMessage()
  ? new Refusal(error.status, error.note, calendarReadOnlyMessage().replace("cannot add an event", "cannot change an event")) : error;

/**
 * one refusal for a calendar that does not exist, that the account cannot see, or that is read-only for a new event.
 * Same status, message and shape, so an agent cannot use it to find out which calendars exist. Only the audit note differs.
 */
export const CALENDAR_UNAVAILABLE = "This calendar is not available for this request. Use a calendar ID from gcal_list_calendars, or primary. " +
  "To add an event, use a calendar with owner or writer access.";
const calendarUnavailable = (note: "unknown_calendar" | "read_only_calendar") => new Refusal("not_available", note, CALENDAR_UNAVAILABLE);

/** What the store holds: the whole call, or what stays of a new event after its request finished (self-hosted). */
type StoredCall = CalendarOperation | FinishedWrite;
const isDone = (op: StoredCall): op is FinishedWrite => "cleared" in op;
/** Which change a new event is, for Call.once. The hash covers the whole event but not its ID, which comes from the same content. */
const eventChange = (account: { id: string; created_at: string }, calendar: string, hash: unknown): WriteChange =>
  ({ tool: "gcal_create_event", account: { id: account.id, created_at: account.created_at }, target: calendar, change: hash });
const changeOf = (op: CalendarOperation): WriteChange | null => op.op === "create" ? eventChange(op.account, calendarUri(op.calendar!), op.publicArgs.content_sha256) : null;
/** A new item for each request and each prompt, because tenants share this module and an approver can change the item. */
const requestItem = (): ApprovalItem => ({ uri: CALENDAR_REQUEST_ITEM, description: "Google Calendar request", reason: "Approval required." });
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DRIVE_HOSTS = new Set(["drive.google.com", "docs.google.com"]);
const DAY = 86_400_000;
const CHAT_WRITE = "A new Google Calendar event needs the owner's own answer. approve_request cannot approve it. " +
  "The request stays open: ask the owner to answer it in Warden, then call check_request.";
const EVENT_DELETED = "An event with these exact details was added before and then deleted in Google Calendar. " +
  "Warden does not add the same event again. Tell the owner.";
const EVENT_CONFLICT = "Google Calendar already has an event with the ID of this event, and it does not match this request. " +
  "The owner can have changed it. Warden added no event and gives no details of the other one. Tell the owner.";
/** The refusals of a new event whose ID is taken. A retry cannot work, so each one uses up the approval. */
const ID_TAKEN: readonly string[] = Object.freeze(["event_deleted", "event_conflict"]);
const PROVIDER = "Google Calendar";
/**
 * Proof that Google added no event, also after Warden sent the request: Google refused it (rate limit, sign-in, permission, scope),
 * or the event ID was taken by an event that the owner deleted or that does not match the approved one. A time-out, a lost connection, a server error or an answer
 * that Warden cannot read is NOT proof.
 */
const refusedByCalendar = (error: unknown): boolean =>
  error instanceof CalendarScopeError || error instanceof NeedsReconnectError || (error instanceof Refusal && ID_TAKEN.includes(error.note)) ||
  (error instanceof SourceUnavailableError && (error.status === 429 || error.status === 401 || error.status === 403));
/** The HTTP status of Google's answer, for the result entry of a give-back. The scope refusal comes from an HTTP 403. */
const statusOfCalendar = (error: unknown): number | undefined =>
  error instanceof SourceUnavailableError ? error.status : error instanceof CalendarScopeError ? 403 : undefined;
const validDate = (d: string) => DATE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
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
declare module "../application/connector.js" {
  /** The fields that this connector adds to a check_request answer. */
  interface CheckFields extends Pick<CalendarResponse, "account" | "calendars" | "events" | "more" | "created"> {}
}

export class CalendarFlow {
  private readonly now: () => Date;
  /** The connector value that the lifecycle knows (plan 3.7). The methods of this class are its tool handlers. */
  readonly connector: Connector<StoredCall>;
  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? (() => new Date());
    this.connector = deps.lifecycle.register<Connector<StoredCall>>({
      id: "gcal", source: "gcal", needsPurpose: true,
      tools: [
        { name: "gcal_list_calendars", handler: (ctx, input: ListCalendarsInput) => this.listCalendars(ctx, input) },
        { name: "gcal_list_events", handler: (ctx, input: ListEventsInput) => this.listEvents(ctx, input) },
        { name: "gcal_get_event", handler: (ctx, input: GetEventInput) => this.getEvent(ctx, input) },
        { name: "gcal_create_event", handler: (ctx, input: CreateEventInput) => this.createEvent(ctx, input) },
      ],
      available: () => this.available(),
      change: (op, request) => {
        if (!isDone(op)) return changeOf(op);
        // What stays of a finished event has the calendar and the hash. The account must still be there, and it must be the same one.
        const row = deps.accounts.get(op.args.account);
        return row && row.created_at <= request.created_at ? eventChange(row, calendarUri(op.args.calendar), op.args.content_sha256) : "unknown";
      },
      // Hosted (review round 2, finding 18): only a request in the hosted format. An older row is unreadable here, so its
      // summary is never shown, returned or copied.
      payload: { version: 2, adopt: (stored, request) => this.readable(stored, request) ? stored : null,
        check: (op, items) => { assertWholeRequestItem(items, CALENDAR_REQUEST_ITEM); if (!this.readable(op)) throw new Error("The calendar operation is not consistent."); },
        read: (version, payload, request) => version === 2 && (this.readable(payload, request) || !this.deps.hosted && isFinishedWrite(payload) && payload.tool === "gcal_create_event") ? payload : null,
        // Hosted: the store keeps each request, as before.
        ...(deps.hosted ? {} : { clear: clearNewEvent }) },
      // check_request has an `items` key. This connector returns its data in its own fields, so the key is empty.
      resume: async (ctx, requestId, answer) => ({ ...(await this.resume(ctx, requestId, answer)), items: [] }),
      owner: {
        // The owner list shows the summary of the call and one generic item. The two null keys are part of the printed shape.
        summary: (request, op) => ({ ...ownerBase(request), question: isDone(op) ? request.question : op.summary, operation: { op: op.op, args: isDone(op) ? null : op.publicArgs }, granola: null, notion: null,
          items: [{ resource: CALENDAR_REQUEST_ITEM, description: "Google Calendar request", reason: "Allow this one calendar request.",
            state: request.items.find((item) => item.state === "pending")?.state ?? request.items[0]?.state ?? "expired", count: null }] }),
        review: (request, op, answer, resource) => wholeRequestReview({ request, answer, resource, item: CALENDAR_REQUEST_ITEM,
          what: "Google Calendar request", question: `${op.op} Google Calendar`, source: "gcal", args: isDone(op) ? op.args : this.auditArgs(op) }),
        display: async (_request, op, signal) => isDone(op) ? null : this.ownerDisplay(op, signal),
      },
    });
  }

  /** One tool call through the lifecycle: it ends with a committed audit entry, or with the empty answer. */
  private run(ctx: CallContext, opening: CallOpening, work: (frame: Frame) => Promise<CalendarResponse>): Promise<CalendarResponse> {
    let frame: Frame | undefined;
    const of = (call: Call): Frame => frame ??= { call, ctx: call.ctx, entry: call.entry };
    return this.deps.lifecycle.run(ctx, this.connector, opening, { work: (call) => work(of(call)), failure: (call, error) => this.failed(of(call), error), unavailable: EMPTY });
  }

  /** The arguments for the audit log. Self-hosted: a new event without its time, because an audit entry stays when the request is finished. */
  private auditArgs(op: CalendarOperation): AuditArgs {
    return op.op === "create" && !this.deps.hosted ? auditArgsOf(op.publicArgs) : op.publicArgs;
  }

  /** A complete and consistent Calendar operation. Hosted: also in the hosted format. */
  private readable(value: unknown, request?: PendingRequest): value is CalendarOperation {
    if (!isStoredCalendarOperation(value, request) || (this.deps.hosted && (value.format !== HOSTED_OPERATION_FORMAT || value.calendarName !== null || value.account.address !== ""))) return false;
    return this.eventIdFits(value, request) && this.summaryFits(value, request !== undefined);
  }
  /**
   * The ID of a new event comes from its content and from the agent that asked. It never changes, so a repeat finds the same
   * event. After a rename the request has another agent. The rename keeps the first agent ID in event_agent, but a rename of
   * an older Warden did not. Then the audit entry of the first call names that agent. A call that was stopped has no entry:
   * the first agent is then unknown, and only the form of the ID can be checked. An ID that Google made does not have that form.
   */
  private eventIdFits(op: CalendarOperation, request: PendingRequest | undefined): boolean {
    if (op.call.kind !== "create" || !request) return true;
    const { event } = op.call;
    const from = (agent: string) => event.id === eventIdOf(agent, op.calendar!, event);
    if (from(op.event_agent ?? request.agent)) return true;
    if (op.event_agent !== undefined) return false;
    const first = this.deps.lifecycle.askedBy(request.id, op.tool);
    return first !== undefined ? from(first) : WARDEN_EVENT_ID.test(event.id);
  }
  /**
   * The owner approves the summary, so it must be the text of the stored call. The zone of the calendar is not stored, so
   * it comes from the text. A calendar name or a search text can look like a zone, so each candidate counts.
   * A new account that took the place of the bound one changes the words about guests: the call itself refuses such a request.
   * `stored`: the request exists already, so its text can also have the older quotation marks.
   * A new request must have the current ones. All other parts of the text must fit the call in both forms.
   */
  private summaryFits(op: CalendarOperation, stored: boolean): boolean {
    const row = this.deps.hosted ? this.deps.accounts.get(op.account.id) : undefined;
    if (this.deps.hosted && op.call.kind === "create" && (!row || !this.bound(row, op))) return true;
    const zones = [...op.summary.matchAll(op.call.kind === "create" ? /^When: .* \(([^()]+) time\)$/gm : / \(([^()]+) time\)/g)].map((match) => match[1]!);
    const calendar = { id: op.calendar ?? "", ...(op.calendarName !== null ? { summary: op.calendarName } : {}) } as ApiCalendar;
    const fits = (quote: typeof quoted) => (zones.length ? zones : ["UTC"]).some((timeZone) =>
      op.summary === this.summaryOf(op.call, { ...calendar, timeZone }, this.ownerAddress(op), undefined, quote));
    try { return fits(quoted) || (stored && fits(olderQuoted)); } catch { return false; /* A time or a zone that nobody can format. */ }
  }

  /** True when at least one Google account has a token with calendar scopes. */
  available(): boolean { return this.access().some((a) => this.usable(a, "search")); }
  access(): CalendarAccess[] { return calendarAccess(this.deps.accounts, this.deps.tokens); }

  listCalendars(ctx: CallContext, input: ListCalendarsInput): Promise<CalendarResponse> {
    return this.run(ctx, { tool: "gcal_list_calendars", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const account = this.pickAccount(input.account, "search", true);
      return this.start(frame, { tool: "gcal_list_calendars", op: "search", account, calendar: null, call: { kind: "calendars" },
        publicArgs: { account: input.account ?? null }, summary: "List your Google calendars (names only).", need: calendarNeedOf({ kind: "calendars" }) });
    });
  }

  listEvents(ctx: CallContext, input: ListEventsInput): Promise<CalendarResponse> {
    return this.run(ctx, { tool: "gcal_list_events", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const now = this.now();
      const min = input.time_min === undefined ? now : this.time(input.time_min);
      const max = input.time_max === undefined ? new Date(min.getTime() + 7 * DAY) : this.time(input.time_max);
      const limit = input.limit ?? 50;
      if (max <= min || max.getTime() - min.getTime() > this.deps.config.calendar.max_range_days * DAY) throw this.bad(`Give a time range of at most ${this.deps.config.calendar.max_range_days} days.`);
      if (!intWithin(limit, 250) || (input.query !== undefined && !textWithin(input.query, 200))) throw this.bad();
      const { account, calendar } = await this.pickCalendar(input.calendar, input.account, "search");
      const call: CalendarCall = { kind: "events", timeMin: min.toISOString(), timeMax: max.toISOString(), query: input.query?.trim() ?? null, limit };
      return this.start(frame, { tool: "gcal_list_events", op: "search", account, calendar: calendar.id, calendarName: nameOf(calendar), call,
        publicArgs: calendarArgsOf(call, calendar.id, account.id),
        summary: this.summaryOf(call, calendar, account.address),
        need: calendarNeedOf(call) });
    });
  }

  getEvent(ctx: CallContext, input: GetEventInput): Promise<CalendarResponse> {
    return this.run(ctx, { tool: "gcal_get_event", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const target = typeof input.event === "string" ? parseEventUri(input.event) : null;
      if (!target) throw this.bad("Give an event URI from an earlier result, such as gcal:event:<calendar>:<event>.");
      const { account, calendar } = await this.pickCalendar(target.calendar, input.account, "read");
      const call: CalendarCall = { kind: "event", eventId: target.id };
      return this.start(frame, { tool: "gcal_get_event", op: "read", account, calendar: calendar.id, calendarName: nameOf(calendar),
        call, publicArgs: calendarArgsOf(call, calendar.id, account.id), summary: this.summaryOf(call, calendar, account.address), need: calendarNeedOf(call) });
    });
  }

  createEvent(ctx: CallContext, input: CreateEventInput): Promise<CalendarResponse> {
    return this.run(ctx, { tool: "gcal_create_event", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const draft = this.newEvent(input);
      const { account, calendar } = await this.pickCalendar(input.calendar, input.account, "create");
      const event: NewEvent = { ...draft, id: eventIdOf(ctx.agent.id, calendar.id, draft) };
      // a read-only calendar gets the same refusal as an unknown one, so an agent cannot learn which calendars exist.
      // A deny wins first. start() gives it the same answer.
      if (this.deps.policy.calendar({ agent: ctx.agent.id, operation: "create", calendar: calendar.id, purposeFit: 1 }).kind !== "deny" &&
        !["owner", "writer"].includes(calendar.accessRole ?? "")) throw calendarUnavailable("read_only_calendar");
      const call: CalendarCall = { kind: "create", event };
      return this.start(frame, { tool: "gcal_create_event", op: "create", account, calendar: calendar.id, calendarName: nameOf(calendar),
        call, publicArgs: calendarArgsOf(call, calendar.id, account.id), summary: this.summaryOf(call, calendar, account.address), need: calendarNeedOf(call) });
    });
  }

  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<CalendarResponse> {
    return this.run(ctx, { tool: answer === undefined ? "check_request" : "approve_request", purpose: null, taskId: null }, async (frame) => {
      if (!textWithin(requestId, 100) || answer !== undefined && (!ctx.agent.chat_approval || !["allow_once", "deny"].includes(answer))) throw this.bad();
      const request = frame.call.stored(requestId);
      const stored = frame.call.payloadOf<StoredCall>(request);
      if (!request || !stored || request.agent !== ctx.agent.id ||
        answer !== undefined && request.approval_mode === "owner") throw new Refusal("not_available", "unknown_request", null);
      if (isDone(stored)) frame.done = stored; else frame.op = stored;
      frame.call.adopt(request);
      Object.assign(frame.entry, { purpose: request.purpose, task_id: request.task_id, args: isDone(stored) ? stored.args : this.auditArgs(stored) });
      // approve_request carries the agent's word, not the owner's. It cannot approve a new event. A deny stays possible.
      if (stored.op === "create" && answer === "allow_once") {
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

  /**
   * The prompt text of a call. Self-hosted: the calendar name and zone as Google gives them. Hosted: only the calendar ID
   * and the agent's arguments, because the text is stored with the request (review B1). `calendar` is the calendar as read now.
   */
  private summaryOf(call: CalendarCall, calendar: ApiCalendar, ownerAddress: string | null, names = !this.deps.hosted, quote = quoted): string {
    const zone = names && calendar.timeZone && validTimeZone(calendar.timeZone) ? calendar.timeZone : "UTC";
    const words = names ? calendarWords(nameOf(calendar), quote) : `the calendar ${calendarUri(calendar.id)}`;
    switch (call.kind) {
      case "calendars": return "List your Google calendars (names only).";
      case "events": return `List the events in ${words}, from ${formatRange(call.timeMin, call.timeMax, zone)}` +
        (call.query ? `, that match ${JSON.stringify(oneLine(call.query, 200))}.` : ".");
      case "event": return `Read one event in ${words}.`;
      case "create": {
        // The zone of the agent wins. The all-day text uses no zone.
        const own = "timeZone" in call.event.start ? call.event.start.timeZone : undefined;
        const text = createSummary(names ? nameOf(calendar) : null, call.event, own ?? zone, ownerAddress, quote);
        return names ? text : text.replace(`Add an event to ${calendarWords(null)}.`, `Add an event to ${words}.`);
      }
    }
  }

  /**
   * Owner only, hosted: the names of a stored request for the approval page, read again from Google with the owner's token.
   * Nothing is written. null: the request names no calendar, or the read failed (the page then shows the IDs only).
   */
  async ownerDisplay(op: CalendarOperation, signal?: AbortSignal): Promise<string | null> {
    if (op.call.kind === "calendars" || op.calendar === null) return null;
    const row = this.deps.accounts.get(op.account.id);
    // The bound account, its connection and a current read access, before any Google call (review round 1, M8).
    // The token comes from peek(), with no maintenance write. A port without it gives no names (round 2, finding 8).
    const access = this.access().find((a) => a.account.id === op.account.id);
    const hosted = !!this.deps.hosted;
    if (!row || !this.bound(row, op) || !access?.read || hosted && !this.deps.tokens.peek) return null;
    const calendar = (await this.deps.apiFor(row).calendars(hosted ? { signal, readOnly: true } : signal ? { signal } : undefined)).find((c) => c.id === op.calendar);
    return calendar ? this.summaryOf(op.call, calendar, row.address, true) : null;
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
      throw new Refusal("not_available", "no_account", calendarNotConnectedMessage(false, this.deps.hosted));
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

  /**
   * For CalendarEditFlow (self-hosted): the account and the calendar of an event that a write tool changes, with the same
   * choice and the same refusals as a new event. The caller judges the rules and the access role.
   */
  async editTarget(calendar: string, account: string | undefined): Promise<{ account: EmailAccountRow; calendar: ApiCalendar }> {
    try { return await this.pickCalendar(calendar, account, "create"); }
    catch (error) { throw editWording(error); }
  }
  /** For CalendarEditFlow: the account can still write. It throws the refusal of the missing access. Local facts only. */
  assertWritable(account: EmailAccountRow): void {
    const access = this.access().find((a) => a.account.id === account.id) ?? { account, read: false, write: false, missing: [], problem: "no_token" as const };
    if (!this.usable(access, "create")) throw editWording(this.refuseAccess(access, "create"));
  }
  /** For CalendarEditFlow: the refusal of an error of Google Calendar. */
  refusalOf(error: unknown, account: EmailAccountRow): Refusal { return this.sourceRefusal(error, account); }

  /* ---------- Authorization ---------- */

  private async start(frame: Frame, base: Omit<CalendarOperation, "version" | "source" | "purposeFit" | "calendarName"> & { calendarName?: string | null }): Promise<CalendarResponse> {
    // Hosted: no calendar name and no account address in the stored call. The account ID, its created_at and the
    // connection ID of the token port (when it gives one) bind it.
    const op: CalendarOperation = { version: 2, source: "gcal", calendarName: null, ...base, purposeFit: null,
      ...(this.deps.hosted ? { calendarName: null, format: HOSTED_OPERATION_FORMAT } : {}),
      account: { id: base.account.id, address: this.deps.hosted ? "" : base.account.address, created_at: base.account.created_at, ...this.connectionField(base.account.id) } };
    frame.op = op; frame.entry.args = this.auditArgs(op);
    frame.entry.question = op.call.kind === "events" ? op.call.query : null;
    const agent = frame.ctx.agent.id;
    // Hosted (review round 2, finding 5): no request and no read without the connection ID of the account.
    if (this.deps.hosted && op.account.generation === undefined) return this.finish(frame, "no_connection_id", NO_CONNECTION_ID_MESSAGE);
    // A current deny ends the call before Jev sees anything. a deny on a named calendar gives the same answer as an unknown calendar.
    if (this.deps.policy.calendar({ agent, operation: op.op, calendar: op.calendar, purposeFit: 1 }).kind === "deny") {
      return this.finish(frame, "denied", op.calendar === null ? null : CALENDAR_UNAVAILABLE);
    }
    const change = changeOf(op);
    const ran = change ? frame.call.once(change) : undefined;
    if (ran) return this.receipt(frame, ran);
    // The lifecycle runs the purpose check. The fit goes to the policy, which can only keep a rule result or make it stricter.
    op.purposeFit = await frame.call.purpose(op.need);
    if (!this.needsApproval(agent, op)) return frame.call.byRule(() => this.execute(frame, false), (first) => this.receipt(frame, first));
    const { request, earlier } = frame.call.askChange({ question: op.summary, items: [requestItem()], payload: op });
    if (earlier) return this.receipt(frame, earlier);
    frame.op = frame.call.payloadOf<CalendarOperation>(request) ?? op;
    frame.entry.args = this.auditArgs(frame.op);
    await this.prompt(frame, request);
    return this.complete(frame);
  }

  /**
   * The rules decide, but a new event with a guest (anyone besides the account owner) always asks the owner, also with an exact
   * create allow and also without invitations. Google shows the event and its details in each guest's calendar even when
   * it sends no email, so the event reaches people outside Warden. Only the owner's own answer may do that.
   */
  private needsApproval(agent: string, op: CalendarOperation): boolean {
    if (op.call.kind === "create" && hasGuests(op.call.event, this.ownerAddress(op))) return true;
    return this.deps.policy.requiresApproval({ agent, operation: op.op, calendar: op.calendar, purposeFit: op.purposeFit });
  }

  /** The address of the bound account. Hosted: from the account row, because the stored call holds none. No row: none. */
  private ownerAddress(op: CalendarOperation): string {
    return this.deps.hosted ? this.deps.accounts.get(op.account.id)?.address ?? "" : op.account.address;
  }
  /**
   * The account row is the one that the request bound. Self-hosted compares created_at and the address. Hosted compares
   * created_at and the connection ID (review round 1, M5): a reconnect that keeps the account row still changes it.
   */
  private bound(row: EmailAccountRow, op: CalendarOperation): boolean {
    if (row.created_at !== op.account.created_at) return false;
    return this.deps.hosted ? sameHostedConnection(op.account.generation, hostedConnectionOf(this.deps.tokens, row.id)) : row.address === op.account.address;
  }
  private connectionField(account: string): { generation?: string } {
    const generation = this.deps.hosted ? hostedConnectionOf(this.deps.tokens, account) : undefined;
    return generation !== undefined ? { generation } : {};
  }

  /**
   * Hosted (review round 1, M6): the final read decision, inside the delivery transaction. The bound account and its
   * connection, the connector scope, and the rule of each calendar and event decide again. A string is the refusal.
   */
  private hostedFinal(agent: string, op: CalendarOperation, result: CallResult, viaApproval: boolean): CallResult | "stale_calendar_request" | "denied" {
    const row = this.deps.accounts.get(op.account.id);
    const access = this.access().find((a) => a.account.id === op.account.id);
    if (!row || !this.bound(row, op) || !access || !this.usable(access, op.op)) return "stale_calendar_request";
    const delivers = (d: ResourceDecision) => d.kind !== "deny" && (viaApproval || d.kind === "allow");
    const event = (id: string) => delivers(this.deps.policy.event({ agent, operation: op.op, calendar: op.calendar!, event: id, purposeFit: op.purposeFit }));
    switch (op.call.kind) {
      case "calendars":
        return { ...result, calendars: result.calendars.filter((c) => delivers(this.deps.policy.calendar({ agent, operation: op.op, calendar: c.id, purposeFit: op.purposeFit }))) };
      case "event": return event(op.call.eventId) ? result : "denied";
      case "events": return { ...result, events: result.events.filter((e) => event(e.id)) };
      default: return result;
    }
  }

  /**
   * Chat approval lets the agent pass the answer itself. A new event is a change, and a prompt-injected agent could approve
   * its own change. So chat covers reads only, and a new event waits for the owner's own answer (same rule as Drive).
   */
  private path(frame: Frame): ReturnType<typeof approvalPath> {
    const create = (frame.op ?? frame.done)!.op === "create";
    const path = create ? changePath(frame.ctx) : approvalPath(frame.ctx);
    return path === "chat" && create ? "owner" : path;
  }

  private request(frame: Frame): PendingRequest | undefined {
    frame.call.assertAuthorized();
    if (!frame.call.requestId) return undefined;
    const request = frame.call.request();
    const stored = frame.call.payloadOf<StoredCall>(request);
    if (!request || request.agent !== frame.ctx.agent.id || !stored || JSON.stringify(stored) !== JSON.stringify(frame.op ?? frame.done) &&
      // The request finished during this call. What stays of it still names this event.
      !(frame.op && isFinishedFormOf(stored, frame.op))) {
      throw new Error("The approval authority changed.");
    }
    return request;
  }
  private async prompt(frame: Frame, request: PendingRequest): Promise<void> {
    const path = this.path(frame);
    frame.entry.approval_path = path; frame.entry.weak = path === "chat";
    if (request.items[0]?.state !== "pending") return;
    const result = await frame.call.prompt({ question: frame.op!.summary,
      purpose: request.purpose, items: [requestItem()], calendar: { create: frame.op!.op === "create" } });
    if (result.kind === "answered" && result.answers[CALENDAR_REQUEST_ITEM] !== undefined) {
      this.answer(frame, result.answers[CALENDAR_REQUEST_ITEM] === "allow_once" ? "allow_once" : "deny");
    }
  }
  private answer(frame: Frame, answer: ItemAnswer): void {
    frame.answer = answer;
    // The answer is recorded at once, and the call takes its place in the request's queue.
    frame.answerChanged = frame.call.answer({ [CALENDAR_REQUEST_ITEM]: answer }).length > 0;
  }
  private complete(frame: Frame): Promise<CalendarResponse> {
    return frame.call.exclusive(async () => {
      const state = this.request(frame)?.items[0]?.state ?? "expired";
      if (approved(state) && frame.op) return await this.execute(frame, true);
      // A retry of a write reads the first result. It does not claim again and it does not call Google.
      const earlier = state === "delivered" && (frame.op ?? frame.done)?.op === "create" ? frame.call.started(CALENDAR_REQUEST_ITEM) : undefined;
      if (earlier) return this.receipt(frame, earlier);
      return this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state);
    });
  }

  /** The answer to a retry of a write that already started. An unknown result is refused until the owner reconciles it. */
  private receipt(frame: Frame, execution: WriteExecution): CalendarResponse {
    const receipt = frame.call.receipt(execution);
    if (receipt.unknown) return this.finish(frame, WRITE_UNKNOWN_NOTE, writeUnknownMessage(PROVIDER));
    return this.finish(frame, "already_delivered", receipt.done ? WRITE_DONE_MESSAGE : null);
  }

  /**
   * Step 1 of a write (plan 3.6): in ONE transaction, read the approval, the rules and the account again, claim the execution,
   * append the write-intent entry and store the command. When any part fails, the transaction rolls back and Google is not called.
   * The rule decision is made here, inside the transaction. No decision from before an await is used.
   */
  private begin(frame: Frame, viaApproval: boolean): { decision: ResourceDecision } | { response: CalendarResponse } {
    const op = frame.op!; const agent = frame.ctx.agent.id;
    return frame.call.intent((ledger) => {
      const request = this.request(frame);
      // Another call or another process started this command. Only a call that Google provably did not make can start again.
      const earlier = ledger.started(CALENDAR_REQUEST_ITEM);
      if (earlier) return { response: this.receipt(frame, earlier) };
      const decision = this.deps.policy.calendar({ agent, operation: op.op, calendar: op.calendar, purposeFit: op.purposeFit });
      if (decision.kind === "deny") {
        ledger.deny([CALENDAR_REQUEST_ITEM]);
        return { response: this.finish(frame, "denied") };
      }
      if (!viaApproval && this.needsApproval(agent, op)) return { response: this.finish(frame, "rules_changed") };
      const row = this.deps.accounts.get(op.account.id);
      if (!row || !this.bound(row, op)) {
        return { response: this.finish(frame, "stale_calendar_request", "The Google account changed. Submit a new request.") };
      }
      let claimed = false;
      if (viaApproval) {
        // Single use: a guarded update. The second caller changes no row.
        claimed = !!request && ledger.claim([CALENDAR_REQUEST_ITEM]).length > 0;
        if (!claimed) {
          const state = ledger.request()?.items[0]?.state ?? "expired";
          return { response: this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state) };
        }
      }
      const resource = this.resourceOf(op);
      const items: AuditItem[] = [{ resource, rule: decision.reason, rule_source: decision.ruleSource, decision: decision.kind, account: op.account.id, outcome: "intent" }];
      if (claimed) items.push({ resource: CALENDAR_REQUEST_ITEM, rule: "query approval", decision: "ask", outcome: "claimed" });
      // The lifecycle appends the intent entry and stores the command. With a request, the command id comes from the request and its item.
      ledger.begin({ item: request ? CALENDAR_REQUEST_ITEM : null, claimed: claimed ? [CALENDAR_REQUEST_ITEM] : [], items, resource, tool: op.tool });
      return { decision };
    });
  }

  /**
   * Step 3 of a write: the result transaction. When it fails, the agent never hears "created". The claim stays, the command
   * stays in the intent state, and a retry is refused as unknown.
   */
  private result(frame: Frame, record: () => CalendarResponse): CalendarResponse {
    return frame.call.result(record, () => ({ ...EMPTY(), message: WRITE_UNRECORDED_MESSAGE }));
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
      frame.call.deny([CALENDAR_REQUEST_ITEM]);
      return this.finish(frame, "denied");
    }
    if (!viaApproval && this.needsApproval(agent, op)) return this.finish(frame, "rules_changed");
    const row = this.deps.accounts.get(op.account.id);
    const access = this.access().find((a) => a.account.id === op.account.id);
    if (!row || !this.bound(row, op)) {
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
    if (write) {
      // Step 2 of the write: the lifecycle sets the outcome. Only proof that Google added no event is "failed_before_send".
      const sent = await frame.call.send((sending) => this.call(frame, api, row, viaApproval, sending), refusedByCalendar, statusOfCalendar);
      if ("error" in sent) return this.writeFailed(frame, sent.error, row);
      result = sent.value;
    } else {
      try {
        result = await this.call(frame, api, row, viaApproval);
      } catch (error) {
        const refusal = this.sourceRefusal(error, row);
        // A current deny on the event uses up the approval: a retry cannot work. A source failure of a read leaves the approval for a retry.
        if (refusal.note === "denied") frame.call.deny([CALENDAR_REQUEST_ITEM]);
        return this.refused(frame, refusal);
      }
    }
    if (!frame.call.authorized) {
      // The event exists now. The audit must say so, but no data goes to a caller that is gone or no longer authorized.
      if (result.created) this.result(frame, () => this.finish(frame, "returned", null, result, viaApproval, decision, "caller_gone"));
      throw new Error("The call is no longer authorized");
    }
    if (write) return this.result(frame, () => this.finish(frame, "returned", null, result, viaApproval, decision));
    return this.finish(frame, "returned", null, result, viaApproval);
  }

  /** The provider call of a write failed. Only proof that Google added no event gives the approval back (plan decision 6). */
  private writeFailed(frame: Frame, error: unknown, account: EmailAccountRow): CalendarResponse {
    const unsent = frame.call.write!.outcome === "failed_before_send";
    let refusal: Refusal;
    try { refusal = this.sourceRefusal(error, account); } catch { refusal = new Refusal("not_available", "operation_failed", null); }
    if (!unsent) return this.result(frame, () => this.finish(frame, WRITE_UNKNOWN_NOTE, writeUnknownMessage(PROVIDER)));
    return this.result(frame, () => this.mark(this.finish(frame, refusal.note, refusal.agentMessage), refusal));
  }

  private async call(frame: Frame, api: CalendarApi, account: EmailAccountRow, viaApproval: boolean, sending?: () => void) {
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
        sending?.();
        const created = await api.insert(op.calendar!, call.event);
        let event = created === "exists" ? await api.event(op.calendar!, call.event.id) : created;
        if (!event) throw new SourceUnavailableError("Google Calendar did not return the new event.");
        // Google keeps a deleted event as "cancelled", and its ID stays taken (HTTP 409). The owner removed it, so it is not created.
        if (event.status === "cancelled") throw new Refusal("not_available", "event_deleted", EVENT_DELETED);
        // The ID alone does not prove that the event is the approved one, or that the owner did not change it since.
        if (created === "exists") event = approvedEventOf(event, call.event, { calendar: op.calendar!, account: account.address });
        if (!event) throw new Refusal("not_available", "event_conflict", EVENT_CONFLICT);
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
    const { op, done } = frame;
    /** The call for the audit item and the rules. A finished new event has only its IDs. */
    const about = op ? { op: op.op, calendar: op.calendar, account: op.account.id, resource: this.resourceOf(op), purposeFit: op.purposeFit }
      : done ? { op: done.op as CalendarOperationName, calendar: done.args.calendar, account: done.args.account, resource: done.args.event, purposeFit: done.purposeFit } : undefined;
    const step = frame.call.write?.outcome ? frame.call.write : undefined;
    // The lifecycle opens the transaction, gives a failed_before_send approval back, runs the decision, and appends the entry.
    return frame.call.commit(() => about && !decision ? this.deps.policy.calendar({ agent: frame.ctx.agent.id, operation: about.op, calendar: about.calendar, purposeFit: about.purposeFit }) : undefined,
    (ledger, fresh): CalendarResponse => {
      // An event ID that is taken uses up the approval: a retry cannot work. The give-back came first.
      if (step?.outcome === "failed_before_send" && step.claimed.length && frame.call.requestId && ID_TAKEN.includes(outcome)) ledger.deny([CALENDAR_REQUEST_ITEM]);
      if (result && op && fresh && !step) {
        if (fresh.kind === "deny") {
          ledger.deny([CALENDAR_REQUEST_ITEM]);
          result = undefined; outcome = "denied";
        } else if (!viaApproval && this.needsApproval(frame.ctx.agent.id, op)) {
          result = undefined; outcome = "rules_changed";
        } else if (this.deps.hosted) {
          const final = this.hostedFinal(frame.ctx.agent.id, op, result, viaApproval);
          if (final === "denied") { ledger.deny([CALENDAR_REQUEST_ITEM]); result = undefined; outcome = "denied"; }
          else if (final === "stale_calendar_request") { result = undefined; outcome = final; message = "The Google account changed. Submit a new request."; }
          else result = final;
        }
      }
      let request = ledger.request();
      // One approval allows one delivery, also an empty one. A source failure of a read leaves the approval unused.
      // A write claimed its approval in the intent transaction, before the Google call.
      const claimed = result && viaApproval && request ? (step ? step.claimed.length > 0 : ledger.claim([CALENDAR_REQUEST_ITEM]).length > 0) : false;
      const delivered = !!result && (!viaApproval || claimed);
      request = ledger.request();
      const count = delivered ? result!.events.length + result!.calendars.length : 0;
      if (about) {
        const current = decision ?? fresh!;
        const item: AuditItem = { resource: about.resource, rule: current.reason, rule_source: current.ruleSource, decision: current.kind, account: about.account,
          outcome: delivered ? (result!.created ? "created" : "returned") : outcome === "already_delivered" ? outcome : outcome === "denied" ? "denied" : "not_returned",
          delivered_count: count };
        frame.entry.items.push(item);
      }
      if (request) {
        const state = request.items[0]!.state;
        const item: AuditItem = { resource: CALENDAR_REQUEST_ITEM, rule: "query approval", decision: "ask",
          outcome: claimed ? (result!.created ? "created" : "returned") : step?.claimed.length && step.outcome === "outcome_unknown" ? "outcome_unknown"
            : state === "delivered" ? "already_delivered" : state, delivered_count: count };
        if (frame.answer) { if (frame.answerChanged) item.approval = frame.answer; else item.ignored_answer = frame.answer; }
        frame.entry.items.push(item);
      }
      const pending = request && op ? this.pendingInfo(frame, request) : null;
      const status: Status = delivered || request?.items[0]?.state === "pending" ? "ok" : "not_available";
      if (!delivered && !["pending", "returned"].includes(outcome)) frame.entry.note = outcome;
      if (op && result?.created && delivered) frame.entry.args = { ...this.auditArgs(op), created: true };
      if (note) frame.entry.note = note;
      frame.entry.status = status;
      // a denial names no account, like a refusal for an unknown calendar.
      return { status, source: "gcal", untrusted: true, account: delivered || outcome !== "denied" ? about?.account ?? null : null,
        calendars: delivered ? result!.calendars : [], events: delivered ? result!.events : [], more: delivered ? result!.more : false,
        created: delivered && result!.created, pending,
        message: message ?? (outcome === "already_delivered" ? "This request was already used. Submit a new request." : null) };
    });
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
    // An approved request that failed at the source waits only for a retry.
    const action = approved(state!) ? "Call check_request to retry this approved request." :
      this.path(frame) === "chat" ? chatApprovalText() : this.deps.lifecycle.ownerText("ownerRun", request);
    return { request_id: request.id, expires_at: request.expires_at, items: ["Google Calendar request"],
      message: [approved(state!) ? "This calendar request has approval, but Warden did not finish it." : "Warden needs the owner's approval for this calendar request.", `Request: ${request.id}`, frame.op!.summary,
        `Purpose: ${oneLine(request.purpose, 2000)}`, action].join("\n"), ...this.deps.lifecycle.pendingFields(request) };
  }

  /** An error of a tool call. A refusal gets its own entry. Every other error gets one failure entry and the empty answer. */
  private failed(frame: Frame, error: unknown): CalendarResponse {
    if (error instanceof Refusal && frame.call.authorized) {
      try {
        const response = this.refused(frame, error);
        return error.status === "clarify" ? { ...response, status: "clarify" } : response;
      } catch { /* fall through to the failure entry */ }
    }
    if (frame.call.audited) return EMPTY();
    frame.entry.status = "not_available"; frame.entry.note = "operation_failed"; frame.entry.items = [];
    return frame.call.fail(EMPTY());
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
