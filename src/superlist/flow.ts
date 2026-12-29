import { createHash } from "node:crypto";
import { canonicalJson, type AuditArgs, type AuditItem } from "../audit.js";
import { checkShape, NO_EXACT_RULE, type Connector } from "../application/connector.js";
import { approvalPath, approved, changeFormWords, changePath, type CallContext } from "../application/context.js";
import type { Call, Ledger, Lifecycle } from "../application/lifecycle.js";
import { assertWholeRequestItem, ownerBase, pendingItems } from "../application/owner.js";
import { RateLimit } from "../application/rate-limit.js";
import { chatApprovalText } from "../approvals/wording.js";
import type { Config } from "../config.js";
import { WRITE_DONE_MESSAGE, WRITE_UNKNOWN_NOTE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage } from "../executions.js";
import type { PendingRequest } from "../pending.js";
import { tightenOnly } from "../policy.js";
import { oneLine } from "../text.js";
import type { Decision, ItemAnswer } from "../types.js";
import { UpstreamError } from "../upstream/mcp.js";
import { SUPERLIST_TOOLS } from "./mapping.js";
import { SuperlistFormatError, SuperlistRefusedError } from "./parse.js";
import type { SuperlistPolicy } from "./policy.js";
import { SuperlistConnectionError, SuperlistNeedsReconnectError } from "./provider.js";
import { reasonOf, refusedCreate, SuperlistBlockedError, type SuperlistReader, type SuperlistSource } from "./source.js";
import { approvalReadWords, approvalWords, CREATE_HEADLINE, createWords, hasName, MAX_QUERY, normalizeCreate, readWords, sharesName, type CreateInput } from "./summary.js";
import {
  INBOX, INBOX_PLACE, LISTS_ITEM, listUri, normalizeUuid, SEARCH_ITEM, taskUri, UNKNOWN_PLACE,
  type CreateCall, type Place, type SuperlistCall, type SuperlistData, type SuperlistOperation, type SuperlistResponse, type SuperlistTool,
} from "./types.js";

export interface SuperlistInput { purpose: string; task_id?: string | null }
/** The arguments of an agent, before Warden checks them. */
export type SuperlistRequest =
  | { tool: "superlist_list_lists" } | { tool: "superlist_inbox" }
  | { tool: "superlist_get_list"; list_uuid: string } | { tool: "superlist_get_task"; task_uuid: string }
  | { tool: "superlist_search"; query: string } | ({ tool: "superlist_create_task" } & CreateInput);

const PROVIDER = "Superlist";
const PAYLOAD_VERSION = 1;
const FINISHED = " (Warden removed the text when the request finished)";
const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : canonicalJson(value)).digest("hex");

/**
 * What a new task does: the exact call, the connection and the name of its list. The words come from these, only for the owner, and
 * another version of Warden can write them in another way. So an open request from before an update still matches a repeated call.
 * `shared` only decides if the words have the ID, so it is no part of the change either.
 */
const changeOf = (payload: unknown): unknown => {
  const op = payload as SuperlistOperation;
  return { ...op, content: op.content && { ...op.content, words: null, shared: null } };
};

/** What one call found. It stays in memory for this call only. */
interface Seen {
  item: string;
  words: string;
  places: Place[];
  /** The name of the list of a new task, or of the list to read. */
  list: string | null;
  /** The decision and the data by the given rules, for each row no looser than before in this call. The data leaves only when the call may deliver. */
  judge(rules: SuperlistPolicy): { decision: Decision; data: SuperlistData | null };
}

/**
 * The strictest decision so far of each row that one call found, by the ID of the row. It is in memory for that call only.
 * A rule or a list that changes during the call can hold a row back. It never adds a row that was held back before.
 */
class Rows {
  private readonly seen = new Map<string, Decision>();
  tighten(id: string, now: Decision): Decision {
    const before = this.seen.get(id);
    const decision = before ? tightenOnly(before, now).decision : now;
    this.seen.set(id, decision);
    return decision;
  }
}

/** The call failed after its write intent. The lifecycle holds the outcome. */
class WriteFailure extends Error {
  constructor(readonly error: unknown, readonly op: SuperlistOperation) { super("The Superlist task was not confirmed."); }
}

/** An agent sees only these words of a request that the owner answers. The owner sees the full text. */
const generic: Record<SuperlistTool, string> = {
  superlist_list_lists: "Superlist list names", superlist_get_list: "Superlist list", superlist_inbox: "Superlist inbox",
  superlist_get_task: "Superlist task", superlist_search: "Superlist search results", superlist_create_task: "New Superlist task",
};

