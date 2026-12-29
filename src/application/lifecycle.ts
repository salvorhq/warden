import { createHash } from "node:crypto";
import { selfHostedWording, type Wording } from "../approvals/wording.js";
import { noApprovalNotifier, type ApprovalNotifier } from "../ports/approval-notify.js";
import type { AgentRow, AgentStore } from "../agents.js";
import { canonicalJson, type AuditArgs, type AuditEntry, type AuditItem, type AuditLog } from "../audit.js";
import { commandIdFor, isUnsettled, newCommandId, type WriteExecution, type WriteExecutionStore, type WriteOutcome, type WriteResolution } from "../executions.js";
import { FinalizationQueues } from "../finalization.js";
import type { PendingRequest, PendingStore, UsedItem } from "../pending.js";
import { changes, ResolverUnavailableError, type ApprovalItem, type ApprovalPrompt, type ApprovalResult, type Approver, type ItemAnswer,
  type Resolver, type ResourceMeta, type ResourceScore, type ToolName, type WardenResponse } from "../types.js";
import type { AnyConnector, Connector, OwnerReview, OwnerSummary } from "./connector.js";
import { ownerBase, pendingItems } from "./owner.js";
import { approvalPath, assertAuthorized, textWithin, type CallContext } from "./context.js";
import { DecisionWatch, RequestWaiters, untilAborted } from "./waiters.js";
import { writeKeyOf, type StoredChange, type WriteChange, type WriteKey, type WriteKeyStore } from "../write-keys.js";

/**
 * The shared request lifecycle (refactor plan 3.6 and 3.7). It owns everything that a connector must not skip:
 *   - the pending request and its opaque payload, the owner prompt and the answers;
 *   - the purpose check, for the connectors that have one;
 *   - the delivery transaction: the decision by the current rules, the single-use claim and the audit entry commit together;
 *   - the write protocol: command ids, the intent transaction, the result transaction, the give-back and outcome_unknown;
 *   - the route from a stored request back to its connector, and the owner's answer.
 * A connector holds none of these stores. Its tool handler gets one Call and can reach the ledger only through it.
 * No SQLite transaction spans an await: every transaction here takes a synchronous function.
 */
export interface LifecycleDeps {
  pending: PendingStore;
  executions: WriteExecutionStore;
  writeKeys: WriteKeyStore;
  audit: AuditLog;
  resolver: Resolver;
  agents: Pick<AgentStore, "get">;
  approvalTtlHours: number;
  now?: () => Date;
  /** The caller must use the same database connection as all stores and the audit log. */
  transaction: <T>(work: () => T) => T;
  /** The sentences that depend on where Warden runs. Default: the self-hosted text. */
  wording?: Wording;
  /** Where the owner answers a request on the web. Default: no link. */
  notifier?: ApprovalNotifier;
  /**
   * The hosted profile (review round 2, findings 8 and 18): ownerShow reads the request with no write (PendingStore.peek),
   * and an entry or a summary of a request that no connector can read, or of a withdrawal, holds a fixed text instead
   * of the stored question. Default false: as before.
   */
  hosted?: boolean;
  /**
   * How long a tool call stays open for the owner's answer, counted from the creation of the request (sync_wait_seconds).
   * Default 0: the call does not wait after the form. The hosted profile never waits here: its host holds the stream.
   */
  syncWaitMs?: number;
  /** Self-hosted: the connection counter (src/runtime/disconnect.ts). Each call takes it at its start and stores it with its request. */
  connectionMark?: () => string;
}

/** How often a waiting call looks for an answer from another process: the web service or the local command. */
const ANSWER_POLL_MS = 250;

/** A fixed event name and nothing else: no request text, no answer and no ID of the client. */
export function logLateElicitation(): void {
  try { console.error('[warden] approval: {"event":"late_elicitation_response"}'); } catch { /* Diagnostics must not change the result. */ }
}

/** Hosted: the question of a request that no connector can read, on the owner page and in its audit entry. */
export const HOSTED_UNREADABLE_QUESTION = "A request that this Warden cannot read. Deny it, or let it expire.";
/** Hosted: the question of the audit entry of a withdrawal. */
export const HOSTED_WITHDRAWN_QUESTION = "The owner withdrew an approval.";

/** Who gave an owner answer, when it did not come from the local command. Absent on every entry of the local command and on old rows. */
export interface ApprovedBy {
  /** The surface that took the answer. */
  surface: "web";
  /** The owner session's user. Local: "owner". */
  user: string;
}

/** How one tool call starts: the fields of its audit entry that are known before any work. */
export interface CallOpening {
  tool: ToolName;
  /** The question of the call, when it has one. */
  question?: string | null;
  purpose: string | null;
  taskId: string | null;
  args?: AuditArgs;
  /** approve_request: the answer comes from the agent's chat. The entry is marked weak from the start. */
  chat?: boolean;
}

/** The three parts of a tool handler. `work` is the request. `failure` renders an error. `unavailable` is the empty answer. */
export interface CallStages<R> {
  work(call: Call): Promise<R>;
  /** Turns an error into the connector's answer. It closes the call (Call.commit or Call.close). It can throw to pass the error on. */
  failure(call: Call, error: unknown): R | Promise<R>;
  /** The answer with no data. The lifecycle returns it when a handler ends without a committed audit entry. */
  unavailable(): R;
}

/** One provider write, from the intent transaction to the result transaction. */
export interface WriteStep {
  commandId: string;
  requestId: string | null;
  /** The approval items that the intent transaction claimed. Empty on the rule path, which has no approval. */
  claimed: string[];
  /** The open request for the same change that a write under a rule used up. It opens again when the provider made no change. */
  usedUp?: { id: string; items: UsedItem[] };
  /** The claimed items that a rule approved, not the owner. A give-back returns them to "pending", so a removed rule approves nothing. */
  byRule: string[];
  intentSeq: number;
  /** True from the moment before the request that changes the provider. An error before it proves that the provider made no change. */
  sent: boolean;
  outcome?: WriteOutcome;
  /** What the provider changed, when a success names another resource than the intent, such as a file that existed already. */
  resource?: string;
  /** The HTTP status of the provider's answer, when the call failed with one. Only a failed_before_send result entry records it. */
  httpStatus?: number;
}

/** What a retry of a started write learns: the first result. An unknown result is refused until the owner reconciles it. */
export interface WriteReceipt {
  unknown: boolean;
  outcome: WriteOutcome | WriteResolution;
  /** True when the provider made the change. */
  done: boolean;
}

/** The approval ledger inside one transaction. It is live only while that transaction runs. */
export interface Ledger {
  /** The stored request of this call, read now. It applies a due expiry. */
  request(): PendingRequest | undefined;
  /**
   * A current deny rule defeats pending and approved items. Returns the items that changed. After a write under a rule that the
   * provider refused, it ends the request that the write used up (WriteStep.usedUp), because this call has none of its own.
   */
  deny(items: string[]): string[];
  /** Ends the request of deny() with all its open items, such as after a refusal that no retry can change. */
  end(): string[];
  /** First answer wins: only items that still wait change. Returns the items that changed. */
  answer(answers: Record<string, ItemAnswer>): string[];
  /** The single-use claim: a guarded update. A second caller changes no row. Returns the items that this call claimed. */
  claim(items: string[]): string[];
}

