import { mediaType, safeName, type AttachmentBackend, type AttachmentHandleStore, type AttachmentOut, type HandleRow } from "../attachments.js";
import type { AuditEntry, AuditItem } from "../audit.js";
import type { Connector } from "../application/connector.js";
import { approvalPath, approved, intWithin, textWithin, type CallContext } from "../application/context.js";
import type { Call, CallOpening, Lifecycle } from "../application/lifecycle.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../application/owner.js";
import type { Config } from "../config.js";
import type { PendingRequest } from "../pending.js";
import type { ItemAnswer, PendingInfo, ResourceDecision } from "../types.js";
import { auditArgsOf, describeNeed, describeOperation } from "./operation.js";
import type { MessagePolicy, MessagePolicyInput } from "./policy.js";
import { normalize, parseQuery, QueryValidationError } from "./query.js";
import { parseTimeArg, parseWindow } from "./time.js";
import {
  CHAT_URI, MESSAGE_URI, MESSAGE_QUERY_ITEM, SourceUnavailableError, chatOfMessage, isEmailOperation, isQueryOperation, isV2Operation,
  type AuditArgs, type ChatCandidate, type ChatRef, type ChatResult, type Message, type MessageResponse,
  type MessageOperation, type MessageSource, type Operation, type QueryOperation, type StoredQuery,
} from "./types.js";
import { chatApprovalText, nativeApprovalText } from "../approvals/wording.js";

const GENERIC_ITEM = { uri: MESSAGE_QUERY_ITEM, description: "WhatsApp query", reason: "Approval required." };
export interface SearchInput {
  query: string; chat?: string; from?: string; since?: string; until?: string; limit?: number;
  purpose: string; task_id?: string | null;
}
export interface ReadInput {
  chat?: string; around?: string; since?: string; until?: string; limit?: number;
  purpose: string; task_id?: string | null;
}
export interface DigestInput {
  window: string; include_archived?: boolean; per_chat?: number;
  purpose: string; task_id?: string | null;
}
interface Dependencies {
  source: MessageSource;
  policy: Pick<MessagePolicy, "decide" | "requiresQueryApproval">;
  config: Config;
  /** without a store the flow issues no attachment handles. */
  attachments?: AttachmentHandleStore;
  now?: () => Date;
  /** The shared request lifecycle: the approval store, the purpose check, the audit log and the delivery transaction. */
  lifecycle: Lifecycle;
  /** False while the WhatsApp reader is not set up. The default is true. */
  available?: () => boolean;
}
interface Candidate {
  chat: ChatRef; count: number; firstAt: string | null; lastAt: string | null; more: boolean; messages: Message[];
}
/** One tool call. `call` is the lifecycle's handle; `ctx` and `entry` are its context and its audit entry. */
interface Frame {
  call: Call;
  ctx: CallContext;
  entry: AuditEntry;
  op?: MessageOperation;
  purposeFit: number | null;
  direct: string[];
  /** Whole-request authority can authorize an empty result without a current chat. */
  directAuthority?: "source" | string;
  results: Map<string, Candidate>;
  refs: Map<string, ChatRef>;
  queryReady: boolean;
  preparedItems: string[];
  answers: Record<string, ItemAnswer>;
}
/**
 * A WhatsApp payload: a query request (version 2, no source), or a row from before the query approval (no version, one item for each chat).
 * Every other connector marks its payload with a source, so this check claims no row of another connector.
 */
const isStored = (value: unknown): value is MessageOperation => {
  if (!value || typeof value !== "object") return false;
  const v = value as { op?: unknown; source?: unknown; version?: unknown };
  return (v.op === "search" || v.op === "read" || v.op === "digest") && v.source === undefined && (v.version === undefined || v.version === 2);
};
const queryOf = (op: MessageOperation): StoredQuery => {
  if (isEmailOperation(op)) throw new Error("An email operation cannot use the WhatsApp source.");
  return isQueryOperation(op) ? op.query : op;
};
const publicArgs = (input: object, keys: string[]): AuditArgs => Object.fromEntries(keys
  .filter((key) => Object.hasOwn(input, key) && (input as Record<string, unknown>)[key] !== undefined)
  .map((key) => [key, (input as Record<string, string | number | boolean | null>)[key]!]));

