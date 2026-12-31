import { HOSTED_WHATSAPP_TYPE, hostedWhatsAppLocator, mediaType, safeWhatsAppName, type AttachmentBackend, type AttachmentHandleStore, type AttachmentOut, type HandleRow,
  type HostedWhatsAppLocator } from "../attachments.js";
import { BRIDGE_LIMITS, BridgeError } from "../bridge/protocol.js";
import { WHATSAPP_LIMITS } from "../bridge/whatsapp-contract.js";
import type { AuditEntry, AuditItem } from "../audit.js";
import type { Connector } from "../application/connector.js";
import { approvalPath, approved, assertReplySpace, intWithin, ReplyTooLargeError, shapedReply, textWithin, type CallContext, type ReplyBytes } from "../application/context.js";
import type { Call, CallOpening, Lifecycle } from "../application/lifecycle.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../application/owner.js";
import type { Config } from "../config.js";
import type { PendingRequest } from "../pending.js";
import type { HostedWhatsAppBridge } from "../ports/whatsapp-bridge.js";
import type { ApprovalItem, ItemAnswer, PendingInfo, ResourceDecision } from "../types.js";
import { auditArgsOf, describeNeed, describeOperation } from "./operation.js";
import type { MessagePolicy, MessagePolicyInput } from "./policy.js";
import { normalize, parseQuery, QueryValidationError } from "./query.js";
import { BRIDGE_UNAVAILABLE, compactPending, longestRefusal, namedRefusal, RESULT_TOO_LARGE } from "./reply-limit.js";
import { isWhatsAppOperation } from "./stored-operation.js";
import { newestFirst, parseTimeArg, parseWindow } from "./time.js";
import {
  CHAT_URI, HOSTED_OPERATION_FORMAT, MAX_CANDIDATES, MESSAGE_URI, MESSAGE_QUERY_ITEM, SourceUnavailableError, chatOfMessage, isEmailOperation, isQueryOperation, isV2Operation,
  type AuditArgs, type ChatCandidate, type ChatRef, type ChatResult, type Message, type MessageResponse,
  type MessageOperation, type MessageSource, type Operation, type QueryOperation, type StoredQuery,
} from "./types.js";
import { chatApprovalText } from "../approvals/wording.js";

/** A new list for each answer, because tenants share this module and a caller can change the list. */
const pendingItems = (): string[] => ["WhatsApp query"];
/** A new item for each request and each prompt, because tenants share this module and an approver can change the item. */
const genericItem = (): ApprovalItem => ({ uri: MESSAGE_QUERY_ITEM, description: "WhatsApp query", reason: "Approval required." });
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
  /**
   * The hosted profile: a stored request counts only in the hosted format and for the device of `bridge`. Without a
   * bridge no stored request counts. Default false: as before.
   */
  hosted?: boolean;
  /** Hosted only: the paired Mac. `source` is its source. */
  bridge?: HostedWhatsAppBridge;
  /**
   * Hosted only: the size in bytes of the final MCP response, for a call that has no CallContext.replyBytes. An answer over
   * the limit delivers nothing and uses no approval.
   */
  replyBytes?: ReplyBytes;
}
/** Codes that a retry does not change: the answer stays neutral, because the Mac refused the request. */
const REFUSALS: readonly string[] = Object.freeze(["LOCAL_POLICY_DENIED", "FORBIDDEN_OPERATION", "INVALID_REQUEST", "ATTACHMENT_TOO_LARGE"]);
/** The fixed text for the agent when the bridge gives no data. No text names a chat, a policy or a cause on the Mac. */
function bridgeText(error: unknown): string | null {
  const cause = error instanceof SourceUnavailableError ? error.cause : error;
  if (cause instanceof BridgeError) return cause.code === "PAYLOAD_TOO_LARGE" ? RESULT_TOO_LARGE : REFUSALS.includes(cause.code) ? null : BRIDGE_UNAVAILABLE;
  return error instanceof SourceUnavailableError ? BRIDGE_UNAVAILABLE : null;
}
interface Candidate {
  chat: ChatRef; count: number; firstAt: string | null; lastAt: string | null; more: boolean; messages: Message[];
}
const earliest = (a: string | null, b: string): string => a !== null && Date.parse(a) < Date.parse(b) ? a : b;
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
  /** The call had authority for the query, so its answer can say that the rules now refuse it. */
  authorized: boolean;
  /** A rule refused the query during this call. The refusal is final, also when the rule changes again. */
  refused: boolean;
  preparedItems: string[];
  answers: Record<string, ItemAnswer>;
}
const queryOf = (op: MessageOperation): StoredQuery => {
  if (isEmailOperation(op)) throw new Error("An email operation cannot use the WhatsApp source.");
  return isQueryOperation(op) ? op.query : op;
};
/** The chats that a name selects: each one with that full name, or else each one whose name starts with it. */
function namedChats(name: string, chats: ChatRef[]): ChatRef[] {
  const needle = normalize(name.trim());
  const full = chats.filter((chat) => normalize(chat.name) === needle);
  return full.length ? full : chats.filter((chat) => normalize(chat.name).startsWith(needle));
}
const publicArgs = (input: object, keys: string[]): AuditArgs => Object.fromEntries(keys
  .filter((key) => Object.hasOwn(input, key) && (input as Record<string, unknown>)[key] !== undefined)
  .map((key) => [key, (input as Record<string, string | number | boolean | null>)[key]!]));