/** The ledger of the intent transaction of a write (plan 3.6, step 2). */
export interface IntentLedger extends Ledger {
  /**
   * The command of this request and item, when it started before and cannot start again. Undefined: the write can start.
   * It also finds the command of the same change from another call (Call.once). When that command made the change, the request of
   * this call is used up.
   */
  started(item: string): WriteExecution | undefined;
  /**
   * Appends the write-intent entry and stores the command, in this transaction. `item`: the claimed approval item that names
   * the command, or null for a write that a rule allows (each call is then a new command). `items`: the audit items of the intent entry.
   * A write that a rule allows also uses up an open request for the same change (Call.once), so no later approval repeats it.
   * `byRule`: the claimed items that a rule approved in this transaction, without an answer of the owner.
   * A command starts one time. It starts again only after failed_before_send. Every other state throws, and the transaction rolls back.
   */
  begin(input: { item: string | null; claimed: string[]; byRule?: string[]; items: AuditItem[]; resource: string; tool: string }): WriteStep;
}

/** The stores of each lifecycle. They are private to this module, so a connector cannot reach them through its Call or its Lifecycle. */
const DEPS = new WeakMap<Lifecycle, LifecycleDeps>(); // module-state-ok: keyed by the Lifecycle instance of one context; no other context holds that key.
const depsOf = (life: Lifecycle): LifecycleDeps => DEPS.get(life)!;

/**
 * The audit log is permanent, and the agent writes the purpose and the task ID itself, so they can repeat the content. An entry of
 * a connector that clears them (ClearRule.agentText, or PayloadCodec.finished) has neither. The pending request keeps both for the
 * owner until it is finished.
 */
const auditEntry = (connector: AnyConnector | undefined, entry: AuditEntry): AuditEntry =>
  connector?.payload.clear?.agentText === "clear" || connector?.payload.finished ? { ...entry, purpose: null, task_id: null } : entry;

const WARDEN_UNAVAILABLE = (): WardenResponse => ({ status: "not_available", items: [], pending: null, message: null });

/**
 * One tool call inside the lifecycle. The connector's handler drives its own steps through this object:
 * it fills the audit entry, and the lifecycle appends it. Data leaves only as the return value of commit().
 */
export class Call {
  /** The pending request of this call, when it has one. */
  requestId?: string;
  /** Set by the intent transaction of a write. */
  write?: WriteStep;
  private turn?: Promise<() => void>;
  /** True while exclusive() runs its work. A nested exclusive() then keeps the place, and the outer one releases it. */
  private holding = false;
  /** The path of the answer that this call holds. `won` is set when that answer changed an item. */
  private answered?: "elicitation" | "chat";
  private won?: "elicitation" | "chat";
  /** True inside preview(). Its changes roll back, so no waiting call may see them. */
  private previewing = false;
  /** The last audit entry before this call took its request. A later answer of another surface has a higher sequence. */
  private boundSeq?: number;
  /** This call asked the owner about a change, and it did not wait (CallContext.changesWait). */
  private asked = false;
  /** Set by once(). */
  private key?: WriteKey;
  /** The connection counter at the start of this call. */
  private readonly connections?: string;
  /**
   * open: no entry yet. audited: the entry of this call is committed.
   * closed: the entry could not be written, and the call ends with the fixed answer of result() or close() (it holds no data).
   * dropped: the call has no entry and no answer of its own. The lifecycle returns the empty answer of the connector.
   */
  private state: "open" | "audited" | "closed" | "dropped" = "open";

  constructor(private readonly life: Lifecycle, readonly connector: Connector, readonly ctx: CallContext, readonly entry: AuditEntry) {
    // Before the call reads a provider: a request must not name a connection that started during the call.
    try { this.connections = this.deps.connectionMark?.(); } catch { /* A request without the counter saves no rule after a change. */ }
  }

  private get deps(): LifecycleDeps { return depsOf(this.life); }
  /** Without it, Warden cannot tell whose a request is, so a call that needs it fails. (Self-hosted only.) */
  private get uid(): string {
    const { uid } = this.ctx.agent;
    if (uid === undefined) throw new Error("The agent has no stored identity.");
    return uid;
  }
  /** Undefined for the hosted profile: it has no duplicate check, and its database can be from before the write_keys table. */
  private get keys(): WriteKeyStore | undefined { return this.deps.hosted ? undefined : this.deps.writeKeys; }
  get agent(): string { return this.ctx.agent.id; }
  /** True when this call has an audit entry, or when the lifecycle closed it without one. */
  get settled(): boolean { return this.state !== "open"; }
  /** True when the audit entry of this call is committed, or the lifecycle closed the call. A failure handler then adds no second entry. */
  get audited(): boolean { return this.state !== "open"; }
  /** True when the call ended with no entry and no fixed answer. Lifecycle.run then ignores what the handler returns. */
  get dropped(): boolean { return this.state === "dropped"; }

  assertAuthorized(): void { assertAuthorized(this.ctx); }
  /** False when the caller is gone or lost its authority. */
  get authorized(): boolean { return !(this.ctx.signal?.aborted || this.ctx.isAuthorized?.() === false); }
  path(): Approver["path"] { return approvalPath(this.ctx); }

  /* ---------- Purpose ---------- */

  /**
   * The purpose check. Only the need and the purpose leave Warden. The result is a fit from 0 to 1, or null when the resolver gave none.
   * The connector passes the fit to its policy, and a policy can only keep a rule result or make it stricter (applyPurpose).
   * A resolver that is down gives null: the policy then asks more, it never allows more.
   */
  async purpose(need: string): Promise<number | null> {
    if (!this.connector.needsPurpose) throw new Error(`The ${this.connector.id} connector has no purpose check.`);
    let value: number | null = null;
    try {
      const fit = await this.deps.resolver.checkPurpose({ need, purpose: this.entry.purpose! });
      value = typeof fit.fit === "number" && Number.isFinite(fit.fit) && fit.fit >= 0 && fit.fit <= 1 ? fit.fit : null;
      this.entry.jev = { model: fit.model ?? null, need, purpose_fit: value };
    } catch (error) {
      if (!(error instanceof ResolverUnavailableError)) throw error;
      this.entry.jev = { model: null, need, purpose_fit: null, error: "resolver_unavailable" };
    }
    assertAuthorized(this.ctx);
    return value;
  }

  /** The vault's form of the purpose check: a relevance and a purpose fit for each catalog entry. Throws ResolverUnavailableError. */
  async score(input: { question: string; purpose: string }, catalog: ResourceMeta[]): Promise<ResourceScore[]> {
    if (!this.connector.needsPurpose) throw new Error(`The ${this.connector.id} connector has no purpose check.`);
    return this.deps.resolver.score(input, catalog);
  }

  /* ---------- Pending request, prompt and answers ---------- */

  /** The stored request of this call, read now. It applies a due expiry. Undefined when the call has no request. */
  request(): PendingRequest | undefined {
    return this.requestId ? this.deps.pending.get(this.requestId) : undefined;
  }

  /**
   * A stored request by its ID, for check_request and approve_request. It applies a due expiry. The connector must check the agent ID.
   * Undefined also when another agent had the same ID and asked for it, for a read and for a change (Lifecycle.isOf).
   */
  stored(requestId: string): PendingRequest | undefined {
    const request = this.deps.pending.get(requestId);
    return request && request.agent === this.agent && !this.life.isOf(request, this.ctx.agent) ? undefined : request;
  }

  /** The payload of a stored request, when this call's connector wrote it. Null for a request of another connector. */
  payloadOf<Op>(request: PendingRequest | undefined): Op | null {
    return request ? this.life.payloadFor(this.connector, request) as Op | null : null;
  }

