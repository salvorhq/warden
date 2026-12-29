import { contentDigest, documentType, emailProof, hostedEmailType, hostedEvidenceOf, proofSalt, proofStructureFits, safeName, type AttachmentBackend, type AttachmentHandleStore, type BackendFetch,
  type HandleRow, type HostedEmailLocator } from "../../attachments.js";
import type { AuditEntry, AuditItem } from "../../audit.js";
import type { Connector } from "../../application/connector.js";
import { approvalPath, approved, intWithin, ReplyTooLargeError, textWithin, type CallContext } from "../../application/context.js";
import type { Call, CallOpening, Lifecycle } from "../../application/lifecycle.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../../application/owner.js";
import type { Config } from "../../config.js";
import type { PendingRequest } from "../../pending.js";
import { NO_CONNECTION_ID_MESSAGE, sameHostedConnection } from "../../ports/google-tokens.js";
import type { ApprovalItem, ItemAnswer, PendingInfo, ResourceDecision } from "../../types.js";
import { auditArgsOf, describeNeed, describeOperation } from "../operation.js";
import { normalize, parseQuery, QueryValidationError } from "../query.js";
import { compactPending, longestRefusal, namedRefusal, tooLargeRefusal } from "../reply-limit.js";
import { isStoredEmailOperation } from "../stored-operation.js";
import { parseTimeArg, parseWindow } from "../time.js";
import { CATEGORIES, HOSTED_OPERATION_FORMAT, IS_DRAFT, MAX_CANDIDATES, MESSAGE_QUERY_ITEM, type AuditArgs, type Category, type ChatCandidate, type ChatResult,
  type EmailOperation, type EmailQuery, type MessageOut, type MessageResponse } from "../types.js";
import type { EmailAccountRow } from "./accounts.js";
import { folderOf, type Addr, type MessageBody, type MessageMeta, type ReadBudget, type SnapshotPart } from "./adapter.js";
import { bodyText } from "./body.js";
import type { EmailPolicy } from "./policy.js";
import { buildGmailQuery } from "./query.js";
import { AccountFailure, type EmailSource } from "./source.js";
import { ACCOUNT_ID, ACCOUNT_SCOPE, addrUri, ALL_EMAIL, domainOf, normalizeAddress, parseMessageUri, parseSelector, messageUri, threadUri } from "./uri.js";
import { chatApprovalText } from "../../approvals/wording.js";

/** A new item for each request and each prompt, because tenants share this module and an approver can change the item. */
const genericItem = (): ApprovalItem => ({ uri: MESSAGE_QUERY_ITEM, description: "Email query", reason: "Approval required." });
/**
 * The hosted audit categories (review round 1, B1, round 2, finding 1): a participant address, a participant domain,
 * a label, and any other resource. A hosted audit item names only these, the query item and account scopes.
 */
export const HOSTED_PARTICIPANT = "email://participant";
export const HOSTED_DOMAIN = "email://participant-domain";
export const HOSTED_LABEL = "email://label";
export const HOSTED_OTHER = "email://resource";
const BODY_BATCH = 5;
/**
 * Hosted (review round 5, finding 26): the issuance reads of one call read at most this many times the attachment size
 * cap in answer bytes (base64 JSON). At the hosted cap of 5 MiB that is 20 MiB, about three attachments at the cap.
 * After that the call reads no more bytes and issues no more handles: the attachments are listed with no ID.
 */
export const ISSUANCE_READ_FACTOR = 4;
const ACCOUNT_CONCURRENCY = 4;