const isPlace = (value: unknown): value is Place => {
  const p = value as Place | null;
  return !!p && typeof p === "object" && (p.own === null || typeof p.own === "string") && (p.above === null || Array.isArray(p.above));
};
function readPayload(version: number, payload: unknown): SuperlistOperation | null {
  const op = payload as SuperlistOperation | null;
  if (version !== PAYLOAD_VERSION || !op || typeof op !== "object" || op.source !== "superlist" || !Object.hasOwn(SUPERLIST_TOOLS, op.tool)) return null;
  const row = SUPERLIST_TOOLS[op.tool];
  if (op.op !== row.op || op.write !== row.write || typeof op.item !== "string" || (op.connection !== null && typeof op.connection !== "string") || !Array.isArray(op.places) || !op.places.every(isPlace)) return null;
  if (op.content !== null && (typeof op.content?.words !== "string" || op.content.call?.tool !== op.tool)) return null;
  return op;
}

/** The Superlist tools: reads, and one write that adds a task. Rules, approvals and the audit log are those of every other source. */
export class SuperlistFlow {
  private readonly limiter: RateLimit;
  readonly connector: Connector<SuperlistOperation>;

  constructor(private readonly d: { source: SuperlistSource; policy: SuperlistPolicy; config: Config; now?: () => Date; lifecycle: Lifecycle; available: () => boolean }) {
    const now = d.now ?? (() => new Date());
    this.limiter = new RateLimit(d.config.superlist.calls_per_minute, () => now().getTime());
    this.connector = d.lifecycle.register<Connector<SuperlistOperation>>({
      // Like Granola and Notion: rules and approvals decide alone, with no purpose check.
      id: "superlist", source: "superlist", needsPurpose: false,
      tools: (Object.keys(SUPERLIST_TOOLS) as SuperlistTool[]).map((name) => ({
        name, handler: (ctx: CallContext, input: { input: SuperlistInput; request: SuperlistRequest }) => this.run(ctx, input.input, input.request) })),
      available: d.available,
      payload: {
        version: PAYLOAD_VERSION, adopt: () => null, read: readPayload,
        check: (op, items) => assertWholeRequestItem(items, op.item),
        finished: (op) => ({ ...op, content: null }),
      },
      resume: async (ctx, requestId, answer) => checkShape(await this.resume(ctx, requestId, answer)),
      owner: {
        summary: (request, op) => ({
          ...ownerBase(request), question: this.ownerWords(op), operation: { op: op.op, args: op.args }, items: request.items,
          // Superlist does not say in which list a task is. No rule on a list can then answer the request.
          [NO_EXACT_RULE]: op.item.startsWith("superlist:task:"),
        }),
        review: (request, op, answer, resource) => {
          const selected = pendingItems(request, resource);
          const rules = d.policy.snapshot();
          const denied = op.places.length === 1 && rules.denied(request.agent, op.op, op.places[0]!) !== null
            || !op.places.length && op.op !== "create" && rules.all(request.agent, op.op).kind === "deny";
          return {
            selected,
            answers: () => Object.fromEntries(selected.map((item) => [item.resource, denied ? "deny" : answer])),
            record: (changed, answers) => ({
              // The text of the task never goes into the audit log.
              entry: { question: null, source: "superlist", args: op.args, items: changed.map((uri) => ({
                resource: uri, rule: answers[uri] === "deny" && answer !== "deny" ? "rule: deny (current rule)" : "owner approval", decision: "ask",
                rule_source: "default", approval: answers[uri], outcome: answers[uri] === "deny" ? "denied" : "approved" })) },
              result: { changed: changed.length, denied: changed.filter((uri) => answers[uri] === "deny").length },
            }),
          };
        },
      },
    });
  }

  /** The names of the lists, for the owner's rule form and rule sentences. No agent gets this answer. */
  async ownerLists(): Promise<{ lists: Array<{ resource: string; name: string }>; truncated: boolean }> {
    const { lists, truncated } = await this.d.source.read(this.d.source.connection(), (read) => read.lists());
    return { lists: lists.map((l) => ({ resource: listUri(l.uuid), name: l.title })), truncated };
  }

  private ownerWords(op: SuperlistOperation): string {
    if (!op.content) return `${op.write ? CREATE_HEADLINE : generic[op.tool]}${FINISHED}`;
    const { call, list, words, shared } = op.content;
    if (call.tool === "superlist_get_list") return approvalReadWords(words, call.list, list, shared === false);
    return call.tool === "superlist_create_task" ? approvalWords(words, call, list) : words;
  }