  /**
   * Binds this call to a stored request (check_request and approve_request). The connector checks the request first.
   * This guard fails closed when it did not: the request must belong to the agent of this call and to this connector.
   */
  adopt(request: PendingRequest): void {
    if (!this.life.isOf(request, this.ctx.agent) || this.life.payloadFor(this.connector, request) === null) throw new Error("This call cannot use the request.");
    this.bind(request);
  }

  private bind(request: PendingRequest): void {
    this.requestId = request.id;
    this.entry.request_id = request.id;
    this.boundSeq = this.deps.audit.head().seq;
  }

  /** Creates the pending request with the connector's payload. The purpose and the task come from the audit entry of this call. */
  ask(input: { question: string | null; items: ApprovalItem[]; payload: unknown }): PendingRequest {
    if (input.payload !== undefined) this.connector.payload.check?.(input.payload, input.items);
    const request = this.deps.pending.create({
      agent: this.agent, agentUid: this.deps.hosted ? null : this.uid, question: input.question, purpose: this.entry.purpose!, taskId: this.entry.task_id, items: input.items,
      approvalMode: this.ctx.agent.approval_mode,
      payload: input.payload === undefined ? null : { connector: this.connector.id, version: this.connector.payload.version, payload: input.payload,
        ...(this.connector.payload.finished ? { finished: this.connector.payload.finished(input.payload) } : {}) },
      ...(this.connections !== undefined ? { connections: this.connections } : {}),
    }, this.deps.approvalTtlHours);
    this.bind(request);
    return request;
  }

  /**
   * Names the change of this call, so a retry of the agent, of its client or of a relay does not make it again. Call it before the
   * purpose check. The answer is the command that already made the same change: the caller gives its receipt.
   * It does nothing for a call that can wait (CallContext.changesWait), such as each call of the hosted profile.
   */
  once(change: WriteChange): WriteExecution | undefined {
    if (this.ctx.changesWait !== false || !this.keys) return undefined;
    this.key = writeKeyOf(this.uid, change);
    return this.keys.ran(this.key);
  }

  /**
   * As ask(), for a change that once() named. One immediate transaction holds the lookup and the insert, so two calls never make two
   * requests, also from two processes. `earlier`: the change ran already. `request`: a new request, or the open one of the same change:
   * it waits for the owner, or its approval waits for the write. That one keeps its own purpose and payload, so the caller must
   * read the payload from the request (payloadOf). A denied, expired or used request never counts.
   */
  askChange(input: Parameters<Call["ask"]>[0]): { request: PendingRequest; earlier?: undefined } | { request?: undefined; earlier: WriteExecution } {
    const { key, keys } = this;
    if (!key || !keys) return { request: this.ask(input) };
    return this.deps.transaction(() => {
      const earlier = keys.ran(key);
      if (earlier) return { earlier };
      const open = this.openRequest(key);
      if (open) { this.bind(open); return { request: open }; }
      const request = this.ask(input);
      keys.asked(key, request.id);
      return { request };
    });
  }

  /**
   * A write that a rule allows. The copies of one change (once) run one after the other, so a copy that comes during the first
   * write waits for its result. `receipt` answers when the change ran already, before the copy reads the changed target.
   */
  byRule<R>(write: () => Promise<R>, receipt: (earlier: WriteExecution) => R): Promise<R> {
    return this.exclusive(() => {
      const earlier = this.key && this.keys?.ran(this.key);
      return earlier ? receipt(earlier) : write();
    });
  }

  private openRequest(key: WriteKey): PendingRequest | undefined {
    for (const id of this.keys?.requests(key) ?? []) {
      const request = this.deps.pending.peek(id);
      if (request && this.life.isOf(request, this.ctx.agent) && request.items.length && request.items.every((item) => ["pending", "approved_once", "approved_always"].includes(item.state)) &&
        this.payloadOf(request) !== null) return request;
    }
    return undefined;
  }

  /**
   * Waits for the owner. The request is in the owner's queue already, so the web page and the local command can answer it now.
   * A client that shows forms also gets a form. The first answer wins:
   *  - the form answers: the result holds the answers of the form;
   *  - somebody else answers, all items or some: the open form is cancelled, and the result is "pending". The caller then reads
   *    the stored items, delivers what is approved and reports what still waits;
   *  - the call ends first: syncWaitMs also limits the form, so a form never holds one call longer than syncWaitMs. A call that
   *    asks several sources in turn has one syncWaitMs for all of them (CallContext.startedAt).
   *    A syncWaitMs of 0 keeps the form's own time, and no wait follows it.
   *  - the request expires first: a form never stays open past the expiry, for each value of syncWaitMs.
   *  - nobody answers: the call stays open until syncWaitMs after the creation of the request, then the result is "pending".
   * It throws when the caller is gone. Nothing is claimed then, and the request stays in the queue.
   * `ownerOnly`: the client gets no form and no text of the prompt. Only the web page and the local command can answer.
   */
  async prompt(prompt: Omit<ApprovalPrompt, "requestId" | "agent">, { ownerOnly = false }: { ownerOnly?: boolean } = {}): Promise<ApprovalResult> {
    const pending: ApprovalResult = { kind: "pending" };
    const request = this.request();
    if (!request) return pending;
    // An approval that waits for its delivery goes out first. The next check_request asks for the rest.
    if (request.items.some((item) => item.state === "approved_once" || item.state === "approved_always")) return pending;
    // The items that this call asks for. One that does not wait any more has an answer already, so no form opens for it.
    const asked = new Set(prompt.items.map((item) => item.uri));
    const start = request.items.filter((item) => item.state === "pending" || asked.has(item.resource)).map((item) => item.resource);
    if (!request.items.some((item) => item.state === "pending")) return pending;
    // The request is stored, and the owner can answer it now. The agent gets its ID at once and calls check_request later.
    if (this.ctx.changesWait === false && changes(prompt)) { this.asked = true; return pending; }
    const path = ownerOnly ? "owner" : this.path();
    // The agent asks in its chat, so it needs the pending answer now. Chat cannot approve a change, so a change waits as usual.
    if (path === "chat" && !changes(prompt)) return pending;
    const { signal } = this.ctx;
    const { syncWaitMs = 0, hosted } = this.deps;
    const now = () => (this.deps.now ?? (() => new Date()))().getTime();
    const expiry = Date.parse(request.expires_at);
    // The call counts from its start, not from the creation of the request. A check_request long after the creation can then
    // still show a form.
    const callEnd = (this.ctx.startedAt ?? now()) + syncWaitMs;
    const formMs = (syncWaitMs > 0 ? Math.min(callEnd, expiry) : expiry) - now();
    const watch = this.life.watch(request.id, start);
    try {
      if (path === "elicitation" && formMs > 0 && !watch.check()) {
        const shown = this.ctx.approver.request({ requestId: request.id, agent: this.agent, ...prompt }, { signal: watch.signal, timeoutMs: formMs });
        const form = await untilAborted([watch.signal, signal], { work: shown });
        if (!form) void shown.then((late) => { if (late.kind === "answered") logLateElicitation(); }, () => undefined);
        else if (form.value.kind === "answered") {
          // The guarded update of the store decides in any case. This check keeps a late answer away from the items that still wait.
          if (!watch.check()) {
            this.answered = "elicitation";
            return form.value;
          }
          logLateElicitation();
        }
      }
      // The client declined the form of a read, and the agent has chat approval. It now asks in its chat, so the call does not wait.
      if (path === "elicitation" && this.path() === "chat") {
        assertAuthorized(this.ctx);
        return pending;
      }
      // Without a signal, nobody can end the wait early, so the call does not wait.
      if (!hosted && syncWaitMs > 0 && signal && this.ctx.hold !== false) {
        const ms = Math.min(Date.parse(request.created_at) + syncWaitMs, callEnd, expiry) - now();
        if (ms > 0 && !watch.check()) await untilAborted([watch.signal, signal], { ms });
      }
    } finally { watch.close(); }
    assertAuthorized(this.ctx);
    return pending;
  }