/** Account stages share no body results. Preserve input order and drain every worker before finalization. */
async function accountStages<T>(accounts: EmailAccountRow[], work: (account: EmailAccountRow) => Promise<T>): Promise<T[]> {
  const results: T[] = new Array(accounts.length);
  let next = 0; let stopped = false;
  const workers = await Promise.allSettled(Array.from({ length: Math.min(ACCOUNT_CONCURRENCY, accounts.length) }, async () => {
    while (!stopped && next < accounts.length) {
      const index = next++;
      try { results[index] = await work(accounts[index]!); }
      catch (error) { stopped = true; throw error; }
    }
  }));
  const failed = workers.find((r) => r.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  return results;
}
export interface EmailSearchInput {
  query: string; chat?: string; from?: string; since?: string; until?: string; limit?: number; account?: string;
  categories?: Category[]; purpose: string; task_id?: string | null;
}
export interface EmailReadInput {
  chat?: string; around?: string; since?: string; until?: string; limit?: number; account?: string;
  categories?: Category[]; purpose: string; task_id?: string | null;
}
export interface EmailDigestInput {
  window: string; include_archived?: boolean; per_chat?: number; account?: string;
  categories?: Category[]; purpose: string; task_id?: string | null;
}
interface Dependencies {
  source: Pick<EmailSource, "name" | "attachment" | "accountsInScope" | "owners" | "participants" | "main" | "collect" | "thread" | "threadOf" | "body" | "spamThreadIds">
    & Partial<Pick<EmailSource, "snapshot" | "partBytes">>;
  policy: EmailPolicy; config: Config;
  /**
   * The hosted profile: an attachment handle stores identifiers only (HOSTED_EMAIL_LOCATOR_KEYS). The fetch reads the
   * participants again from Gmail and checks the rules again. Default false: the locator of self-hosted Warden, as before.
   */
  hosted?: boolean;
  /**
   * The hosted profile: the connection ID of an account now (connectionOf over the token port). A request and a handle
   * keep the ID of their connection, and a changed ID makes them not_available (review round 1, M5). null: the port
   * gives none, so the account's created_at binds alone. undefined: unreadable, so nothing binds. Absent: always null.
   */
  connection?: (accountId: string) => string | null | undefined;
  /**
   * The original messages of each message that is a reply or forward draft of Warden (readOrigins), as the audit log has them now.
   * Absent: this Warden saves no drafts.
   */
  originsOf?: (accountId: string, messages: readonly MessageMeta[]) => Map<string, string[]>;
  /** Looks for the draft of each forward whose save has no known result (LostDrafts.find), before originsOf. It never throws. */
  findLostDrafts?: (accountId: string) => Promise<void>;
  /** without a store the flow lists attachments but issues no handles. */
  attachments?: AttachmentHandleStore;
  now?: () => Date;
  /** The shared request lifecycle: the approval store, the purpose check, the audit log and the delivery transaction. */
  lifecycle: Lifecycle;
}
interface PreparedEmail {
  accountId: string; meta: MessageMeta; spam: boolean; body: MessageOut | null;
  /** The stable Gmail part of each attachment (MessageBody.parts). The hosted handle stores it instead of the name. */
  parts?: Array<string | null>;
  /** The content revision of each attachment (MessageBody.revisions). The hosted proof binds it. */
  revisions?: Array<string | null>;
  /** The file part of each attachment (MessageBody.files), in memory for the hosted digest read. */
  files?: SnapshotPart[];
  /** Hosted: the sha256 digest of the bytes of each attachment, read once at issuance. null: no digest, no handle. */
  digests?: Array<string | null>;
  state: "unselected" | "selected" | "returned" | "missing" | "failed";
}
interface CandidateEvidence { candidate: ChatCandidate; accountId: string; meta: MessageMeta; address: string }
/** One tool call. `call` is the lifecycle's handle; `ctx` and `entry` are its context and its audit entry. */
interface Frame {
  call: Call; ctx: CallContext; entry: AuditEntry; op?: EmailOperation; purposeFit: number | null; direct: boolean;
  answers: Record<string, ItemAnswer>;
  preparedApproval: boolean; started: boolean; checkedAccounts: string[]; accounts: Map<string, EmailAccountRow>;
  metadataSuccess: Set<string>; lookupSuccess: Set<string>; unreadFailures: Set<string>; failed: Map<string, Set<string>>;
  /** The original messages of a draft of Warden, by account and message ID. No entry: this call did not look for them. */
  origins: Map<string, string[]>;
  /** The people of each original message, by account and message ID. null: it is gone, or Warden cannot read its people. */
  originals: Map<string, MessageMeta | null>;
  prepared: PreparedEmail[]; candidates: CandidateEvidence[]; nameResult: "none" | "empty" | "clarify" | "resolved";
  aroundTarget?: { accountId: string; meta: MessageMeta };
  resolvedAddress?: string; queries: Record<string, string[]>;
  /** Hosted: the bytes that the issuance reads of this call may still read (ISSUANCE_READ_FACTOR). */
  readBudget?: ReadBudget;
}
const publicArgs = (input: object, keys: string[]): AuditArgs => Object.fromEntries(keys.filter((k) =>
  Object.hasOwn(input, k) && (input as Record<string, unknown>)[k] !== undefined).map((k) => {
  const value = (input as Record<string, unknown>)[k];
  return [k, Array.isArray(value) ? JSON.stringify(value) : value as string | number | boolean | null];
}));
/** Every address of a message (From, To, Cc), for the proof of a hosted handle. */
const participantSet = (meta: MessageMeta): string[] => [meta.from, ...meta.to, ...meta.cc].filter((a): a is Addr => a !== null).map((a) => a.address);
/** The hosted audit resource of a decision: a fixed value, never a copy of an address, a domain or a label. */
function hostedResource(resource: string): string {
  if (resource === MESSAGE_QUERY_ITEM || resource === ALL_EMAIL || ACCOUNT_SCOPE.test(resource)) return resource;
  if (resource.startsWith("email://domain/")) return HOSTED_DOMAIN;
  if (resource.startsWith("email://addr/")) return HOSTED_PARTICIPANT;
  return resource.startsWith("label:") ? HOSTED_LABEL : HOSTED_OTHER;
}
const messageKey = (account: string, id: string): string => `${account}:${id}`;
const categoryOf = (meta: MessageMeta): Category => {
  for (const [label, category] of [["CATEGORY_PROMOTIONS", "promotions"], ["CATEGORY_SOCIAL", "social"],
    ["CATEGORY_UPDATES", "updates"], ["CATEGORY_FORUMS", "forums"]] as const) if (meta.labelIds.includes(label)) return category;
  return "primary";
};

/** authorize the exact query before any Google call. */
export class EmailFlow {
  private readonly now: () => Date;
  /** The connector value that the lifecycle knows (plan 3.7). The methods of this class are its tool handlers. */
  readonly connector: Connector<EmailOperation>;
  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? (() => new Date());
    this.connector = deps.lifecycle.register<Connector<EmailOperation>>({
      id: "email", source: "email", needsPurpose: true,
      tools: [
        { name: "search_messages", handler: (ctx, input: EmailSearchInput) => this.search(ctx, input) },
        { name: "get_messages", handler: (ctx, input: EmailReadInput) => this.read(ctx, input) },
        { name: "message_digest", handler: (ctx, input: EmailDigestInput) => this.digest(ctx, input) },
      ],
      available: () => deps.source.accountsInScope(null).length > 0,
      // Hosted (review round 2, finding 18): only a request in the hosted format. An older row is unreadable here.
      payload: { version: 2, adopt: (stored, request) => this.readable(stored, request) ? stored : null,
        check: (op, items) => { assertWholeRequestItem(items, MESSAGE_QUERY_ITEM); if (!this.readable(op)) throw new Error("The email operation is not consistent."); },
        read: (version, payload, request) => version === 2 && this.readable(payload, request) ? payload : null },
      // check_request has an `items` key. This connector returns its data in its own fields, so the key is empty.
      resume: async (ctx, requestId, answer) => ({ ...(await this.resume(ctx, requestId, answer)), items: [] }),
      owner: {
        // The owner list shows the public summary of the query and one generic item. The two null keys are part of the printed shape.
        summary: (request, op) => ({ ...ownerBase(request), question: describeOperation(op), operation: { op: op.op, args: op.publicArgs }, granola: null, notion: null,
          items: [{ resource: MESSAGE_QUERY_ITEM, description: "Email query", reason: "Allow one response to this query.",
            state: request.items.find((item) => item.state === "pending")?.state ?? request.items[0]?.state ?? "expired", count: null }] }),
        review: (request, op, answer, resource) => wholeRequestReview({ request, answer, resource, item: MESSAGE_QUERY_ITEM,
          what: "Email query", question: `${op.op} Email messages`, source: "email", args: auditArgsOf(op) }),
      },
    });
  }

  /** A complete and consistent email operation. Hosted: also in the hosted format, so a row of an older core is never read. */
  private readable(value: unknown, request?: PendingRequest): value is EmailOperation {
    return isStoredEmailOperation(value, request) && (!this.deps.hosted || value.format === HOSTED_OPERATION_FORMAT);
  }

  /** One tool call through the lifecycle: it ends with a committed audit entry, or with the empty answer. */
  private run(ctx: CallContext, opening: CallOpening, work: (frame: Frame) => Promise<MessageResponse>): Promise<MessageResponse> {
    let frame: Frame | undefined;
    const of = (call: Call): Frame => frame ??= { call, ctx: call.ctx, entry: call.entry, purposeFit: null, direct: false, preparedApproval: false, started: false,
      checkedAccounts: [], answers: Object.create(null), accounts: new Map(), metadataSuccess: new Set(), lookupSuccess: new Set(), unreadFailures: new Set(),
      failed: new Map(), origins: new Map(), originals: new Map(), prepared: [], candidates: [], nameResult: "none", queries: {} };
    return this.deps.lifecycle.run(ctx, this.connector, opening, { work: (call) => work(of(call)), failure: (call) => this.failed(of(call)), unavailable: () => this.empty() });
  }

  async search(ctx: CallContext, input: EmailSearchInput): Promise<MessageResponse> {
    return this.run(ctx, { tool: "search_messages", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      const times = this.times(input); const limit = input.limit ?? 20;
      if (!this.validCommon(input) || !times || !textWithin(input.query, 500) || !intWithin(limit, 50) ||
        (input.chat !== undefined && !textWithin(input.chat, 200)) || (input.from !== undefined && !textWithin(input.from, 200))) return this.invalid(frame);
      try { if (!parseQuery(input.query).length) return this.invalid(frame); }
      catch (e) { if (e instanceof QueryValidationError) return this.invalid(frame, e.message); throw e; }
      return this.initial(frame, { op: "search", query: input.query, chat: input.chat ?? null, from: input.from ?? null,
        ...times, limit, accounts: input.account ? [input.account] : null, categories: input.categories ?? null },
      publicArgs(input, ["query", "chat", "from", "since", "until", "limit", "account", "categories"]));
    });
  }
  async read(ctx: CallContext, input: EmailReadInput): Promise<MessageResponse> {
    return this.run(ctx, { tool: "get_messages", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      const times = this.times(input); const limit = input.limit ?? 30;
      const around = input.around === undefined ? null : parseMessageUri(input.around);
      if (!this.validCommon(input) || !times || !intWithin(limit, 100) || (!input.chat && !input.around) ||
        (input.chat !== undefined && !textWithin(input.chat, 200)) || (input.around !== undefined && !around) ||
        (around && input.account !== undefined && input.account !== around.account)) return this.invalid(frame);
      return this.initial(frame, { op: "read", chat: input.chat ?? null, around: input.around ?? null, ...times, limit,
        accounts: around ? [around.account] : input.account ? [input.account] : null, categories: input.categories ?? null },
      publicArgs(input, ["chat", "around", "since", "until", "limit", "account", "categories"]));
    });
  }
  async digest(ctx: CallContext, input: EmailDigestInput): Promise<MessageResponse> {
    return this.run(ctx, { tool: "message_digest", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      const start = typeof input.window === "string" ? parseWindow(input.window, this.now()) : null;
      const perChat = input.per_chat ?? 50; const includeArchived = input.include_archived ?? true;
      if (!this.validCommon(input) || !start || !intWithin(perChat, 200) || typeof includeArchived !== "boolean") return this.invalid(frame);
      return this.initial(frame, { op: "digest", since: start.toISOString(), include_archived: includeArchived, per_chat: perChat,
        accounts: input.account ? [input.account] : null, categories: input.categories ?? null },
      publicArgs(input, ["window", "include_archived", "per_chat", "account", "categories"]));
    });
  }
  private times(input: { since?: string; until?: string }): { since: string | null; until: string | null } | null {
    const now = this.now(); const since = input.since === undefined ? null : parseTimeArg(input.since, now);
    const until = input.until === undefined ? null : parseTimeArg(input.until, now);
    if ((input.since !== undefined && !since) || (input.until !== undefined && !until) || (since && until && since > until)) return null;
    return { since: since?.toISOString() ?? null, until: until?.toISOString() ?? null };
  }
  private validCommon(input: { purpose: unknown; task_id?: unknown; account?: unknown; categories?: unknown }): boolean {
    return textWithin(input.purpose, 2000) && (input.task_id === undefined || input.task_id === null ||
      typeof input.task_id === "string" && input.task_id.length <= 200) &&
      (input.account === undefined || typeof input.account === "string" && ACCOUNT_ID.test(input.account)) &&
      (input.categories === undefined || Array.isArray(input.categories) && input.categories.length > 0 && input.categories.length <= 5 &&
        input.categories.every((c) => CATEGORIES.includes(c)) && new Set(input.categories).size === input.categories.length);
  }
  private async initial(frame: Frame, query: EmailQuery, args: AuditArgs): Promise<MessageResponse> {
    const selector = query.op !== "digest" && query.chat ? parseSelector(query.chat) : null;
    const op: EmailOperation = { version: 2, source: "email", op: query.op, query, publicArgs: args, scope: [],
      selector: selector && selector.kind !== "name" ? selector.uri : null, output: "messages", ...(this.deps.hosted ? { format: HOSTED_OPERATION_FORMAT } : {}) };
    frame.op = op; frame.entry.args = auditArgsOf(op); frame.entry.question = query.op === "search" ? query.query : null;
    const accounts = this.deps.source.accountsInScope(query.accounts);
    frame.checkedAccounts = accounts.map((a) => a.id); frame.accounts = new Map(accounts.map((a) => [a.id, a]));
    // Hosted (review round 2, finding 5): no request without the connection ID of each account in scope.
    if (this.deps.hosted && accounts.some((a) => this.connection(a.id) === undefined)) {
      frame.entry.note = "no_connection_id";
      return { ...this.finish(frame), message: NO_CONNECTION_ID_MESSAGE };
    }
    op.accountIdentities = Object.fromEntries(accounts.map((a) => [a.id, this.identityOf(a)]));
    op.scope = accounts.filter((a) => this.scopeDecision(frame, a.id).kind !== "deny").map((a) => a.id);
    if (!op.scope.length) return this.finish(frame);
    // The lifecycle runs the purpose check. The fit goes to the policy, which can only keep a rule result or make it stricter.
    frame.purposeFit = await frame.call.purpose(describeNeed(op));
    const needsApproval = op.selector ? op.scope.some((id) => this.scopeDecision(frame, id).kind !== "allow") : this.requiresApproval(frame, op.scope);
    frame.direct = !needsApproval;
    if (needsApproval) {
      // The owner gets no request whose ID cannot reach the agent, also when the call fails after the request exists.
      // Only an answer that WhatsApp shares has a limit.
      const waiting = this.waiting(frame);
      if (this.overLimit(frame, waiting) || this.overLimit(frame, { ...longestRefusal("email"), pending: compactPending(waiting.pending!) })) return this.refuse(frame);
      frame.call.ask({ question: describeOperation(op), items: [genericItem()], payload: op });
      await this.prompt(frame);
    }
    return this.complete(frame);
  }
  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<MessageResponse> {
    return this.run(ctx, { tool: answer === undefined ? "check_request" : "approve_request", purpose: null, taskId: null }, async (frame) => {
      if (!textWithin(requestId, 100) || answer !== undefined && (!ctx.agent.chat_approval || !["allow_once", "deny"].includes(answer))) return this.invalid(frame);
      const request = frame.call.stored(requestId);
      const stored = frame.call.payloadOf<EmailOperation>(request);
      if (!request || !stored || request.agent !== ctx.agent.id ||
        answer !== undefined && request.approval_mode === "owner") return this.finish(frame);
      frame.op = stored; frame.call.adopt(request); frame.checkedAccounts = frame.op.scope;
      Object.assign(frame.entry, { purpose: request.purpose, task_id: request.task_id,
        question: frame.op.query.op === "search" ? frame.op.query.query : null, args: auditArgsOf(frame.op) });
      if (!frame.op.accountIdentities || frame.op.scope.some((id) => !frame.op!.accountIdentities?.[id])) {
        frame.entry.note = "stale_email_request";
        return { ...this.finish(frame), pending: null, message: "This email request has no account identity. Submit a new request." };
      }
      if (answer !== undefined) {
        frame.entry.approval_path = "chat"; frame.entry.weak = true;
        frame.answers = { [MESSAGE_QUERY_ITEM]: answer }; frame.call.reserve();
      } else await this.prompt(frame);
      return this.complete(frame);
    });
  }
  /**
   * The identity that a request binds. Self-hosted: the address and created_at, as before. Hosted (review round 1, M5,
   * minor 11): created_at and the connection ID. No address, because the account row holds it.
   */
  private identityOf(a: EmailAccountRow): { address: string; created_at: string; generation?: string } {
    if (!this.deps.hosted) return { address: a.address, created_at: a.created_at };
    const generation = this.connection(a.id);
    return { address: "", created_at: a.created_at, ...(generation !== undefined ? { generation } : {}) };
  }
  /** Hosted: the connection ID of an account now. undefined: the port gives none, or none in the valid form. */
  private connection(account: string): string | undefined {
    const now = this.deps.connection?.(account);
    return typeof now === "string" ? now : undefined;
  }
  private sameIdentity(identity: { address: string; created_at: string; generation?: string }, a: EmailAccountRow): boolean {
    if (identity.created_at !== a.created_at) return false;
    return this.deps.hosted ? sameHostedConnection(identity.generation, this.connection(a.id)) : identity.address === a.address;
  }
  private input(frame: Frame, account: string) {
    return { agent: frame.ctx.agent.id, operation: frame.op!.op, account, purposeFit: frame.purposeFit };
  }
  private scopeDecision(frame: Frame, account: string): ResourceDecision {
    const i = this.input(frame, account); const s = frame.op!.selector ? parseSelector(frame.op!.selector) : null;
    return s?.kind === "addr" ? this.deps.policy.correspondent({ ...i, address: s.address }) :
      s?.kind === "domain" ? this.deps.policy.domain({ ...i, domain: s.domain }) : this.deps.policy.account(i);
  }
  private requiresApproval(frame: Frame, accounts: string[]): boolean {
    return this.deps.policy.requiresQueryApproval({ agent: frame.ctx.agent.id, operation: frame.op!.op, purposeFit: frame.purposeFit, accounts });
  }
  /** `failed`: the client can be gone, but not the agent. */
  private request(frame: Frame, failed = false): PendingRequest | undefined {
    if (!failed) frame.call.assertAuthorized();
    else if (frame.ctx.isAuthorized?.() === false) throw new Error("The call is no longer authorized");
    if (!frame.call.requestId) return undefined;
    const request = frame.call.request();
    const stored = frame.call.payloadOf<EmailOperation>(request);
    if (!request || request.agent !== frame.ctx.agent.id ||
      !stored || JSON.stringify(stored) !== JSON.stringify(frame.op)) {
      throw new Error("The approval authority changed.");
    }
    return request;
  }
  private eligible(frame: Frame, request = this.request(frame)): boolean {
    const item = request?.items.find((i) => i.resource === MESSAGE_QUERY_ITEM);
    return !!item && (approved(item.state) || item.state === "pending" && frame.answers[MESSAGE_QUERY_ITEM] === "allow_once");
  }
  /** Permission and identity evidence survives operational source failures. */
  private authorizedAccounts(frame: Frame): EmailAccountRow[] {
    const request = this.request(frame);
    if (!frame.op || (!frame.direct && !(frame.preparedApproval && this.eligible(frame, request)))) return [];
    const accounts = this.deps.source.accountsInScope(frame.op.scope, { includeUnavailable: true }).filter((a) => {
      const identity = frame.op!.accountIdentities?.[a.id];
      if (!identity || !this.sameIdentity(identity, a)) return false;
      const original = frame.accounts.get(a.id);
      if (original && (a.address !== original.address || a.created_at !== original.created_at || a.path !== original.path)) return false;
      const decision = this.scopeDecision(frame, a.id);
      return decision.kind !== "deny";
    });
    if (frame.direct && !frame.op.selector && this.requiresApproval(frame, accounts.map((a) => a.id))) return [];
    return accounts.filter((a) => !frame.direct || this.scopeDecision(frame, a.id).kind === "allow");
  }
  private currentAccounts(frame: Frame): EmailAccountRow[] {
    const authorized = this.authorizedAccounts(frame);
    const ready = new Set(this.deps.source.accountsInScope(authorized.map((a) => a.id)).map((a) => a.id));
    return authorized.filter((a) => ready.has(a.id));
  }
  private async prompt(frame: Frame): Promise<void> {
    const request = this.request(frame); const path = approvalPath(frame.ctx);
    if (!request) return;
    frame.entry.approval_path = path; frame.entry.weak = path === "chat";
    if (!request.items.some((i) => i.state === "pending")) return;
    const result = await frame.call.prompt({ question: describeOperation(frame.op!, "client"),
      purpose: request.purpose, items: [genericItem()], messages: { operation: frame.op!.op, fieldLimit: 1, query: true, label: "Email" } });
    if (result.kind === "answered" && result.answers[MESSAGE_QUERY_ITEM] !== undefined) {
      frame.answers = { [MESSAGE_QUERY_ITEM]: result.answers[MESSAGE_QUERY_ITEM] === "allow_once" ? "allow_once" : "deny" };
      // The call takes its place in the request's queue in the continuation that received the answer.
      frame.call.reserve();
    }
  }
  private complete(frame: Frame): Promise<MessageResponse> {
    return frame.call.exclusive(async () => { await this.prepare(frame); return this.settle(frame); });
  }
  /** Delivers now, or together with the other sources of a combined answer. */
  private settle(frame: Frame): MessageResponse | Promise<MessageResponse> {
    const { together } = frame.ctx;
    if (!together) return this.finish(frame);
    const pending = this.pendingInfo(frame, this.request(frame));
    return together({ deliver: () => this.finish(frame), preview: () => frame.call.preview(() => this.finish(frame)),
      floor: { ...longestRefusal("email"), pending: pending && compactPending(pending) },
      clarifies: frame.nameResult === "clarify" });
  }
  private fail(frame: Frame, account: string, error: unknown): void {
    if (!(error instanceof AccountFailure)) throw error;
    const failures = frame.failed.get(account) ?? new Set<string>(); failures.add(error.kind); frame.failed.set(account, failures);
  }
  private query(frame: Frame, account: string, name?: string): string {
    const op = frame.op!; const q = op.query;
    const selector = name ? { kind: "name" as const, name } : frame.resolvedAddress ? { kind: "addr" as const, address: frame.resolvedAddress } :
      op.selector ? parseSelector(op.selector) : null;
    const wrapped = buildGmailQuery({ query: !name && q.op === "search" ? q.query : null, selector,
      from: !name && q.op === "search" ? q.from : null, since: name ? null : q.since,
      until: !name && q.op !== "digest" ? q.until : null, categories: name ? null : q.categories,
      inboxOnly: !name && q.op === "digest" && !q.include_archived,
      excludes: this.deps.policy.deniedTargets(frame.ctx.agent.id, op.op, account).filter((target) =>
        ![...this.deps.source.owners()].some((owner) => target.includes("@") ? owner === target : domainOf(owner) === target)), maxExcludes: this.deps.config.email.max_query_excludes });
    (frame.queries[account] ??= []).push(wrapped.q); return wrapped.q;
  }
  /**
   * The rules for one message. A reply or forward draft of Warden has content of its original messages, and Warden saves it
   * without a question. So the rules of now for the people of each original message count too, and the strictest answer wins.
   */
  private messageDecision(frame: Frame, account: string, meta: MessageMeta): ReturnType<EmailPolicy["message"]> {
    const own = this.peopleDecision(frame, account, meta);
    if (!this.deps.originsOf) return own;
    const origins = frame.origins.get(messageKey(account, meta.id));
    if (!origins) return own.verdict === "deny" ? own : { ...own, verdict: "ask" };
    const all = [own, ...origins.map((id) => {
      const original = frame.originals.get(messageKey(account, id));
      if (original) return this.peopleDecision(frame, account, original);
      // This call did not read the original message, so it cannot give the draft, also with an approval.
      if (original === undefined) return { verdict: "ask" as const, decisions: [] };
      // Nobody knows who is in it. Only an approved query gives the draft, and only when no rule denies a person.
      const open = frame.preparedApproval && !this.deps.policy.deniesPeople(frame.ctx.agent.id, frame.op!.op);
      return { verdict: open ? "deliver" as const : "ask" as const, decisions: [] };
    })];
    const verdict = (["deny", "ask"] as const).find((each) => all.some((one) => one.verdict === each)) ?? "deliver";
    return { verdict, decisions: all.flatMap((one) => one.decisions) };
  }
  private peopleDecision(frame: Frame, account: string, meta: MessageMeta) {
    return this.deps.policy.message({ ...this.input(frame, account), participants: this.deps.source.participants(meta), approved: frame.preparedApproval });
  }
  /** Reads the audit log only, so the delivery can do it again in its transaction. */
  private findOrigins(frame: Frame, account: string, messages: readonly MessageMeta[]): void {
    if (!this.deps.originsOf || !messages.length) return;
    const found = this.deps.originsOf(account, messages);
    for (const meta of messages) frame.origins.set(messageKey(account, meta.id), found.get(meta.id) ?? []);
  }
  /** The original messages of these messages, as the audit log has them after the search for a draft with a lost result. */
  private async lookUpOrigins(frame: Frame, account: string, messages: readonly MessageMeta[]): Promise<void> {
    if (messages.some((meta) => meta.labelIds.includes("DRAFT") && this.peopleDecision(frame, account, meta).verdict === "deliver")) await this.deps.findLostDrafts?.(account);
    this.findOrigins(frame, account, messages);
  }
  /** The original messages of this message that this call did not read. Without them, only its own people are known, and they must allow it. */
  private unread(frame: Frame, account: string, meta: MessageMeta): string[] {
    if (!meta.participantsValid || this.peopleDecision(frame, account, meta).verdict !== "deliver") return [];
    return (frame.origins.get(messageKey(account, meta.id)) ?? []).filter((id) => !frame.originals.has(messageKey(account, id)));
  }
  /** Reads the people of each original message of this message from Gmail. Nothing of them reaches the agent. `near`: messages that this call has already. */
  private async loadOrigins(frame: Frame, account: EmailAccountRow, meta: MessageMeta, near: readonly MessageMeta[]): Promise<void> {
    for (const id of this.unread(frame, account.id, meta)) {
      let original = near.find((each) => each.id === id);
      if (!original) {
        if (!this.currentAccounts(frame).some((a) => a.id === account.id)) return;
        const thread = await this.deps.source.threadOf(account, id);
        original = thread === null ? undefined : (await this.deps.source.thread(account, thread)).find((each) => each.id === id);
      }
      frame.originals.set(messageKey(account.id, id), original?.participantsValid ? original : null);
    }
  }
  /**
   * The messages of the answer, the newest first. Warden reads the original messages of a draft only when the draft has a place in the
   * answer. When Gmail then fails, only this draft is lost, and the next message takes its place. An approval is for one answer,
   * so for an approved query the whole account fails, as for each other failed read, and the approval can stay for a retry.
   */
  private async select(frame: Frame, found: ReadonlyMap<string, readonly MessageMeta[]>): Promise<PreparedEmail[]> {
    const q = frame.op!.query;
    for (;;) {
      const selected: PreparedEmail[] = []; const counts = new Map<string, number>();
      let again = false;
      for (const e of frame.prepared) {
        const key = q.op === "digest" ? this.main(frame, e).address : ""; const count = counts.get(key) ?? 0;
        if (count >= (q.op === "digest" ? q.per_chat : q.limit)) { if (q.op === "digest") continue; break; }
        const account = this.currentAccounts(frame).find((a) => a.id === e.accountId);
        if (!account || e.state === "failed") continue;
        try { await this.loadOrigins(frame, account, e.meta, found.get(account.id) ?? []); }
        catch (error) {
          // A rule blocks the draft already, so no retry could give it.
          if (this.messageDecision(frame, e.accountId, e.meta).verdict === "deny") continue;
          this.fail(frame, account.id, error);
          if (!frame.preparedApproval) { e.state = "failed"; continue; }
          frame.prepared = frame.prepared.filter((each) => each.accountId !== account.id); frame.metadataSuccess.delete(account.id);
          again = true; break;
        }
        if (this.messageDecision(frame, e.accountId, e.meta).verdict !== "deliver") continue;
        selected.push(e); counts.set(key, count + 1);
      }
      if (!again) return selected;
    }
  }
  /** The requested target stays outside date/category/result filters. */
  private aroundPermitted(frame: Frame, accounts: Set<string>): boolean {
    if (frame.op?.query.op !== "read" || !frame.op.query.around) return true;
    const target = frame.aroundTarget;
    return !!target && accounts.has(target.accountId) && this.messageDecision(frame, target.accountId, target.meta).verdict === "deliver";
  }
  private aroundDenied(frame: Frame): boolean {
    const target = frame.aroundTarget;
    return !!target && this.messageDecision(frame, target.accountId, target.meta).verdict === "deny";
  }
  private matches(frame: Frame, meta: MessageMeta): boolean {
    if (!meta.participantsValid) return false;
    const q = frame.op!.query;
    if (q.categories && !q.categories.includes(categoryOf(meta))) return false;
    if (q.op === "digest" && !q.include_archived && !meta.labelIds.includes("INBOX")) return false;
    const selector = frame.resolvedAddress ? { kind: "addr" as const, address: frame.resolvedAddress } :
      frame.op!.selector ? parseSelector(frame.op!.selector) : null;
    const addresses = [meta.from, ...meta.to, ...meta.cc].filter((a): a is Addr => a !== null);
    if (selector?.kind === "addr" && !addresses.some((a) => a.address === selector.address)) return false;
    if (selector?.kind === "domain" && !addresses.some((a) => domainOf(a.address) === selector.domain)) return false;
    if (q.op === "search" && q.from) {
      const from = normalize(q.from.trim()); const address = normalizeAddress(from);
      if (from === "me" ? !meta.from || !this.deps.source.owners().has(meta.from.address) :
        address ? meta.from?.address !== address : !meta.from || !normalize(`${meta.from.name ?? ""} ${meta.from.address}`).includes(from)) return false;
    }
    return !(q.op === "read" && q.around && (q.since && Date.parse(meta.at) < Date.parse(q.since) || q.until && Date.parse(meta.at) > Date.parse(q.until)));
  }
  private candidateEvidence(frame: Frame, accounts: Set<string>): CandidateEvidence[] {
    return frame.candidates.filter((e) => accounts.has(e.accountId) && e.meta.participantsValid &&
      this.messageDecision(frame, e.accountId, e.meta).verdict === "deliver" &&
      this.deps.policy.correspondent({ ...this.input(frame, e.accountId), address: e.address }).kind !== "deny");
  }
  private async prepare(frame: Frame): Promise<void> {
    if (!frame.op) return;
    frame.preparedApproval = this.eligible(frame);
    const authorized = this.authorizedAccounts(frame);
    let accounts = this.currentAccounts(frame);
    if (!authorized.length) return;
    frame.started = true;
    for (const account of authorized) {
      frame.accounts.set(account.id, account);
      if (!accounts.some((a) => a.id === account.id)) {
        frame.unreadFailures.add(account.id);
        this.fail(frame, account.id, new AccountFailure(account.id,
          account.status === "needs_reconnect" ? "needs_reconnect" : "unavailable", "The account is not ready."));
      }
    }
    if (!accounts.length) return;
    const q = frame.op.query; const selector = q.op !== "digest" && q.chat ? parseSelector(q.chat) : null;
    if (selector?.kind === "name") {
      const candidates = await accountStages(accounts, async (original) => {
        const account = this.currentAccounts(frame).find((a) => a.id === original.id); if (!account) return [];
        const foundCandidates: CandidateEvidence[] = [];
        try {
          const found = await this.deps.source.collect(account, this.query(frame, account.id, selector.name), { withSpam: false });
          const named = found.messages.filter((meta) => meta.participantsValid).map((meta) => ({ meta, people: [meta.from, ...meta.to, ...meta.cc].filter((a): a is Addr => a !== null)
            .filter((addr) => !this.deps.source.owners().has(addr.address) && normalize(`${addr.name ?? ""} ${addr.address}`).includes(normalize(selector.name.trim()))) }))
            .filter(({ people }) => people.length);
          await this.lookUpOrigins(frame, account.id, named.map(({ meta }) => meta));
          const failed: Array<{ people: Addr[]; error: unknown }> = [];
          for (const { meta, people } of named) {
            try { await this.loadOrigins(frame, account, meta, found.messages); }
            catch (error) { failed.push({ people, error }); continue; }
            if (this.messageDecision(frame, account.id, meta).verdict !== "deliver") continue;
            for (const addr of people) {
              foundCandidates.push({ accountId: account.id, meta, address: addr.address,
                candidate: { chat: addrUri(addr.address), name: addr.name ?? addr.address, kind: "email", source: "email" } });
            }
          }
          // A draft that Warden cannot check matters only when it is the one place that names a person. The name could then mean that person too.
          const missing = failed.find(({ people }) => people.some((addr) => !foundCandidates.some((each) => each.address === addr.address)));
          if (missing) { foundCandidates.length = 0; throw missing.error; }
          frame.lookupSuccess.add(account.id);
        } catch (error) { this.fail(frame, account.id, error); }
        return foundCandidates;
      });
      frame.candidates.push(...candidates.flat());
      accounts = this.currentAccounts(frame).filter((a) => frame.lookupSuccess.has(a.id));
      const evidence = this.candidateEvidence(frame, new Set(accounts.map((a) => a.id)));
      const addresses = [...new Set(evidence.map((e) => e.address))];
      if (addresses.length !== 1) { frame.nameResult = addresses.length ? "clarify" : "empty"; return; }
      frame.nameResult = "resolved"; frame.resolvedAddress = addresses[0];
    }
    /** Every message that this call found, by account. An original message can be one of them, also when it is not in the answer. */
    const near = new Map<string, readonly MessageMeta[]>();
    const metadata = await accountStages(accounts, async (original) => {
      let account = this.currentAccounts(frame).find((a) => a.id === original.id); if (!account) return [];
      try {
        let messages: MessageMeta[]; let spam = new Set<string>();
        if (q.op === "read" && q.around) {
          const around = parseMessageUri(q.around)!;
          const thread = await this.deps.source.threadOf(account, around.id);
          account = this.currentAccounts(frame).find((a) => a.id === original.id); if (!account) return [];
          messages = thread ? await this.deps.source.thread(account, thread) : [];
          near.set(account.id, messages);
          account = this.currentAccounts(frame).find((a) => a.id === original.id); if (!account) return [];
          await this.lookUpOrigins(frame, account.id, messages);
          const target = messages.find((m) => m.id === around.id);
          // Without the target there is no answer, so a failed check of it ends the read.
          if (target) await this.loadOrigins(frame, account, target, messages);
          account = this.currentAccounts(frame).find((a) => a.id === original.id); if (!account) return [];
          if (target) frame.aroundTarget = { accountId: account.id, meta: target };
          // A resolved but denied target is a valid one-use denial, never a source failure.
          if (!this.aroundPermitted(frame, new Set([account.id]))) {
            frame.metadataSuccess.add(account.id);
            return [];
          }
          if (thread) spam = await this.deps.source.spamThreadIds(account, this.query(frame, account.id));
        } else {
          const found = await this.deps.source.collect(account, this.query(frame, account.id), { withSpam: true });
          spam = found.spam;
          near.set(account.id, found.messages);
          messages = found.messages.filter((meta) => this.matches(frame, meta));
          await this.lookUpOrigins(frame, account.id, messages);
        }
        frame.metadataSuccess.add(account.id);
        return messages.filter((meta) => this.matches(frame, meta)).map((meta): PreparedEmail => ({ accountId: account!.id, meta,
          spam: spam.has(meta.threadId), body: null, state: "unselected" }));
      } catch (error) { this.fail(frame, original.id, error); return []; }
    });
    frame.prepared.push(...metadata.flat());
    frame.prepared = [...new Map(frame.prepared.map((e) => [`${e.accountId}:${e.meta.id}`, e])).values()]
      .sort((a, b) => b.meta.at.localeCompare(a.meta.at));
    const scope = new Set(this.currentAccounts(frame).map((a) => a.id));
    const selected = this.aroundPermitted(frame, scope) ? await this.select(frame, near) : [];
    for (const e of selected) e.state = "selected";
    for (let offset = 0; offset < selected.length; offset += BODY_BATCH) {
      const current = new Map(this.currentAccounts(frame).map((a) => [a.id, a]));
      if (!this.aroundPermitted(frame, new Set(current.keys()))) break;
      const batch = selected.slice(offset, offset + BODY_BATCH).filter((e) => current.has(e.accountId) && this.messageDecision(frame, e.accountId, e.meta).verdict === "deliver");
      await Promise.all(batch.map(async (e) => {
        try {
          const body = await this.deps.source.body(current.get(e.accountId)!, e.meta.id);
          e.state = body ? "returned" : "missing"; e.body = body ? this.output(frame, e, body) : null; e.parts = body?.parts; e.revisions = body?.revisions;
          if (this.deps.hosted) e.files = body?.files;
        } catch (error) { this.fail(frame, e.accountId, error); e.state = "failed"; }
      }));
    }
    // Hosted (review round 4, finding 4): the bytes of each attachment that can get a handle are read once, one at a
    // time, and only their digest stays in memory for the proof. A part without a digest gets no handle.
    if (this.deps.hosted && this.deps.attachments) {
      const budget = frame.readBudget ??= { left: ISSUANCE_READ_FACTOR * this.deps.config.attachments.max_bytes };
      for (const e of selected) {
        if (e.state !== "returned" || !e.files || e.files.length !== e.body?.attachments?.length) continue;
        // Without a content revision for every part no handle can come, so no part is read (review round 5, minor 29).
        if (e.revisions?.length !== e.files.length || e.revisions.some((r) => typeof r !== "string" || !r)) continue;
        const digests: Array<string | null> = [];
        for (const file of e.files) digests.push(await this.digestOf(frame, e, file, budget));
        e.digests = digests;
      }
    }
  }
  /**
   * Hosted: the sha256 digest of the bytes of one file part, read through the source in memory. null (no handle): no
   * stable part, a type with no handle, a draft, over the attachment size cap, no bytes, a failed read, a stopped call,
   * or no read budget left in this call.
   */
  private async digestOf(frame: Frame, e: PreparedEmail, file: SnapshotPart, budget: ReadBudget): Promise<string | null> {
    const max = this.deps.config.attachments.max_bytes;
    const account = this.currentAccounts(frame).find((a) => a.id === e.accountId);
    const signal = frame.ctx.signal;
    if (!account || !this.deps.source.partBytes || signal?.aborted || file.part === null || e.meta.id.startsWith("d-") || !documentType(file.name, file.type)
      || file.size !== null && file.size > max || budget.left <= 0) return null;
    try {
      const bytes = await this.deps.source.partBytes(account, e.meta.id, file, max, signal ? { signal, budget } : { budget });
      return bytes && !("tooLarge" in bytes) && bytes.data.length <= max ? contentDigest(bytes.data) : null;
    } catch { return null; }
  }
  private main(frame: Frame, entry: PreparedEmail): Addr {
    return this.deps.source.main(entry.meta) ?? { address: frame.accounts.get(entry.accountId)!.address, name: "me" };
  }
  private output(frame: Frame, e: PreparedEmail, body: MessageBody): MessageOut {
    const owners = this.deps.source.owners();
    const display = (a: Addr) => owners.has(a.address) ? "me" : a.name ? `${a.name} <${a.address}>` : a.address;
    return { uri: messageUri(e.accountId, e.meta.id), from: e.meta.from ? display(e.meta.from) : "", at: e.meta.at,
      ...bodyText(body, this.deps.config.email.max_body_chars), subject: body.subject, to: e.meta.to.map(display), cc: e.meta.cc.map(display),
      ...(e.meta.labelIds.includes("DRAFT") && { [IS_DRAFT]: true }),
      folder: folderOf(e.meta.labelIds, e.spam), account: e.accountId, thread: threadUri(e.accountId, e.meta.threadId), attachments: body.attachments };
  }
  /** a delivered message gets a handle for each supported attachment. A denied message never reaches this method. */
  private withHandles(frame: Frame, e: PreparedEmail, approved: boolean): MessageOut {
    const body = e.body!; const store = this.deps.attachments; const account = frame.accounts.get(e.accountId);
    if (!body.attachments?.length) return body;
    const seen = new Map<string, number>();
    const attachments = body.attachments.map((a, index) => {
      // Hosted: the stable part, not the name, picks the file again. A part without a stable ID gets no handle.
      const part = this.deps.hosted ? e.parts?.[index] ?? null : null;
      const key = this.deps.hosted ? `part:${part}` : a.name;
      const nth = seen.get(key) ?? 0; seen.set(key, nth + 1);
      const type = documentType(a.name, a.type);
      const listed = { name: safeName(a.name), type: type ?? a.type, size: a.size };
      // A draft has no stable message ID for the Gmail API.
      if (!store || !account || !type || e.meta.id.startsWith("d-") || this.deps.hosted && part === null) return listed;
      if (this.deps.hosted) {
        // A rule handle exists only when the rules and the purpose check allow the message now. It keeps its purpose
        // score (the fit parameter), so the fetch decides the purpose again with the threshold of its own context
        // (review round 1, M7, round 2, finding 7). An approval handle needs the approval.
        const connection = this.connection(e.accountId);
        const fit = frame.purposeFit;
        if (connection === undefined || !e.parts || !approved && (fit === null || this.deps.policy.message({ ...this.input(frame, e.accountId),
          participants: this.deps.source.participants(e.meta), approved: false }).verdict !== "deliver")) return listed;
        // No name, no participant, no address, no Gmail type or size: the fetch reads them again from Gmail (review B2, M2).
        // The proof binds the message identity, its content revision and the digest of the part's bytes at this
        // delivery (review round 2, 3 and 4, finding 4). No revision for every part, or no digest: no handle.
        const locator: HostedEmailLocator = { account: e.accountId, message: e.meta.id, part: part!, nth };
        const parts = e.parts; const revisions = e.revisions; const digests = e.digests;
        const proof = revisions?.length === body.attachments!.length && digests?.length === body.attachments!.length ? emailProof(proofSalt(), {
          message: e.meta.id, participants: participantSet(e.meta), parts: body.attachments!.map((x, i) => ({ part: parts[i] ?? null, size: x.size, revision: revisions[i] })),
          index, digest: digests[index] }) : undefined;
        if (!proof) return listed;
        return { id: store.mint({ agent: frame.ctx.agent.id, requestId: approved ? frame.call.requestId ?? null : null, source: "email", operation: frame.op!.op,
          via: approved ? "approval" : "rule", type: hostedEmailType({ grant: connection, proof, ...(approved ? {} : { fit: fit! }) }), size: null,
          locator: { ...locator } }), ...listed };
      }
      const id = store.mint({ agent: frame.ctx.agent.id, requestId: approved ? frame.call.requestId ?? null : null, source: "email", operation: frame.op!.op,
        via: approved ? "approval" : "rule", type, size: a.size, locator: { account: e.accountId, address: account.address, created_at: account.created_at,
          message: e.meta.id, name: a.name, nth, participants: this.deps.source.participants(e.meta), purposeFit: frame.purposeFit ?? null } });
      return { id, ...listed };
    });
    return { ...body, attachments };
  }
  /**
   * Hosted: the locator holds identifiers only, in exactly the four keys. The account must be usable now (status, Gmail
   * scope), the handle's connection must be the current one (the grant parameter of its type, review round 1, M5,
   * round 2, finding 5), and the account must be older than the handle.
   */
  private hostedAccount(row: HandleRow): EmailAccountRow | undefined {
    const loc = row.locator as Partial<HostedEmailLocator>;
    const evidence = hostedEvidenceOf(row.type);
    if (!evidence || Object.keys(row.locator).sort().join(",") !== "account,message,nth,part" || (row.via === "rule") !== (evidence.fit !== undefined)) return undefined;
    const account = typeof loc.account === "string" ? this.deps.source.accountsInScope([loc.account])[0] : undefined;
    if (!account || !sameHostedConnection(evidence.grant, this.connection(account.id))) return undefined;
    return Date.parse(account.created_at) <= Date.parse(row.createdAt) ? account : undefined;
  }
  /**
   * Hosted: the current rules for the participants of the snapshot. An approved handle survives a later "ask". A rule
   * handle decides the purpose again with its stored score and the threshold of this context, so a stricter threshold
   * stops it, and a rule that now says "ask" stops it too (review round 1, M7, round 2, finding 7).
   */
  private hostedDecision(agent: string, row: HandleRow, account: string, participants: string[] | null): boolean {
    const fit = hostedEvidenceOf(row.type)?.fit;
    if (row.via === "rule" && fit === undefined) return false;
    const input = { agent, operation: row.operation, account, purposeFit: row.via === "rule" ? fit! : null };
    if (this.deps.policy.account(input).kind === "deny") return false;
    return participants === null || this.deps.policy.message({ ...input, participants, approved: row.via === "approval" }).verdict === "deliver";
  }
  /**
   * Hosted (review round 1, M4, M6): ONE current read of the message gives the participants and the part list. The
   * proof of the handle must fit that snapshot: the same participant set, the same complete part list (keys, sizes and
   * content revisions) and the part at the same index (review round 2 and 3, finding 4). The rules judge that snapshot, the bytes of that part
   * are read and must have the digest of the issuance (round 4), and the service judges the same snapshot again right before any result (check, finding 19).
   * Bytes over the cap cannot be checked, so they give not_available (round 5, minor 27). A changed message, a gone message and an adapter that cannot read a snapshot give no bytes.
   */
  private async hostedFetch(row: HandleRow, maxBytes: number): Promise<BackendFetch> {
    const loc = row.locator as Partial<HostedEmailLocator>;
    const account = this.hostedAccount(row);
    const proof = hostedEvidenceOf(row.type)?.proof;
    if (!account || !proof || typeof loc.message !== "string" || typeof loc.part !== "string" || !Number.isSafeInteger(loc.nth) || loc.nth! < 0
      || !this.deps.source.snapshot || !this.deps.source.partBytes) return null;
    const snapshot = await this.deps.source.snapshot(account, loc.message);
    if (!snapshot || snapshot.meta.id !== loc.message) return null;
    const file = snapshot.parts.filter((p) => p.part === loc.part)[loc.nth!];
    if (!file || !documentType(file.name, file.type)) return null;
    if (!snapshot.meta.participantsValid) return { denied: true };
    const participants = this.deps.source.participants(snapshot.meta);
    const decide = () => !!this.hostedAccount(row) && this.hostedDecision(row.agent, row, account.id, participants);
    if (!decide()) return { denied: true };
    const index = snapshot.parts.indexOf(file);
    const evidence = { message: snapshot.meta.id, participants: participantSet(snapshot.meta),
      parts: snapshot.parts.map((p) => ({ part: p.part, size: p.size, revision: p.revision })), index };
    if (!proofStructureFits(proof, evidence)) return null;
    const bytes = await this.deps.source.partBytes(account, loc.message, file, maxBytes);
    if (!bytes) return null;
    // Over the cap now: the bytes cannot be checked against the issuance, so the message changed (review round 5, minor 27).
    if ("tooLarge" in bytes) return decide() ? null : { denied: true };
    // The downloaded bytes must be the bytes of the issuance (review round 4, finding 4). Else no bytes leave this method.
    if (emailProof(proof.slice(0, proof.indexOf(".")), { ...evidence, digest: contentDigest(bytes.data) }) !== proof) return null;
    return { ...bytes, name: safeName(bytes.name), check: decide };
  }
  /** the fetch uses the current rules. A deny or a changed account blocks the file. */
  readonly attachmentBackend: AttachmentBackend = {
    permitted: (agent, row) => {
      if (this.deps.hosted) {
        const account = this.hostedAccount(row);
        return !!account && this.hostedDecision(agent, row, account.id, null);
      }
      const loc = row.locator as { account: string; address: string; created_at: string; participants: string[]; purposeFit: number | null };
      const account = this.deps.source.accountsInScope([loc.account])[0];
      if (!account || account.address !== loc.address || account.created_at !== loc.created_at) return false;
      // The purpose fit of the delivery still applies. The rules are read again.
      const input = { agent, operation: row.operation, account: loc.account, purposeFit: loc.purposeFit ?? null };
      // An approved handle survives a later "ask". A rule handle needs the rules to allow the message now.
      return this.deps.policy.account(input).kind !== "deny" &&
        this.deps.policy.message({ ...input, participants: loc.participants, approved: row.via === "approval" }).verdict === "deliver";
    },
    fetch: async (row: HandleRow, maxBytes) => {
      if (this.deps.hosted) return this.hostedFetch(row, maxBytes);
      const loc = row.locator as { account: string; message: string; name: string; nth: number };
      const account = this.deps.source.accountsInScope([loc.account])[0];
      if (!account) return null;
      const bytes = await this.deps.source.attachment(account, loc.message, { name: loc.name, nth: loc.nth }, maxBytes);
      return bytes && !("tooLarge" in bytes) ? { ...bytes, name: safeName(bytes.name) } : bytes;
    },
  };
  private pendingInfo(frame: Frame, request?: PendingRequest): PendingInfo | null {
    if (!request || !request.items.some((i) => i.state === "pending" || approved(i.state))) return null;
    // An approved query that failed at the source waits only for a retry.
    const action = approved(request.items[0]!.state) ? "Call check_request to retry this approved query." :
      approvalPath(frame.ctx) === "chat" ? chatApprovalText() : this.deps.lifecycle.ownerText("ownerRun", request);
    return { request_id: request.id, expires_at: request.expires_at, items: ["Email query"],
      message: [approved(request.items[0]!.state) ? "This query has approval, but Warden did not deliver it." : "Warden needs the owner's approval for this query.", `Request: ${request.id}`, `Operation: ${describeOperation(frame.op!, "client")}`,
        `Purpose: ${request.purpose}`, action].join("\n"), ...this.deps.lifecycle.pendingFields(request) };
  }
  /**
   * Hosted (review round 1, B1, round 2, finding 1): the audit item is built from an allow list, never copied. The
   * resource is the query item, the email scope, an account scope (a Warden account ID) or a fixed category. The rule
   * text is built from the decision kind and its source, two fixed sets of words. Account IDs and counts stay.
   */
  private auditForm(decision: ResourceDecision): { resource: string; rule: string } {
    if (!this.deps.hosted) return { resource: decision.resource, rule: decision.reason };
    return { resource: hostedResource(decision.resource), rule: decision.resource === MESSAGE_QUERY_ITEM ? "query approval" : `rule: ${decision.kind} (${decision.ruleSource})` };
  }
  private auditItem(frame: Frame, decision: ResourceDecision, account: string | null, outcome: string): AuditItem {
    const { resource, rule } = this.auditForm(decision);
    let item = frame.entry.items.find((i) => i.resource === resource && i.decision === decision.kind && i.rule === rule && i.outcome === outcome);
    if (!item) { item = { resource, rule, rule_source: decision.ruleSource,
      decision: decision.kind, outcome, count: 0, delivered_count: 0 }; frame.entry.items.push(item); }
    if (account) item.account = [...new Set([...(item.account?.split(",") ?? []), account])].sort().join(",");
    return item;
  }
  private reliable(frame: Frame, current: Set<string>, authorized: Set<string>, evidence: PreparedEmail[]): boolean {
    if (!frame.started || !current.size) return false;
    if (frame.nameResult === "empty" && [...frame.unreadFailures].some((id) => authorized.has(id))) return false;
    if (frame.nameResult === "empty" || frame.nameResult === "clarify") return [...frame.lookupSuccess].some((id) => current.has(id));
    const selected = evidence.filter((e) => e.state !== "unselected");
    if (selected.length) {
      const ids = new Set(selected.map((e) => e.accountId));
      return [...ids].some((id) => {
        if (!current.has(id)) return false;
        const entries = selected.filter((e) => e.accountId === id);
        return entries.some((e) => e.state === "returned") || entries.every((e) => e.state === "missing");
      });
    }
    // A retry cannot turn a disabled account in its fixed scope into an empty result.
    if ([...frame.unreadFailures].some((id) => authorized.has(id))) return false;
    return [...frame.metadataSuccess].some((id) => current.has(id));
  }
  /** Only an answer that WhatsApp shares has a limit here (CallContext.replyLimit). An answer of Gmail alone has none. */
  private overLimit(frame: Frame, response: MessageResponse): boolean {
    const { replyBytes, replyLimit } = frame.ctx;
    return replyBytes !== undefined && replyLimit !== undefined && replyBytes(response) > replyLimit;
  }
  /** The answer for a new request of this call, before the request exists. The real one has the same size. */
  private waiting(frame: Frame): MessageResponse {
    const at = this.now().toISOString();
    const request: PendingRequest = { id: `req_${"0".repeat(12)}`, agent: frame.ctx.agent.id, approval_mode: frame.ctx.agent.approval_mode, question: null, purpose: frame.entry.purpose ?? "",
      task_id: frame.entry.task_id, created_at: at, expires_at: at, payload: null, items: [{ resource: MESSAGE_QUERY_ITEM, description: "", reason: "", state: "pending", count: null }] };
    return { ...this.empty(), status: "ok", pending: this.pendingInfo(frame, request) };
  }
  private finish(frame: Frame): MessageResponse {
    try { return this.deliver(frame); }
    catch (error) { if (!(error instanceof ReplyTooLargeError)) throw error; return this.refuse(frame); }
  }
  /**
   * The delivery rolled back, or the call `failed`. The owner's answer of this call is recorded again, so an approval waits
   * for a later call and a denial is final.
   */
  private refuse(frame: Frame, failed = false): MessageResponse {
    return frame.call.commit(() => undefined, (ledger): MessageResponse => {
      const changed = this.request(frame, failed) ? ledger.answer(frame.answers).includes(MESSAGE_QUERY_ITEM) : false;
      const request = this.request(frame, failed);
      frame.entry.status = "not_available"; frame.entry.note = "operation_failed";
      frame.entry.items = []; if (frame.op) frame.entry.args = auditArgsOf(frame.op);
      if (request) {
        const item = this.auditItem(frame, { resource: MESSAGE_QUERY_ITEM, kind: "ask", reason: "query approval", ruleSource: "default" }, null, request.items[0]!.state);
        item.approved_count = null; item.delivered_count = 0;
        const answer = frame.answers[MESSAGE_QUERY_ITEM];
        if (answer) { if (changed) item.approval = answer; else item.ignored_answer = answer; }
      }
      // The agent gets the ID of the request that stays.
      return namedRefusal(failed ? this.empty() : tooLargeRefusal("email"), this.pendingInfo(frame, request), (response) => !this.overLimit(frame, response));
    });
  }
  private deliver(frame: Frame): MessageResponse {
    // The lifecycle opens the transaction and appends the entry. The rules are read again inside it, and the claim commits with the entry.
    return frame.call.commit(() => undefined, (ledger): MessageResponse => {
      let request = this.request(frame); const op = frame.op;
      const changed = request ? new Set(ledger.answer(frame.answers)) : new Set<string>();
      request = this.request(frame);
      const accounts = op ? this.currentAccounts(frame) : []; const current = new Set(accounts.map((a) => a.id));
      const authorized = new Set(op ? this.authorizedAccounts(frame).map((a) => a.id) : []);
      // Another call can record an original message while this one reads. One that this call did not read counts as unknown.
      const seen = [...frame.prepared, ...frame.candidates, ...(frame.aroundTarget ? [frame.aroundTarget] : [])];
      for (const id of new Set(seen.map((e) => e.accountId))) this.findOrigins(frame, id, seen.filter((e) => e.accountId === id).map((e) => e.meta));
      const targetPermitted = this.aroundPermitted(frame, current);
      const targetDenied = this.aroundDenied(frame);
      const evidence = (targetPermitted ? frame.prepared : []).filter((e) => authorized.has(e.accountId) && this.matches(frame, e.meta) &&
        this.messageDecision(frame, e.accountId, e.meta).verdict === "deliver");
      const permitted = evidence.filter((e) => current.has(e.accountId));
      // A draft that this call could not check is a failed read, not an empty answer. It never reaches the agent.
      const unchecked = targetPermitted ? frame.prepared.filter((e) => e.state !== "unselected" && authorized.has(e.accountId) && this.matches(frame, e.meta) && this.unread(frame, e.accountId, e.meta).length
        && this.messageDecision(frame, e.accountId, e.meta).verdict !== "deny") : [];
      const reliable = !(frame.preparedApproval && unchecked.length) && this.reliable(frame, current, authorized, [...evidence, ...unchecked.map((e) => ({ ...e, state: "failed" as const }))]);
      const claimed = reliable && frame.preparedApproval && request ?
        ledger.claim([MESSAGE_QUERY_ITEM]).length > 0 : false;
      request = ledger.request();
      const canReturn = reliable && !targetDenied && (frame.direct || claimed);
      const chats: ChatResult[] = []; let candidates: ChatCandidate[] = [];
      if (canReturn && frame.nameResult === "clarify") {
        const evidence = this.candidateEvidence(frame, current);
        candidates = [...new Map(evidence.map((e) => [e.candidate.chat, e.candidate])).values()].slice(0, frame.ctx.maxCandidates?.() ?? MAX_CANDIDATES);
        const named = new Set(candidates.map((c) => c.chat));
        for (const e of evidence) {
          // The entry names only the candidates that the agent gets.
          if (!named.has(e.candidate.chat)) continue;
          const item = this.auditItem(frame, this.deps.policy.correspondent({ ...this.input(frame, e.accountId), address: e.address }), e.accountId, "candidate");
          if (this.deps.hosted) item.count = (item.count ?? 0) + 1;
        }
      } else if (canReturn) {
        const groups = new Map<string, PreparedEmail[]>();
        const bodyAccounts = new Set(permitted.filter((e) => e.state !== "unselected").map((e) => e.accountId));
        const completedAccounts = new Set([...bodyAccounts].filter((id) => {
          const selected = permitted.filter((e) => e.accountId === id && e.state !== "unselected");
          return selected.some((e) => e.state === "returned") || selected.every((e) => e.state === "missing");
        }));
        for (const e of permitted.filter((e) => !["failed", "missing", "selected"].includes(e.state) &&
          (!bodyAccounts.has(e.accountId) || completedAccounts.has(e.accountId)))) {
          const uri = addrUri(this.main(frame, e).address); const group = groups.get(uri) ?? []; group.push(e); groups.set(uri, group);
        }
        for (const [chat, entries] of groups) {
          const bodies = entries.filter((e) => e.body !== null); if (!bodies.length) continue;
          const messages = bodies.map((e) => this.withHandles(frame, e, claimed)); const first = entries[0]!;
          const fresh = claimed && request ? messages.filter((m) => Date.parse(m.at) > Date.parse(request.created_at)).length : null;
          chats.push({ chat, name: this.main(frame, first).name ?? this.main(frame, first).address, kind: "email", source: "email",
            count: entries.length, delivered_count: messages.length, first_at: entries.at(-1)!.meta.at, last_at: first.meta.at,
            more: entries.length > messages.length, approved_count: null, new_since_request: fresh, messages });
          for (const e of entries) {
            const main = this.main(frame, e); const decision = this.deps.source.participants(e.meta).length ?
              this.deps.policy.correspondent({ ...this.input(frame, e.accountId), address: main.address }) : this.deps.policy.account(this.input(frame, e.accountId));
            const item = this.auditItem(frame, { ...decision, resource: chat }, e.accountId, "returned");
            item.count = (item.count ?? 0) + 1; item.delivered_count = (item.delivered_count ?? 0) + Number(e.body !== null);
            if (claimed) { item.approved_count = null; item.new_since_request = (item.new_since_request ?? 0) +
              Number(e.body !== null && Date.parse(e.meta.at) > Date.parse(request!.created_at)); }
          }
        }
      }
      for (const id of frame.checkedAccounts) {
        const decision = this.scopeDecision(frame, id);
        if (decision.kind === "deny") this.auditItem(frame, decision, id, "denied");
      }
      const target = frame.aroundTarget;
      const auditEvidence = target && !frame.prepared.some((e) => e.accountId === target.accountId && e.meta.id === target.meta.id)
        ? [...frame.prepared, target] : frame.prepared;
      for (const e of auditEvidence) {
        if (!e.meta.participantsValid) continue;
        const scope = this.scopeDecision(frame, e.accountId);
        const denied = scope.kind === "deny" ? [scope] : this.messageDecision(frame, e.accountId, e.meta).decisions.filter((d) => d.kind === "deny");
        for (const decision of denied) {
          const item = this.auditItem(frame, decision, e.accountId, "denied"); item.count = (item.count ?? 0) + 1;
        }
      }
      if (request) {
        const state = request.items[0]!.state;
        const item = this.auditItem(frame, { resource: MESSAGE_QUERY_ITEM, kind: "ask", reason: "query approval", ruleSource: "default" },
          null, claimed ? "returned" : state === "delivered" ? "already_delivered" : state);
        item.approved_count = null; item.delivered_count = chats.reduce((n, c) => n + c.messages.length, 0);
        const answer = frame.answers[MESSAGE_QUERY_ITEM]; if (answer) {
          if (changed.has(MESSAGE_QUERY_ITEM)) item.approval = answer; else item.ignored_answer = answer;
        }
      }
      const pending = this.pendingInfo(frame, request);
      const sourceFailure = frame.started && !reliable && [...frame.failed.keys()].some((id) => {
        const decision = this.scopeDecision(frame, id);
        return decision.kind !== "deny" && (!frame.direct || decision.kind === "allow");
      });
      if (sourceFailure) frame.entry.note = "source_unavailable";
      const awaitingAnswer = request?.items.some((i) => i.state === "pending") && !frame.started &&
        frame.entry.note !== "stale_email_request";
      const status = candidates.length ? "clarify" : canReturn || awaitingAnswer ? "ok" : "not_available";
      chats.sort((a, b) => (b.last_at ?? "").localeCompare(a.last_at ?? ""));
      // Hosted: the number of Gmail queries for each account, not their text, which can hold a resolved address or a
      // denied participant (review round 1, B1). The agent's own arguments stay.
      const queries: AuditArgs = this.deps.hosted ? { query_counts: JSON.stringify(Object.fromEntries(Object.entries(frame.queries).map(([id, list]) => [id, list.length]))) }
        : { queries: JSON.stringify(frame.queries) };
      if (op) frame.entry.args = { ...auditArgsOf(op), paths: JSON.stringify(Object.fromEntries([...frame.accounts].map(([id, a]) => [id, a.path]))),
        ...queries, failed_accounts: JSON.stringify(Object.fromEntries([...frame.failed].map(([id, kinds]) => [id, [...kinds]]))) };
      const around = op?.query.op === "read" ? op.query.around : null;
      if (around && chats.some((c) => c.messages.some((m) => m.uri === around))) frame.entry.args!.around = around;
      frame.entry.status = status;
      const response: MessageResponse = { status, source: "email", untrusted: true, chats, ...(candidates.length ? { candidates } : {}), pending,
        message: candidates.length ? "Choose one correspondent and submit a new request." : null };
      if (this.overLimit(frame, response)) throw new ReplyTooLargeError();
      return response;
    });
  }
  private empty(): MessageResponse { return { status: "not_available", source: "email", untrusted: true, chats: [], pending: null, message: null }; }
  private invalid(frame: Frame, message: string | null = null): MessageResponse { frame.entry.note = "invalid_input"; return { ...this.finish(frame), message }; }
  /** An error of a tool call: one failure entry with no items, and the empty answer. No private data leaves without an audit entry. */
  private failed(frame: Frame): MessageResponse {
    // In a combined answer the call waits for another source, so a failure there must not lose the owner's answer.
    if (frame.ctx.together && !frame.call.settled && frame.call.requestId && Object.keys(frame.answers).length) {
      try { return this.refuse(frame, true); } catch { /* The request cannot take the answer now. The failure entry must follow. */ }
    }
    frame.entry.status = "not_available"; frame.entry.note = "operation_failed";
    frame.entry.items = []; if (frame.op) frame.entry.args = auditArgsOf(frame.op);
    return frame.call.fail(namedRefusal(this.empty(), this.remaining(frame), (response) => !this.overLimit(frame, response)));
  }
  /** The request that a failed call leaves, for an answer that WhatsApp shares. An answer of Gmail alone names none, as before. */
  private remaining(frame: Frame): PendingInfo | null {
    if (frame.ctx.replyLimit === undefined || !frame.call.authorized) return null;
    try { return this.pendingInfo(frame, this.request(frame)); }
    catch { return null; /* The failure entry must follow, also when the request cannot be read. */ }
  }
}
