import type { Call, CallOpening, Lifecycle } from "../application/lifecycle.js";
import { EDIT_CARD, type Connector } from "../application/connector.js";
import { approved, changePath, textWithin, type CallContext } from "../application/context.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../application/owner.js";
import type { AuditArgs, AuditEntry, AuditItem } from "../audit.js";
import type { Config } from "../config.js";
import { WRITE_DONE_MESSAGE, WRITE_UNKNOWN_NOTE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage, type WriteExecution } from "../executions.js";
import { NeedsReconnectError } from "../google/oauth.js";
import type { EmailAccountRow, EmailAccountStore } from "../messages/email/accounts.js";
import { ACCOUNT_ID, normalizeAddress } from "../messages/email/uri.js";
import { CALENDAR_REQUEST_ITEM } from "../messages/types.js";
import type { PendingRequest } from "../pending.js";
import type { WriteChange } from "../write-keys.js";
import type { ApprovalItem, ItemAnswer, PendingInfo, ResourceDecision, Status } from "../types.js";
import { CalendarScopeError } from "./api.js";
import { CalendarHttpError, NotSentError, type CalendarEditApi, type RawEvent } from "./edit-api.js";
import { cardText, editCard, showsChange, UnshowableChange } from "./edit-card.js";
import { argsOf, codePoint, hasGuest, inspect, isGone, isStoredEdit, ownEntry, patchOf, peopleOf, prohibitedSign, sameView, validDate, validDateTime, type Answer, type EditOperation, type EditTool,
  type EventChange, type EventView, type Moment } from "./edit-event.js";
import type { CalendarEditPolicy } from "./edit-policy.js";
import { clearWrite, isFinishedFormOf, isFinishedWrite, type FinishedWrite } from "./finished.js";
import { NOT_CONNECTED, Refusal, type CalendarFlow } from "./flow.js";
import { validTimeZone } from "./summary.js";
import { CALENDAR_ID, eventUri, parseEventUri } from "./uri.js";

interface Common { event: string; account?: string; purpose: string; task_id?: string | null }
export interface UpdateEventInput extends Common {
  title?: string; start?: string; end?: string; time_zone?: string; description?: string; location?: string;
  add_attendees?: string[]; remove_attendees?: string[]; notify_guests?: boolean;
}
export interface DeleteEventInput extends Common { notify_guests?: boolean }
export interface RespondEventInput extends Common { response: Answer }

/** The answer holds no text of the event. An agent reads an event with gcal_get_event, under the read rules. */
export interface CalendarEditResponse {
  status: Status; source: "gcal"; account: string | null; event_uri: string | null; changed: boolean; pending: PendingInfo | null; message: string | null;
}
declare module "../application/connector.js" {
  interface CheckFields { event_uri?: string | null; changed?: boolean }
}

interface Dependencies {
  accounts: EmailAccountStore; policy: CalendarEditPolicy; config: Config; lifecycle: Lifecycle;
  calendar: Pick<CalendarFlow, "available" | "editTarget" | "assertWritable" | "refusalOf">;
  apiFor: (account: EmailAccountRow) => CalendarEditApi;
}
interface Frame {
  call: Call; ctx: CallContext; entry: AuditEntry; op?: EditOperation;
  /** In place of `op`: check_request or approve_request on a finished request. Warden removed the event details, so nothing can run. */
  done?: FinishedWrite; answer?: ItemAnswer; answerChanged?: boolean;
  /** Set while check_request reads the event again before a repeated form. A final refusal then ends the request. */
  rechecks?: boolean;
}
/** What the gate judges. `before`: the event that the approval shows. Absent: no request exists yet. */
interface Target {
  tool: EditTool; account: EditOperation["account"]; calendar: EditOperation["calendar"]; eventId: string; change: EventChange;
  before?: EventView; primary?: boolean;
}
class Stopped extends Refusal {
  constructor(note: "denied" | "rules_changed", readonly decision: ResourceDecision, message: string | null = null) { super("not_available", note, message); }
}

/** The answers that the MCP layer turns into a tool error: no Google account can make the change. */
const missingAccess = new WeakSet<CalendarEditResponse>(); // module-state-ok: keyed by one response object; only the caller that holds it can look it up.
export const isMissingAccess = (r: CalendarEditResponse): boolean => missingAccess.has(r);

const EMPTY = (): CalendarEditResponse => ({ status: "not_available", source: "gcal", account: null, event_uri: null, changed: false, pending: null, message: null });
const PROVIDER = "Google Calendar";
const DAY = 86_400_000;
const MAX_GUESTS = 50;
/** One answer for an event or a calendar that does not exist, that is read-only, or that a rule on the calendar denies. */
export const EVENT_UNAVAILABLE = "This event is not available for this request. Use an event uri from gcal_list_events, in a calendar with owner or writer access.";
export const EVENT_CHANGED = "The event changed after this request started, so Warden did not change it. The approval does not count any more. Read the event again, then submit a new request.";
const CHAT_WRITE = "A change of a Google Calendar event needs the owner's own answer. approve_request cannot approve it. " +
  "The request stays open: ask the owner to answer it in Warden, then call check_request.";
