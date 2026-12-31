import { createHash } from "node:crypto";
import { canonicalJson, type AuditArgs } from "../../audit.js";
import { checkShape, NO_EXACT_RULE, type Connector } from "../../application/connector.js";
import { approvalPath, approved, textWithin, type CallContext } from "../../application/context.js";
import type { Call, Ledger, Lifecycle } from "../../application/lifecycle.js";
import { assertWholeRequestItem, ownerBase, pendingItems } from "../../application/owner.js";
import { RateLimit } from "../../application/rate-limit.js";
import { chatApprovalText } from "../../approvals/wording.js";
import type { Config } from "../../config.js";
import type { PendingRequest } from "../../pending.js";
import { tightenOnly } from "../../policy.js";
import { oneLine } from "../../text.js";
import type { Decision, ItemAnswer } from "../../types.js";
import { UpstreamError } from "../../upstream/mcp.js";
import { SUPERLIST_TOOLS } from "./mapping.js";
import { SuperlistFormatError } from "../parse.js";
import type { SuperlistPolicy } from "../policy.js";
import { SuperlistConnectionError } from "../provider.js";
import { reasonOf, SuperlistBlockedError, type SuperlistReader, type SuperlistSource } from "./source.js";
import { itemWords, MAX_QUERY, ownerWords, readWords } from "./summary.js";
import {
  INBOX, INBOX_PLACE, LISTS_ITEM, listUri, normalizeUuid, SEARCH_ITEM, taskUri, UNKNOWN_PLACE,
  type Place, type SuperlistData, type SuperlistResponse,
} from "../types.js";
import type { OpenSuperlistOperation, SuperlistCall, SuperlistOperation, SuperlistTool } from "./types.js";

export interface SuperlistInput { purpose: string; task_id?: string | null }
/** The arguments of an agent, before Warden checks them. */
export type SuperlistRequest =
  | { tool: "superlist_list_lists" } | { tool: "superlist_inbox" }
  | { tool: "superlist_get_list"; list_uuid: string } | { tool: "superlist_get_task"; task_uuid: string }
  | { tool: "superlist_search"; query: string };

const PAYLOAD_VERSION = 1;
const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : canonicalJson(value)).digest("hex");