/**
 * The chats of `found` that have another match older than all of it. `fetch` gives the newest matches of `chats` up to a time,
 * or null when it cannot. The answer itself keeps its limit: what this reads is only compared by its URI.
 * A chat also counts when the largest search cannot show that it has no more.
 */
async function chatsWithMore(found: Message[], fetch: (chats: string[], until: string, limit: number) => Promise<Message[] | null>): Promise<Set<string>> {
  const more = new Set<string>();
  if (!found.length) return more;
  const known = new Set(found.map((m) => m.uri));
  const at = (m: Message) => Date.parse(m.at);
  // The reader rounds a time to a millisecond, so the edge is one millisecond wider. Messages at the edge come back too.
  const bound = Math.min(...found.map(at)) + 1;
  let open = [...new Set(found.map((m) => m.chat))];
  while (open.length) {
    const repeated = found.filter((m) => open.includes(m.chat) && at(m) <= bound).length;
    // Room for the messages that come back and for one new message of each chat, up to the largest search.
    const limit = Math.min(WHATSAPP_LIMITS.maxSearch, repeated + open.length);
    const page = await fetch(open, new Date(bound).toISOString(), limit);
    // The reader cannot show that a chat has no more.
    if (!page) return new Set([...more, ...open]);
    const extra = new Set(page.filter((m) => !known.has(m.uri) && open.includes(m.chat)).map((m) => m.chat));
    for (const chat of extra) more.add(chat);
    if (page.length < limit) return more;
    if (!extra.size) {
      // The known messages filled the largest search. Fewer chats bring back fewer of them. One chat alone stays unproven.
      if (open.length === 1) return more.add(open[0]!);
      const half = Math.ceil(open.length / 2);
      for (const part of [open.slice(0, half), open.slice(half)]) {
        for (const chat of await chatsWithMore(found.filter((m) => part.includes(m.chat)), fetch)) more.add(chat);
      }
      return more;
    }
    open = open.filter((chat) => !extra.has(chat));
  }
  return more;
}
/**
 * The sides of a read that reached their limit, so only these can have left messages out. A read around a message splits
 * its limit as the reader does (reader/src/db.rs): the newer side gets the odd one. `found` is the newest first.
 */