const REFUSED = "Google Calendar refused this change, so the event did not change. Tell the owner. Submit a new request if the change is still necessary.";
/** A retry of the same request cannot work after these refusals, so each one uses up the approval. */
const FINAL: readonly string[] = Object.freeze(["event_changed", "denied", "change_refused"]);
/** These answers of Google to a write prove that it made no change. A time-out, a lost connection, a server error and an unreadable answer do not. */
const NO_CHANGE: readonly number[] = Object.freeze([400, 401, 403, 404, 409, 410, 412, 413, 429]);
const refusedByGoogle = (error: unknown): boolean => error instanceof NotSentError || error instanceof CalendarScopeError || error instanceof NeedsReconnectError ||
  (error instanceof CalendarHttpError && NO_CHANGE.includes(error.status!));
const statusOf = (error: unknown): number | undefined =>
  error instanceof NotSentError ? 401 : error instanceof CalendarScopeError ? 403 : error instanceof CalendarHttpError ? error.status : undefined;
/** A stored change that Warden can also show. The owner can only deny any other one. */
function isUsable(value: unknown): value is EditOperation {
  if (!isStoredEdit(value)) return false;
  try { editCard(value); return true; } catch (error) {
    if (error instanceof UnshowableChange) return false;
    throw error;
  }
}
/** What the store holds: the whole change, or what stays of it after the request finished. */
type StoredEdit = EditOperation | FinishedWrite;
const isDone = (op: StoredEdit): op is FinishedWrite => "cleared" in op;
/** The fields that an edit sets. A guest that comes or goes is a field of its own. */
const fieldsSet = (change: EventChange): Record<string, unknown> | undefined => change.kind === "respond" ? { response: change.answer }
  : change.kind !== "update" ? undefined : {
    ...(change.title === undefined ? {} : { title: change.title }), ...(change.time ? { time: change.time } : {}),
    ...(change.location === undefined ? {} : { location: change.location }), ...(change.description === undefined ? {} : { description: change.description }),
    ...Object.fromEntries([...change.remove.map((email) => [`guest:${email}`, false]), ...change.add.map((email) => [`guest:${email}`, true])]) };
/** Which change this is, for Call.once. A change that adds a guest can send an invitation, so no later change permits it again. */
const changeOf = ({ tool, account, calendar, before, change }: EditOperation, sets = fieldsSet(change)): WriteChange => ({ tool, account: { id: account.id, created_at: account.created_at },
  target: eventUri(calendar.id, before.id), change, state: before,
  ...(sets ? { sets } : {}), ...(change.kind === "update" && change.add.length ? { adds: true } : {}) });
const publicArgsOf = (op: StoredEdit): AuditArgs => isDone(op) ? op.args : op.publicArgs;
const requestItem = (): ApprovalItem => ({ uri: CALENDAR_REQUEST_ITEM, description: "Google Calendar change", reason: "Approval required." });
const bad = (message: string | null = null): Refusal => new Refusal("not_available", "invalid_input", message);
const NEED: Record<EditTool, string> = Object.freeze({ gcal_update_event: "Change an event in the owner's Google Calendar", gcal_delete_event: "Delete an event from the owner's Google Calendar",
  gcal_respond_event: "Answer an event invitation in the owner's Google Calendar" });

/**
 * gcal_update_event, gcal_delete_event and gcal_respond_event: the changes of an event that exists already. Self-hosted only.
 * The three tools have one path and one gate. The gate judges the account, the rules on every person of the event, the
 * version 1 limits and the approved state of the event. It runs on a fresh read before the approval and before each try of the write.
 */