  /**
   * Before Warden stores a request: looks for another list with the same name, and then adds the ID to the words.
   * No later view or answer needs this lookup. Without an answer that Warden can read, the ID shows. A lost sign-in, another
   * connection or a changed tool still stops the call.
   */
  private async markShared({ connection, content }: SuperlistOperation): Promise<void> {
    const { call, list: name } = content!;
    if ((call.tool !== "superlist_get_list" && call.tool !== "superlist_create_task") || call.list === null || name === null || !hasName(name)) return;
    const id = call.list;
    let shared = true;
    try { shared = sharesName(id, name, await this.d.source.read(connection, (read) => read.lists())); }
    catch (error) {
      // reasonOf() gives another error when Warden has no access token.
      const failed = error instanceof UpstreamError && reasonOf(error) === error && error.status !== 401 && error.status !== 403;
      if (!failed && !(error instanceof SuperlistFormatError)) throw error;
    }
    content!.shared = shared;
    if (!shared) return;
    content!.words = call.tool === "superlist_create_task" ? createWords(call, name, true) : readWords.list(name, id, true);
  }

  /** The one entry for every Superlist tool. */
  async run(ctx: CallContext, input: SuperlistInput, request: SuperlistRequest): Promise<SuperlistResponse> {
    const row = SUPERLIST_TOOLS[request.tool];
    const call = this.normalize(request);
    const args = typeof call === "string" ? {} : this.auditArgs(call);
    return this.d.lifecycle.run(ctx, this.connector, { tool: request.tool, purpose: input.purpose, taskId: input.task_id ?? null, args }, { work: async (handle) => {
      const validPurpose = typeof input.purpose === "string" && input.purpose.trim() && input.purpose.length <= 2000 && (input.task_id == null || input.task_id.length <= 200);
      if (typeof call === "string" || !validPurpose) {
        handle.entry.note = "invalid_input";
        return this.close(handle, this.reply({ message: typeof call === "string" ? call : "The request is not valid." }));
      }
      const limited = this.limited(handle);
      if (limited) return limited;
      const connection = this.d.source.connection();
      if (connection === null) throw new SuperlistBlockedError("Superlist is not connected.");
      return this.close(handle, await this.settle(handle, { source: "superlist", tool: call.tool, op: row.op, write: row.write, item: "", args, connection, places: [],
        content: { call, words: "", list: null } }, undefined, undefined, true));
    }, failure: (handle, error) => {
      if (ctx.signal?.aborted) throw this.gone(handle, error);
      return this.close(handle, this.failure(handle, error));
    }, unavailable: () => this.reply({}) });
  }

  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<SuperlistResponse & { items: [] }> {
    const chat = answer !== undefined;
    const done = (handle: Call, r: SuperlistResponse) => ({ ...this.close(handle, r), items: [] as [] });
    return this.d.lifecycle.run(ctx, this.connector, { tool: chat ? "approve_request" : "check_request", purpose: null, taskId: null, args: {}, chat }, { work: async (handle) => {
      const { entry } = handle;
      const request = handle.stored(requestId);
      const op = handle.payloadOf<SuperlistOperation>(request);
      if (!request || !op || request.agent !== ctx.agent.id
        || (chat && (!ctx.agent.chat_approval || request.approval_mode === "owner" || !["allow_once", "deny"].includes(answer)))) {
        entry.note = "invalid_request";
        return done(handle, this.reply({}));
      }
      // A chat answer is the word of the agent, not of the owner. It cannot approve a change.
      if (op.write && answer === "allow_once") {
        entry.note = "write_needs_owner";
        return done(handle, this.reply({ message: `A new Superlist task needs the owner's own answer in Warden${changeFormWords(ctx)}, or an exact rule. Chat approval cannot approve it.` }));
      }
      handle.adopt(request);
      Object.assign(entry, { purpose: request.purpose, task_id: request.task_id, args: op.args });
      const limited = this.limited(handle);
      if (limited) return { ...limited, items: [] as [] };
      // A retry of a create reads the first result. It does not claim again and it does not call Superlist.
      const receipt = op.write ? this.receipt(handle, request) : null;
      if (receipt) return done(handle, receipt);
      const state = request.items[0]?.state ?? "expired";
      if (!op.content || (state !== "pending" && !approved(state))) return done(handle, this.finished(handle, op, state));
      if (answer === "deny") return done(handle, this.refuse(handle, op));
      return done(handle, await this.settle(handle, op, request, answer, !chat));
    }, failure: (handle, error) => {
      if (ctx.signal?.aborted) throw this.gone(handle, error);
      return done(handle, this.failure(handle, error));
    }, unavailable: () => ({ ...this.reply({}), items: [] as [] }) });
  }

  // ---- input --------------------------------------------------------------------------------------

  /** Every ID in one form, every text within its limit. A string says what is not valid. */
  private normalize(request: SuperlistRequest): SuperlistCall | string {
    switch (request.tool) {
      case "superlist_list_lists": case "superlist_inbox": return { tool: request.tool };
      case "superlist_get_list": {
        const list = normalizeUuid(request.list_uuid, "list");
        return list ? { tool: request.tool, list } : "The list ID is not valid. Use an ID from superlist_list_lists.";
      }
      case "superlist_get_task": {
        const task = normalizeUuid(request.task_uuid, "task");
        return task ? { tool: request.tool, task } : "The task ID is not valid.";
      }
      case "superlist_search": {
        const query = request.query.trim();
        return query && query.length <= MAX_QUERY ? { tool: request.tool, query } : `The query needs 1 to ${MAX_QUERY} characters.`;
      }
      case "superlist_create_task": return normalizeCreate(request);
    }
  }

