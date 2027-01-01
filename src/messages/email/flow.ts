import { createHash } from "node:crypto";
import { contentDigest, documentType, emailProof, hostedEmailType, hostedEvidenceOf, proofSalt, proofStructureFits, safeName, type AttachmentBackend, type AttachmentHandleStore, type BackendFetch,
  type HandleRow, type HostedEmailLocator } from "../../attachments.js";
import type { AuditEntry, AuditItem } from "../../audit.js";
import type { Connector } from "../../application/connector.js";
import { approvalPath, approved, intWithin, ReplyTooLargeError, textWithin, type CallContext } from "../../application/context.js";
import type { Call, CallOpening, Ledger, Lifecycle } from "../../application/lifecycle.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../../application/owner.js";
import type { Config } from "../../config.js";
import type { PendingRequest } from "../../pending.js";
import { NO_CONNECTION_ID_MESSAGE, sameHostedConnection } from "../../ports/google-tokens.js";
import type { ApprovalItem, ItemAnswer, PendingInfo, ResourceDecision } from "../../types.js";
import { auditArgsOf, describeNeed, describeOperation, draftWarning, splitDraftWarning } from "../operation.js";
import { normalize, parseQuery, QueryValidationError } from "../query.js";
import { compactPending, longestRefusal, namedRefusal, tooLargeRefusal } from "../reply-limit.js";
import { isStoredEmailOperation } from "../stored-operation.js";
import { parseTimeArg, parseWindow } from "../time.js";
import { CATEGORIES, HOSTED_OPERATION_FORMAT, IS_DRAFT, MAX_CANDIDATES, MESSAGE_QUERY_ITEM, type AuditArgs, type Category, type ChatCandidate, type ChatResult,
  SourceUnavailableError, type EmailOperation, type EmailQuery, type MessageOut, type MessageResponse, type UnverifiedDraft } from "../types.js";
import type { EmailAccountRow } from "./accounts.js";
import { folderOf, mayBeDraft, withoutBcc, type Addr, type MessageBody, type MessageMeta, type ReadBudget, type SnapshotPart } from "./adapter.js";
import { bodyText } from "./body.js";
import { draftVersion, DraftOrigins, type DraftCheck } from "./draft-origins.js";
import type { EmailPolicy } from "./policy.js";
import { buildGmailQuery } from "./query.js";
import { AccountFailure, type EmailSource } from "./source.js";
import { ACCOUNT_ID, ACCOUNT_SCOPE, addrUri, ALL_EMAIL, domainOf, normalizeAddress, parseMessageUri, parseSelector, messageUri, threadUri } from "./uri.js";
import { chatApprovalText } from "../../approvals/wording.js";

/**
 * A new item for each request and each prompt, because tenants share this module and an approver can change the item. A place that shows only
 * the items of a request, such as a later check in Warden Cloud, must show the warning about a draft too.
 */
const genericItem = (op: EmailOperation): ApprovalItem => ({ uri: MESSAGE_QUERY_ITEM, description: ["Email query", draftWarning(op)].filter(Boolean).join(". "), reason: "Approval required." });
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
  source: Pick<EmailSource, "name" | "attachment" | "accountsInScope" | "owners" | "participants" | "main" | "collect" | "thread" | "threadOf" | "body" | "spamThreadIds" | "origins">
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
  prepared: PreparedEmail[]; candidates: CandidateEvidence[]; nameResult: "none" | "empty" | "clarify" | "resolved";
  aroundTarget?: { accountId: string; meta: MessageMeta };
  /** The thread of the `around` target, when the call read it already. */
  aroundThread?: { accountId: string; threadId: string | null; messages: MessageMeta[] };
  /** The lookups for the original emails of drafts, with one budget for the call. */
  origins: DraftOrigins;
  /** The result for each message that is or can be a draft, by account and message ID. No entry: this call did not check it. `versions`: each version that got a check. */
  checks: Map<string, { accountId: string; meta: MessageMeta; result: DraftCheck; versions: ReadonlySet<string> }>;
  /** Warden Cloud: each unverified draft (DraftCheck.unverified) that this call read, by account and message ID. */
  drafts: Map<string, DraftRead>;
  /** The keys of the ones that have a place in the answer, so Warden asks for them. */
  asks: Set<string>;
  /** Every message of each thread that this call read, by account and thread ID, also the ones that Warden cannot deliver. */
  threads: Map<string, readonly MessageMeta[]>;
  /**
   * The MCP path: each draft that this call got, by account and thread ID, then by its version (draftVersion). The list of drafts gives each draft
   * alone, so `threads` keeps only one draft of a thread. A draft that changes during the call keeps each version here.
   */
  threadDrafts: Map<string, Map<string, MessageMeta>>;
  resolvedAddress?: string; queries: Record<string, string[]>;
  /** Hosted: the bytes that the issuance reads of this call may still read (ISSUANCE_READ_FACTOR). */
  readBudget?: ReadBudget;
}
/**
 * The content of an unverified draft, in memory only. It goes out as it was read here, so the approval is for exactly this content.
 * `approved`: the approval of this call warned about this draft, and the draft did not change since then.
 */