export class CalendarEditFlow {
  readonly connector: Connector<StoredEdit>;
  constructor(private readonly deps: Dependencies) {
    this.connector = deps.lifecycle.register<Connector<StoredEdit>>({
      id: "gcal_edit", source: "gcal", needsPurpose: true,
      tools: [
        { name: "gcal_update_event", handler: (ctx, input: UpdateEventInput) => this.updateEvent(ctx, input) },
        { name: "gcal_delete_event", handler: (ctx, input: DeleteEventInput) => this.deleteEvent(ctx, input) },
        { name: "gcal_respond_event", handler: (ctx, input: RespondEventInput) => this.respondEvent(ctx, input) },
      ],
      available: () => deps.calendar.available(),
      change: (op) => isDone(op) ? "unknown" : changeOf(op),
      payload: { version: 1, adopt: () => null,
        check: (op, items) => { assertWholeRequestItem(items, CALENDAR_REQUEST_ITEM); if (!isUsable(op)) throw new Error("The calendar change is not consistent."); },
        read: (version, payload) => version === 1 && (isUsable(payload) || isFinishedWrite(payload) && payload.tool !== "gcal_create_event") ? payload : null, clear: clearWrite },
      resume: async (ctx, requestId, answer) => ({ ...(await this.resume(ctx, requestId, answer)), items: [] }),
      owner: {
        // The request row holds the headline only. The owner reads the whole change from the payload.
        summary: (request, op) => {
          const items = [{ resource: CALENDAR_REQUEST_ITEM, description: requestItem().description, reason: "Allow this one calendar change.",
            state: request.items[0]?.state ?? "expired" as const, count: null }];
          // The stored question of a finished request says that the details are gone. The audit log has its IDs and its hash.
          if (isDone(op)) return { ...ownerBase(request), operation: { op: op.op, args: null }, items };
          const card = editCard(op);
          return { ...ownerBase(request), question: cardText(card), operation: { op: op.op, args: op.publicArgs }, items, [EDIT_CARD]: card };
        },
        review: (request, op, answer, resource) => wholeRequestReview({ request, answer, resource, item: CALENDAR_REQUEST_ITEM, what: "Google Calendar change",
          question: `${op.op} Google Calendar`, source: "gcal", args: publicArgsOf(op),
          // A deny rule that is newer than the request defeats the approval.
          answers: (selected) => Object.fromEntries(selected.map((item) => [item.resource, answer === "allow_once" && !isDone(op) && this.decide(op, request.agent).kind === "deny" ? "deny" : answer])) }),
      },
    });
  }

  /* ---------- The three tools ---------- */

  updateEvent(ctx: CallContext, input: UpdateEventInput): Promise<CalendarEditResponse> {
    return this.edit(ctx, "gcal_update_event", input, (zone, before) => this.updateOf(input, zone, before));
  }
  deleteEvent(ctx: CallContext, input: DeleteEventInput): Promise<CalendarEditResponse> {
    return this.edit(ctx, "gcal_delete_event", input, () => ({ kind: "delete", notify: this.flag(input.notify_guests) }));
  }
  respondEvent(ctx: CallContext, input: RespondEventInput): Promise<CalendarEditResponse> {
    return this.edit(ctx, "gcal_respond_event", input, () => {
      if (!["accepted", "declined", "tentative"].includes(input.response)) throw bad("Give response as accepted, declined or tentative.");
      return { kind: "respond", answer: input.response };
    });
  }

  private edit(ctx: CallContext, tool: EditTool, input: Common, changeOf: (zone: string, before: EventView | null) => EventChange): Promise<CalendarEditResponse> {
    return this.run(ctx, { tool, purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      if (!textWithin(input.purpose, 2000) || !(input.task_id === undefined || input.task_id === null || typeof input.task_id === "string" && input.task_id.length <= 200) ||
        !(input.account === undefined || typeof input.account === "string" && ACCOUNT_ID.test(input.account))) throw bad();
      const uri = typeof input.event === "string" ? parseEventUri(input.event) : null;
      if (!uri) throw bad("Give an event uri from an earlier result, such as gcal:event:<calendar>:<event>.");
      // Every mistake in the input stops the call before a request to Google.
      changeOf("UTC", null);
      const picked = await this.deps.calendar.editTarget(uri.calendar, input.account).catch((error: unknown) => {
        throw error instanceof Refusal && error.note === "unknown_calendar" ? new Refusal("not_available", error.note, EVENT_UNAVAILABLE) : error;
      });
      const { id: accountId, address, created_at } = picked.account;
      const calendar = { id: picked.calendar.id, name: picked.calendar.summaryOverride ?? picked.calendar.summary ?? picked.calendar.id,
        zone: picked.calendar.timeZone && validTimeZone(picked.calendar.timeZone) ? picked.calendar.timeZone : "UTC" };
      if (!CALENDAR_ID.test(calendar.id)) throw new Refusal("not_available", "unknown_calendar", EVENT_UNAVAILABLE);
      const target: Target = { tool, account: { id: accountId, address, created_at }, calendar, eventId: uri.id,
        change: changeOf(calendar.zone, null), primary: picked.calendar.primary === true };
      frame.entry.args = { calendar: calendar.id, account: accountId, event: eventUri(calendar.id, uri.id) };
      // A deny on the event, the calendar or the account ends the call before Warden reads the event.
      const known = this.deps.policy.decide({ agent: ctx.agent.id, tool, account: accountId, calendar: calendar.id, event: uri.id, people: [], mustAsk: true, purposeFit: 1 });
      if (known.kind === "deny") throw new Stopped("denied", known, EVENT_UNAVAILABLE);
      if (!["owner", "writer"].includes(picked.calendar.accessRole ?? "")) throw new Refusal("not_available", "read_only_calendar", EVENT_UNAVAILABLE);
      const raw = await this.deps.apiFor(picked.account).event(calendar.id, uri.id).catch((error: unknown) => { throw this.refusalOf(error, picked.account); });
      const { view } = this.gate(ctx.agent.id, target, raw);
      const change = changeOf(calendar.zone, view);
      return this.start(frame, { version: 1, source: "gcal", tool, op: tool === "gcal_delete_event" ? "delete" : "update", account: target.account, calendar, before: view, change, publicArgs: {}, purposeFit: null });
    });
  }