  /** Counts and hashes only. Never a query, a title or notes. */
  private auditArgs(call: SuperlistCall): AuditArgs {
    if (call.tool === "superlist_search") return { query_sha256: sha(call.query) };
    if (call.tool !== "superlist_create_task") return {};
    return { call_sha256: sha(call), chars: call.title.length + (call.notes?.length ?? 0), count: 1 };
  }

  // ---- answers ------------------------------------------------------------------------------------

  private reply(p: Partial<SuperlistResponse>): SuperlistResponse {
    return { status: "not_available", source: "superlist", untrusted: true, superlist: null, pending: null, retry_after_s: null, message: null, ...p };
  }

  /** The end of every call. A call whose transaction appended its entry passes through. */
  private close(handle: Call, response: SuperlistResponse): SuperlistResponse {
    return handle.close(response, (r) => this.reply({ message: r.superlist?.created ? WRITE_UNRECORDED_MESSAGE : "Superlist is not available now." }));
  }

  private limited(handle: Call): SuperlistResponse | null {
    const wait = this.limiter.take(handle.agent);
    if (!wait) return null;
    handle.entry.note = "rate_limited";
    return this.close(handle, this.reply({ status: "rate_limited", retry_after_s: wait, message: `Too many Superlist calls. Wait ${wait} seconds.` }));
  }

  /** The end of a call that failed. What happened to its request in the meantime comes first: a result, or another connection. */
  private failure(handle: Call, failed: unknown): SuperlistResponse {
    if (failed instanceof WriteFailure) return this.writeFailure(handle, failed);
    return this.ended(handle) ?? this.failed(handle, failed);
  }

  /** A call that failed before it used its request: stop() can still have an answer for it. Otherwise null, and nothing changes. */
  private ended(handle: Call): SuperlistResponse | null {
    if (handle.settled) return null;
    const { items } = handle.entry;
    const before = items.length;
    try {
      const op = handle.payloadOf<SuperlistOperation>(handle.request());
      if (!op) return null;
      return handle.commit(() => undefined, (ledger) => {
        const stopped = this.stop(handle, op, ledger, op.content?.list ?? null);
        if (!stopped) throw new Error("The request is still good.");
        return stopped;
      });
    } catch { items.length = before; return null; /* The first failure is the answer. */ }
  }

  /** Maps a failure to an answer. No upstream text or secret reaches the agent. */
  private failed(handle: Call, failure: unknown): SuperlistResponse {
    const { entry } = handle;
    const error = reasonOf(failure);
    if (error instanceof UpstreamError && error.status === 429) {
      entry.note = "rate_limited_upstream";
      return this.reply({ status: "rate_limited", retry_after_s: Math.max(1, Math.ceil(error.retryAfterMs / 1000)), message: "Superlist is busy. Try again after the wait." });
    }
    if (error instanceof SuperlistConnectionError) {
      entry.note = "connection_changed";
      return this.reply({ message: "The Superlist connection changed during the call. Nothing was returned, and no task was added." });
    }
    if (error instanceof SuperlistBlockedError) {
      entry.note = "blocked";
      return this.reply({ message: "Superlist is not ready. Tell the owner to run warden superlist check." });
    }
    if (error instanceof SuperlistRefusedError) {
      entry.note = "refused_upstream";
      return this.reply({ status: "upstream_error", message: "Superlist did not accept the task. No task was added." });
    }
    entry.note = error instanceof SuperlistNeedsReconnectError ? "needs_reconnect" : error instanceof SuperlistFormatError ? "unreadable_response" : "operation_failed";
    return this.reply({ status: "upstream_error", message: "Superlist is not available now. Tell the owner." });
  }

  /** Step 3 of a create that failed: the result entry, the stored result and, only with proof that no task exists, the give-back. */
  private writeFailure(handle: Call, failure: WriteFailure): SuperlistResponse {
    const { entry } = handle;
    const unknown = handle.write!.outcome === "outcome_unknown";
    const response = unknown ? this.reply({ status: "upstream_error", message: writeUnknownMessage(PROVIDER) }) : this.failed(handle, failure.error);
    if (unknown) entry.note = WRITE_UNKNOWN_NOTE;
    // The approval of a task that was not sent is open again, but not when its account is gone. Its text then goes too.
    return handle.result(() => handle.commit(() => undefined, (ledger) => {
      const answer = (!unknown && handle.requestId && this.stop(handle, failure.op, ledger, failure.op.content!.list)) || response;
      entry.status = answer.status;
      return answer;
    }), () => this.reply({ message: WRITE_UNRECORDED_MESSAGE }));
  }