  /** Notes that an answer of this call changed an item. approve_request holds the answer of the chat. */
  private record(changed: string[]): string[] {
    if (changed.length) this.won = this.entry.tool === "approve_request" ? "chat" : this.answered ?? this.won;
    return changed;
  }

  /** The audit entry names the path whose answer won, also when this call used another path. */
  private stampPath(): void {
    const { entry } = this;
    if (this.won) { entry.approval_path = this.won; entry.weak = this.won === "chat"; return; }
    const request = this.request();
    if (!request?.items.some((item) => item.state !== "pending")) return;
    const other = this.otherAnswer(request.id);
    if (other) { entry.approval_path = other.approval_path; entry.weak = other.weak; return; }
    if (this.deps.audit.ownerDecided?.(request.id, request.created_at)) { entry.approval_path = "owner"; entry.weak = false; }
  }

  /**
   * The newest entry that records an answer to the request since this call took it: an owner answer, or an answer of another
   * call (its chat or its form). An answer that a deny rule defeated counts too: its denied item has an ignored_answer.
   * It reads only the entries after boundSeq, so a long log costs nothing.
   */
  private otherAnswer(requestId: string): AuditEntry | undefined {
    if (this.boundSeq === undefined) return undefined;
    return this.deps.audit.page({ afterSeq: this.boundSeq, limit: 20, filter: { requestId } })
      .find(({ entry }) => entry.tool === "owner_decision" || entry.items.some((item) => item.approval !== undefined
        || (item.decision === "deny" && item.ignored_answer !== undefined)))?.entry;
  }

  private wakeOthers(): void { if (this.requestId && !this.previewing) this.life.waiters.notify(this.requestId); }

  /**
   * Records answers at once and takes a place in the request's queue. First answer wins. Returns the items that changed.
   * A function gives the answers by the rules of this moment: it runs in the transaction that records them.
   */
  answer(answers: Record<string, ItemAnswer> | (() => Record<string, ItemAnswer>)): string[] {
    const { pending, transaction } = this.deps;
    const changed = this.record(typeof answers === "function" ? transaction(() => pending.answer(this.requestId!, answers())) : pending.answer(this.requestId!, answers));
    this.reserve();
    this.wakeOthers();
    return changed;
  }

  /** A current deny rule defeats pending and approved items. */
  deny(items: string[]): string[] {
    return this.requestId ? this.deps.pending.deny(this.requestId, items) : [];
  }

  /** Takes a place in the request's queue now, in the continuation that received an answer. Without a request, the queue is the one of the change (once). */
  reserve(): void {
    const id = this.requestId ?? (this.key && `${this.agent} ${this.key.key}`);
    if (id && !this.turn) this.turn = this.life.queues.reserve(id);
  }

  /** Runs the rest of the call in queue order for its request or its change: one caller at a time reads the provider and commits. */
  async exclusive<R>(work: () => Promise<R> | R): Promise<R> {
    if (this.holding) return work();
    this.reserve();
    const release = this.turn ? await this.turn : undefined;
    this.holding = true;
    try { return await work(); } finally { this.holding = false; release?.(); }
  }

  /* ---------- Transactions ---------- */

  private ledger(): { ledger: IntentLedger; end: () => void } {
    let live = true;
    const use = () => { if (!live) throw new Error("The ledger is used outside its transaction."); };
    const { pending, executions, audit } = this.deps;
    const { keys } = this;
    const now = () => (this.deps.now ?? (() => new Date()))();
    const deny = (items?: string[]): string[] => {
      const usedUp = this.requestId ? undefined : this.write?.usedUp;
      const id = this.requestId ?? usedUp?.id;
      return id ? pending.deny(id, (usedUp ? undefined : items) ?? pending.peek(id)?.items.map((item) => item.resource) ?? []) : [];
    };
    const ledger: IntentLedger = {
      request: () => { use(); return this.request(); },
      deny: (items) => { use(); return deny(items); },
      end: () => { use(); return deny(); },
      answer: (answers) => { use(); return this.requestId ? this.record(pending.answer(this.requestId, answers)) : []; },
      claim: (items) => { use(); return this.requestId ? pending.claimDelivery(this.requestId, items) : []; },
      started: (item) => {
        use();
        const earlier = this.requestId ? executions.get(commandIdFor(this.requestId, item)) : undefined;
        if (earlier && earlier.state !== "failed_before_send") return earlier;
        const key = this.requestId ? keys?.ofRequest(this.requestId) : this.key;
        // Another command can have made the change at any time since this request was stored, also before the repeat window.
        const same = key && keys?.ran(key, this.requestId ? pending.peek(this.requestId)?.created_at : undefined);
        // Without a known result, the request stays open: the provider can still refuse the other command.
        if (same && this.requestId && !isUnsettled(same)) pending.useUp(this.requestId, same.command_id);
        return same;
      },
      begin: (input) => {
        use();
        const key = this.requestId ? keys?.ofRequest(this.requestId) : this.key;
        const open = !this.requestId && key ? this.openRequest(key) : undefined;
        const usedUp = open && { id: open.id, items: pending.useUp(open.id) };
        if (open) this.entry.request_id = open.id;
        const requestId = this.requestId ?? open?.id ?? null;
        const item = open ? open.items[0]!.resource : input.item;
        this.stampPath();
        const commandId = requestId && item !== null ? commandIdFor(requestId, item) : newCommandId();
        const { seq } = audit.append(auditEntry(this.connector, { ...this.entry, items: input.items, status: "intent", ts: now().toISOString(), write: { command_id: commandId, phase: "intent" } }));
        executions.begin({ commandId, requestId, agent: this.agent, source: this.connector.source ?? this.connector.id, tool: input.tool, resource: input.resource, intentSeq: seq });
        if (key) keys?.started(key, commandId, requestId);
        this.write = { commandId, requestId, claimed: [...input.claimed], byRule: [...(input.byRule ?? [])], ...(usedUp ? { usedUp } : {}), intentSeq: seq, sent: false };
        return this.write;
      },
    };
    return { ledger, end: () => { live = false; } };
  }