  /* ---------- The gate ---------- */

  private added(change: EventChange): string[] { return change.kind === "update" ? change.add : []; }
  /** The rules on the stored change. It uses the people of the approved event. */
  private decide(op: EditOperation, agent: string): ResourceDecision {
    return this.deps.policy.decide({ agent, tool: op.tool, account: op.account.id, calendar: op.calendar.id, event: op.before.id, people: peopleOf(op),
      mustAsk: hasGuest(op) || !showsChange(editCard(op)), purposeFit: op.purposeFit });
  }
  /** The rules for the audit entry of a finished request. The people of the event are gone, and no write can follow. */
  private decideDone({ tool, args, purposeFit }: FinishedWrite, agent: string): ResourceDecision {
    return this.deps.policy.decide({ agent, tool: tool as EditTool, account: args.account, calendar: args.calendar, event: parseEventUri(args.event)?.id ?? null, people: [], mustAsk: true, purposeFit });
  }
  /** The account is still the one of the request, and it can still write. Local facts only. */
  private bound(account: EditOperation["account"]): EmailAccountRow {
    const row = this.deps.accounts.get(account.id);
    if (!row || row.created_at !== account.created_at || row.address !== account.address) throw new Refusal("not_available", "stale_calendar_request", "The Google account changed. Submit a new request.");
    this.deps.calendar.assertWritable(row);
    return row;
  }
  /**
   * The one gate of the three tools. `raw` is a read of this moment. The order is: the account, the deny rules on everybody in
   * the event, the version 1 limits, and the approved state of the event. It is synchronous: nothing can change between the
   * gate and the request that follows it.
   */
  private gate(agent: string, t: Target, raw: RawEvent | null): { view: EventView } {
    this.bound(t.account);
    const changed = () => new Refusal("not_available", "event_changed", EVENT_CHANGED);
    if (isGone(raw)) throw t.before ? changed() : new Refusal("not_available", "unknown_event", EVENT_UNAVAILABLE);
    const { people, problem, view } = inspect(raw);
    const decision = this.deps.policy.decide({ agent, tool: t.tool, account: t.account.id, calendar: t.calendar.id, event: t.eventId,
      people: [...new Set([...people, ...this.added(t.change)])], mustAsk: true, purposeFit: 1 });
    if (decision.kind === "deny") throw new Stopped("denied", decision);
    const limit = problem ?? this.limitOf(t, view!);
    if (t.before) {
      if (limit !== null || !sameView(view!, t.before)) throw changed();
    } else if (limit !== null) throw new Refusal("not_available", "event_not_supported", `Warden cannot change this event: ${limit}. Tell the owner to change it in Google Calendar.`);
    return { view: view! };
  }
  /** The limits that depend on the tool. */
  private limitOf(t: Target, view: EventView): string | null {
    if (t.tool !== "gcal_respond_event") return view.organizer.self ? null : "another person organizes it";
    if (view.organizer.self) return "the owner organizes it, so it has no invitation to answer";
    // The primary calendar was a check of the first call. The stored request keeps the same calendar.
    if (t.primary === false) return "an answer to an invitation works only in the owner's primary calendar";
    return ownEntry(view) ? null : "the owner is not in its guest list";
  }

  /* ---------- Request and approval ---------- */