/** What one call found. It stays in memory for this call only. */
interface Seen {
  places: Place[];
  /** The decision and the data by the given rules, for each row no looser than before in this call. The data leaves only when the call may deliver. */
  judge(rules: SuperlistPolicy): { decision: Decision; data: SuperlistData };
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

/** The one approval item of a call. */
function itemOf(call: SuperlistCall): string {
  switch (call.tool) {
    case "superlist_list_lists": return LISTS_ITEM;
    case "superlist_get_list": return listUri(call.list);
    case "superlist_inbox": return INBOX;
    case "superlist_get_task": return taskUri(call.task);
    case "superlist_search": return SEARCH_ITEM;
  }
}

const isPlace = (value: unknown): value is Place => {
  const p = value as Place | null;
  return !!p && typeof p === "object" && (p.own === null || typeof p.own === "string") && (p.above === null || Array.isArray(p.above));
};
function readPayload(version: number, payload: unknown): SuperlistOperation | null {
  const op = payload as SuperlistOperation | null;
  if (version !== PAYLOAD_VERSION || !op || typeof op !== "object" || op.source !== "superlist" || !Object.hasOwn(SUPERLIST_TOOLS, op.tool)) return null;
  if (op.op !== SUPERLIST_TOOLS[op.tool].op || typeof op.item !== "string") return null;
  if (op.call !== null && (op.call?.tool !== op.tool || op.item !== itemOf(op.call))) return null;
  return typeof op.connection === "string" && Array.isArray(op.places) && op.places.every(isPlace) ? op : null;
}

/** What stays of a finished request (PayloadCodec.finished). The same for a finished one. */
const finishedOperation = ({ listName: _listName, ...op }: SuperlistOperation): SuperlistOperation => ({ ...op, places: [], call: null });
/** The same for a stored row that lost its mark (PendingStore.finishWith). Nothing stays of a payload that Warden cannot read. */
export function finishedPayload(version: number | null, payload: unknown): SuperlistOperation | null {
  const op = version === null ? null : readPayload(version, payload);
  return op && finishedOperation(op);
}

/** The Superlist tools of hosted Warden. All of them are reads. Rules, approvals and the audit log are those of every other source. */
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
      payload: { version: PAYLOAD_VERSION, adopt: () => null, read: readPayload, check: (op, items) => assertWholeRequestItem(items, op.item),
        clearsWithDelivery: true, finished: finishedOperation },
      resume: async (ctx, requestId, answer) => checkShape(await this.resume(ctx, requestId, answer)),
      owner: {
        summary: (request, op) => {
          const state = request.items[0]?.state;
          const open = state === "pending" || approved(state ?? "");
          const named = op.call?.tool === "superlist_get_list" && open && now().toISOString() < request.expires_at;
          const question = named ? ownerWords(op) : readWords(op);
          return {
            ...ownerBase(request), question, operation: { op: op.op, args: op.args },
            items: named ? request.items.map((item) => ({ ...item, description: question })) : request.items,
            // Superlist does not say in which list a task is. No rule on a list can then answer the request.
            [NO_EXACT_RULE]: op.tool === "superlist_get_task",
          };
        },
        review: (request, op, answer, resource) => {
          const selected = pendingItems(request, resource);
          const rules = d.policy.snapshot();
          const denied = op.places.length ? op.places.some((place) => rules.denied(request.agent, op.op, place) !== null)
            : rules.all(request.agent, op.op).kind === "deny";
          return {
            selected,
            answers: () => Object.fromEntries(selected.map((item) => [item.resource, denied ? "deny" : answer])),
            record: (changed, answers) => ({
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

  /** The names of the lists, for the owner's rule form and rule sentences. They stay in memory. No agent gets this answer. */
  async ownerLists(): Promise<{ lists: Array<{ resource: string; name: string }>; truncated: boolean }> {
    const { lists, truncated } = await this.d.source.read(this.d.source.connection(), (read) => read.lists());
    return { lists: lists.map((l) => ({ resource: listUri(l.uuid), name: l.title })), truncated };
  }

  /** The one entry for every Superlist tool. */
  async run(ctx: CallContext, input: SuperlistInput, request: SuperlistRequest): Promise<SuperlistResponse> {
    const call = this.normalize(request);
    // A hash only. Never a query.
    const args: AuditArgs = typeof call !== "string" && call.tool === "superlist_search" ? { query_sha256: sha(call.query) } : {};
    return this.d.lifecycle.run(ctx, this.connector, { tool: request.tool, purpose: input.purpose, taskId: input.task_id ?? null, args }, { work: async (handle) => {
      if (typeof call === "string" || !textWithin(input.purpose, 2000) || (input.task_id != null && input.task_id.length > 200)) {
        handle.entry.note = "invalid_input";
        return this.close(handle, this.reply({ message: typeof call === "string" ? call : "The request is not valid." }));
      }
      const limited = this.limited(handle);
      if (limited) return limited;
      const connection = this.d.source.connection();
      if (connection === null) throw new SuperlistBlockedError("Superlist is not connected.");
      return this.close(handle, await this.settle(handle, { source: "superlist", tool: call.tool, op: SUPERLIST_TOOLS[call.tool].op, item: itemOf(call), args, connection, places: [], call }, undefined, undefined, true));
    }, failure: (handle, error) => {
      // A caller that is gone gets the error. No answer goes to it.
      if (ctx.signal?.aborted) throw error;
      return this.close(handle, this.failed(handle, error));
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
      handle.adopt(request);
      Object.assign(entry, { purpose: request.purpose, task_id: request.task_id, args: op.args });
      const limited = this.limited(handle);
      if (limited) return { ...limited, items: [] as [] };
      const state = request.items[0]?.state ?? "expired";
      const { call } = op;
      if (!call || (state !== "pending" && !approved(state))) return done(handle, this.finished(handle, op, state));
      if (answer === "deny") return done(handle, this.refuse(handle, op));
      // An approval for one account never reads another one. This closes the request before any call to Superlist.
      if (!this.connected(op)) return done(handle, handle.commit(() => undefined, (ledger) => this.stale(handle, op, ledger)));
      return done(handle, await this.settle(handle, { ...op, call }, request, answer, !chat));
    }, failure: (handle, error) => {
      if (ctx.signal?.aborted) throw error;
      return done(handle, this.failed(handle, error));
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
    }
  }

  // ---- answers ------------------------------------------------------------------------------------

  private reply(p: Partial<SuperlistResponse>): SuperlistResponse {
    return { status: "not_available", source: "superlist", untrusted: true, superlist: null, pending: null, retry_after_s: null, message: null, ...p };
  }

  /** The end of every call. A call whose transaction appended its entry passes through. */
  private close(handle: Call, response: SuperlistResponse): SuperlistResponse {
    return handle.close(response, () => this.reply({ message: "Superlist is not available now." }));
  }

  private limited(handle: Call): SuperlistResponse | null {
    const wait = this.limiter.take(handle.agent);
    if (!wait) return null;
    handle.entry.note = "rate_limited";
    return this.close(handle, this.reply({ status: "rate_limited", retry_after_s: wait, message: `Too many Superlist calls. Wait ${wait} seconds.` }));
  }

  /** Maps a failure to an answer. No upstream text or secret reaches the agent or the audit log. */
  private failed(handle: Call, failure: unknown): SuperlistResponse {
    const { entry } = handle;
    const error = reasonOf(failure);
    if (error instanceof UpstreamError && error.status === 429) {
      entry.note = "rate_limited_upstream";
      return this.reply({ status: "rate_limited", retry_after_s: Math.max(1, Math.ceil(error.retryAfterMs / 1000)), message: "Superlist is busy. Try again after the wait." });
    }
    if (error instanceof SuperlistConnectionError) {
      entry.note = "connection_changed";
      return this.reply({ message: "The Superlist connection changed during the call. Nothing was returned." });
    }
    if (error instanceof SuperlistBlockedError) {
      entry.note = "blocked";
      return this.reply({ message: "Superlist is not ready. Tell the owner to check the Superlist connection in Warden." });
    }
    entry.note = error instanceof SuperlistFormatError ? "unreadable_response" : "operation_failed";
    return this.reply({ status: "upstream_error", message: "Superlist is not available now. Tell the owner." });
  }

  /** True while the account of the request is still the connected one. No sign-in, or an unreadable one, is no proof. */
  private connected(op: SuperlistOperation): boolean {
    try { return this.d.source.connection() === op.connection; } catch { return false; }
  }

  /** The request belongs to another connection. It closes, in the transaction of the caller. */
  private stale(handle: Call, op: SuperlistOperation, ledger: Ledger): SuperlistResponse {
    if (!handle.requestId) throw new SuperlistConnectionError();
    ledger.deny([op.item]);
    handle.entry.items.push({ resource: op.item, rule: "approval", decision: "deny", outcome: "denied" });
    handle.entry.note = "connection_changed";
    handle.entry.status = "not_available";
    return this.reply({ message: "The Superlist connection changed after the request. Warden closed the request. Submit a new one." });
  }

  /** A request that no answer can open again. */
  private finished(handle: Call, op: SuperlistOperation, state: string): SuperlistResponse {
    // An approval on a request without its content cannot run: the content went at its delivery.
    const outcome = state === "delivered" || approved(state) ? "already_delivered" : state === "expired" ? "expired" : "denied";
    handle.entry.items.push({ resource: op.item, rule: "approval", decision: outcome === "denied" ? "deny" : "ask", outcome });
    return this.reply({ message: outcome === "denied" ? "The owner did not approve this request."
      : outcome === "expired" ? "This request expired. Submit a new request." : "This request was already used. Submit a new request." });
  }

  /** The owner said no in the agent's chat. It needs no call to Superlist. */
  private refuse(handle: Call, op: SuperlistOperation): SuperlistResponse {
    return handle.commit(() => undefined, (ledger) => {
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
  private async look(agent: string, { connection, call, op }: OpenSuperlistOperation, rows: Rows): Promise<Seen> {
    const needsParents = () => this.d.policy.snapshot().needsParents(agent, op);
    // null: the lists above are not known. Without a rule on a list they change nothing, so Warden does not ask for them.
    const place = async (read: SuperlistReader, id: string, needed: boolean): Promise<Place> => ({ own: id, above: needed ? await read.above(id) : null });
    switch (call.tool) {
      case "superlist_list_lists": return this.d.source.read(connection, async (read) => {
        const { lists, total, truncated } = await read.lists();
        const needed = needsParents();
        const found: Array<{ list: (typeof lists)[number]; place: Place }> = [];
        for (const list of lists) found.push({ list, place: await place(read, list.uuid, needed) });
        return { places: [], judge: (rules) => {
          const judged = found.map((r) => ({ ...r, decision: rows.tighten(r.list.uuid, rules.read(agent, op, r.place)) }));
          const open = judged.filter((r) => r.decision.kind !== "deny");
          const withheld = open.length < found.length;
          return { decision: SuperlistFlow.over(judged.map((r) => r.decision), rules.all(agent, op)),
            data: { lists: open.map((r) => r.list), total: withheld ? null : total, truncated, withheld } };
        } };
      });
      case "superlist_search": return this.d.source.read(connection, async (read) => {
        const hits = await read.search(call.query);
        const needed = needsParents();
        const found: Array<{ hit: (typeof hits)[number]; place: Place }> = [];
        for (const hit of hits) found.push({ hit, place: hit.type === "list" ? await place(read, hit.uuid, needed) : UNKNOWN_PLACE });
        return { places: [], judge: (rules) => {
          const judged = found.map((r) => ({ ...r, decision: rows.tighten(r.hit.uuid, rules.read(agent, op, r.place)) }));
          const open = judged.filter((r) => r.decision.kind !== "deny");
          return { decision: SuperlistFlow.over(judged.map((r) => r.decision), rules.all(agent, op)),
            data: { results: open.map((r) => r.hit), withheld: open.length < found.length } };
        } };
      });
      case "superlist_get_list": return this.d.source.read(connection, async (read) => {
        const detail = await read.list(call.list);
        const at = await place(read, call.list, needsParents());
        return { places: [at], judge: (rules) => {
          const inside = detail.sublists.map((list) => ({ list, decision: rows.tighten(list.uuid, rules.read(agent, op, { own: list.uuid, above: at.above && [call.list, ...at.above] })) }));
          const sublists = inside.filter((s) => s.decision.kind !== "deny").map((s) => s.list);
          const own = rules.read(agent, op, at);
          // The answer names the lists inside. An "ask" on one of them asks for the whole answer.
          const ask = own.kind === "allow" ? inside.find((s) => s.decision.kind === "ask")?.decision : undefined;
          return { decision: ask ? { ...ask, reason: `rule: ask (${ask.ruleSource}, a list inside this one)` } : own, data: { list: detail.list, sublists, tasks: detail.tasks, total: detail.total,
            truncated: detail.truncated, withheld: sublists.length < detail.sublists.length } };
        } };
      });
      case "superlist_inbox": return this.d.source.read(connection, async (read) => {
        const { tasks, truncated } = await read.inbox();
        return { places: [INBOX_PLACE], judge: (rules) => ({ decision: rules.read(agent, op, INBOX_PLACE), data: { tasks, truncated, withheld: false } }) };
      });
      case "superlist_get_task": return this.d.source.read(connection, async (read) => {
        const task = await read.task(call.task);
        return { places: [UNKNOWN_PLACE], judge: (rules) => ({ decision: rules.read(agent, op, UNKNOWN_PLACE), data: { task } }) };
      });
    }
  }

  // ---- delivery -----------------------------------------------------------------------------------

  /** The center of every call. A first call and a resume both end here. */
  private async settle(handle: Call, op: OpenSuperlistOperation, request: PendingRequest | undefined, answer: ItemAnswer | undefined, prompt: boolean): Promise<SuperlistResponse> {
    const { ctx, entry } = handle;
    const agent = ctx.agent.id;
    const { item } = op;
    const words = readWords(op);
    const rows = new Rows();
    let seen = await this.look(agent, op, rows);
    handle.assertAuthorized();
    const initial = seen.judge(this.d.policy.snapshot());
    let { decision } = initial;
    if (!request && decision.kind === "ask") {
      // No await comes between this check and the stored request.
      if (!this.connected(op)) throw new SuperlistConnectionError();
      op.places = seen.places;
      if (initial.data.list) {
        const name = oneLine(initial.data.list.title, 500);
        if (name) op.listName = name;
      }
      request = handle.ask({ question: null, items: [{ uri: item, description: itemWords(item), reason: decision.reason }], payload: op });
    }
    // No form opens for a request that the delivery closes below.
    if (request && prompt && decision.kind === "ask" && this.connected(op) && handle.request()?.items[0]?.state === "pending") {
      entry.approval_path = approvalPath(ctx);
      entry.weak = entry.approval_path === "chat";
      const result = await handle.prompt({ question: words, purpose: request.purpose, superlist: { write: false },
        items: [{ uri: item, description: words, reason: decision.reason }] });
      if (result.kind === "answered") answer = result.answers[item];
    }

    return handle.exclusive(async () => {
      handle.assertAuthorized();
      // The owner can take a long time to answer, and a list can move in that time. So Warden reads everything again before
      // it uses the approval. An approval that comes after this read waits for the next call.
      let fresh = !request;
      const state = handle.request()?.items[0]?.state ?? "expired";
      if (request && answer !== "deny" && (approved(state) || (state === "pending" && (answer === "allow_once" || seen.judge(this.d.policy.snapshot()).decision.kind === "allow")))) {
        seen = await this.look(agent, op, rows);
        fresh = true;
      }
      const items = entry.items.length;
      try {
        // One transaction: the connection, the rules of now, the answer, the single-use claim and the audit entry.
        return handle.commit(() => undefined, (ledger) => {
          handle.assertAuthorized();
          if (!this.connected(op)) return this.stale(handle, op, ledger);
          const now = seen.judge(this.d.policy.snapshot());
          // During a read, the rules can only tighten.
          decision = tightenOnly(decision, now.decision).decision;
          return this.outcome(handle, op, ledger, decision, this.mayDeliver(handle, op, ledger, decision, fresh, request !== undefined, answer) ? now.data : null);
        });
      } catch (error) {
        // A transaction that rolls back takes its audit items back too.
        entry.items.length = items;
        throw error;
      }
    });
  }

  /** Uses the request, or the rule when there is no request. True: the data of this call may leave. */
  private mayDeliver(handle: Call, op: SuperlistOperation, ledger: Ledger, decision: Decision, fresh: boolean, asked: boolean, answer: ItemAnswer | undefined): boolean {
    if (!asked) return decision.kind === "allow";
    if (decision.kind === "deny") { ledger.deny([op.item]); return false; }
    if (ledger.request()?.items[0]?.state === "pending") {
      // A rule that now allows the call closes the request too, so no later call delivers it again.
      const given = answer ?? (fresh && decision.kind === "allow" ? "allow_once" as const : undefined);
      const recorded = given !== undefined && ledger.answer({ [op.item]: given }).length > 0;
      if (recorded && answer) {
        handle.entry.items.push({ resource: op.item, rule: "approval", decision: "ask", approval: given, outcome: given === "deny" ? "denied" : "approved" });
      }
    }
    return fresh && ledger.claim([op.item]).length === 1;
  }

  /** The audit item and the answer of a call that the rules and the approval decided. `data`: what leaves, or null. */
  private outcome(handle: Call, op: SuperlistOperation, ledger: Ledger, decision: Decision, data: SuperlistData | null): SuperlistResponse {
    const { ctx, entry } = handle;
    const request = ledger.request();
    const state = request?.items[0]?.state;
    const outcome = data ? "returned" : decision.kind === "deny" || state === "denied" ? "denied"
      : !request ? "not_returned" : state === "pending" || approved(state ?? "") ? "pending" : state === "delivered" ? "already_delivered" : "expired";
    if (outcome === "not_returned") entry.note = "rules_changed";
    entry.items.push({ resource: op.item, rule: decision.reason, decision: decision.kind, rule_source: decision.ruleSource, outcome,
      ...(data ? { content_sha256: sha(data) } : {}) });
    const pending = request && outcome === "pending" ? {
      request_id: request.id, expires_at: request.expires_at, items: [readWords(op)], message: this.pendingText(ctx, request, op), ...this.d.lifecycle.pendingFields(request),
    } : null;
    const response = this.reply({ status: data || pending ? "ok" : "not_available", superlist: data, pending,
      message: data || pending ? null : outcome === "expired" ? "This request expired. Submit a new request."
        : outcome === "already_delivered" ? "This request was already used. Submit a new request." : "The owner's rules or answer do not let Warden do this now." });
    entry.status = response.status;
    return response;
  }

  private pendingText(ctx: CallContext, request: PendingRequest, op: SuperlistOperation): string {
    if (approved(request.items[0]?.state ?? "")) return "Approval is saved. Call check_request again to complete delivery.";
    const action = approvalPath(ctx) === "chat" ? chatApprovalText() : this.d.lifecycle.ownerText("ownerReview", request);
    return ["Warden needs the owner's approval.", `Request: ${request.id}`, `Agent: ${request.agent}`, `Purpose: ${oneLine(request.purpose, 2000)}`,
      `- ${readWords(op)}: ${request.items[0]!.reason}`, action].join("\n");
  }
}