  /**
   * The closing transaction of a call. In ONE transaction: `decide` reads the current rules, `record` uses the ledger
   * (deny, answer, claim) and builds the answer, and the lifecycle appends the audit entry of this call.
   * For a write with a result, the same transaction gives the approval back (only for failed_before_send) and stores the result.
   * When any part throws, everything rolls back: no claim without an audit entry, and no data leaves.
   * `record` sets entry.status and entry.items. It returns the answer for the agent.
   */
  commit<D, R>(decide: () => D, record: (ledger: Ledger, decisions: D) => R): R {
    const step = this.write?.outcome ? this.write : undefined;
    const now = this.deps.now ?? (() => new Date());
    const { ledger, end } = this.ledger();
    let response: R;
    try {
      response = this.deps.transaction(() => {
        // The only give-back (plan decision 6): proof that the provider made no change. An unknown result keeps the claim.
        if (step?.outcome === "failed_before_send" && step.claimed.length && step.requestId) this.deps.pending.cancelIfUnsent(step.requestId, step.claimed, step.byRule);
        if (step?.outcome === "failed_before_send" && step.usedUp) this.deps.pending.restore(step.usedUp.id, step.usedUp.items);
        // The owner can remove the agent during the provider call. Its approval then does not come back.
        if (step?.outcome === "failed_before_send" && step.requestId && !this.deps.hosted) this.deps.pending.endStranger(step.requestId);
        const result = record(ledger, decide());
        this.stampPath();
        this.entry.ts = now().toISOString();
        if (step) this.entry.write = { command_id: step.commandId, phase: "result", outcome: step.outcome, intent_seq: step.intentSeq,
          ...(step.outcome === "failed_before_send" && step.httpStatus !== undefined ? { http_status: step.httpStatus } : {}) };
        const { seq } = this.deps.audit.append(auditEntry(this.connector, this.entry));
        // The result entry and the stored result commit together. When the command is no longer in the intent state
        // (the owner reconciled it during the call), everything rolls back, also a give-back.
        if (step && !this.deps.executions.finish(step.commandId, step.outcome!, seq, step.outcome === "succeeded" ? step.resource : undefined)) throw new Error("The write command is not open.");
        // The request can be finished now, also after a read, and also the request that a write under a rule used up. Its content then
        // leaves the store in the same transaction as the result.
        // A failure must not undo the result of a provider call: the next sweep of the store clears the row then.
        const finished = step?.requestId ?? this.requestId;
        if (finished) try { this.deps.pending.clearFinished(finished); } catch { /* PendingStore.sweep and sweepFinished try again. */ }
        return result;
      });
    } finally { end(); }
    // Set only after the transaction returned: a rollback leaves the call without an entry, and the failure handler then writes one.
    this.state = "audited";
    this.wakeOthers();
    return response;
  }

  /**
   * Runs a closing step of this call (commit) and takes everything back: the rows, the audit entry and the state of the call.
   * It returns what the step gave. A combined answer measures a part with it before that part is delivered.
   */
  preview<R>(work: () => R): R {
    const before = { entry: structuredClone(this.entry), state: this.state, won: this.won };
    const undo = new Error("The preview is over.");
    let made: { value: R } | undefined;
    this.previewing = true;
    try { this.deps.transaction(() => { made = { value: work() }; throw undo; }); }
    catch (error) { if (error !== undo) throw error; }
    finally {
      this.previewing = false;
      this.state = before.state;
      this.won = before.won;
      for (const key of Object.keys(this.entry)) delete (this.entry as unknown as Record<string, unknown>)[key];
      Object.assign(this.entry, before.entry);
    }
    return made!.value;
  }

  /**
   * Step 1 of a write (plan 3.6): ONE transaction reads the approval and the rules again, claims the execution, appends the
   * write-intent entry and stores the command (IntentLedger.begin). When any part fails, it rolls back and the provider is not called.
   * The work can end the call instead: it then calls commit() inside this transaction and returns that answer.
   */
  intent<R>(work: (ledger: IntentLedger) => R): R {
    const { ledger, end } = this.ledger();
    const before = { state: this.state, write: this.write, request: this.entry.request_id };
    try {
      const result = this.deps.transaction(() => work(ledger));
      this.wakeOthers();
      // A rule used up the request of another call, which can still show it.
      if (!this.requestId && this.write?.requestId) this.life.waiters.notify(this.write.requestId);
      return result;
    } catch (error) {
      // The rollback removed the entry of a nested commit() and the command of begin(). The call must not keep their marks:
      // it has no entry again, and send() has no intent to run on.
      this.state = before.state;
      this.write = before.write;
      this.entry.request_id = before.request;
      throw error;
    }
    finally { end(); }
  }

  /** A command of this request that already started, or the one of another request that made the same change, for a retry outside a transaction. Read only. */
  started(item: string): WriteExecution | undefined {
    if (!this.requestId) return undefined;
    const other = this.deps.pending.peek(this.requestId)?.satisfied_by;
    return this.deps.executions.get(other ?? commandIdFor(this.requestId, item));
  }

  /** Marks this call's entry as the receipt of a write that already started, and says what the first call learned. */
  receipt(execution: WriteExecution): WriteReceipt {
    const unknown = isUnsettled(execution);
    const outcome = unknown ? "outcome_unknown" : execution.state === "reconciled" ? execution.resolution ?? "applied" : execution.state as WriteOutcome;
    this.entry.request_id ??= execution.request_id;
    this.entry.write = { command_id: execution.command_id, phase: "receipt", outcome, intent_seq: execution.intent_seq };
    return { unknown, outcome, done: outcome === "succeeded" || outcome === "applied" };
  }

  /**
   * Step 2 of a write: the provider call. The work calls `sending()` right before the request that changes the provider.
   * The lifecycle sets the outcome: "succeeded", "failed_before_send" only with proof that the provider made no change
   * (the error came before `sending()`, or `refused` says that the provider refused the request), else "outcome_unknown".
   * `statusOf` gives the HTTP status of a provider answer. The result entry of a give-back records it, so the owner sees why.
   */
  async send<T>(work: (sending: () => void) => Promise<T>, refused: (error: unknown) => boolean, statusOf?: (error: unknown) => number | undefined): Promise<{ value: T } | { error: unknown }> {
    const step = this.write;
    if (!step) throw new Error("A provider write needs a committed intent.");
    try {
      const value = await work(() => { step.sent = true; });
      step.outcome = "succeeded";
      return { value };
    } catch (error) {
      step.outcome = !step.sent || refused(error) ? "failed_before_send" : "outcome_unknown";
      const status = statusOf?.(error);
      if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) step.httpStatus = status;
      return { error };
    }
  }

  /**
   * Step 3 of a write: the result transaction. When it fails, the agent never hears that the write worked. The claim stays,
   * the command stays in the intent state, and a retry is refused as unknown.
   */
  result<R>(record: () => R, unrecorded: () => R): R {
    try { return record(); }
    catch {
      this.state = "closed";
      return unrecorded();
    }
  }

  /**
   * Appends the entry as it stands, when the call has none yet. For the endings that deliver nothing: an invalid input, a failure.
   * When the append fails, the call closes and `failed` gives the answer (fail closed).
   */
  close<R extends { status: string }>(response: R, failed: (response: R) => R): R {
    if (this.state !== "open") return response;
    this.entry.status = response.status;
    this.entry.ts = (this.deps.now ?? (() => new Date()))().toISOString();
    try { this.deps.transaction(() => { this.stampPath(); this.deps.audit.append(auditEntry(this.connector, this.entry)); }); }
    catch { this.state = "closed"; return failed(response); }
    this.state = "audited";
    return response;
  }

  /**
   * Appends the failure entry as the connector left it (status, note and items are set, the time stays the start of the call).
   * When the append also fails, the call is dropped: the lifecycle returns the connector's empty answer, not `response`.
   */
  fail<R>(response: R): R {
    if (this.state !== "open") return response;
    this.leftWaiting();
    try { this.deps.transaction(() => this.deps.audit.append(auditEntry(this.connector, this.entry))); this.state = "audited"; }
    catch { this.state = "dropped"; /* Never return private data without an audit. */ }
    return response;
  }

  /**
   * The caller of a change went away, but its request still waits for the owner. The entry then says "pending", because nothing
   * failed. A caller that lost its authority keeps the failure entry. The answer of the call stays empty in both cases.
   */
  leftWaiting(): boolean {
    if (!this.asked || this.write || !this.ctx.signal?.aborted || this.ctx.isAuthorized?.() === false) return false;
    let request: PendingRequest | undefined;
    try { request = this.request(); } catch { return false; }
    if (!request?.items.length || request.items.some((item) => item.state !== "pending")) return false;
    Object.assign(this.entry, { status: "ok", note: "caller_gone",
      items: request.items.map((item) => ({ resource: item.resource, rule: "query approval", decision: "ask" as const, outcome: "pending", delivered_count: 0 })) });
    return true;
  }

  /** Ends the call with no entry. The lifecycle returns the connector's empty answer, whatever the handler returns. */
  abandon(): void { if (this.state === "open") this.state = "dropped"; }
}