function fullSides(found: Message[], around: string | null, limit: number): { older: boolean; newer: boolean } {
  if (!around) return { older: found.length >= limit, newer: false };
  const newer = found.findIndex((m) => m.uri === around);
  if (newer < 0) return { older: true, newer: true };
  const older = Math.floor((limit - 1) / 2);
  return { older: found.length - 1 - newer >= older, newer: newer >= limit - 1 - older };
}
function group(messages: Message[], refs: Map<string, ChatRef>, more: ReadonlySet<string>): Candidate[] {
  const out = new Map<string, Candidate>();
  for (const message of messages) {
    const chat = refs.get(message.chat);
    if (!chat) continue;
    let candidate = out.get(message.chat);
    if (!candidate) {
      candidate = { chat, count: 0, firstAt: message.at, lastAt: message.at, more: more.has(message.chat), messages: [] };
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
  private readonly source: MessageSource;
  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? (() => new Date());
    this.source = deps.bridge ? this.guarded(deps.source) : deps.source;
    const policy = deps.policy;
    this.connector = deps.lifecycle.register<Connector<MessageOperation>>({
      id: "whatsapp", get source() { return deps.source.name; }, needsPurpose: true,
      tools: [
        { name: "search_messages", handler: (ctx, input: SearchInput) => this.search(ctx, input) },
        { name: "get_messages", handler: (ctx, input: ReadInput) => this.read(ctx, input) },
        { name: "message_digest", handler: (ctx, input: DigestInput) => this.digest(ctx, input) },
      ],
      available: () => deps.available?.() ?? true,
      payload: { version: 2, adopt: (stored, request) => this.readable(stored, request) ? stored : null,
        check: (op, items) => { assertWholeRequestItem(items, MESSAGE_QUERY_ITEM); if (!this.readable(op)) throw new Error("The WhatsApp operation is not consistent."); },
        read: (version, payload, request) => version === 2 && this.readable(payload, request) ? payload : null },
      // check_request has an `items` key. This connector returns its data in its own fields, so the key is empty.
      resume: async (ctx, requestId, answer) => {
        const whole = (response: MessageResponse) => ({ ...response, items: [] });
        return whole(await this.resume(shapedReply(ctx, whole, deps.replyBytes), requestId, answer));
      },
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

  /**
   * Only a complete and consistent operation. Hosted: also in the hosted format, and made by the paired device of this
   * context. A new pair inherits no approval.
   */
  private readable(value: unknown, stored?: PendingRequest): value is MessageOperation {
    if (!isWhatsAppOperation(value, stored)) return false;
    if (!this.deps.hosted) return true;
    const { bridge } = this.deps;
    return bridge !== undefined && isQueryOperation(value) && value.format === HOSTED_OPERATION_FORMAT && value.bridge_device_id === bridge.deviceId && bridge.current();
  }
  /** Hosted: throws when the device of this context was revoked or replaced. */
  private assertDevice(): void {
    if (this.deps.bridge && !this.deps.bridge.current()) throw new BridgeError("BRIDGE_REVOKED");
  }
  /** Hosted with a bridge: the size of the final MCP response with this answer. Else 0, because WhatsApp then has no response limit. */
  private replyBytes(ctx: CallContext, response: MessageResponse): number {
    return this.deps.bridge ? (ctx.replyBytes ?? this.deps.replyBytes)?.(response) ?? 0 : 0;
  }
  /** Each read checks the device before the request and again before its result counts. */
  private guarded(source: MessageSource): MessageSource {
    const checked = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      this.assertDevice();
      const result = await read(...args);
      this.assertDevice();
      return result;
    };
    return {
      name: source.name, available: checked(() => source.available()), listChats: checked((o) => source.listChats(o)), resolveChat: checked((n) => source.resolveChat(n)),
      search: checked((f) => source.search(f)), countMatches: checked((f) => source.countMatches(f)), read: checked((c, r) => source.read(c, r)), since: checked((t, o) => source.since(t, o)),
      ...(source.attachment ? { attachment: checked((m, i, b) => source.attachment!(m, i, b)) } : {}),
    };
  }

  /**
   * One tool call through the lifecycle: it ends with a committed audit entry, or with the empty answer. `resumes`: the ID
   * of the request that the call resumes, so each refusal of the call has room for it.
   */
  private async run(ctx: CallContext, opening: CallOpening, work: (frame: Frame) => Promise<MessageResponse>, resumes?: string): Promise<MessageResponse> {
    const pending = resumes === undefined ? null : compactPending({ request_id: resumes, expires_at: this.now().toISOString(), items: pendingItems() });
    assertReplySpace(ctx, this.replyBytes(ctx, { ...longestRefusal("whatsapp"), pending }), BRIDGE_LIMITS.maxMcpResponseBytes);
    let frame: Frame | undefined;
    const of = (call: Call): Frame => frame ??= { call, ctx: call.ctx, entry: call.entry, purposeFit: null, direct: [], results: new Map(), refs: new Map(),
      queryReady: false, authorized: false, refused: false, preparedItems: [], answers: Object.create(null) };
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
      const near = input.around === undefined ? null : chatOfMessage(input.around)!;
      // Two exact chats that differ name no message. The call ends before the purpose check and the chat list.
      if (near !== null && input.chat !== undefined && CHAT_URI.test(input.chat) && input.chat !== near) return this.invalid(frame);
      const selector = input.chat ?? near!;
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
    const op: QueryOperation = { version: 2, op: query.op, query, publicArgs: args, scope: [], output: "messages",
      ...(this.deps.bridge ? { format: HOSTED_OPERATION_FORMAT, bridge_device_id: this.deps.bridge.deviceId } : {}) };
    frame.op = op;
    frame.entry.args = auditArgsOf(op);
    frame.entry.question = query.op === "search" ? query.query : null;
    const exact = selector && CHAT_URI.test(selector) ? selector : undefined;
    // An explicit URI deny depends on the supplied URI and static policy, not discovered data.
    if (this.deniesNamed(frame)) return this.finish(frame);
    // The lifecycle runs the purpose check. The fit goes to the policy, which can only keep a rule result or make it stricter.
    frame.purposeFit = await frame.call.purpose(describeNeed(op));
    // The owner can add a deny rule during the purpose check.
    if (this.deniesNamed(frame)) return this.finish(frame);
    // Inventory is private. No availability/count/message query runs before authorization.
    const inventory = await this.source.listChats({ includeArchived: true });
    frame.call.assertAuthorized();
    // The owner can add a deny rule during the chat list. The owner then gets no request.
    if (this.deniesNamed(frame)) return this.finish(frame);
    const decisions = this.decide(frame, inventory.map((chat) => chat.uri));
    let selected = inventory.filter((chat) => decisions.get(chat.uri)?.kind !== "deny");
    if (selector) selected = exact ? selected.filter((chat) => chat.uri === exact) : namedChats(selector, selected);
    if (query.op === "read" && query.around) selected = selected.filter((chat) => chat.uri === chatOfMessage(query.around!));
    op.output = selector && selected.length > 1 ? "clarify" : "messages";
    const sourceNeedsApproval = this.deps.policy.requiresQueryApproval(this.policyInput(frame));
    const needsApproval = exact ? this.decide(frame, [exact]).get(exact)?.kind !== "allow" : sourceNeedsApproval;
    // A raw name needs authority over name resolution itself. Exact chat grants do not grant that authority.
    const isName = selector !== undefined && !exact;
    frame.direct = isName && needsApproval ? [] : selected.filter((chat) => decisions.get(chat.uri)?.kind === "allow").map((chat) => chat.uri);
    if (!needsApproval) frame.directAuthority = exact ?? "source";
    op.scope = needsApproval ? selected.filter((chat) => !frame.direct.includes(chat.uri)).map((chat) => chat.uri) : [];
    if (needsApproval) {
      // The owner gets no request whose ID cannot reach the agent, also when the call fails after the request exists.
      const waiting = this.waiting(frame);
      if (!this.fits(frame, waiting) || !this.fits(frame, { ...longestRefusal("whatsapp"), pending: compactPending(waiting.pending!) })) return this.refuse(frame);
      const request = frame.call.ask({ question: describeOperation(op), items: [genericItem()], payload: op,
        sameRead: (stored: QueryOperation) => [[...stored.scope ?? []].sort(), stored.output ?? null] });
      // An identical read that still waits. Its approval is for the stored query, with the times of that call.
      if (frame.call.reused) { frame.op = frame.call.payloadOf<QueryOperation>(request)!; frame.entry.args = auditArgsOf(frame.op); }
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
          (answer !== undefined && request.approval_mode === "owner")) return this.finish(frame);
      frame.op = stored;
      frame.call.adopt(request);
      Object.assign(frame.entry, { purpose: request.purpose, task_id: request.task_id,
        question: queryOf(stored).op === "search" ? (queryOf(stored) as Extract<StoredQuery, { op: "search" }>).query : null,
        args: auditArgsOf(stored) });
      if (answer !== undefined) {
        frame.entry.approval_path = "chat";
        frame.entry.weak = true;
        frame.answers = Object.fromEntries(request.items.filter((item) => item.state === "pending").map((item) => [item.resource, answer]));
      // A rule that denies the chat that the request names ends it, so the owner gets no form for it.
      } else if (this.deniesNamed(frame)) frame.refused = true;
      else await this.prompt(frame);
      return this.complete(frame);
    }, textWithin(requestId, 100) ? requestId : undefined);
  }

  private validCommon(input: { purpose: unknown; task_id?: unknown }): boolean {
    return textWithin(input.purpose, 2000) && (input.task_id === undefined || input.task_id === null || (typeof input.task_id === "string" && input.task_id.length <= 200));
  }
  private invalid(frame: Frame, message: string | null = null): MessageResponse {
    frame.entry.note = "invalid_input";
    return this.finish(frame, message);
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
  /**
   * True when a rule denies a chat that the agent named by its exact ID: in `chat`, or in the message ID of `around`, also
   * beside a chat name. The call must then not read the chat list. The audit entry names the denied chat.
   */
  private deniesNamed(frame: Frame): boolean {
    const query = queryOf(frame.op!);
    const named = query.op === "digest" ? [] : [query.chat, query.op === "read" && query.around ? chatOfMessage(query.around) : null];
    const exact = [...new Set(named.filter((uri): uri is string => uri !== null && CHAT_URI.test(uri)))];
    const denied = [...this.decide(frame, exact, null).values()].filter((decision) => decision.kind === "deny");
    for (const decision of denied) this.item(frame, decision, "denied");
    return denied.length > 0;
  }
  /**
   * True when the current rules refuse the whole query: they deny the chat that it names, or each chat that it had. A query
   * that had no chat, or that keeps one, is authorized, also when it finds nothing. While a request still waits, only a
   * named chat counts: before the approval, the answer must not tell that a name or a search fits a denied chat.
   */
  private refusedByRule(frame: Frame, op: QueryOperation, decisions: ReadonlyMap<string, ResourceDecision>): boolean {
    if (this.deniesNamed(frame)) return true;
    if (!frame.authorized || (frame.call.requestId && !frame.preparedItems.length)) return false;
    const chats = [...frame.direct, ...op.scope];
    return chats.length > 0 && chats.every((uri) => decisions.get(uri)?.kind === "deny");
  }
  /**
   * Reads the rules after a step of the query and notes each deny at once, because a later step can fail. True: the rules
   * refuse the whole query, so it makes no other call to the bridge.
   */
  private denies(frame: Frame): boolean {
    const op = frame.op;
    if (!op) return false;
    const chats = isQueryOperation(op) ? op.scope : frame.authorized ? frame.preparedItems : [];
    const decisions = this.decide(frame, [...new Set([...frame.direct, ...chats])]);
    const denied = [...decisions.values()].filter((decision) => decision.kind === "deny");
    if (frame.authorized) for (const decision of denied) this.item(frame, decision, "denied");
    if (isQueryOperation(op)) frame.refused ||= this.refusedByRule(frame, op, decisions);
    else {
      // A request from before the query approval has one item for each chat, so a deny ends the item of that chat.
      if (frame.authorized && denied.length) frame.call.deny(denied.map((decision) => decision.resource));
      frame.refused ||= decisions.size > 0 && denied.length === decisions.size;
    }
    return frame.refused;
  }
  /**
   * True when the query names a chat by its name, and a chat that it would read is not one that this name selects in the
   * chat list of `frame.refs`. The name is what the owner approved, or what the agent asked for under an allow rule. So the
   * whole query ends, and the scope never changes. A chat that is gone or denied is not read, so it does not count.
   */
  private refusesName(frame: Frame): boolean {
    const op = frame.op!;
    const query = queryOf(op);
    if (query.op === "digest" || query.chat === null || CHAT_URI.test(query.chat)) return false;
    const inventory = [...frame.refs.values()];
    const decisions = this.decide(frame, inventory.map((chat) => chat.uri));
    const open = inventory.filter((chat) => decisions.get(chat.uri)?.kind !== "deny");
    const named = new Set(namedChats(query.chat, open).map((chat) => chat.uri));
    const scope = new Set([...frame.direct, ...(isQueryOperation(op) ? op.scope : frame.preparedItems)]);
    if (!open.some((chat) => scope.has(chat.uri) && !named.has(chat.uri))) return false;
    // A request from before the query approval has one item for each chat. Each one ends.
    if (!isQueryOperation(op)) frame.call.deny(frame.call.request()!.items.map((item) => item.resource));
    frame.entry.note = "chat_name_changed";
    return frame.refused = true;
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
    // A rule that refuses the query decides before the failure. Else the approval stays, and a later call could use it.
    if (!frame.call.settled) {
      try { if (this.denies(frame)) return this.finish(frame); }
      catch { /* The call, the device or the audit log is gone. The failure entry must follow. */ }
    }
    this.undelivered(frame, error instanceof SourceUnavailableError || error instanceof BridgeError ? "source_unavailable" : "operation_failed");
    // A form answer of this call is a decision of its own, so a failure of the bridge or of another source does not lose it.
    if ((this.deps.bridge || frame.ctx.together) && !frame.call.settled && Object.keys(frame.answers).length) {
      try { return this.refuse(frame, { message: this.deps.bridge ? bridgeText(error) : null, note: frame.entry.note!, failed: true }); }
      catch { this.undelivered(frame, frame.entry.note!); /* The request cannot take the answer now. The failure entry must follow. */ }
    }
    if (!this.deps.bridge) return frame.call.fail(this.empty());
    return frame.call.fail(this.naming(frame, { ...this.empty(), message: bridgeText(error) }, this.resumable(frame)));
  }
  /** Hosted with a bridge: the request of a call that failed, when this agent can still resume it on the device that is paired now. */
  private resumable(frame: Frame): PendingRequest | undefined {
    if (!frame.call.authorized) return undefined;
    try {
      const request = frame.call.request();
      return request && request.agent === frame.ctx.agent.id && frame.call.payloadOf<MessageOperation>(request) ? request : undefined;
    } catch { return undefined; /* The failure entry must follow, also when the request cannot be read. */ }
  }
  private fits(frame: Frame, response: MessageResponse): boolean { return this.replyBytes(frame.ctx, response) <= BRIDGE_LIMITS.maxMcpResponseBytes; }
  /** A refusal with the ID of the request that stays, so the agent can resume it. */
  private naming(frame: Frame, refusal: MessageResponse, request: PendingRequest | undefined): MessageResponse {
    return namedRefusal(refusal, this.pendingInfo(frame, request), (response) => this.fits(frame, response));
  }
  /** Changes the audit entry of a delivery that did not happen: no count and no accepted answer stays. */
  private undelivered(frame: Frame, note: string): void {
    frame.entry.status = "not_available";
    frame.entry.note = note;
    if (frame.entry.args && frame.op) frame.entry.args = auditArgsOf(frame.op);
    frame.entry.items = frame.entry.items.map(({ approval, ...item }) => ({ ...item, delivered_count: 0,
      outcome: item.decision === "deny" ? "denied" : "operation_failed",
      ...(item.new_since_request !== undefined ? { new_since_request: 0 } : {}), ...(approval ? { ignored_answer: approval } : {}) }));
  }
  private empty(): MessageResponse { return { status: "not_available", source: this.deps.source.name, untrusted: true, chats: [], pending: null, message: null }; }

  private async prompt(frame: Frame): Promise<void> {
    frame.call.assertAuthorized();
    if (!frame.call.requestId) return;
    const request = frame.call.request();
    const op = frame.call.payloadOf<MessageOperation>(request);
    const path = approvalPath(frame.ctx);
    if (!request || !op || request.agent !== frame.ctx.agent.id) return;
    frame.entry.approval_path = path;
    frame.entry.weak = path === "chat";
    if (!request.items.some((item) => item.state === "pending")) return;
    const result = await frame.call.prompt({
      question: describeOperation(op, "client"), purpose: request.purpose, items: [genericItem()],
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
    return frame.call.exclusive(async () => {
      try { await this.prepare(frame); }
      catch (error) {
        // The result was too large for the bridge. As for an answer over the response limit, the owner's answer of this call stays.
        // A deny decides first: failed() then refuses the query.
        if (this.deps.bridge && bridgeText(error) === RESULT_TOO_LARGE && !this.denies(frame)) return this.refuse(frame);
        throw error;
      }
      // A refusal holds no data, so it waits for no other source. A failure there then cannot lose it.
      if (frame.refused) return this.finish(frame);
      return this.settle(frame);
    });
  }
  /** Delivers now, or together with the other sources of a combined answer. */
  private settle(frame: Frame): MessageResponse | Promise<MessageResponse> {
    const { together } = frame.ctx;
    if (!together) return this.finish(frame);
    const pending = this.pendingInfo(frame, this.resumable(frame));
    return together({ deliver: () => this.finish(frame), preview: () => frame.call.preview(() => this.finish(frame)),
      floor: { ...longestRefusal("whatsapp"), pending: pending && compactPending(pending) },
      clarifies: frame.op !== undefined && isQueryOperation(frame.op) && frame.op.output === "clarify" });
  }
  private eligible(request: PendingRequest, frame: Frame): string[] {
    return request.items.filter((item) => approved(item.state) || (item.state === "pending" && frame.answers[item.resource] === "allow_once"))
      .map((item) => item.resource);
  }
  /** The request of this call, as it is stored now. It must still be of this agent and hold the operation that this call runs. */
  private authority(frame: Frame, request: PendingRequest | undefined): PendingRequest | undefined {
    if (!frame.call.requestId) return undefined;
    const stored = frame.call.payloadOf<MessageOperation>(request);
    if (!request || request.agent !== frame.ctx.agent.id || !stored || JSON.stringify(stored) !== JSON.stringify(frame.op)) throw new Error("The approval authority changed.");
    return request;
  }
  private authorizedScope(frame: Frame, preparedItems: string[]): { scope: string[]; eligible: string[] } {
    frame.call.assertAuthorized();
    this.assertDevice();
    const op = frame.op!;
    const request = this.authority(frame, frame.call.request());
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
    frame.authorized = true;
    frame.preparedItems = eligible;
    // A rule can deny the query after the approval. The Mac then gets no request, and the delivery refuses the query.
    if (this.denies(frame)) return;
    frame.refs = new Map((await this.source.listChats({ includeArchived: true })).map((chat) => [chat.uri, chat]));
    // Each source call uses authority rechecked after the last await. Only authority
    // observed before preparation can be claimed by this response.
    const currentScope = () => this.authorizedScope(frame, eligible).scope.filter((uri) => frame.refs.has(uri));
    const prepared = this.authorizedScope(frame, eligible).eligible;
    if (this.denies(frame) || this.refusesName(frame)) return;
    if (!isQueryOperation(frame.op) || frame.op.output === "messages") {
      for (const candidate of await this.query(queryOf(frame.op), currentScope, frame.refs)) frame.results.set(candidate.chat.uri, candidate);
    }
    // The agent can lose its access during the query. It then causes no other read.
    this.authorizedScope(frame, prepared);
    if (this.denies(frame)) return;
    // A second inventory read removes chats hidden or removed during the query.
    frame.refs = new Map((await this.source.listChats({ includeArchived: true })).map((chat) => [chat.uri, chat]));
    this.authorizedScope(frame, prepared);
    // A chat can also get another name during the query.
    if (this.denies(frame) || this.refusesName(frame)) return;
    frame.queryReady = true;
    frame.preparedItems = prepared;
  }
  private async query(op: StoredQuery, currentScope: () => string[], refs: Map<string, ChatRef>): Promise<Candidate[]> {
    const scope = currentScope();
    if (!scope.length) return [];
    if (op.op === "digest") return (await this.source.since(op.since,
      { includeArchived: op.include_archived, perChat: op.per_chat, chats: scope })).filter((entry) => scope.includes(entry.chat.uri)).map((entry) =>
      ({ chat: entry.chat, count: entry.count, firstAt: entry.firstAt, lastAt: entry.lastAt, more: entry.count > entry.messages.length, messages: entry.messages }));
    /** null: the result is over the byte limit of the bridge. */
    const sized = async (read: Promise<Message[]>): Promise<Message[] | null> => {
      try { return await read; }
      catch (error) { if (bridgeText(error) === RESULT_TOO_LARGE) return null; throw error; }
    };
    if (op.op === "search") {
      const filter = { terms: parseQuery(op.query), ...(op.from ? { from: op.from } : {}), ...(op.since ? { since: op.since } : {}), ...(op.until ? { until: op.until } : {}) };
      const found = await this.source.search({ ...filter, chats: scope, limit: op.limit });
      if (found.length < op.limit) return group(found, refs, new Set());
      return group(found, refs, await chatsWithMore(found, async (open, until, limit) => {
        const current = currentScope();
        const chats = open.filter((chat) => current.includes(chat));
        if (!chats.length) return [];
        return sized(this.source.search({ ...filter, chats, until: earliest(op.until, until), limit }));
      }));
    }
    const messages: Message[] = [];
    const more = new Set<string>();
    for (const chat of scope) {
      if (!currentScope().includes(chat)) continue;
      const range = { ...(op.since ? { since: op.since } : {}), ...(op.until ? { until: op.until } : {}) };
      const found = await this.source.read(chat, { limit: op.limit, ...(op.around ? { around: op.around } : {}), ...range });
      messages.push(...found);
      /** A message past one end of the result. A read around the message at that end gives its neighbors by their order, also at one time. */
      const past = async (edge: Message, side: "older" | "newer"): Promise<boolean> => {
        if (!currentScope().includes(chat)) return false;
        const page = await sized(this.source.read(chat, { limit: 3, around: edge.uri, ...range }));
        const index = page?.findIndex((m) => m.uri === edge.uri) ?? -1;
        // Too large, or the message is gone: the reader cannot show that the chat has no more.
        return index < 0 || (side === "older" ? index < page!.length - 1 : index > 0);
      };
      const full = fullSides(found, op.around, op.limit);
      if (found.length && ((full.older && await past(found.at(-1)!, "older")) || (full.newer && await past(found[0]!, "newer")))) more.add(chat);
    }
    return group(messages, refs, more);
  }

  /** a delivered message gets a handle for each supported file. The chat decision already allowed the message. */
  private handles(frame: Frame, chat: string, message: Message, approved: boolean): AttachmentOut[] | undefined {
    if (!message.attachments?.length) return undefined;
    return message.attachments.flatMap((a) => {
      const type = mediaType(a.name, a.type);
      if (!type) return [];
      const listed = { name: safeWhatsAppName(a.name), type, size: a.size };
      if (!this.deps.attachments || !frame.op) return [listed];
      const id = this.deps.attachments.mint({ agent: frame.ctx.agent.id, requestId: approved ? frame.call.requestId ?? null : null, source: "whatsapp",
        operation: frame.op.op, via: approved ? "approval" : "rule", ...(this.deps.bridge
          ? { type: HOSTED_WHATSAPP_TYPE, size: null, locator: { device: this.deps.bridge.deviceId, chat, message: message.uri, item: a.item, purposeFit: frame.purposeFit ?? null } satisfies HostedWhatsAppLocator as unknown as Record<string, unknown> }
          : { type, size: a.size, locator: { chat, message: message.uri, item: a.item, purposeFit: frame.purposeFit ?? null } }) });
      return [{ id, ...listed }];
    });
  }
  /** The parts of a handle that the fetch needs. Hosted: only a handle in the exact form, of the device that is paired now. */
  private locator(row: HandleRow): { chat: string; message: string; item: number; purposeFit: number | null } | undefined {
    const { bridge, hosted } = this.deps;
    if (!hosted) return row.locator as { chat: string; message: string; item: number; purposeFit: number | null };
    return bridge?.current() ? hostedWhatsAppLocator(row, bridge.deviceId) : undefined;
  }
  /** the fetch uses the current chat rules. A deny blocks the file. */
  get attachmentBackend(): AttachmentBackend {
    const { bridge, hosted } = this.deps;
    // Hosted without a bridge: a handle of WhatsApp can remain from before. It keeps its limit, and it still reads nothing.
    if (!bridge) return hosted ? { ...this.backend, handleMaxBytes: BRIDGE_LIMITS.maxAttachmentBytes } : this.backend;
    return { ...this.backend, maxBytes: Math.min(bridge.maxAttachmentBytes, BRIDGE_LIMITS.maxAttachmentBytes),
      maxReplyBytes: BRIDGE_LIMITS.maxMcpResponseBytes, text: async (row, maxBytes) => {
      const loc = this.locator(row);
      const found = loc ? await bridge.attachmentText(loc.message, loc.item, maxBytes) : null;
      return found && this.supported(found);
    } };
  }
  /** Hosted: the type comes from the current read, so check it again. Self-hosted: the type of the handle counts. */
  private supported<T extends { name: string; type: string } | { tooLarge: number }>(found: T): T | null {
    if ("tooLarge" in found) return found;
    const type = this.deps.bridge ? mediaType(found.name, found.type) : found.type;
    return type === null ? null : { ...found, name: safeWhatsAppName(found.name), type };
  }
  private readonly backend: AttachmentBackend = {
    permitted: (agent, row) => {
      // The purpose fit of the delivery still applies. The rules are read again.
      const loc = this.locator(row);
      if (!loc) return false;
      const [decision] = this.deps.policy.decide({ agent, operation: row.operation, purpose: "", taskId: null, need: "", purposeFit: loc.purposeFit ?? null, chats: [loc.chat] });
      // An approved handle survives a later "ask". A rule handle needs the rules to allow the chat now.
      return decision !== undefined && (row.via === "approval" ? decision.kind !== "deny" : decision.kind === "allow");
    },
    fetch: async (row: HandleRow, maxBytes) => {
      const loc = this.locator(row);
      const bytes = loc ? await this.source.attachment?.(loc.message, loc.item, maxBytes) ?? null : null;
      return bytes && this.supported(bytes);
    },
  };

  private pendingInfo(frame: Frame, request: PendingRequest | undefined): PendingInfo | null {
    const op = frame.op;
    if (!request || !op || !request.items.some((item) => item.state === "pending" || approved(item.state))) return null;
    // An approved query that failed at the source waits only for a retry.
    const action = approved(request.items[0]!.state)
      ? "Call check_request to retry this approved query."
      : approvalPath(frame.ctx) === "chat"
      ? chatApprovalText()
      : this.deps.lifecycle.ownerText("ownerRun", request);
    return { request_id: request.id, expires_at: request.expires_at, items: pendingItems(),
      message: [approved(request.items[0]!.state) ? "This query has approval, but Warden did not deliver it." : "Warden needs the owner's approval for this query.", `Request: ${request.id}`,
        `Operation: ${describeOperation(op, "client")}`, `Purpose: ${request.purpose}`, action].join("\n"), ...this.deps.lifecycle.pendingFields(request) };
  }

  /** The answer for a new request of this call, before the request exists. The real one has the same size. */
  private waiting(frame: Frame): MessageResponse {
    const at = this.now().toISOString();
    const request: PendingRequest = { id: `req_${"0".repeat(12)}`, agent: frame.ctx.agent.id, approval_mode: frame.ctx.agent.approval_mode, question: null, purpose: frame.entry.purpose ?? "",
      task_id: frame.entry.task_id, created_at: at, expires_at: at, payload: null, items: [{ resource: MESSAGE_QUERY_ITEM, description: "", reason: "", state: "pending", count: null }] };
    return { ...this.empty(), status: "ok", pending: this.pendingInfo(frame, request) };
  }

  private finish(frame: Frame, message: string | null = null): MessageResponse {
    try { return this.deliver(frame, message); }
    catch (error) { if (!(error instanceof ReplyTooLargeError)) throw error; return this.refuse(frame); }
  }
  /**
   * The answer in place of one that cannot leave: it is over the response limit, or the call `failed`. Nothing is delivered.
   * The owner's answer of this call is a decision of its own, so it is recorded again: an approval waits for a later call and a denial is final.
   * A failed call records it also when the client is gone, but not for an agent or a device that is gone.
   */
  private refuse(frame: Frame, { message, note, failed }: { message: string | null; note: string; failed?: boolean } = { message: RESULT_TOO_LARGE, note: "source_unavailable" }): MessageResponse {
    return frame.call.commit(() => undefined, (ledger): MessageResponse => {
      if (!failed) frame.call.assertAuthorized();
      else if (frame.ctx.isAuthorized?.() === false) throw new Error("The call is no longer authorized");
      this.assertDevice();
      let request = this.authority(frame, ledger.request());
      this.undelivered(frame, note);
      if (request) {
        const changed = ledger.answer(frame.answers).includes(MESSAGE_QUERY_ITEM);
        request = ledger.request()!;
        const item = this.genericAudit(frame, request.items[0]!.state);
        item.approved_count = null;
        const answer = frame.answers[MESSAGE_QUERY_ITEM];
        delete item.ignored_answer;
        if (answer) { if (changed) item.approval = answer; else item.ignored_answer = answer; }
      }
      return this.naming(frame, { ...this.empty(), message }, request);
    });
  }
  private deliver(frame: Frame, message: string | null): MessageResponse {
    // The lifecycle opens the transaction and appends the entry. The rules are read again inside it, and the claim commits with the entry.
    return frame.call.commit(() => undefined, (ledger): MessageResponse => {
      frame.call.assertAuthorized();
      this.assertDevice();
      let request = this.authority(frame, ledger.request());
      const op = frame.op;
      const scope = op && isQueryOperation(op) ? op.scope : request?.items.map((item) => item.resource) ?? [];
      const all = [...new Set([...frame.direct, ...scope, ...frame.results.keys()])];
      const decisions = this.decide(frame, all);
      const visible = (uri: string) => frame.refs.has(uri) && decisions.get(uri)?.kind !== "deny";
      const refused = frame.refused || (op !== undefined && isQueryOperation(op) && this.refusedByRule(frame, op, decisions));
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
        // The answer of the owner stays in the entry, but the rule defeats it: nothing is delivered, and the request ends.
        if (refused) ledger.deny([MESSAGE_QUERY_ITEM]);
        else if (frame.queryReady) claimed = new Set(ledger.claim(frame.preparedItems));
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
      // A refused query delivers nothing, also when a rule allows its chats.
      const currentDirect = op && !refused ? this.authorizedScope(frame, []).scope : [];
      const direct = frame.direct.filter((uri) => currentDirect.includes(uri) && visible(uri) && decisions.get(uri)?.kind === "allow");
      const permitted = new Set([...direct, ...(requestDelivered ? (op && isQueryOperation(op) ? scope.filter(visible) : [...claimed].filter(visible)) : [])]);
      const candidates: ChatCandidate[] = [];
      const maxCandidates = frame.ctx.maxCandidates?.() ?? MAX_CANDIDATES;
      const chats: ChatResult[] = [];
      for (const uri of permitted) {
        const decision = decisions.get(uri)!;
        if (op && isQueryOperation(op) && op.output === "clarify") {
          // The entry names only the candidates that the agent gets.
          if (candidates.length >= maxCandidates) break;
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
        // Hosted: the number of matches comes from WhatsApp, so the entry holds only the number of delivered messages.
        const audit = this.item(frame, decision, "returned", this.deps.hosted ? undefined : candidate.count);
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
      const status = refused ? "not_available" : candidates.length ? "clarify" : pending || requestDelivered || directAuthority || direct.length ? "ok" : "not_available";
      chats.sort((a, b) => newestFirst(a.last_at, b.last_at));
      frame.entry.status = status;
      const response: MessageResponse = { status, source: this.deps.source.name, untrusted: true, chats, ...(candidates.length ? { candidates } : {}),
        pending, message: message ?? (candidates.length ? "Choose one chat and submit a new request." : null) };
      // Inside the transaction: the error undoes the claim and the handles, so an answer that cannot leave uses no approval.
      // An answer without data counts too: a pending request also takes room.
      if (!this.fits(frame, response)) throw new ReplyTooLargeError();
      return response;
    });
  }
}