  /** True while the account of the request is still the connected one. No sign-in, or an unreadable one, is no proof. */
  private connected(op: SuperlistOperation): boolean {
    try { return op.connection !== null && this.d.source.connection() === op.connection; } catch { return false; }
  }

  /** The first result of a create that another call started, read in this transaction. The entry then is its receipt. */
  private used(handle: Call, op: SuperlistOperation, ledger: Ledger): SuperlistResponse | null {
    const request = op.write ? ledger.request() : undefined;
    const receipt = request ? this.receipt(handle, request) : null;
    if (receipt) handle.entry.status = receipt.status;
    return receipt;
  }

  /** Why the approval does not fit what Warden would do now, or null. `list`: the name of the list of a new task now. */
  private misfit(op: SuperlistOperation, list: string | null): { note: string; what: string } | null {
    if (!this.connected(op)) return { note: "connection_changed", what: "The Superlist connection changed after the request." };
    if (op.write && op.content && op.content.list !== list) return { note: "list_changed", what: "The name of the list changed after the request." };
    return null;
  }

  /**
   * The shared check. It runs in the transaction of the write intent, of the delivery of a read, and of each failure.
   * 1. Another call started the create: its result is the answer, because a new request could make a second task.
   * 2. The approval does not fit any more: the request closes, and its text goes.
   * null: the rules and the approval decide.
   */
  private stop(handle: Call, op: SuperlistOperation, ledger: Ledger, list: string | null): SuperlistResponse | null {
    const used = this.used(handle, op, ledger);
    if (used) return used;
    const misfit = this.misfit(op, list);
    if (!misfit) return null;
    // A call with no request has nothing to close.
    if (!handle.requestId) throw new SuperlistConnectionError();
    ledger.deny([op.item]);
    handle.entry.items.push({ resource: op.item, rule: "approval", decision: "deny", outcome: "denied" });
    handle.entry.note = misfit.note;
    handle.entry.status = "not_available";
    return this.reply({ message: `${misfit.what}${op.write ? " No task was added." : ""} Warden closed the request. Submit a new one.` });
  }

  /** The caller is gone. A create that failed after its intent still gets its result entry first. */
  private gone(handle: Call, error: unknown): unknown {
    if (error instanceof WriteFailure) { if (!handle.settled) this.writeFailure(handle, error); }
    // A create that still waits for the owner gets its entry too, and so does a caller that lost its authority.
    else if (!this.ended(handle)) handle.callerGone();
    return error;
  }

  private receipt(handle: Call, request: PendingRequest): SuperlistResponse | null {
    const item = request.items[0];
    if (item?.state !== "delivered") return null;
    const execution = handle.started(item.resource);
    if (!execution) return null;
    const receipt = handle.receipt(execution);
    handle.entry.items.push({ resource: item.resource, rule: "approval", decision: "ask", outcome: receipt.unknown ? "outcome_unknown" : "already_delivered" });
    handle.entry.note = receipt.unknown ? WRITE_UNKNOWN_NOTE : "already_delivered";
    return this.reply({ message: receipt.unknown ? writeUnknownMessage(PROVIDER) : receipt.done ? WRITE_DONE_MESSAGE : "This request was already used. Submit a new request." });
  }

  /** A request that no answer can open again. */
  private finished(handle: Call, op: SuperlistOperation, state: string): SuperlistResponse {
    const outcome = state === "delivered" ? "already_delivered" : state === "expired" ? "expired" : "denied";
    handle.entry.items.push({ resource: op.item, rule: "approval", decision: outcome === "denied" ? "deny" : "ask", outcome });
    return this.reply({ message: outcome === "denied" ? "The owner did not approve this request."
      : outcome === "expired" ? "This request expired. Submit a new request." : "This request was already used. Submit a new request." });
  }

  /** The owner said no in the agent's chat. It needs no call to Superlist. */
  private refuse(handle: Call, op: SuperlistOperation): SuperlistResponse {
    return handle.commit(() => undefined, (ledger) => {
      const used = this.used(handle, op, ledger);
      if (used) return used;
      const changed = ledger.answer({ [op.item]: "deny" }).length > 0 || ledger.deny([op.item]).length > 0;
      handle.entry.items.push({ resource: op.item, rule: "approval", decision: "deny", ...(changed ? { approval: "deny" as const } : {}), outcome: "denied" });
      handle.entry.status = "not_available";
      return this.reply({ message: "The owner did not approve this request." });
    });
  }

  // ---- decisions ----------------------------------------------------------------------------------

  /** The strictest decision of the rows that may leave. Denied rows are held back. No row left: `superlist:*` decides. */
  private static over(rows: Decision[], all: Decision): Decision {
    if (all.kind === "deny") return all;
    const open = rows.filter((d) => d.kind !== "deny");
    return open.find((d) => d.kind === "ask") ?? open[0] ?? rows[0] ?? all;
  }