interface DraftRead { accountId: string; body: MessageBody; bound: UnverifiedDraft; approved: boolean }
/** A salted hash of everything that Google's MCP tools give of a draft. An attachment has only its name and its type there. */
function draftProof(salt: string, account: string, draft: MessageMeta, body: MessageBody): string {
  const people = (list: readonly Addr[]) => [...new Set(list.map((a) => a.address))].sort();
  return `${salt}.${createHash("sha256").update(JSON.stringify([salt, account, draft.id, draft.threadId, draft.draftMessageId ?? null, draft.at, draft.from?.address ?? null,
    people(draft.to), people(draft.cc), people(draft.bcc ?? []), body.subject, body.text, body.html, body.attachments.map((a) => [a.name, a.type])])).digest("hex")}`;
}
const publicArgs = (input: object, keys: string[]): AuditArgs => Object.fromEntries(keys.filter((k) =>
  Object.hasOwn(input, k) && (input as Record<string, unknown>)[k] !== undefined).map((k) => {
  const value = (input as Record<string, unknown>)[k];
  return [k, Array.isArray(value) ? JSON.stringify(value) : value as string | number | boolean | null];
}));
const messageKey = (account: string, id: string): string => `${account}:${id}`;
/** The answer names no draft and gives no number. */
const UNCHECKED_NOTE = "Some drafts were not checked. Narrow the search.";
/** Every address of a message (From, To, Cc and the Bcc of a draft), for the proof of a hosted handle. `meta`: as judged. */
const participantSet = (meta: MessageMeta): string[] => [meta.from, ...meta.to, ...meta.cc, ...(meta.bcc ?? [])].filter((a): a is Addr => a !== null).map((a) => a.address);
/** The hosted audit resource of a decision: a fixed value, never a copy of an address, a domain or a label. */
function hostedResource(resource: string): string {
  if (resource === MESSAGE_QUERY_ITEM || resource === ALL_EMAIL || ACCOUNT_SCOPE.test(resource)) return resource;
  if (resource.startsWith("email://domain/")) return HOSTED_DOMAIN;
  if (resource.startsWith("email://addr/")) return HOSTED_PARTICIPANT;
  return resource.startsWith("label:") ? HOSTED_LABEL : HOSTED_OTHER;
}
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
      failed: new Map(), prepared: [], candidates: [], nameResult: "none", queries: {}, checks: new Map(), drafts: new Map(), asks: new Set(), threads: new Map(), threadDrafts: new Map(),
      origins: new DraftOrigins((id) => { const account = this.deps.source.accountsInScope([id])[0]; return account ? this.deps.source.origins(account) : null; }, () => this.deps.source.owners()) };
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
      const request = frame.call.ask({ question: describeOperation(op), items: [genericItem(op)], payload: op,
        sameRead: (stored: EmailOperation) => [stored.scope, stored.selector, stored.accountIdentities ?? null] });
      // An identical read that still waits. Its approval is for the stored query, with the times of that call.
      if (frame.call.reused) { frame.op = frame.call.payloadOf<EmailOperation>(request)!; frame.entry.args = auditArgsOf(frame.op); }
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
      purpose: request.purpose, items: [genericItem(frame.op!)], messages: { operation: frame.op!.op, fieldLimit: 1, query: true, label: "Email" } });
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
  /**
   * Warden Cloud, the MCP path: the list of drafts must also give a draft that a Deny rule blocks, because it can block another draft of its
   * thread. So its query does not leave out the denied people. The rules still decide each draft after the search.
   */
  private draftQuery(frame: Frame, account: EmailAccountRow, name?: string): { draftQuery?: string } {
    return this.deps.hosted && account.path === "mcp" ? { draftQuery: this.buildQuery(frame, account.id, name, false) } : {};
  }
  private query(frame: Frame, account: string, name?: string): string {
    const q = this.buildQuery(frame, account, name, true);
    (frame.queries[account] ??= []).push(q); return q;
  }
  private buildQuery(frame: Frame, account: string, name: string | undefined, exclude: boolean): string {
    const op = frame.op!; const q = op.query;
    const selector = name ? { kind: "name" as const, name } : frame.resolvedAddress ? { kind: "addr" as const, address: frame.resolvedAddress } :
      op.selector ? parseSelector(op.selector) : null;
    return buildGmailQuery({ query: !name && q.op === "search" ? q.query : null, selector,
      from: !name && q.op === "search" ? q.from : null, since: name ? null : q.since,
      until: !name && q.op !== "digest" ? q.until : null, categories: name ? null : q.categories,
      inboxOnly: !name && q.op === "digest" && !q.include_archived,
      excludes: !exclude ? [] : this.deps.policy.deniedTargets(frame.ctx.agent.id, op.op, account).filter((target) =>
        ![...this.deps.source.owners()].some((owner) => target.includes("@") ? owner === target : domainOf(owner) === target)), maxExcludes: this.deps.config.email.max_query_excludes }).q;
  }
  /** The rules for these people alone. */
  private peopleDecision(frame: Frame, account: string, participants: string[]) {
    return this.deps.policy.message({ ...this.input(frame, account), participants, approved: frame.preparedApproval });
  }
  private checkOf(frame: Frame, account: string, meta: MessageMeta): DraftCheck | undefined { return frame.checks.get(messageKey(account, meta.id))?.result; }
  /**
   * The message as the rules see it: Bcc counts only for a message that is or can be a draft. Before the check, a message without labels
   * has no type yet, so its Bcc does not count, and it cannot go out.
   */
  private judged(frame: Frame, account: string, meta: MessageMeta): MessageMeta {
    return meta.labelIds.includes("DRAFT") || this.checkOf(frame, account, meta)?.draft ? meta : withoutBcc(meta);
  }
  /**
   * The rules for one message. A reply or forward draft can have content of its original email, and Warden saves it without a
   * question. So the rules of now for the people of each original email count too, and the strictest answer wins (HAR-130).
   */
  private messageDecision(frame: Frame, account: string, meta: MessageMeta): ReturnType<EmailPolicy["message"]> {
    const own = this.peopleDecision(frame, account, this.deps.source.participants(this.judged(frame, account, meta)));
    if (!mayBeDraft(meta)) return own;
    const check = this.checkOf(frame, account, meta);
    // Without the check, Warden cannot give the draft, also with an approval.
    if (!check) return own.verdict === "deny" ? own : { ...own, verdict: "ask" };
    if (!check.draft) return own;
    const owners = this.deps.source.owners();
    const all = [own, ...[...(check.own.length ? [check.own] : []), ...check.originals].map((people) =>
      this.peopleDecision(frame, account, [...new Set(people.map((a) => a.address))].filter((a) => !owners.has(a))))];
    // Nobody knows who is in the original. Only an approved query gives the draft, and only when no rule can deny a person.
    // Nobody knows if an unverified draft has an original. Only an approval that said so for this draft gives it.
    const open = !check.stop && (!check.unverified || frame.preparedApproval && frame.drafts.get(messageKey(account, meta.id))?.approved === true)
      && (!check.unknown || frame.preparedApproval && !this.deps.policy.deniesPeople(frame.ctx.agent.id, frame.op!.op, account));
    return { verdict: all.some((one) => one.verdict === "deny") ? "deny" : !open || all.some((one) => one.verdict === "ask") ? "ask" : "deliver",
      decisions: all.flatMap((one) => one.decisions) };
  }
  /** Keeps the whole threads of an answer for the check of their drafts. */
  private keepThreads(frame: Frame, account: string, threads: ReadonlyArray<{ id: string; messages: readonly MessageMeta[] }>): void {
    for (const thread of threads) {
      frame.threads.set(messageKey(account, thread.id), thread.messages);
      for (const m of thread.messages) {
        if (!m.id.startsWith("d-")) continue;
        const key = messageKey(account, m.threadId);
        const drafts = frame.threadDrafts.get(key) ?? new Map<string, MessageMeta>();
        frame.threadDrafts.set(key, drafts.set(draftVersion(m), m));
      }
    }
  }
  /**
   * Finds the original emails of a message that is or can be a draft. A draft that its own people hold back already needs no lookup.
   * A draft over the budget gets another try, because a later part of the call can have units. An unverified draft gets another check when the call
   * knows one more draft of its thread by then, or when this draft or another draft of its thread changed. The people of the earlier check still
   * count. The lookups that ran already for a version do not run again.
   */
  private async checkDraft(frame: Frame, account: EmailAccountRow, meta: MessageMeta): Promise<DraftCheck | undefined> {
    const earlier = frame.checks.get(messageKey(account.id, meta.id));
    const known = earlier?.result;
    const siblings = [...frame.threadDrafts.get(messageKey(account.id, meta.threadId))?.values() ?? []].filter((m) => m.id !== meta.id);
    const more = !!known?.unverified && (!earlier!.versions.has(draftVersion(meta)) || siblings.some((m) => !known.siblings.has(draftVersion(m))));
    if (!mayBeDraft(meta) || !meta.participantsValid || known && known.stop !== "over_budget" && !more) return known;
    // Before the check, a message without labels has no type. Its Bcc can be the only person that a rule allows, so the check runs when the
    // rules could give it as a draft or as ordinary email. After the check, only the rules for its type count.
    const views = known || meta.labelIds.includes("DRAFT") ? [this.judged(frame, account.id, meta)] : [meta, withoutBcc(meta)];
    if (!views.some((view) => this.peopleDecision(frame, account.id, this.deps.source.participants(view)).verdict === "deliver")) return known;
    const result = await frame.origins.check(account, meta, frame.threads.get(messageKey(account.id, meta.threadId)) ?? [], siblings);
    // The check reads a draft that changed again. The people of the earlier answers stay.
    if (known) result.originals.push(...[known.own, ...known.originals].filter((people) => people.length));
    if (result.stop === "failed" && !(result.error instanceof AccountFailure)) {
      if (!(result.error instanceof SourceUnavailableError)) throw result.error;
      result.error = new AccountFailure(account.id, "transient", "upstream failure");
    }
    frame.checks.set(messageKey(account.id, meta.id), { accountId: account.id, meta, result, versions: new Set([...earlier?.versions ?? [], draftVersion(meta)]) });
    // The content of an earlier check never goes out for this one.
    frame.drafts.delete(messageKey(account.id, meta.id));
    if (result.unverified && !result.stop && this.messageDecision(frame, account.id, meta).verdict !== "deny") this.bindUnverified(frame, account, result, result.unverified);
    return result;
  }
  /** Binds a question to the content of an unverified draft, or compares it with an approval. No content, no question. */
  private bindUnverified(frame: Frame, account: EmailAccountRow, check: DraftCheck, draft: MessageMeta): void {
    const body = check.content;
    if (!body) { check.stop = "unresolved"; return; }
    const asked = frame.op!.drafts?.find((one) => one.account === account.id && one.draft === draft.id);
    const approved = asked !== undefined && draftProof(asked.proof.split(".")[0]!, account.id, draft, body) === asked.proof;
    frame.drafts.set(messageKey(account.id, draft.id), { accountId: account.id, body, approved,
      bound: { account: account.id, draft: draft.id, proof: draftProof(proofSalt(), account.id, draft, body) } });
  }
  /**
   * The content of a selected message. An unverified draft goes out with the content that the approval is for. Each other draft of Warden Cloud
   * on the MCP path goes out only when its content is still the one of its check. Else the check failed: nothing of the draft goes out, an approval stays,
   * and the next call checks the draft again. The people of the new version count too, so a Deny rule for one of them blocks it.
   */
  private async bodyOf(frame: Frame, account: EmailAccountRow, meta: MessageMeta): Promise<MessageBody | null> {
    const bound = frame.drafts.get(messageKey(account.id, meta.id));
    if (bound) return bound.body;
    const check = this.checkOf(frame, account.id, meta);
    if (!check?.content) return this.deps.source.body(account, meta.id);
    const now = await frame.origins.current(account, meta, check);
    if (!now || now.same) return now?.body ?? null;
    const people = now.body.draft ? this.peopleIn(now.body.draft) : [];
    if (people.length) check.originals.push(people);
    check.stop = "failed";
    check.error = new AccountFailure(account.id, "transient", "The draft changed after its check.");
    // The search alone does not make an answer without this draft complete.
    if (this.messageDecision(frame, account.id, meta).verdict !== "deny") frame.metadataSuccess.delete(account.id);
    throw check.error;
  }
  private peopleIn(meta: MessageMeta): Addr[] { return [meta.from, ...meta.to, ...meta.cc, ...(meta.bcc ?? [])].filter((a): a is Addr => a !== null); }
  /** True for an unverified draft that only the owner can release: no rule denies it, and this call has no approval for it. */
  private needsOwner(frame: Frame, account: string, meta: MessageMeta): boolean {
    const check = this.checkOf(frame, account, meta);
    return !!check?.unverified && !check.stop && this.messageDecision(frame, account, meta).verdict === "ask";
  }
  /**
   * Asks the owner for the unverified drafts of this answer, in the transaction of the answer. The request is for the same query, and it names
   * the drafts that it covers. The rules of now decide again who needs the owner. null: there is no such draft.
   */
  private askForDrafts(frame: Frame, ledger: Ledger, current: ReadonlySet<string>): { request: PendingRequest; op: EmailOperation } | null {
    const drafts = [...frame.asks].flatMap((key) => {
      const [check, read] = [frame.checks.get(key), frame.drafts.get(key)];
      return check && read && current.has(read.accountId) && this.needsOwner(frame, check.accountId, check.meta) ? [read.bound] : [];
    });
    if (!drafts.length) return null;
    const { drafts: _earlier, publicArgs: args, ...rest } = frame.op!;
    const { query } = rest;
    // An approval can come many hours after its request. Then "7d" would say another time than the one of the query.
    const times: AuditArgs = frame.direct ? {} : query.op === "digest" ? { window: query.since }
      : { ...(query.since !== null ? { since: query.since } : {}), ...(query.until !== null ? { until: query.until } : {}) };
    const op: EmailOperation = { ...rest, publicArgs: { ...args, ...times }, drafts };
    return { request: ledger.askMore({ question: describeOperation(op), items: [genericItem(op)], payload: op }), op };
  }
  /**
   * The people that the filters of the query and the search for a name look at. For a draft, Bcc counts too. Before the check, the Bcc of a
   * message without labels counts too, so that the check runs. Then the filters run again.
   */
  private peopleOf(frame: Frame, account: string, meta: MessageMeta): Addr[] {
    const check = this.checkOf(frame, account, meta);
    return [meta.from, ...meta.to, ...meta.cc, ...(check?.draft === false ? [] : meta.bcc ?? []), ...(check?.own ?? [])].filter((a): a is Addr => a !== null);
  }
  /** A draft of the MCP path that Warden did not read in the Gmail API yet. */
  private apiUnread(frame: Frame, account: string, meta: MessageMeta): boolean {
    return !meta.origin && meta.labelIds.includes("DRAFT") && !this.checkOf(frame, account, meta)?.own.length;
  }
  /** Such a draft can still have a Bcc: the MCP answer has none. */
  private bccUnseen(frame: Frame, account: string, meta: MessageMeta): boolean { return meta.bcc === undefined && this.apiUnread(frame, account, meta); }
  /** Such a draft can still name a person: the MCP answer can have an address without its display name. */
  private namesUnseen(frame: Frame, account: string, meta: MessageMeta): boolean {
    return this.bccUnseen(frame, account, meta) || this.apiUnread(frame, account, meta) && [...meta.to, ...meta.cc, ...(meta.bcc ?? [])].some((a) => !a.name);
  }
  /** The other people of a draft that can have the wanted name, because the path of Warden Cloud gives no names. `named`: the address has it already. */
  private nameless(frame: Frame, account: string, meta: MessageMeta, named: readonly Addr[]): string[] {
    if (!this.checkOf(frame, account, meta)?.nameless) return [];
    const owners = this.deps.source.owners();
    return this.peopleOf(frame, account, meta).filter((a) => !a.name && !owners.has(a.address) && !named.some((one) => one.address === a.address)).map((a) => a.address);
  }
  /** True when this call could not check a draft that no rule denies. `asked`: the owner gets a question about these drafts. */
  private leftOut(frame: Frame, asked: readonly UnverifiedDraft[]): boolean {
    return [...frame.checks.values()].some(({ accountId, meta, result }) => result.stop !== null && this.messageDecision(frame, accountId, meta).verdict !== "deny"
      || this.needsOwner(frame, accountId, meta) && !asked.some((one) => one.account === accountId && one.draft === meta.id));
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
  private matches(frame: Frame, account: string, meta: MessageMeta): boolean {
    if (!meta.participantsValid) return false;
    const q = frame.op!.query;
    if (q.categories && !q.categories.includes(categoryOf(meta))) return false;
    if (q.op === "digest" && !q.include_archived && !meta.labelIds.includes("INBOX")) return false;
    const selector = frame.resolvedAddress ? { kind: "addr" as const, address: frame.resolvedAddress } :
      frame.op!.selector ? parseSelector(frame.op!.selector) : null;
    const addresses = this.peopleOf(frame, account, meta);
    // The check reads the Bcc, and then this filter runs again. No draft goes out without the check.
    const named = this.bccUnseen(frame, account, meta) || (selector?.kind === "addr" ? addresses.some((a) => a.address === selector.address)
      : selector?.kind !== "domain" || addresses.some((a) => domainOf(a.address) === selector.domain));
    if (!named) return false;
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
  /**
   * The messages of the answer, the newest first. Warden checks a draft only when it has a place in the answer. When Gmail then
   * fails, only this draft is lost, and the next message takes its place. An approval is for one answer, so for an approved query
   * the whole account fails, as for each other failed read, and the approval can stay for a retry. A draft over the budget or
   * without a clear original stays out in both cases, because a retry gives the same result.
   */
  private async select(frame: Frame): Promise<PreparedEmail[]> {
    const q = frame.op!.query;
    for (;;) {
      const selected: PreparedEmail[] = []; const counts = new Map<string, number>();
      let again = false;
      for (const e of frame.prepared) {
        const key = q.op === "digest" ? this.main(frame, e).address : ""; const count = counts.get(key) ?? 0;
        if (count >= (q.op === "digest" ? q.per_chat : q.limit)) { if (q.op === "digest") continue; break; }
        const account = this.currentAccounts(frame).find((a) => a.id === e.accountId);
        if (!account || e.state === "failed") continue;
        const check = await this.checkDraft(frame, account, e.meta);
        const { verdict } = this.messageDecision(frame, e.accountId, e.meta);
        // A rule blocks a denied draft already, so no retry could give it.
        if (check?.stop === "failed" && verdict !== "deny") {
          this.fail(frame, account.id, check.error);
          if (!frame.preparedApproval) { e.state = "failed"; continue; }
          frame.prepared = frame.prepared.filter((each) => each.accountId !== account.id); frame.metadataSuccess.delete(account.id);
          again = true; break;
        }
        if (!this.matches(frame, e.accountId, e.meta)) continue;
        if (this.needsOwner(frame, e.accountId, e.meta)) frame.asks.add(messageKey(e.accountId, e.meta.id));
        if (verdict !== "deliver") continue;
        selected.push(e); counts.set(key, count + 1);
      }
      if (!again) return selected;
    }
  }
  /** Reads the thread of the `around` target one time. */
  private async readAround(frame: Frame, account: EmailAccountRow, id: string): Promise<NonNullable<Frame["aroundThread"]> | null> {
    if (frame.aroundThread) return frame.aroundThread;
    const threadId = await this.deps.source.threadOf(account, id);
    const current = this.currentAccounts(frame).find((a) => a.id === account.id); if (!current) return null;
    const thread = threadId ? await this.deps.source.thread(current, threadId) : { messages: [], all: [] };
    this.keepThreads(frame, account.id, thread.all.slice(0, 1).map((m) => ({ id: m.threadId, messages: thread.all })));
    return frame.aroundThread = { accountId: account.id, threadId, messages: thread.messages };
  }
  /**
   * The people that a name finds. The drafts of all accounts share half of the budgets, so their checks run one after the other, in the
   * order of the accounts, the newest first. true: a draft can name another person, because Warden could not check it or got no names for it.
   */
  private async nameSearch(frame: Frame, accounts: EmailAccountRow[], name: string): Promise<boolean> {
    const found = await accountStages(accounts, async (original) => {
      const account = this.currentAccounts(frame).find((a) => a.id === original.id); if (!account) return null;
      try {
        const answer = await this.deps.source.collect(account, this.query(frame, account.id, name), { withSpam: false, ...this.draftQuery(frame, account, name) });
        this.keepThreads(frame, account.id, answer.threads);
        return { account, messages: answer.messages };
      } catch (error) { this.fail(frame, account.id, error); return null; }
    });
    const wanted = normalize(name.trim());
    const open: Array<Addr[]> = [];
    const nameless = new Set<string>();
    const asks: string[] = [];
    let unseen = false;
    frame.origins.nameSearch(true);
    for (const answer of found) {
      if (!answer) continue;
      const { account, messages } = answer;
      const people = (meta: MessageMeta) => this.peopleOf(frame, account.id, meta)
        .filter((addr) => !this.deps.source.owners().has(addr.address) && normalize(`${addr.name ?? ""} ${addr.address}`).includes(wanted));
      const candidates: CandidateEvidence[] = [];
      const failed: Array<{ people: Addr[]; error: unknown }> = [];
      for (const meta of messages) {
        if (!meta.participantsValid || !people(meta).length && !this.namesUnseen(frame, account.id, meta) && !this.nameless(frame, account.id, meta, []).length) continue;
        const check = await this.checkDraft(frame, account, meta);
        const { verdict } = this.messageDecision(frame, account.id, meta);
        const owner = this.needsOwner(frame, account.id, meta);
        const held = owner || check?.stop && verdict !== "deny";
        if (owner && people(meta).length && this.inRange(frame, account.id, meta)) asks.push(messageKey(account.id, meta.id));
        if (held) {
          if (check?.stop === "failed") failed.push({ people: people(meta), error: check.error });
          else if (people(meta).length) open.push(people(meta));
          else unseen = true;
        }
        if (verdict === "deliver" || held) for (const address of this.nameless(frame, account.id, meta, people(meta))) nameless.add(address);
        if (verdict !== "deliver") continue;
        for (const addr of people(meta)) candidates.push({ accountId: account.id, meta, address: addr.address,
          candidate: { chat: addrUri(addr.address), name: addr.name ?? addr.address, kind: "email", source: "email" } });
      }
      // A draft that Gmail did not let Warden check matters only when it is the one place that names a person. The name could then mean that person too.
      const missing = failed.find((each) => !each.people.length || each.people.some((addr) => !candidates.some((one) => one.address === addr.address)));
      if (missing) { this.fail(frame, account.id, missing.error); continue; }
      frame.lookupSuccess.add(account.id);
      frame.candidates.push(...candidates);
    }
    frame.origins.nameSearch(false);
    const other = (address: string) => !frame.candidates.some((one) => one.address === address);
    const another = unseen || [...nameless].some(other) || open.some((each) => each.some((addr) => other(addr.address)));
    // When the name finds one person, the read of the answer finds the drafts that need the owner.
    if (another || !frame.candidates.length) for (const key of asks) frame.asks.add(key);
    return another;
  }
  /** The search for a name has no time range and no filter of the query. The owner gets no question about a draft outside them. */
  private inRange(frame: Frame, account: string, meta: MessageMeta): boolean {
    const q = frame.op!.query;
    return !(q.since && Date.parse(meta.at) < Date.parse(q.since)) && !(q.op !== "digest" && q.until && Date.parse(meta.at) > Date.parse(q.until)) && this.matches(frame, account, meta);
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
      // The target of `around` gets its check first. When this read fails, the read of the answer tries it again.
      const target = q.op === "read" && q.around ? parseMessageUri(q.around)! : null;
      const holder = target && accounts.find((a) => a.id === target.account);
      if (target && holder) {
        try {
          const meta = (await this.readAround(frame, holder, target.id))?.messages.find((m) => m.id === target.id);
          if (meta) await this.checkDraft(frame, holder, meta);
        } catch (error) { if (!(error instanceof AccountFailure)) throw error; }
      }
      const another = await this.nameSearch(frame, accounts, selector.name);
      accounts = this.currentAccounts(frame).filter((a) => frame.lookupSuccess.has(a.id));
      const evidence = this.candidateEvidence(frame, new Set(accounts.map((a) => a.id)));
      const addresses = [...new Set(evidence.map((e) => e.address))];
      if (addresses.length !== 1 || another) { frame.nameResult = addresses.length ? "clarify" : "empty"; return; }
      frame.nameResult = "resolved"; frame.resolvedAddress = addresses[0];
    }
    const metadata = await accountStages(accounts, async (original) => {
      let account = this.currentAccounts(frame).find((a) => a.id === original.id); if (!account) return [];
      try {
        let messages: MessageMeta[]; let spam = new Set<string>();
        if (q.op === "read" && q.around) {
          const around = parseMessageUri(q.around)!;
          const read = await this.readAround(frame, account, around.id); if (!read) return [];
          const thread = read.threadId; messages = read.messages;
          account = this.currentAccounts(frame).find((a) => a.id === original.id); if (!account) return [];
          const target = messages.find((m) => m.id === around.id);
          if (target) {
            // Without the target there is no answer, so a failed check of it ends the read.
            const check = await this.checkDraft(frame, account, target);
            frame.aroundTarget = { accountId: account.id, meta: target };
            if (check?.stop === "failed" && !this.aroundDenied(frame)) throw check.error;
            if (this.needsOwner(frame, account.id, target)) frame.asks.add(messageKey(account.id, target.id));
            account = this.currentAccounts(frame).find((a) => a.id === original.id); if (!account) return [];
          }
          // A resolved but denied target is a valid one-use denial, never a source failure.
          if (!this.aroundPermitted(frame, new Set([account.id]))) {
            frame.metadataSuccess.add(account.id);
            return [];
          }
          if (thread) spam = await this.deps.source.spamThreadIds(account, this.query(frame, account.id));
        } else {
          const found = await this.deps.source.collect(account, this.query(frame, account.id), { withSpam: true, ...this.draftQuery(frame, account) });
          messages = found.messages; spam = found.spam;
          this.keepThreads(frame, account.id, found.threads);
        }
        frame.metadataSuccess.add(account.id);
        return messages.filter((meta) => this.matches(frame, account!.id, meta)).map((meta): PreparedEmail => ({ accountId: account!.id, meta,
          spam: spam.has(meta.threadId), body: null, state: "unselected" }));
      } catch (error) { this.fail(frame, original.id, error); return []; }
    });
    frame.prepared.push(...metadata.flat());
    frame.prepared = [...new Map(frame.prepared.map((e) => [`${e.accountId}:${e.meta.id}`, e])).values()]
      .sort((a, b) => b.meta.at.localeCompare(a.meta.at));
    const scope = new Set(this.currentAccounts(frame).map((a) => a.id));
    const selected = this.aroundPermitted(frame, scope) ? await this.select(frame) : [];
    for (const e of selected) e.state = "selected";
    for (let offset = 0; offset < selected.length; offset += BODY_BATCH) {
      const current = new Map(this.currentAccounts(frame).map((a) => [a.id, a]));
      if (!this.aroundPermitted(frame, new Set(current.keys()))) break;
      const batch = selected.slice(offset, offset + BODY_BATCH).filter((e) => current.has(e.accountId) && this.messageDecision(frame, e.accountId, e.meta).verdict === "deliver");
      await Promise.all(batch.map(async (e) => {
        try {
          const body = await this.bodyOf(frame, current.get(e.accountId)!, e.meta);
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
    const meta = this.judged(frame, e.accountId, e.meta);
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
          participants: this.deps.source.participants(meta), approved: false }).verdict !== "deliver")) return listed;
        // No name, no participant, no address, no Gmail type or size: the fetch reads them again from Gmail (review B2, M2).
        // The proof binds the message identity, its content revision and the digest of the part's bytes at this
        // delivery (review round 2, 3 and 4, finding 4). No revision for every part, or no digest: no handle.
        const locator: HostedEmailLocator = { account: e.accountId, message: e.meta.id, part: part!, nth };
        const parts = e.parts; const revisions = e.revisions; const digests = e.digests;
        const proof = revisions?.length === body.attachments!.length && digests?.length === body.attachments!.length ? emailProof(proofSalt(), {
          message: e.meta.id, participants: participantSet(meta), parts: body.attachments!.map((x, i) => ({ part: parts[i] ?? null, size: x.size, revision: revisions[i] })),
          index, digest: digests[index] }) : undefined;
        if (!proof) return listed;
        return { id: store.mint({ agent: frame.ctx.agent.id, requestId: approved ? frame.call.requestId ?? null : null, source: "email", operation: frame.op!.op,
          via: approved ? "approval" : "rule", type: hostedEmailType({ grant: connection, proof, ...(approved ? {} : { fit: fit! }) }), size: null,
          locator: { ...locator } }), ...listed };
      }
      const id = store.mint({ agent: frame.ctx.agent.id, requestId: approved ? frame.call.requestId ?? null : null, source: "email", operation: frame.op!.op,
        via: approved ? "approval" : "rule", type, size: a.size, locator: { account: e.accountId, address: account.address, created_at: account.created_at,
          message: e.meta.id, name: a.name, nth, participants: this.deps.source.participants(meta), purposeFit: frame.purposeFit ?? null } });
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
    const index = snapshot.parts.indexOf(file);
    const evidenceOf = (meta: MessageMeta) => ({ message: meta.id, participants: participantSet(meta),
      parts: snapshot.parts.map((p) => ({ part: p.part, size: p.size, revision: p.revision })), index });
    // A message without labels: the proof says if the delivery judged it as ordinary email, without its Bcc. The proof of a draft has each person of its Bcc.
    const ordinary = withoutBcc(snapshot.meta);
    const meta = !snapshot.meta.labelIds.includes("DRAFT") && proofStructureFits(proof, evidenceOf(ordinary)) ? ordinary : snapshot.meta;
    if (!meta.participantsValid || meta.bcc === null) return { denied: true };
    const participants = this.deps.source.participants(meta);
    const decide = () => !!this.hostedAccount(row) && this.hostedDecision(row.agent, row, account.id, participants);
    if (!decide()) return { denied: true };
    const evidence = evidenceOf(meta);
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
  /** `op`: the operation of the request, when it is not the one of this call. */
  private pendingInfo(frame: Frame, request?: PendingRequest, op = frame.op!): PendingInfo | null {
    if (!request || !request.items.some((i) => i.state === "pending" || approved(i.state))) return null;
    // An approved query that failed at the source waits only for a retry.
    const { warning, query } = splitDraftWarning(describeOperation(op, "client"));
    const action = approved(request.items[0]!.state) ? "Call check_request to retry this approved query." :
      approvalPath(frame.ctx) === "chat" ? `${warning ? "Tell the owner first what Warden couldn't verify. " : ""}${chatApprovalText()}` : this.deps.lifecycle.ownerText("ownerRun", request);
    return { request_id: request.id, expires_at: request.expires_at, items: [genericItem(op).description],
      message: [approved(request.items[0]!.state) ? "This query has approval, but Warden did not deliver it." : "Warden needs the owner's approval for this query.", ...(warning ? [warning] : []), `Request: ${request.id}`, `Operation: ${query}`,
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
      const targetPermitted = this.aroundPermitted(frame, current);
      const targetDenied = this.aroundDenied(frame);
      const evidence = (targetPermitted ? frame.prepared : []).filter((e) => authorized.has(e.accountId) && this.matches(frame, e.accountId, e.meta) &&
        this.messageDecision(frame, e.accountId, e.meta).verdict === "deliver");
      const permitted = evidence.filter((e) => current.has(e.accountId));
      // A draft that Gmail did not let this call check is a failed read, not an empty answer. It never reaches the agent.
      const unchecked = (targetPermitted ? frame.prepared : []).filter((e) => this.checkOf(frame, e.accountId, e.meta)?.stop === "failed" && authorized.has(e.accountId)
        && this.matches(frame, e.accountId, e.meta) && this.messageDecision(frame, e.accountId, e.meta).verdict !== "deny");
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
            const main = this.deps.source.main(e.meta); const decision = main ?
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
      const more = canReturn ? this.askForDrafts(frame, ledger, current) : null;
      if (more) {
        const item = this.auditItem(frame, { resource: MESSAGE_QUERY_ITEM, kind: "ask", reason: "query approval", ruleSource: "default" }, null, "pending");
        item.approved_count = null; item.delivered_count = 0;
      }
      // An answer that asks for more has no other open request: this call had none, or it used its approval.
      const pending = more ? this.pendingInfo(frame, more.request, more.op) : this.pendingInfo(frame, request);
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
        ...queries, ...(frame.origins.overBudget ? { draft_checks: "budget_reached" } : {}),
        // The entry itself names the request whose approval it used.
        ...(more && request ? { draft_request: more.request.id } : {}), failed_accounts: JSON.stringify(Object.fromEntries([...frame.failed].map(([id, kinds]) => [id, [...kinds]]))) };
      const around = op?.query.op === "read" ? op.query.around : null;
      if (around && chats.some((c) => c.messages.some((m) => m.uri === around))) frame.entry.args!.around = around;
      frame.entry.status = status;
      const notes = [...(candidates.length ? ["Choose one correspondent and submit a new request."] : []), ...(op && this.leftOut(frame, more?.op.drafts ?? []) ? [UNCHECKED_NOTE] : [])];
      const response: MessageResponse = { status, source: "email", untrusted: true, chats, ...(candidates.length ? { candidates } : {}), pending,
        message: notes.length ? notes.join(" ") : null };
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