/**
 * A refusal of an owner command that the owner can read: the request is unknown, it has no item that waits, or the answer
 * does not fit the request. The message is the text that the local command printed before. Nothing changed when it is thrown.
 */
export class OwnerDecisionError extends Error {
  constructor(readonly reason: "not_found" | "answered" | "refused" | "changed", message: string) {
    super(message);
  }
}

/** The refusal of a withdrawal that came after the delivery, or that lost the race with it. */
const WITHDRAW_TOO_LATE = "The delivery already happened or started. The approval cannot be withdrawn.";

/**
 * The approved items that a withdrawal changes, or the refusal. The commit uses it on the current rows, and the web page
 * uses it before it asks the owner to confirm.
 */
export function withdrawableItems<T extends { resource: string; state: string }>(all: readonly T[], resource?: string): T[] {
  const items = all.filter((item) => !resource || item.resource === resource);
  if (!items.length) throw new OwnerDecisionError("refused", "The request has no such item.");
  const approved = items.filter((item) => item.state === "approved_once" || item.state === "approved_always");
  if (approved.length) return approved;
  if (items.some((item) => item.state === "delivered" || item.state === "outcome_unknown")) throw new OwnerDecisionError("refused", WITHDRAW_TOO_LATE);
  if (items.some((item) => item.state === "pending")) throw new OwnerDecisionError("refused", "The request is not approved. Deny it instead.");
  throw new OwnerDecisionError("answered", "No approval remains to withdraw. The request is denied or expired already.");
}

/** The version of a withdrawal for a confirmation: a hash of the exact set of approved items that it denies. The order does not count. */
export const withdrawalVersion = (approved: ReadonlyArray<{ resource: string }>): string =>
  createHash("sha256").update(JSON.stringify(approved.map((item) => item.resource).sort())).digest("hex");

/** A connector refuses an answer with a plain Error (such as a `resource` that the request cannot answer alone). */
function ownerRefusal<T>(review: () => T): T {
  try { return review(); } catch (error) {
    if (error instanceof OwnerDecisionError || !(error instanceof Error)) throw error;
    throw new OwnerDecisionError("refused", error.message);
  }
}

export class Lifecycle {
  readonly queues = new FinalizationQueues();
  /** The calls of this context that wait for an answer. */
  readonly waiters = new RequestWaiters();
  private readonly registry = new Map<string, Connector>();
  private readonly now: () => Date;
  /** nameStored() ran. */
  private named = false;

  /** The sentences that depend on where Warden runs. A connector builds its pending message with them. */
  readonly wording: Wording;

  constructor(deps: LifecycleDeps) { DEPS.set(this, deps); this.now = deps.now ?? (() => new Date()); this.wording = deps.wording ?? selfHostedWording; }
  private get deps(): LifecycleDeps { return depsOf(this); }

  /** Watches a request for an answer that another surface gives. `start`: the items that waited at the caller's read. The caller closes the watch. */
  watch(requestId: string, start?: readonly string[]): DecisionWatch {
    return new DecisionWatch(this.waiters, requestId, () => this.deps.pending.waitingItems(requestId), this.deps.hosted ? undefined : ANSWER_POLL_MS, start);
  }

  /**
   * The optional fields of a `pending` answer. Empty when no item waits for the owner, or when the host gives no links.
   * Then it holds approval_url: a link to the approval page. The link does not approve by itself. `items`: without an item
   * that waits, such as after an approval, the owner has nothing to answer.
   */
  pendingFields(request: Pick<PendingRequest, "id"> & { items?: ReadonlyArray<{ state: string }> }): { approval_url?: string } {
    if (request.items?.every((item) => item.state !== "pending")) return {};
    const url = (this.deps.notifier ?? noApprovalNotifier).approvalUrl(request.id);
    return url ? { approval_url: url } : {};
  }

  /** The words for a request that the owner must answer, with the same link as approval_url. */
  ownerText(form: keyof Wording, request: Pick<PendingRequest, "id">): string {
    return this.wording[form](request.id, this.pendingFields(request).approval_url);
  }

  /* ---------- Connectors ---------- */

  register<C extends AnyConnector>(connector: C): C {
    if (this.registry.has(connector.id)) throw new Error(`A connector with the id ${connector.id} exists already.`);
    this.registry.set(connector.id, connector as Connector);
    if (connector.payload.clear) this.deps.pending.clearWith(connector.id, connector.payload.version, connector.payload.clear);
    return connector;
  }
  connector(id: string): Connector | undefined { return this.registry.get(id); }
  connectors(): Connector[] { return [...this.registry.values()]; }

  /** The connector of a stored request with its payload, or undefined when no registered connector can read the row. */
  resolve(request: PendingRequest): { connector: Connector; op: unknown } | undefined {
    const stored = request.payload;
    if (stored?.connector) {
      const connector = this.registry.get(stored.connector);
      let op: unknown = null;
      // A payload that breaks its connector is one that no connector can read. It must not stop the other requests.
      try { if (connector && stored.version !== null) op = connector.payload.read(stored.version, stored.payload, request); } catch { /* unreadable */ }
      return connector && op !== null ? { connector, op } : undefined;
    }
    // A row from before the envelope: the first connector that knows the old shape takes it.
    for (const connector of this.registry.values()) {
      let op: unknown = null;
      try { op = connector.payload.adopt(stored ? stored.payload : null, request); } catch { /* This connector cannot read it. */ }
      if (op !== null) return { connector, op };
    }
    return undefined;
  }

  /** The connector that the row names, also when it cannot read the payload. undefined: the row names none, or it is gone. */
  private storedBy(request: PendingRequest): Connector | undefined { return this.registry.get(request.payload?.connector ?? ""); }

  /** The payload of a request, when `connector` wrote it. */
  payloadFor(connector: Connector, request: PendingRequest): unknown {
    const found = this.resolve(request);
    return found && found.connector === connector ? found.op : null;
  }

  /* ---------- Calls ---------- */

  /** Runs one tool by its name. The transport checked the input shape. */
  call(ctx: CallContext, connectorId: string, tool: string, input: unknown): Promise<unknown> {
    const handler = this.registry.get(connectorId)?.tools.find((t) => t.name === tool)?.handler;
    if (!handler) throw new Error(`No connector tool has the name ${tool}.`);
    return handler(ctx, input as never);
  }

  /**
   * True when this agent asked for the request. The ID is not enough: an agent can take the ID of a removed or renamed one. The hosted
   * profile compares the ID only, as before.
   */
  isOf(request: Pick<PendingRequest, "agent" | "agent_uid">, agent: Pick<AgentRow, "id" | "uid">): boolean {
    return request.agent === agent.id && (this.deps.hosted === true || agent.uid !== undefined && request.agent_uid === agent.uid);
  }
  /** The agent that asked for the request still exists. */
  private hasAgent(request: PendingRequest): boolean {
    const agent = this.deps.agents.get(request.agent);
    return agent !== undefined && this.isOf(request, agent);
  }