  /** Reads what the call needs, from the connection of the request. The data stays in memory until the rules and the owner let it leave. */
  private async look(agent: string, { connection, content }: SuperlistOperation, rows: Rows): Promise<Seen> {
    const { call } = content!;
    const { op } = SUPERLIST_TOOLS[call.tool];
    const needsParents = () => this.d.policy.snapshot().needsParents(agent, op);
    // null: the lists above are not known. Without a rule on a list they change nothing, so Warden does not ask for them.
    const place = async (read: SuperlistReader, id: string, needed: boolean): Promise<Place> => ({ own: id, above: needed ? await read.above(id) : null });
    switch (call.tool) {
      case "superlist_list_lists": return this.d.source.read(connection, async (read) => {
        const { lists, total, truncated } = await read.lists();
        const needed = needsParents();
        const found: Array<{ list: (typeof lists)[number]; place: Place }> = [];
        for (const list of lists) found.push({ list, place: await place(read, list.uuid, needed) });
        return { item: LISTS_ITEM, words: readWords.lists, places: [], list: null, judge: (rules) => {
          const judged = found.map((r) => ({ ...r, decision: rows.tighten(r.list.uuid, rules.read(agent, "search", r.place)) }));
          const open = judged.filter((r) => r.decision.kind !== "deny");
          const withheld = open.length < found.length;
          return { decision: SuperlistFlow.over(judged.map((r) => r.decision), rules.all(agent, "search")),
            data: { lists: open.map((r) => r.list), total: withheld ? null : total, truncated, withheld } };
        } };
      });
      case "superlist_search": return this.d.source.read(connection, async (read) => {
        const hits = await read.search(call.query);
        const needed = needsParents();
        const found: Array<{ hit: (typeof hits)[number]; place: Place }> = [];
        for (const hit of hits) found.push({ hit, place: hit.type === "list" ? await place(read, hit.uuid, needed) : UNKNOWN_PLACE });
        return { item: SEARCH_ITEM, words: readWords.search(call.query), places: [], list: null, judge: (rules) => {
          const judged = found.map((r) => ({ ...r, decision: rows.tighten(r.hit.uuid, rules.read(agent, "search", r.place)) }));
          const open = judged.filter((r) => r.decision.kind !== "deny");
          return { decision: SuperlistFlow.over(judged.map((r) => r.decision), rules.all(agent, "search")),
            data: { results: open.map((r) => r.hit), withheld: open.length < found.length } };
        } };
      });
      case "superlist_get_list": return this.d.source.read(connection, async (read) => {
        const detail = await read.list(call.list);
        const at = await place(read, call.list, needsParents());
        return { item: listUri(call.list), words: readWords.list(detail.list.title, call.list), places: [at], list: detail.list.title, judge: (rules) => {
          const inside = detail.sublists.map((list) => ({ list, decision: rows.tighten(list.uuid, rules.read(agent, "read", { own: list.uuid, above: at.above && [call.list, ...at.above] })) }));
          const sublists = inside.filter((s) => s.decision.kind !== "deny").map((s) => s.list);
          const own = rules.read(agent, "read", at);
          // The answer names the lists inside. An "ask" on one of them asks for the whole answer.
          const ask = own.kind === "allow" ? inside.find((s) => s.decision.kind === "ask")?.decision : undefined;
          return { decision: ask ? { ...ask, reason: `rule: ask (${ask.ruleSource}, a list inside this one)` } : own, data: { list: detail.list, sublists, tasks: detail.tasks, total: detail.total,
            truncated: detail.truncated, withheld: sublists.length < detail.sublists.length } };
        } };
      });
      case "superlist_inbox": return this.d.source.read(connection, async (read) => {
        const { tasks, truncated } = await read.inbox();
        return { item: INBOX, words: readWords.inbox, places: [INBOX_PLACE], list: null,
          judge: (rules) => ({ decision: rules.read(agent, "read", INBOX_PLACE), data: { tasks, truncated, withheld: false } }) };
      });
      case "superlist_get_task": return this.d.source.read(connection, async (read) => {
        const task = await read.task(call.task);
        return { item: taskUri(call.task), words: readWords.task(task.title), places: [UNKNOWN_PLACE], list: null,
          judge: (rules) => ({ decision: rules.read(agent, "read", UNKNOWN_PLACE), data: { task } }) };
      });
      case "superlist_create_task": {
        let at = INBOX_PLACE;
        let name: string | null = null;
        if (call.list !== null) {
          const id = call.list;
          [name, at] = await this.d.source.read(connection, async (read) => [(await read.list(id)).list.title, await place(read, id, needsParents())]);
        }
        return { item: call.list === null ? INBOX : listUri(call.list), words: createWords(call, name), places: [at], list: name,
          judge: (rules) => ({ decision: rules.create(agent, at), data: null }) };
      }
    }
  }