function group(messages: Message[], refs: Map<string, ChatRef>): Candidate[] {
  const out = new Map<string, Candidate>();
  for (const message of messages) {
    const chat = refs.get(message.chat);
    if (!chat) continue;
    let candidate = out.get(message.chat);
    if (!candidate) {
      candidate = { chat, count: 0, firstAt: message.at, lastAt: message.at, more: false, messages: [] };
      out.set(message.chat, candidate);
    }
    candidate.messages.push(message);
    candidate.count++;
    candidate.firstAt = message.at;
  }
  return [...out.values()];
}
function toResult(c: Candidate, approval: { count: number | null; fresh: number } | undefined, attachments: (m: Message) => AttachmentOut[] | undefined): ChatResult {
  return {
    chat: c.chat.uri, name: c.chat.name, kind: c.chat.kind, count: c.count, delivered_count: c.messages.length,
    first_at: c.firstAt, last_at: c.lastAt, more: c.more,
    approved_count: approval?.count ?? null, new_since_request: approval?.fresh ?? null,
    messages: c.messages.map((m) => {
      const list = attachments(m);
      return { uri: m.uri, from: m.from, at: m.at, text: m.text, ...(list ? { attachments: list } : {}) };
    }),
  };
}

declare module "../application/connector.js" {
  /** The fields that this connector adds to a check_request answer. */
  interface CheckFields extends Pick<MessageResponse, "source" | "untrusted" | "chats" | "candidates"> {}
}