  /**
   * Which change a stored request makes. null: a read, a vault request, or a request that no connector can read, which never runs.
   */
  changeOf(request: PendingRequest): StoredChange {
    let found: ReturnType<Lifecycle["resolve"]>;
    try { found = this.resolve(request); } catch { return null; }
    try { return found?.connector.change?.(found.op, request) ?? null; } catch { return "unknown"; }
  }

  /**
   * Adds the key of each stored change that has none, so a retry after an upgrade finds the request or the command from before it. It
   * runs one time for each process, before the first call. The connector names the change from the payload.
   * An open request ends here, also with an approval, when Warden cannot tell one of these:
   *  - which agent asked for it, for a read too: the agent with this ID is not older than the request, or there is none;
   *  - which change it is, such as a reply of an older Warden or a new Notion page with no workspace, and for a read of a whole
   *    Notion workspace which one;
   *  - if the change ran already: a command with no key can have made it.
   * A command with no key does not stop a new call: docs/reference.md has the steps for that.
   */
  private nameStored(): void {
    const { hosted, writeKeys, pending, executions, transaction } = this.deps;
    if (this.named || hosted) return;
    if (writeKeys.unnamed().length || pending.strangers().length) transaction(() => {
      for (const id of pending.strangers()) pending.end(id, "unknown_agent");
      const named: Array<{ request: PendingRequest; change: WriteChange }> = [];
      for (const id of writeKeys.unnamed()) {
        const request = pending.peek(id)!;
        const change = this.changeOf(request);
        if (change === null) continue;
        if (change === "unknown") { pending.end(id, "unknown_change"); continue; }
        // An agent that nobody knows gets no key. Its open request ended above.
        if (!request.agent_uid) continue;
        let key: WriteKey;
        // Values that no hash can hold come from a damaged row. It must not stop the scan.
        try { key = writeKeyOf(request.agent_uid, change); } catch { pending.end(id, "unknown_change"); continue; }
        writeKeys.asked(key, id);
        const command = executions.forRequest(id).at(-1);
        if (command) writeKeys.started(key, command.command_id, id);
        named.push({ request, change });
      }
      // After all keys: only the commands that no request names are left.
      for (const { request, change } of named) if (writeKeys.mayHaveRun(request, change)) pending.end(request.id, "change_may_be_done");
    });
    this.named = true;
  }

  /**
   * One tool call from its first check to its audit entry. The handler works through the Call.
   * A handler that returns without a committed audit entry gets no say: the lifecycle writes a failure entry and returns the empty answer.
   */
  async run<R>(ctx: CallContext, connector: AnyConnector, opening: CallOpening, stages: CallStages<R>): Promise<R> {
    const call = new Call(this, connector as Connector, ctx, {
      ts: this.now().toISOString(), agent: ctx.agent.id, tool: opening.tool, question: opening.question ?? null, purpose: opening.purpose, task_id: opening.taskId, jev: null,
      items: [], approval_path: opening.chat ? "chat" : "none", weak: opening.chat === true, status: "not_available", request_id: null,
      ...(connector.source !== undefined ? { source: connector.source } : {}), ...(opening.args !== undefined ? { args: opening.args } : {}),
    });
    let response: R;
    try {
      assertAuthorized(ctx);
      this.nameStored();
      response = await stages.work(call);
    } catch (error) {
      response = await stages.failure(call, error);
    }
    // A dropped call has no audit entry: the handler's answer does not leave.
    if (call.dropped) return stages.unavailable();
    if (call.settled) return response;
    // Fail closed: no answer leaves a call that has no audit entry.
    Object.assign(call.entry, { status: "not_available", note: "operation_failed", items: [], ts: this.now().toISOString() });
    try { this.deps.transaction(() => this.deps.audit.append(auditEntry(connector, call.entry))); } catch { /* Never return private data without an audit. */ }
    call.abandon();
    return stages.unavailable();
  }

  /**
   * check_request and approve_request. The stored request names its connector, and that connector resumes it.
   * An ID that names no request, or a request that no connector can read, ends here with an audit entry and no data.
   * A request from the time when chat approval was off needs the owner's own answer, also when chat approval is on now. Its
   * check_request then runs as for an agent with no chat approval, so the agent does not ask in its chat for nothing.
   */
  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<unknown> {
    const valid = textWithin(requestId, 100);
    const request = valid ? this.deps.pending.get(requestId) : undefined;
    const found = request ? this.resolve(request) : undefined;
    if (found) {
      const ownerOnly = answer === undefined && request!.approval_mode === "owner" && ctx.agent.chat_approval;
      return found.connector.resume(ownerOnly ? { ...ctx, agent: { ...ctx.agent, chat_approval: false } } : ctx, requestId, answer);
    }
    return this.unknownRequest(ctx, valid, answer);
  }

  /**
   * The connector that wrote a request of this agent, also when that connector cannot read the request now. undefined: an
   * ID that names no request, a request of another agent, or a row that names no connector. It writes nothing.
   */
  connectorIdOf(requestId: unknown, agent: string): string | undefined {
    const request = typeof requestId === "string" && textWithin(requestId, 100) ? this.deps.pending.peek(requestId) : undefined;
    if (!request || request.agent !== agent) return undefined;
    // A vault request has no payload.
    return request.payload ? request.payload.connector ?? this.resolve(request)?.connector.id : "vault";
  }

  /** The agent whose call of `tool` made the request, as its audit entry says. undefined: that call ended with no entry. */
  askedBy(requestId: string, tool: ToolName): string | undefined {
    return this.deps.audit.page({ limit: 1, filter: { requestId, tool } })[0]?.entry.agent;
  }

  private async unknownRequest(ctx: CallContext, validId: boolean, answer?: "allow_once" | "deny"): Promise<WardenResponse> {
    const chat = answer !== undefined;
    const entry: AuditEntry = {
      ts: this.now().toISOString(), agent: ctx.agent.id, tool: chat ? "approve_request" : "check_request", question: null, purpose: null, task_id: null, jev: null,
      items: [], approval_path: chat ? "chat" : "none", weak: chat, status: "not_available", request_id: null,
    };
    try {
      assertAuthorized(ctx);
      if (!validId || (chat && (!ctx.agent.chat_approval || !["allow_once", "deny"].includes(answer)))) entry.note = "invalid_request";
      this.deps.transaction(() => { assertAuthorized(ctx); entry.ts = this.now().toISOString(); this.deps.audit.append(entry); });
    } catch {
      Object.assign(entry, { status: "not_available", note: "operation_failed" });
      try { this.deps.transaction(() => this.deps.audit.append(entry)); } catch { /* Fail closed if the log also fails. */ }
    }
    return WARDEN_UNAVAILABLE();
  }

  /* ---------- The owner ---------- */

  /** The question of a request for the audit log, after the change. A finished Calendar write has a general one, with no event details. */
  private questionNow(request: PendingRequest): string | null {
    return (this.deps.pending.peek(request.id) ?? request).question;
  }

  private ownerRequest(id: string): PendingRequest {
    const request = this.deps.pending.get(id);
    if (!request) throw new OwnerDecisionError("not_found", "No owner request has this ID.");
    return request;
  }

  /** The owner's queue: every waiting request of an agent that still exists, in the words of its connector. */
  ownerList(options?: { readOnly?: boolean }): OwnerSummary[] {
    return this.deps.pending.listOwner(options).filter((request) => this.hasAgent(request)).map((request) => this.ownerSummary(request));
  }