  // ---- delivery -----------------------------------------------------------------------------------

  /** The center of every call. A first call and a resume both end here. */
  private async settle(handle: Call, op: SuperlistOperation, request: PendingRequest | undefined, answer: ItemAnswer | undefined, prompt: boolean): Promise<SuperlistResponse> {
    const { ctx, entry } = handle;
    const agent = ctx.agent.id;
    const content = op.content!;
    const rows = new Rows();
    let seen = await this.look(agent, op, rows);
    handle.assertAuthorized();
    if (!request) {
      op.item = seen.item;
      op.places = seen.places;
      content.words = seen.words;
      content.list = seen.list;
    }
    const { item } = op;
    let { decision } = seen.judge(this.d.policy.snapshot());
    if (!request && decision.kind === "ask") {
      await this.markShared(op);
      handle.assertAuthorized();
      // A rule can change during the lookup, and the list can move. So the rules can only tighten here: an allow needs a new read.
      decision = tightenOnly(decision, seen.judge(this.d.policy.snapshot()).decision).decision;
    }
    if (!request && decision.kind === "ask") {
      const { reason } = decision;
      // One transaction checks the connection and stores the request. The disconnect command removes the sign-in and clears
      // the requests in one transaction too, so no request with its text can appear after that cleanup.
      request = handle.intent(() => {
        if (!this.connected(op)) throw new SuperlistConnectionError();
        return handle.ask({ question: null, items: [{ uri: item, description: generic[op.tool], reason }], payload: op, reuse: op.write && changeOf });
      });
    }
    // No form opens for a request that the shared check closes below.
    if (request && prompt && decision.kind === "ask" && !this.misfit(op, seen.list) && handle.request()?.items[0]?.state === "pending") {
      // Chat cannot approve a change, so a change waits for the owner's own answer.
      const asked = op.write ? changePath(ctx) : approvalPath(ctx);
      const path = op.write && asked === "chat" ? "owner" : asked;
      entry.approval_path = path;
      entry.weak = path === "chat";
      const result = await handle.prompt({ question: this.ownerWords(op), purpose: request.purpose, superlist: { write: op.write },
        items: [{ uri: item, description: generic[op.tool], reason: decision.reason }] });
      if (result.kind === "answered") answer = result.answers[item];
    }

    return handle.exclusive(async () => {
      handle.assertAuthorized();
      // The owner can take a long time to answer, and a list can move or get another name in that time. So Warden reads
      // everything again before it uses the approval. An approval that comes after this read waits for the next call.
      let fresh = !request;
      const state = handle.request()?.items[0]?.state ?? "expired";
      if (answer !== "deny" && (approved(state) || (state === "pending" && (answer === "allow_once" || seen.judge(this.d.policy.snapshot()).decision.kind === "allow")))) {
        seen = await this.look(agent, op, rows);
        fresh = true;
      }

      let data: SuperlistData | null = null;
      /** True: a rule approved the request in this call, and the owner did not. */
      let byRule = false;
      /**
       * The one way to use a request or a rule. It runs in the transaction of the write intent or of the delivery of a read:
       * the shared check, the rules of now, the answer, and the single-use claim. True: the call may write or deliver.
       */
      const use = (ledger: Ledger): SuperlistResponse | boolean => {
        handle.assertAuthorized();
        const stopped = this.stop(handle, op, ledger, seen.list);
        if (stopped) return stopped;
        const now = seen.judge(this.d.policy.snapshot());
        // During a read, the rules can only tighten.
        decision = op.write ? now.decision : tightenOnly(decision, now.decision).decision;
        data = now.data;
        if (!request) return decision.kind === "allow";
        if (decision.kind === "deny") { ledger.deny([item]); return false; }
        if (ledger.request()?.items[0]?.state === "pending") {
          // A rule that now allows the call closes the request too, so no later call delivers it again.
          const given = answer ?? (fresh && decision.kind === "allow" ? "allow_once" as const : undefined);
          const recorded = given !== undefined && ledger.answer({ [item]: given }).length > 0;
          byRule = recorded && !answer;
          if (recorded && answer) {
            entry.items.push({ resource: item, rule: "approval", decision: "ask", approval: given, outcome: given === "deny" ? "denied" : "approved" });
          }
        }
        return fresh && ledger.claim([item]).length === 1;
      };
      /** A transaction that rolls back takes its audit items back too. */
      const whole = <T>(work: () => T): T => {
        const before = entry.items.length;
        try { return work(); } catch (error) { entry.items.length = before; throw error; }
      };

      if (!op.write) {
        return whole(() => handle.commit(() => undefined, (ledger) => {
          const used = use(ledger);
          return typeof used === "object" ? used : this.outcome(handle, op, ledger, decision, used ? data : null);
        }));
      }

      // Step 1 of a create: ONE transaction uses the approval, appends the intent entry and stores the command. When any part
      // fails, it rolls back and Superlist is not called. A call that may not write ends in the same transaction.
      const ended = whole(() => handle.intent((ledger) => {
        const used = use(ledger);
        if (used !== true) return handle.commit(() => undefined, (own) => used || this.outcome(handle, op, own, decision, null));
        const intent: AuditItem[] = [{ resource: item, rule: decision.reason, decision: decision.kind, rule_source: decision.ruleSource, outcome: "intent" }];
        if (request) intent.push({ resource: item, rule: "approval", decision: "ask", outcome: "claimed" });
        ledger.begin({ item: request ? item : null, claimed: request ? [item] : [], byRule: byRule ? [item] : [], resource: item, tool: op.tool, items: intent });
        return null;
      }));
      if (ended) return ended;

      // Step 2: the provider call, one time.
      const sent = await handle.send((sending) => this.d.source.create(content.call as CreateCall, op.connection, sending), refusedCreate,
        (error) => { const cause = reasonOf(error); return cause instanceof UpstreamError ? cause.status : undefined; });
      if ("error" in sent) {
        entry.items.push({ resource: item, rule: decision.reason, decision: decision.kind, rule_source: decision.ruleSource, outcome: "operation_failed" });
        throw new WriteFailure(sent.error, op);
      }

      // Step 3: the result commits with its audit entry. A task that Superlist made is recorded as made, also when the caller is
      // gone. No data goes to that caller. When Warden cannot record it, the claim stays, and a retry is refused as unknown.
      const gone = !handle.authorized;
      let recorded = true;
      const response = handle.result(() => whole(() => handle.commit(() => undefined, (ledger) => {
        if (gone) entry.note = "caller_gone";
        return this.outcome(handle, op, ledger, decision, { created: { task_uuid: sent.value } });
      })), () => { recorded = false; return this.reply({ message: WRITE_UNRECORDED_MESSAGE }); });
      if (gone && recorded) throw new Error("The call is no longer authorized");
      return response;
    });
  }