  private async start(frame: Frame, op: EditOperation): Promise<CalendarEditResponse> {
    op.publicArgs = argsOf(op);
    frame.op = op; frame.entry.args = op.publicArgs;
    // Before the card: after the first call, the event has the new text already, and the card would show no change.
    const ran = frame.call.once(changeOf(op));
    if (ran) return this.receipt(frame, ran);
    let headline: string;
    try { headline = editCard(op).headline; } catch (error) {
      if (error instanceof UnshowableChange) throw bad("The new text looks the same as the text now, so the owner cannot see the change. Warden did not ask the owner.");
      throw error;
    }
    op.purposeFit = await frame.call.purpose(NEED[op.tool]);
    // A deny rule can come during the purpose check.
    const decision = this.decide(op, frame.ctx.agent.id);
    if (decision.kind === "deny") throw new Stopped("denied", decision);
    if (decision.kind === "allow") return frame.call.byRule(() => this.execute(frame, false), (first) => this.receipt(frame, first));
    // The event can change during the purpose check too. The owner gets no request for an event that is not the shown one.
    await this.reread(frame);
    const { request, earlier } = frame.call.askChange({ question: headline, items: [requestItem()], payload: op });
    if (earlier) return this.receipt(frame, earlier);
    frame.op = frame.call.payloadOf<EditOperation>(request) ?? op;
    frame.entry.args = frame.op.publicArgs;
    await this.prompt(frame, request);
    return this.complete(frame);
  }
  private request(frame: Frame): PendingRequest | undefined {
    frame.call.assertAuthorized();
    if (!frame.call.requestId) return undefined;
    const request = frame.call.request();
    const stored = frame.call.payloadOf<StoredEdit>(request);
    if (!request || request.agent !== frame.ctx.agent.id || !stored || JSON.stringify(stored) !== JSON.stringify(frame.op ?? frame.done) &&
      // The request finished during this call. What stays of it still names this change.
      !(frame.op && isFinishedFormOf(stored, frame.op))) throw new Error("The approval authority changed.");
    return request;
  }
  private async prompt(frame: Frame, request: PendingRequest): Promise<void> {
    // Chat approval lets an agent answer for itself, so a change never uses it.
    const path = changePath(frame.ctx);
    frame.entry.approval_path = path === "chat" ? "owner" : path; frame.entry.weak = false;
    if (request.items[0]?.state !== "pending") return;
    const result = await frame.call.prompt({ question: cardText(editCard(frame.op!)), purpose: request.purpose, items: [requestItem()], calendar: { create: false, edit: true } });
    const answer = result.kind === "answered" ? result.answers[CALENDAR_REQUEST_ITEM] : undefined;
    if (answer !== undefined) this.answer(frame, answer === "allow_once" ? "allow_once" : "deny");
  }
  private answer(frame: Frame, answer: ItemAnswer): void {
    frame.answer = answer;
    frame.answerChanged = frame.call.answer({ [CALENDAR_REQUEST_ITEM]: answer }).length > 0;
  }
  private complete(frame: Frame): Promise<CalendarEditResponse> {
    return frame.call.exclusive(async () => {
      const state = this.request(frame)?.items[0]?.state ?? "expired";
      if (approved(state) && frame.op) return await this.execute(frame, true);
      // A retry reads the first result. It does not claim again, and it does not call Google.
      const earlier = state === "delivered" ? frame.call.started(CALENDAR_REQUEST_ITEM) : undefined;
      if (earlier) return this.receipt(frame, earlier);
      return this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state);
    });
  }
  /**
   * Before check_request asks again: the rules, and for a form also a fresh read of the event, so the owner does not approve an
   * event that changed. When the owner answered during the read, `complete` decides.
   */
  private async recheck(frame: Frame): Promise<void> {
    const op = frame.op!;
    const waits = () => this.request(frame)?.items[0]?.state === "pending";
    if (!waits()) return;
    frame.rechecks = true;
    try {
      const decision = this.decide(op, frame.ctx.agent.id);
      if (decision.kind === "deny") throw new Stopped("denied", decision);
      if (changePath(frame.ctx) === "elicitation") await this.reread(frame);
    } catch (error) { if (waits()) throw error; }
    frame.rechecks = false;
  }
  /** A fresh read of the event and the whole gate. It throws when the event is not the one of the request any more. */
  private async reread(frame: Frame): Promise<void> {
    const op = frame.op!;
    const account = this.bound(op.account);
    const raw = await this.deps.apiFor(account).event(op.calendar.id, op.before.id).catch((error: unknown) => { throw this.refusalOf(error, account); });
    this.gate(frame.ctx.agent.id, this.targetOf(op), raw);
  }
  private targetOf(op: EditOperation): Target {
    return { tool: op.tool, account: op.account, calendar: op.calendar, eventId: op.before.id, change: op.change, before: op.before };
  }

  resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<CalendarEditResponse> {
    return this.run(ctx, { tool: answer === undefined ? "check_request" : "approve_request", purpose: null, taskId: null }, async (frame) => {
      if (!textWithin(requestId, 100) || answer !== undefined && !["allow_once", "deny"].includes(answer)) throw bad();
      const request = frame.call.stored(requestId);
      const stored = frame.call.payloadOf<StoredEdit>(request);
      if (!request || !stored || request.agent !== ctx.agent.id) throw new Refusal("not_available", "unknown_request", null);
      if (isDone(stored)) frame.done = stored; else frame.op = stored;
      frame.call.adopt(request);
      Object.assign(frame.entry, { purpose: request.purpose, task_id: request.task_id, args: publicArgsOf(stored) });
      // The answer of approve_request is the agent's word. It never approves a change, in each approval mode.
      if (answer === "allow_once") throw new Refusal("not_available", "chat_approval_not_for_writes", CHAT_WRITE);
      if (answer !== undefined) {
        if (!ctx.agent.chat_approval || request.approval_mode === "owner") throw new Refusal("not_available", "unknown_request", null);
        frame.entry.approval_path = "chat"; frame.entry.weak = true;
        this.answer(frame, answer);
      } else {
        await this.recheck(frame);
        await this.prompt(frame, frame.call.request() ?? request);
      }
      return this.complete(frame);
    });
  }

  /* ---------- The write ---------- */

  private receipt(frame: Frame, execution: WriteExecution): CalendarEditResponse {
    const receipt = frame.call.receipt(execution);
    if (receipt.unknown) return this.finish(frame, WRITE_UNKNOWN_NOTE, writeUnknownMessage(PROVIDER));
    return this.finish(frame, "already_delivered", receipt.done ? WRITE_DONE_MESSAGE : null);
  }
  /**
   * Step 1: ONE transaction reads the approval, the rules and the account again, claims the execution and appends the
   * write-intent entry. When any part fails, nothing is claimed and Google is not called.
   */
  private begin(frame: Frame, viaApproval: boolean): { decision: ResourceDecision; account: EmailAccountRow } | { response: CalendarEditResponse } {
    const op = frame.op!;
    return frame.call.intent((ledger) => {
      const request = this.request(frame);
      const earlier = ledger.started(CALENDAR_REQUEST_ITEM);
      if (earlier) return { response: this.receipt(frame, earlier) };
      const decision = this.decide(op, frame.ctx.agent.id);
      if (decision.kind === "deny") {
        ledger.deny([CALENDAR_REQUEST_ITEM]);
        return { response: this.finish(frame, "denied", null, false, decision) };
      }
      if (!viaApproval && decision.kind !== "allow") return { response: this.finish(frame, "rules_changed") };
      let account: EmailAccountRow;
      try { account = this.bound(op.account); } catch (error) {
        if (error instanceof Refusal) return { response: this.finish(frame, error.note, error.agentMessage) };
        throw error;
      }
      if (viaApproval && !(request && ledger.claim([CALENDAR_REQUEST_ITEM]).length)) {
        const state = ledger.request()?.items[0]?.state ?? "expired";
        return { response: this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state) };
      }
      const resource = eventUri(op.calendar.id, op.before.id);
      const items: AuditItem[] = [{ resource, rule: decision.reason, rule_source: decision.ruleSource, decision: decision.kind, account: op.account.id, outcome: "intent" }];
      if (viaApproval) items.push({ resource: CALENDAR_REQUEST_ITEM, rule: "query approval", decision: "ask", outcome: "claimed" });
      ledger.begin({ item: request ? CALENDAR_REQUEST_ITEM : null, claimed: viaApproval ? [CALENDAR_REQUEST_ITEM] : [], items, resource, tool: op.tool });
      return { decision, account };
    });
  }

  private async execute(frame: Frame, viaApproval: boolean): Promise<CalendarEditResponse> {
    const op = frame.op!;
    const begun = this.begin(frame, viaApproval);
    if ("response" in begun) return begun.response;
    const { decision, account } = begun;
    /** Before each try: the gate on the event of this moment, and the rule that allowed a change with no approval. */
    const check = (raw: RawEvent | null) => {
      frame.call.assertAuthorized();
      const { view } = this.gate(frame.ctx.agent.id, this.targetOf(op), raw);
      const now = this.decide(op, frame.ctx.agent.id);
      if (now.kind === "deny") throw new Stopped("denied", now);
      if (!viaApproval && now.kind !== "allow") throw new Stopped("rules_changed", now);
      const body = patchOf(view, op.change);
      return { etag: view.etag, ...(body ? { body } : {}) };
    };
    const api = this.deps.apiFor(account);
    const sent = await frame.call.send((sending) => op.change.kind === "delete"
      ? api.remove(op.calendar.id, op.before.id, op.change.notify ? "all" : "none", check, sending)
      // Google tells the organizer about an answer only with sendUpdates=all, which asks it to notify all guests. The approval says so.
      : api.patch(op.calendar.id, op.before.id, op.change.kind === "respond" || op.change.notify ? "all" : "none", check, sending), refusedByGoogle, statusOf);
    const record = (work: () => CalendarEditResponse) => frame.call.result(work, () => ({ ...EMPTY(), message: WRITE_UNRECORDED_MESSAGE }));
    if ("error" in sent) {
      // Only proof that Google made no change gives the approval back.
      if (frame.call.write!.outcome !== "failed_before_send") return record(() => this.finish(frame, WRITE_UNKNOWN_NOTE, writeUnknownMessage(PROVIDER), false, decision));
      let refusal: Refusal;
      try { refusal = this.writeRefusal(sent.error, account); } catch { refusal = new Refusal("not_available", "operation_failed", null); }
      return record(() => this.finish(frame, refusal.note, refusal.agentMessage, false, refusal instanceof Stopped ? refusal.decision : decision));
    }
    if (!frame.call.authorized) {
      // The change is made, and the audit says so. The caller is gone or lost its authority, so it gets nothing.
      record(() => this.finish(frame, "returned", null, true, decision, "caller_gone"));
      throw new Error("The call is no longer authorized");
    }
    return record(() => this.finish(frame, "returned", null, true, decision));
  }
  private refusalOf(error: unknown, account: EmailAccountRow): Refusal {
    if (error instanceof CalendarHttpError && error.status === 403 && !error.limited) return new Refusal("not_available", "unknown_event", EVENT_UNAVAILABLE);
    return this.deps.calendar.refusalOf(error, account);
  }
  private writeRefusal(error: unknown, account: EmailAccountRow): Refusal {
    if (error instanceof NotSentError) return this.writeRefusal(error.cause, account);
    if (error instanceof CalendarHttpError && [404, 410, 412].includes(error.status!)) return new Refusal("not_available", "event_changed", EVENT_CHANGED);
    if (error instanceof CalendarHttpError && ([400, 409, 413].includes(error.status!) || error.status === 403 && !error.limited)) return new Refusal("not_available", "change_refused", REFUSED);
    return this.deps.calendar.refusalOf(error, account);
  }

  /* ---------- Delivery and audit ---------- */

  private run(ctx: CallContext, opening: CallOpening, work: (frame: Frame) => Promise<CalendarEditResponse>): Promise<CalendarEditResponse> {
    let frame: Frame | undefined;
    const of = (call: Call): Frame => frame ??= { call, ctx: call.ctx, entry: call.entry };
    return this.deps.lifecycle.run(ctx, this.connector, opening, { work: (call) => work(of(call)), failure: (call, error) => this.failed(of(call), error), unavailable: EMPTY });
  }
  /** One transaction: the result of the write, or the end without one, with its audit entry. */
  private finish(frame: Frame, outcome: string, message: string | null = null, changed = false, decision?: ResourceDecision, note?: string): CalendarEditResponse {
    const { op, done } = frame;
    const account = op?.account.id ?? done?.args.account;
    const step = frame.call.write?.outcome ? frame.call.write : undefined;
    return frame.call.commit(() => decision ?? (op ? this.decide(op, frame.ctx.agent.id) : done ? this.decideDone(done, frame.ctx.agent.id) : undefined), (ledger, current): CalendarEditResponse => {
      // The give-back of a write that Google did not make came first. These refusals end the request.
      if ((step?.outcome === "failed_before_send" || frame.rechecks) && FINAL.includes(outcome)) ledger.deny([CALENDAR_REQUEST_ITEM]);
      const request = ledger.request();
      const event = op ? eventUri(op.calendar.id, op.before.id) : typeof frame.entry.args?.event === "string" ? frame.entry.args.event : null;
      if (event && current) {
        frame.entry.items.push({ resource: event, rule: current.reason, rule_source: current.ruleSource, decision: current.kind,
          ...(account ? { account } : {}), outcome: changed ? "changed" : outcome === "already_delivered" || outcome === "denied" ? outcome : "not_returned", delivered_count: changed ? 1 : 0 });
      }
      if (request && account) {
        const state = request.items[0]!.state;
        const claimed = !!step?.claimed.length;
        const item: AuditItem = { resource: CALENDAR_REQUEST_ITEM, rule: "query approval", decision: "ask", delivered_count: changed ? 1 : 0,
          outcome: claimed && changed ? "changed" : claimed && step!.outcome === "outcome_unknown" ? "outcome_unknown" : state === "delivered" ? "already_delivered" : state };
        if (frame.answer) { if (frame.answerChanged) item.approval = frame.answer; else item.ignored_answer = frame.answer; }
        frame.entry.items.push(item);
      }
      const pending = request && account ? this.pendingInfo(request) : null;
      const status: Status = changed || request?.items[0]?.state === "pending" ? "ok" : "not_available";
      if (!changed && outcome !== "pending") frame.entry.note = outcome;
      if (op && changed) frame.entry.args = { ...op.publicArgs, changed: true };
      if (note) frame.entry.note = note;
      frame.entry.status = status;
      // A denial names no account and no event, like a refusal for an unknown calendar.
      const known = account !== undefined && outcome !== "denied";
      return { status, source: "gcal", account: known ? account : null, event_uri: known ? event : null, changed, pending,
        message: message ?? (outcome === "already_delivered" ? "This request was already used. Submit a new request." : null) };
    });
  }
  /** The agent did not get approval to read the event, so this text holds nothing from it. */
  private pendingInfo(request: PendingRequest): PendingInfo | null {
    const state = request.items[0]?.state;
    if (state !== "pending" && !(state && approved(state))) return null;
    const ready = approved(state);
    return { request_id: request.id, expires_at: request.expires_at, items: [requestItem().description],
      message: [ready ? "This calendar request has approval, but Warden did not finish it." : "Warden needs the owner's approval for this calendar request.", `Request: ${request.id}`,
        ready ? "Call check_request to retry this approved request." : this.deps.lifecycle.ownerText("ownerRun", request)].join("\n"), ...this.deps.lifecycle.pendingFields(request) };
  }
  private failed(frame: Frame, error: unknown): CalendarEditResponse {
    if (error instanceof Refusal && frame.call.authorized) {
      try {
        const response = this.finish(frame, error.note, error.agentMessage, false, error instanceof Stopped ? error.decision : undefined);
        if (NOT_CONNECTED.has(error.note)) missingAccess.add(response);
        return error.status === "clarify" ? { ...response, status: "clarify" } : response;
      } catch { /* fall through to the failure entry */ }
    }
    if (frame.call.audited) return EMPTY();
    frame.entry.status = "not_available"; frame.entry.note = "operation_failed"; frame.entry.items = [];
    return frame.call.fail(EMPTY());
  }

  /* ---------- Input ---------- */

  /** Warden asks Google to notify the guests, unless the agent says false. */
  private flag(value: unknown): boolean {
    if (value !== undefined && typeof value !== "boolean") throw bad("Give notify_guests as true or false.");
    return value ?? true;
  }
  private text(value: unknown, max: number, what: string): string {
    if (typeof value !== "string" || value.length > max) throw bad(`Give ${what} as text of at most ${max} characters.`);
    // The check comes before the trim, so Warden never removes a prohibited character without a word.
    const prohibited = prohibitedSign(value);
    if (prohibited) throw bad(`Remove the character ${prohibited} from ${what}.${prohibited === "U+000D" ? " Use U+000A for a line break." : ""}`);
    const clean = value.trim();
    // Only a description can have more than one line.
    const line = what === "description" ? null : /[\n\t]/.exec(clean);
    if (line) throw bad(`Remove the character U+${codePoint(line[0])} from ${what}.`);
    return clean;
  }
  private people(value: unknown, what: string): string[] {
    if (value === undefined) return [];
    const list = Array.isArray(value) ? value.map((a) => typeof a === "string" ? normalizeAddress(a) : null) : [null];
    if (list.length > MAX_GUESTS || list.includes(null) || new Set(list).size !== list.length) throw bad(`Give ${what} as different email addresses, at most ${MAX_GUESTS}.`);
    return list as string[];
  }
  /** `before`: a new time keeps the zone of the event when the agent gives none. */
  private updateOf(input: UpdateEventInput, calendarZone: string, before: EventView | null): Extract<EventChange, { kind: "update" }> {
    const title = input.title === undefined ? undefined : this.text(input.title, 300, "title");
    if (title === "") throw bad("Give a title that is not empty.");
    const add = this.people(input.add_attendees, "add_attendees");
    const remove = this.people(input.remove_attendees, "remove_attendees");
    if (add.some((a) => remove.includes(a))) throw bad("Do not add and remove the same guest.");
    const old = before && "dateTime" in before.start ? before.start.timeZone : undefined;
    const time = this.timeOf(input, old && validTimeZone(old) ? old : calendarZone);
    const change = { kind: "update" as const, ...(title === undefined ? {} : { title }),
      ...(input.description === undefined ? {} : { description: this.text(input.description, this.deps.config.calendar.max_description_chars, "description") }),
      ...(input.location === undefined ? {} : { location: this.text(input.location, 500, "location") }), ...(time ? { time } : {}), add, remove, notify: this.flag(input.notify_guests) };
    if (title === undefined && !time && input.description === undefined && input.location === undefined && !add.length && !remove.length) throw bad("Give at least one field to change.");
    return change;
  }
  private timeOf(input: UpdateEventInput, zone: string): { start: Moment; end: Moment } | null {
    const { start, end, time_zone } = input;
    if (time_zone !== undefined && !(textWithin(time_zone, 64) && validTimeZone(time_zone))) throw bad("Give time_zone as an IANA time zone, such as Europe/Lisbon.");
    if (start === undefined && end === undefined) {
      if (time_zone !== undefined) throw bad("Give start and end together with time_zone.");
      return null;
    }
    if (typeof start !== "string" || typeof end !== "string") throw bad("Give start and end together.");
    if (validDate(start) && validDate(end)) {
      // The agent gives the last day. Google wants the day after it.
      if (end < start || Date.parse(end) - Date.parse(start) > 366 * DAY) throw bad("For an all-day event, end is the last day. It cannot come before start.");
      const after = new Date(Date.parse(`${end}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
      if (!validDate(after)) throw bad("Give an end before 9999-12-31.");
      return { start: { date: start }, end: { date: after } };
    }
    const [from, to] = [start, end].map((t) => validDateTime(t) ? Date.parse(t) : NaN) as [number, number];
    if (Number.isNaN(from) || Number.isNaN(to)) throw bad("Give start and end as ISO 8601 with a time zone, such as 2026-10-16T09:00:00Z, or both as dates.");
    if (to <= from || to - from > 366 * DAY) throw bad("The end must come after the start.");
    const timeZone = time_zone ?? zone;
    return { start: { dateTime: start, timeZone }, end: { dateTime: end, timeZone } };
  }
}