  ownerShow(id: string): OwnerSummary {
    if (!this.deps.hosted) return this.ownerSummary(this.ownerRequest(id));
    // Hosted (review round 2, finding 8): the page view writes nothing. A request that is due shows its open items
    // as expired, from memory: no row changes and no audit entry is appended. A later decision applies the expiry.
    const request = this.deps.pending.peek(id);
    if (!request) throw new OwnerDecisionError("not_found", "No owner request has this ID.");
    const due = this.now().toISOString() >= request.expires_at;
    const open = new Set(["pending", "approved_once", "approved_always"]);
    return this.ownerSummary(due ? { ...request, items: request.items.map((item) => open.has(item.state) ? { ...item, state: "expired" as const } : item) } : request);
  }

  /**
   * The names of one owner request for the approval page, read again from its upstream (OwnerView.display). It writes
   * nothing: the request read applies no expiry and appends no audit entry (review round 1, M8). null: no such owner
   * request, a request that expired or has no open item, a connector that adds nothing, a failed read, or `signal`
   * aborted. Display only: no decision uses it.
   */
  async ownerDisplay(id: string, signal?: AbortSignal): Promise<string | null> {
    const request = this.deps.pending.peek(id);
    if (!request || this.now().toISOString() >= request.expires_at) return null;
    if (!request.items.some((item) => item.state === "pending" || item.state === "approved_once" || item.state === "approved_always")) return null;
    const found = this.resolve(request);
    if (!found?.connector.owner.display || signal?.aborted) return null;
    try {
      const shown = await found.connector.owner.display(request, found.op, signal);
      return signal?.aborted ? null : shown;
    } catch { return null; }
  }

  /** The owner requests with an approval that the owner can still withdraw: approved, not delivered, and no item waits. */
  ownerApproved(): OwnerSummary[] {
    return this.deps.pending.listOwnerApproved().filter((request) => this.hasAgent(request)).map((request) => this.ownerSummary(request));
  }

  /**
   * A request that no registered connector can read (a payload version of another build, or a connector that is gone) stays
   * in the queue with the mark `unreadable`. It must not hide the other requests. The owner can only deny it.
   */
  private ownerSummary(request: PendingRequest): OwnerSummary {
    const found = this.resolve(request);
    if (!found) return { ...ownerBase(request), ...(this.deps.hosted ? { question: HOSTED_UNREADABLE_QUESTION } : {}), operation: null, items: request.items, unreadable: true };
    return found.connector.owner.summary(request, found.op, () => this.deps.executions.forRequest(request.id).at(-1)?.state);
  }

  /** The owner's answer to a request that no connector can read: only "deny". It needs no rules, because a deny gives nothing. */
  private unreadableReview(request: PendingRequest, answer: ItemAnswer, resource: string | undefined): OwnerReview {
    if (answer !== "deny") throw new OwnerDecisionError("refused", "No connector can read this request. The owner can only deny it.");
    const selected = pendingItems(request, resource);
    return {
      selected,
      answers: () => Object.fromEntries(selected.map((item) => [item.resource, "deny" as const])),
      record: (changed) => ({
        entry: {
          question: this.deps.hosted ? HOSTED_UNREADABLE_QUESTION : this.questionNow(request),
          items: changed.map((uri) => ({ resource: uri, rule: "unreadable request", decision: "deny" as const, approval: "deny" as const, outcome: "denied", delivered_count: 0 })),
        },
        result: { changed: changed.length, denied: changed.length },
      }),
    };
  }

  /**
   * The owner's answer, from the local queue only. One transaction: the connector reads the current rules (a deny rule defeats
   * "allow_once"), the answers are recorded (first answer wins), and one "owner_decision" entry is appended.
   * After the commit it wakes the calls of this process that wait for the request, and each one cancels its open form.
   */
  ownerDecide(id: string, answer: ItemAnswer, resource?: string, by?: ApprovedBy): { changed: number; denied: number } {
    if (!["allow_once", "deny"].includes(answer)) throw new OwnerDecisionError("refused", "Invalid owner decision.");
    // Apply a due expiry first, outside the decision transaction, so its audit entry stays when the decision is refused.
    this.deps.pending.get(id);
    const decided = this.deps.transaction(() => {
      const request = this.ownerRequest(id);
      const found = this.resolve(request);
      const review = found ? ownerRefusal(() => found.connector.owner.review(request, found.op, answer, resource)) : this.unreadableReview(request, answer, resource);
      if (!this.hasAgent(request)) throw new OwnerDecisionError("refused", "The request's agent no longer exists.");
      if (!review.selected.length) throw new OwnerDecisionError("answered", "No item awaits a decision. The request can be expired or already answered.");
      const answers = review.answers();
      const changed = this.deps.pending.answer(id, answers);
      const { entry, result } = review.record(changed, answers);
      this.deps.audit.append(auditEntry(this.storedBy(request), {
        ts: this.now().toISOString(), agent: request.agent, tool: "owner_decision", purpose: request.purpose, task_id: request.task_id, jev: null,
        approval_path: "owner", weak: false, status: "decision_recorded", request_id: id, ...entry,
        // Only an answer from the web page names its surface. An answer of the local command has no such field, as before.
        ...(by ? { approved_by: { surface: by.surface, user: by.user } } : {}),
      }));
      return result;
    });
    this.waiters.notify(id);
    return decided;
  }

  /**
   * The owner withdraws an approval before the delivery. It can only tighten: an approved item becomes denied, as for a deny.
   * One transaction: a guarded change of the approved items (PendingStore.withdraw) and one "owner_decision" entry with
   * the status "approval_withdrawn". The delivery claims the same rows with the same guard, so exactly one of the two wins.
   * It refuses, and changes nothing, when:
   *  - the delivery already happened or started (an item is delivered, or a write claimed it);
   *  - the request still waits for its first answer (the owner denies it instead);
   *  - no approval remains (denied, expired, or withdrawn before);
   *  - the approved items are not the ones that the owner confirmed (`version`, from withdrawalVersion).
   * It needs no rules and no connector: a denial gives nothing. So it also works for a request that no connector can read.
   */
  ownerWithdraw(id: string, resource?: string, by?: ApprovedBy, version?: string): { changed: number } {
    // Apply a due expiry first, outside the transaction, so its audit entry stays when the withdrawal is refused.
    this.deps.pending.get(id);
    return this.deps.transaction(() => {
      const request = this.ownerRequest(id);
      const approved = withdrawableItems(request.items, resource);
      if (version !== undefined && withdrawalVersion(approved) !== version) throw new OwnerDecisionError("changed", "The approved items changed after the confirmation. Nothing was withdrawn.");
      const changed = this.deps.pending.withdraw(id, approved.map((item) => item.resource));
      // The rows were read in this transaction, so each one changes. A row that did not change means a delivery won.
      if (changed.length !== approved.length) throw new OwnerDecisionError("refused", WITHDRAW_TOO_LATE);
      const source = this.resolve(request)?.connector.source;
      this.deps.audit.append(auditEntry(this.storedBy(request), {
        ts: this.now().toISOString(), agent: request.agent, tool: "owner_decision", question: this.deps.hosted ? HOSTED_WITHDRAWN_QUESTION : this.questionNow(request),
        purpose: request.purpose, task_id: request.task_id, jev: null,
        items: changed.map((uri) => ({ resource: uri, rule: "approval withdrawn", decision: "deny" as const, approval: "deny" as const, outcome: "denied", delivered_count: 0 })),
        approval_path: "owner", weak: false, status: "approval_withdrawn", request_id: id,
        ...(source !== undefined ? { source } : {}),
        ...(by ? { approved_by: { surface: by.surface, user: by.user } } : {}),
        withdrawal: { items: changed.length },
      }));
      return { changed: changed.length };
    });
  }
}