/** permission covers query facts, including absence and private metadata. */
export class MessageFlow {
  private readonly now: () => Date;
  /** The connector value that the lifecycle knows (plan 3.7). The methods of this class are its tool handlers. */
  readonly connector: Connector<MessageOperation>;
  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? (() => new Date());
    const policy = deps.policy;
    this.connector = deps.lifecycle.register<Connector<MessageOperation>>({
      id: "whatsapp", get source() { return deps.source.name; }, needsPurpose: true,
      tools: [
        { name: "search_messages", handler: (ctx, input: SearchInput) => this.search(ctx, input) },
        { name: "get_messages", handler: (ctx, input: ReadInput) => this.read(ctx, input) },
        { name: "message_digest", handler: (ctx, input: DigestInput) => this.digest(ctx, input) },
      ],
      available: () => deps.available?.() ?? true,
      payload: { version: 2, check: (_op, items) => assertWholeRequestItem(items, MESSAGE_QUERY_ITEM), adopt: (stored) => isStored(stored) ? stored : null, read: (version, payload) => version === 2 && isStored(payload) ? payload : null },
      // check_request has an `items` key. This connector returns its data in its own fields, so the key is empty.
      resume: async (ctx, requestId, answer) => ({ ...(await this.resume(ctx, requestId, answer)), items: [] }),
      owner: {
        // The owner list shows the public summary of the query and one generic item. The two null keys are part of the printed shape.
        summary: (request, op) => ({ ...ownerBase(request), question: describeOperation(op), operation: { op: op.op, args: isV2Operation(op) ? op.publicArgs : {} }, granola: null, notion: null,
          items: [{ resource: MESSAGE_QUERY_ITEM, description: "WhatsApp query", reason: "Allow one response to this query.",
            state: request.items.find((item) => item.state === "pending")?.state ?? request.items[0]?.state ?? "expired", count: null }] }),
        review: (request, op, answer, resource) => wholeRequestReview({ request, answer, resource, item: MESSAGE_QUERY_ITEM,
          what: "WhatsApp query", question: `${op.op} WhatsApp messages`, source: "whatsapp", args: auditArgsOf(op),
          // A row from before the query approval has one item for each chat. A chat that a rule now denies is denied. The purpose fit is unknown here.
          ...(isV2Operation(op) ? {} : { answers: (selected) => {
            const decisions = policy.decide({ agent: request.agent, operation: op.op, purpose: request.purpose, taskId: request.task_id,
              need: describeNeed(op), purposeFit: null, chats: selected.map((item) => item.resource) });
            return Object.fromEntries(selected.map((item) => {
              const matches = decisions.filter((decision) => decision.resource === item.resource);
              return [item.resource, matches.length === 1 && matches[0]!.kind !== "deny" ? answer : "deny"];
            }));
          } }) }),
      },
    });
  }

  /** One tool call through the lifecycle: it ends with a committed audit entry, or with the empty answer. */
  private run(ctx: CallContext, opening: CallOpening, work: (frame: Frame) => Promise<MessageResponse>): Promise<MessageResponse> {
    let frame: Frame | undefined;
    const of = (call: Call): Frame => frame ??= { call, ctx: call.ctx, entry: call.entry, purposeFit: null, direct: [], results: new Map(), refs: new Map(),
      queryReady: false, preparedItems: [], answers: Object.create(null) };
    return this.deps.lifecycle.run(ctx, this.connector, opening, { work: (call) => work(of(call)), failure: (call, error) => this.failed(of(call), error), unavailable: () => this.empty() });
  }

  async search(ctx: CallContext, input: SearchInput): Promise<MessageResponse> {
    return this.run(ctx, { tool: "search_messages", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      const now = this.now();
      const since = input.since !== undefined ? parseTimeArg(input.since, now) : null;
      const until = input.until !== undefined ? parseTimeArg(input.until, now) : null;
      const limit = input.limit ?? 20;
      if (!this.validCommon(input) || !textWithin(input.query, 500) || !intWithin(limit, 50) ||
          (input.chat !== undefined && !textWithin(input.chat, 200)) || (input.from !== undefined && !textWithin(input.from, 200)) ||
          (input.since !== undefined && !since) || (input.until !== undefined && !until) || (since && until && since > until)) return this.invalid(frame);
      try { if (!parseQuery(input.query).length) return this.invalid(frame); }
      catch (error) { if (error instanceof QueryValidationError) return this.invalid(frame, error.message); throw error; }
      const query: StoredQuery = { op: "search", query: input.query, chat: input.chat ?? null, from: input.from ?? null,
        since: since?.toISOString() ?? null, until: until?.toISOString() ?? null, limit };
      return this.initial(frame, query, publicArgs(input, ["query", "chat", "from", "since", "until", "limit"]), input.chat);
    });
  }

  async read(ctx: CallContext, input: ReadInput): Promise<MessageResponse> {
    return this.run(ctx, { tool: "get_messages", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      const now = this.now();
      const since = input.since !== undefined ? parseTimeArg(input.since, now) : null;
      const until = input.until !== undefined ? parseTimeArg(input.until, now) : null;
      const limit = input.limit ?? 30;
      if (!this.validCommon(input) || !intWithin(limit, 100) || (input.chat === undefined && input.around === undefined) ||
          (input.chat !== undefined && !textWithin(input.chat, 200)) ||
          (input.around !== undefined && (typeof input.around !== "string" || !MESSAGE_URI.test(input.around))) ||
          (input.since !== undefined && !since) || (input.until !== undefined && !until) || (since && until && since > until)) return this.invalid(frame);
      const selector = input.chat ?? chatOfMessage(input.around!)!;
      const query: StoredQuery = { op: "read", chat: selector, around: input.around ?? null,
        since: since?.toISOString() ?? null, until: until?.toISOString() ?? null, limit };
      return this.initial(frame, query, publicArgs(input, ["chat", "around", "since", "until", "limit"]), selector);
    });
  }

  async digest(ctx: CallContext, input: DigestInput): Promise<MessageResponse> {
    return this.run(ctx, { tool: "message_digest", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      const start = typeof input.window === "string" ? parseWindow(input.window, this.now()) : null;
      const includeArchived = input.include_archived ?? true;
      const perChat = input.per_chat ?? 50;
      if (!this.validCommon(input) || !start || typeof includeArchived !== "boolean" || !intWithin(perChat, 200)) return this.invalid(frame);
      return this.initial(frame, { op: "digest", since: start.toISOString(), include_archived: includeArchived, per_chat: perChat },
        publicArgs(input, ["window", "include_archived", "per_chat"]));
    });
  }

  private async initial(frame: Frame, query: StoredQuery, args: AuditArgs, selector?: string): Promise<MessageResponse> {
    const op: QueryOperation = { version: 2, op: query.op, query, publicArgs: args, scope: [], output: "messages" };
    frame.op = op;
    frame.entry.args = auditArgsOf(op);
    frame.entry.question = query.op === "search" ? query.query : null;
    const exact = selector && CHAT_URI.test(selector) ? selector : undefined;
    // An explicit URI deny depends on the supplied URI and static policy, not discovered data.
    if (exact && this.decide(frame, [exact], null).get(exact)?.kind === "deny") {
      this.item(frame, this.decide(frame, [exact], null).get(exact)!, "denied");
      return this.finish(frame);
    }
    // The lifecycle runs the purpose check. The fit goes to the policy, which can only keep a rule result or make it stricter.
    frame.purposeFit = await frame.call.purpose(describeNeed(op));
    // Inventory is private. No availability/count/message query runs before authorization.
    const inventory = await this.deps.source.listChats({ includeArchived: true });
    frame.call.assertAuthorized();
    const decisions = this.decide(frame, inventory.map((chat) => chat.uri));
    let selected = inventory.filter((chat) => decisions.get(chat.uri)?.kind !== "deny");
    if (selector) {
      if (exact) selected = selected.filter((chat) => chat.uri === exact);
      else {
        const needle = normalize(selector.trim());
        const full = selected.filter((chat) => normalize(chat.name) === needle);
        selected = full.length ? full : selected.filter((chat) => normalize(chat.name).startsWith(needle));
      }
    }
    if (query.op === "read" && query.around) selected = selected.filter((chat) => chat.uri === chatOfMessage(query.around!));
    op.output = selector && selected.length > 1 ? "clarify" : "messages";
    const sourceNeedsApproval = this.deps.policy.requiresQueryApproval(this.policyInput(frame));
    const needsApproval = exact ? this.decide(frame, [exact]).get(exact)?.kind !== "allow" : sourceNeedsApproval;
    // A raw name needs authority over name resolution itself. Exact chat grants do not grant that authority.
    const isName = selector !== undefined && !exact;
    frame.direct = isName && needsApproval ? [] : selected.filter((chat) => decisions.get(chat.uri)?.kind === "allow").map((chat) => chat.uri);
    if (!needsApproval) frame.directAuthority = exact ?? "source";
    op.scope = needsApproval ? selected.filter((chat) => !frame.direct.includes(chat.uri)).map((chat) => chat.uri) : [];
    if (needsApproval && approvalPath(frame.ctx) !== "none") {
      frame.call.ask({ question: describeOperation(op), items: [GENERIC_ITEM], payload: op });
      await this.prompt(frame);
    }
    return this.complete(frame);
  }

  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<MessageResponse> {
    return this.run(ctx, { tool: answer === undefined ? "check_request" : "approve_request", purpose: null, taskId: null }, async (frame) => {
      if (!textWithin(requestId, 100) || (answer !== undefined && (!ctx.agent.chat_approval || !["allow_once", "deny"].includes(answer)))) return this.invalid(frame);
      const request = frame.call.stored(requestId);
      const stored = frame.call.payloadOf<MessageOperation>(request);
      if (!request || request.agent !== ctx.agent.id || !stored ||
          request.approval_mode !== ctx.agent.approval_mode || (answer !== undefined && request.approval_mode === "owner")) return this.finish(frame);
      frame.op = stored;
      frame.call.adopt(request);
      Object.assign(frame.entry, { purpose: request.purpose, task_id: request.task_id,
        question: queryOf(stored).op === "search" ? (queryOf(stored) as Extract<StoredQuery, { op: "search" }>).query : null,
        args: auditArgsOf(stored) });
      if (answer !== undefined) {
        frame.entry.approval_path = "chat";
        frame.entry.weak = true;
        frame.answers = Object.fromEntries(request.items.filter((item) => item.state === "pending").map((item) => [item.resource, answer]));
      } else await this.prompt(frame);
      return this.complete(frame);
    });
  }

  private validCommon(input: { purpose: unknown; task_id?: unknown }): boolean {
    return textWithin(input.purpose, 2000) && (input.task_id === undefined || input.task_id === null || (typeof input.task_id === "string" && input.task_id.length <= 200));
  }
  private invalid(frame: Frame, message: string | null = null): MessageResponse {
    frame.entry.note = "invalid_input";
    return { ...this.finish(frame), message };
  }
  private policyInput(frame: Frame, purposeFit = frame.purposeFit): Omit<MessagePolicyInput, "chats"> {
    return { agent: frame.ctx.agent.id, operation: frame.op!.op, purpose: frame.entry.purpose ?? "", taskId: frame.entry.task_id,
      need: describeNeed(frame.op!), purposeFit };
  }
  private decide(frame: Frame, chats: string[], purposeFit = frame.purposeFit): Map<string, ResourceDecision> {
    if (!frame.op || !chats.length) return new Map();
    const decisions = this.deps.policy.decide({ ...this.policyInput(frame, purposeFit), chats });
    return new Map(chats.map((uri) => {
      const matches = decisions.filter((decision) => decision.resource === uri);
      const decision = matches.length === 1 && ["allow", "ask", "deny"].includes(matches[0]!.kind) ? matches[0]! :
        { resource: uri, kind: "deny" as const, reason: "policy decision unavailable", ruleSource: "default" as const };
      return [uri, decision];
    }));
  }
  private item(frame: Frame, decision: ResourceDecision, outcome: string, count?: number): AuditItem {
    let item = frame.entry.items.find((item) => item.resource === decision.resource);
    if (!item) { item = { resource: decision.resource, rule: decision.reason, decision: decision.kind, outcome, delivered_count: 0 }; frame.entry.items.push(item); }
    Object.assign(item, { rule: decision.reason, rule_source: decision.ruleSource, decision: decision.kind, outcome });
    if (count !== undefined) item.count = count;
    return item;
  }
  private genericAudit(frame: Frame, outcome: string): AuditItem {
    return this.item(frame, { resource: MESSAGE_QUERY_ITEM, kind: "ask", ruleSource: "default", reason: "query approval" }, outcome);
  }
  /** An error of a tool call: one failure entry that delivers nothing, and the empty answer. No result leaves without an audit entry. */
  private failed(frame: Frame, error: unknown): MessageResponse {
    frame.entry.status = "not_available";
    frame.entry.note = error instanceof SourceUnavailableError ? "source_unavailable" : "operation_failed";
    if (frame.entry.args && frame.op) frame.entry.args = auditArgsOf(frame.op);
    frame.entry.items = frame.entry.items.map(({ approval, ...item }) => ({ ...item, delivered_count: 0,
      outcome: item.decision === "deny" ? "denied" : "operation_failed",
      ...(item.new_since_request !== undefined ? { new_since_request: 0 } : {}), ...(approval ? { ignored_answer: approval } : {}) }));
    return frame.call.fail(this.empty());
  }
  private empty(): MessageResponse { return { status: "not_available", source: this.deps.source.name, untrusted: true, chats: [], pending: null, message: null }; }

  private async prompt(frame: Frame): Promise<void> {
    frame.call.assertAuthorized();
    if (!frame.call.requestId) return;
    const request = frame.call.request();
    const op = frame.call.payloadOf<MessageOperation>(request);
    const path = approvalPath(frame.ctx);
    if (!request || !op || request.agent !== frame.ctx.agent.id || path === "none") return;
    frame.entry.approval_path = path;
    frame.entry.weak = path === "chat";
    if (request.approval_mode === "owner" || request.approval_mode === "native" || !request.items.some((item) => item.state === "pending")) return;
    const result = await frame.call.prompt({
      question: describeOperation(op, "client"), purpose: request.purpose, items: [GENERIC_ITEM],
      messages: { operation: op.op, fieldLimit: 1, query: true } });
    if (result.kind === "answered") {
      const answer = result.answers[MESSAGE_QUERY_ITEM];
      if (answer !== undefined) frame.answers = Object.fromEntries(request.items.filter((item) => item.state === "pending")
        .map((item) => [item.resource, answer === "allow_once" ? "allow_once" : "deny"]));
      // The call takes its place in the request's queue in the continuation that received the answer.
      frame.call.reserve();
    }
  }
  private complete(frame: Frame): Promise<MessageResponse> {
    return frame.call.exclusive(async () => { await this.prepare(frame); return this.finish(frame); });
  }
  private eligible(request: PendingRequest, frame: Frame): string[] {
    return request.items.filter((item) => approved(item.state) || (item.state === "pending" && frame.answers[item.resource] === "allow_once"))
      .map((item) => item.resource);
  }
  private authorizedScope(frame: Frame, preparedItems: string[]): { scope: string[]; eligible: string[] } {
    frame.call.assertAuthorized();
    const op = frame.op!;
    const request = frame.call.request();
    if (request && (request.agent !== frame.ctx.agent.id || request.approval_mode !== frame.ctx.agent.approval_mode)) {
      throw new Error("The approval authority changed.");
    }
    const eligible = request ? this.eligible(request, frame).filter((uri) => preparedItems.includes(uri)) : [];
    const pendingScope = eligible.length ? (isQueryOperation(op) ? op.scope : eligible) : [];
    const query = queryOf(op);
    const selector = query.op === "digest" ? null : query.chat;
    const direct = selector && !CHAT_URI.test(selector) && this.deps.policy.requiresQueryApproval(this.policyInput(frame)) ? [] : frame.direct;
    const scope = [...new Set([...direct, ...pendingScope])];
    const decisions = this.decide(frame, scope);
    return { eligible, scope: scope.filter((uri) => decisions.get(uri)?.kind !== "deny" &&
      (!direct.includes(uri) || decisions.get(uri)?.kind === "allow")) };
  }
  private async prepare(frame: Frame): Promise<void> {
    frame.call.assertAuthorized();
    if (!frame.op) return;
    const request = frame.call.request();
    const eligible = request ? this.eligible(request, frame) : [];
    if (!eligible.length && !frame.direct.length && frame.directAuthority === undefined) return;
    frame.refs = new Map((await this.deps.source.listChats({ includeArchived: true })).map((chat) => [chat.uri, chat]));
    // Each source call uses authority rechecked after the last await. Only authority
    // observed before preparation can be claimed by this response.
    const currentScope = () => this.authorizedScope(frame, eligible).scope.filter((uri) => frame.refs.has(uri));
    const prepared = this.authorizedScope(frame, eligible).eligible;
    if (!isQueryOperation(frame.op) || frame.op.output === "messages") {
      for (const candidate of await this.query(queryOf(frame.op), currentScope, frame.refs)) frame.results.set(candidate.chat.uri, candidate);
    }
    // A second inventory read removes chats hidden or removed during the query.
    frame.refs = new Map((await this.deps.source.listChats({ includeArchived: true })).map((chat) => [chat.uri, chat]));
    this.authorizedScope(frame, prepared);
    frame.queryReady = true;
    frame.preparedItems = prepared;
  }
  private async query(op: StoredQuery, currentScope: () => string[], refs: Map<string, ChatRef>): Promise<Candidate[]> {
    const scope = currentScope();
    if (!scope.length) return [];
    if (op.op === "digest") return (await this.deps.source.since(op.since,
      { includeArchived: op.include_archived, perChat: op.per_chat, chats: scope })).filter((entry) => scope.includes(entry.chat.uri)).map((entry) =>
      ({ chat: entry.chat, count: entry.count, firstAt: entry.firstAt, lastAt: entry.lastAt, more: entry.count > entry.messages.length, messages: entry.messages }));
    if (op.op === "search") return group(await this.deps.source.search({ terms: parseQuery(op.query), chats: scope, limit: op.limit,
      ...(op.from ? { from: op.from } : {}), ...(op.since ? { since: op.since } : {}), ...(op.until ? { until: op.until } : {}) }), refs);
    const messages: Message[] = [];
    for (const chat of scope) {
      if (!currentScope().includes(chat)) continue;
      messages.push(...await this.deps.source.read(chat, { limit: op.limit,
        ...(op.around ? { around: op.around } : {}), ...(op.since ? { since: op.since } : {}), ...(op.until ? { until: op.until } : {}) }));
    }
    return group(messages, refs);
  }

  /** a delivered message gets a handle for each supported file. The chat decision already allowed the message. */
  private handles(frame: Frame, chat: string, message: Message, approved: boolean): AttachmentOut[] | undefined {
    if (!message.attachments?.length) return undefined;
    return message.attachments.flatMap((a) => {
      const type = mediaType(a.name, a.type);
      if (!type) return [];
      const listed = { name: safeName(a.name), type, size: a.size };
      if (!this.deps.attachments || !frame.op) return [listed];
      const id = this.deps.attachments.mint({ agent: frame.ctx.agent.id, requestId: approved ? frame.call.requestId ?? null : null, source: "whatsapp",
        operation: frame.op.op, via: approved ? "approval" : "rule", type, size: a.size, locator: { chat, message: message.uri, item: a.item, purposeFit: frame.purposeFit ?? null } });
      return [{ id, ...listed }];
    });
  }
  /** the fetch uses the current chat rules. A deny blocks the file. */
  readonly attachmentBackend: AttachmentBackend = {
    permitted: (agent, row) => {
      // The purpose fit of the delivery still applies. The rules are read again.
      const loc = row.locator as { chat: string; purposeFit: number | null };
      const [decision] = this.deps.policy.decide({ agent, operation: row.operation, purpose: "", taskId: null, need: "", purposeFit: loc.purposeFit ?? null, chats: [loc.chat] });
      // An approved handle survives a later "ask". A rule handle needs the rules to allow the chat now.
      return decision !== undefined && (row.via === "approval" ? decision.kind !== "deny" : decision.kind === "allow");
    },
    fetch: async (row: HandleRow, maxBytes) => {
      const loc = row.locator as { message: string; item: number };
      const bytes = await this.deps.source.attachment?.(loc.message, loc.item, maxBytes) ?? null;
      return bytes && !("tooLarge" in bytes) ? { ...bytes, name: safeName(bytes.name) } : bytes;
    },
  };

  private pendingInfo(frame: Frame, request: PendingRequest | undefined): PendingInfo | null {
    const op = frame.op;
    if (!request || !op || !request.items.some((item) => item.state === "pending" || approved(item.state))) return null;
    // An approved query that failed at the source waits only for a retry, in every approval mode.
    const action = approved(request.items[0]!.state)
      ? "Call check_request to retry this approved query."
      : request.approval_mode === "owner"
      ? this.deps.lifecycle.ownerText("ownerRun", request)
      : request.approval_mode === "native"
      ? nativeApprovalText(request.id)
      : approvalPath(frame.ctx) === "chat"
      ? chatApprovalText()
      : "Call check_request to request approval again.";
    return { request_id: request.id, expires_at: request.expires_at, items: ["WhatsApp query"],
      message: [approved(request.items[0]!.state) ? "This query has approval, but Warden did not deliver it." : "Warden needs the owner's approval for this query.", `Request: ${request.id}`,
        `Operation: ${describeOperation(op, "client")}`, `Purpose: ${request.purpose}`, action].join("\n"), ...this.deps.lifecycle.pendingFields(request) };
  }

  private finish(frame: Frame): MessageResponse {
    // The lifecycle opens the transaction and appends the entry. The rules are read again inside it, and the claim commits with the entry.
    return frame.call.commit(() => undefined, (ledger): MessageResponse => {
      frame.call.assertAuthorized();
      let request = ledger.request();
      if (request && (request.agent !== frame.ctx.agent.id || request.approval_mode !== frame.ctx.agent.approval_mode)) throw new Error("The approval authority changed.");
      const op = frame.op;
      const scope = op && isQueryOperation(op) ? op.scope : request?.items.map((item) => item.resource) ?? [];
      const all = [...new Set([...frame.direct, ...scope, ...frame.results.keys()])];
      const decisions = this.decide(frame, all);
      const visible = (uri: string) => frame.refs.has(uri) && decisions.get(uri)?.kind !== "deny";
      let requestDelivered = false;
      let claimed = new Set<string>();
      if (request && op) {
        if (!isQueryOperation(op)) {
          ledger.deny(request.items.filter((item) => decisions.get(item.resource)?.kind === "deny").map((item) => item.resource));
          request = ledger.request()!;
        }
        const answers = Object.fromEntries(Object.entries(frame.answers).filter(([uri]) => request!.items.some((item) => item.resource === uri && item.state === "pending"))
          .map(([uri, answer]) => [uri, answer === "allow_once" ? "allow_once" as const : "deny" as const]));
        const changed = new Set(ledger.answer(answers));
        if (frame.queryReady) claimed = new Set(ledger.claim(frame.preparedItems));
        request = ledger.request()!;
        requestDelivered = claimed.size > 0;
        if (isQueryOperation(op)) {
          const state = request.items[0]!.state;
          const item = this.genericAudit(frame, requestDelivered ? "returned" : state === "delivered" ? "already_delivered" : state);
          item.approved_count = null;
          const answer = frame.answers[MESSAGE_QUERY_ITEM];
          if (answer) { if (changed.has(MESSAGE_QUERY_ITEM)) item.approval = answers[MESSAGE_QUERY_ITEM]; else item.ignored_answer = answer; }
        } else {
          for (const item of request.items) {
            const decision = decisions.get(item.resource) ?? { resource: item.resource, kind: "deny" as const, reason: "chat unavailable", ruleSource: "default" as const };
            const audit = this.item(frame, decision, claimed.has(item.resource) ? "returned" : item.state === "delivered" ? "already_delivered" : item.state);
            const answer = frame.answers[item.resource];
            if (answer) { if (changed.has(item.resource)) audit.approval = answers[item.resource]; else audit.ignored_answer = answer; }
          }
        }
      }
      const currentDirect = op ? this.authorizedScope(frame, []).scope : [];
      const direct = frame.direct.filter((uri) => currentDirect.includes(uri) && visible(uri) && decisions.get(uri)?.kind === "allow");
      const permitted = new Set([...direct, ...(requestDelivered ? (op && isQueryOperation(op) ? scope.filter(visible) : [...claimed].filter(visible)) : [])]);
      const candidates: ChatCandidate[] = [];
      const chats: ChatResult[] = [];
      for (const uri of permitted) {
        const decision = decisions.get(uri)!;
        if (op && isQueryOperation(op) && op.output === "clarify") {
          const chat = frame.refs.get(uri)!;
          candidates.push({ chat: uri, name: chat.name, kind: chat.kind });
          this.item(frame, decision, "candidate");
          continue;
        }
        const candidate = frame.results.get(uri);
        if (!candidate) continue;
        const isApproved = requestDelivered && !direct.includes(uri);
        const count = op && isQueryOperation(op) ? null : request?.items.find((item) => item.resource === uri)?.count ?? null;
        const fresh = request ? candidate.messages.filter((message) => Date.parse(message.at) > Date.parse(request.created_at)).length : 0;
        chats.push(toResult(candidate, isApproved ? { count, fresh } : undefined, (m) => this.handles(frame, uri, m, isApproved)));
        const audit = this.item(frame, decision, "returned", candidate.count);
        audit.delivered_count = candidate.messages.length;
        if (isApproved) { audit.approved_count = count; audit.new_since_request = fresh; }
      }
      for (const decision of decisions.values()) if (decision.kind === "deny") this.item(frame, decision, "denied");
      if (op && frame.entry.args) {
        const query = queryOf(op);
        if (query.op === "read") frame.entry.args.around = query.around && permitted.has(chatOfMessage(query.around)!) ? query.around : query.around ? "withheld" : null;
      }
      let directAuthority = false;
      if (op && frame.queryReady && frame.directAuthority !== undefined) directAuthority = frame.directAuthority === "source"
        ? !this.deps.policy.requiresQueryApproval(this.policyInput(frame))
        : this.decide(frame, [frame.directAuthority]).get(frame.directAuthority)?.kind === "allow";
      const pending = this.pendingInfo(frame, request);
      const status = candidates.length ? "clarify" : pending || requestDelivered || directAuthority || direct.length ? "ok" : "not_available";
      chats.sort((a, b) => (b.last_at ?? "").localeCompare(a.last_at ?? ""));
      frame.entry.status = status;
      return { status, source: this.deps.source.name, untrusted: true, chats, ...(candidates.length ? { candidates: candidates.slice(0, 10) } : {}),
        pending, message: candidates.length ? "Choose one chat and submit a new request." : null };
    });
  }
}