  /** The audit item and the answer of a call that the rules and the approval decided. `data`: what leaves, or null. */
  private outcome(handle: Call, op: SuperlistOperation, ledger: Ledger, decision: Decision, data: SuperlistData | null): SuperlistResponse {
    const { ctx, entry } = handle;
    const request = ledger.request();
    const state = request?.items[0]?.state;
    const outcome = data ? (op.write ? "written" : "returned") : decision.kind === "deny" || state === "denied" ? "denied"
      : !request ? "not_returned" : state === "pending" || approved(state ?? "") ? "pending" : state === "delivered" ? "already_delivered" : "expired";
    if (outcome === "not_returned") entry.note = "rules_changed";
    entry.items.push({ resource: op.item, rule: decision.reason, decision: decision.kind, rule_source: decision.ruleSource, outcome,
      ...(data ? { content_sha256: sha(op.write ? op.content!.call : data) } : {}) });
    const pending = request && outcome === "pending" ? {
      request_id: request.id, expires_at: request.expires_at, items: [this.agentWords(ctx, op)], message: this.pendingText(ctx, request, op), ...this.d.lifecycle.pendingFields(request),
    } : null;
    const response = this.reply({ status: data || pending ? "ok" : "not_available", superlist: data, pending,
      message: data || pending ? null : outcome === "expired" ? "This request expired. Submit a new request."
        : outcome === "already_delivered" ? "This request was already used. Submit a new request." : "The owner's rules or answer do not let Warden do this now." });
    entry.status = response.status;
    return response;
  }

  /**
   * The agent gets the names only when it must show the request to the owner itself: a read on the chat path. The ID of the list
   * is then always there. Without it, the agent could learn that a list that it must not see has the same name.
   */
  private agentWords(ctx: CallContext, op: SuperlistOperation): string {
    if (approvalPath(ctx) !== "chat" || op.write) return generic[op.tool];
    const words = this.ownerWords(op);
    return op.content?.call.tool === "superlist_get_list" ? approvalReadWords(words, op.content.call.list, op.content.list, false) : words;
  }

  private pendingText(ctx: CallContext, request: PendingRequest, op: SuperlistOperation): string {
    if (approved(request.items[0]?.state ?? "")) return "Approval is saved. Call check_request again to complete delivery.";
    const action = approvalPath(ctx) === "chat" && !op.write ? chatApprovalText() : this.d.lifecycle.ownerText("ownerReview", request);
    return ["Warden needs the owner's approval.", `Request: ${request.id}`, `Agent: ${request.agent}`, `Purpose: ${oneLine(request.purpose, 2000)}`,
      `- ${this.agentWords(ctx, op)}: ${request.items[0]!.reason}`, action].join("\n");
  }
}
