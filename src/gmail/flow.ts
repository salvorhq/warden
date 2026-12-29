import { createHash } from "node:crypto";
import type { AuditArgs, AuditEntry, AuditItem } from "../audit.js";
import type { Connector } from "../application/connector.js";
import { approved, changePath, textWithin, type CallContext } from "../application/context.js";
import type { Call, CallOpening, Lifecycle } from "../application/lifecycle.js";
import { GOOGLE_CONNECT } from "../google/account-id.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../application/owner.js";
import { isUnsettled, WRITE_DONE_MESSAGE, WRITE_UNKNOWN_NOTE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage, type WriteExecution } from "../executions.js";
import { reconsentCommand } from "../drive/accounts.js";
import { NeedsReconnectError } from "../google/oauth.js";
import type { EmailAccountRow, EmailAccountStore } from "../messages/email/accounts.js";
import { ACCOUNT_ID, accountScope, EMAIL_MESSAGE_URI, EMAIL_THREAD_URI, messageUri } from "../messages/email/uri.js";
import { GMAIL_REQUEST_ITEM, SourceUnavailableError } from "../messages/types.js";
import type { PendingRequest } from "../pending.js";
import type { GoogleTokenSource } from "../ports/google-tokens.js";
import type { ApprovalItem, ItemAnswer, PendingInfo, ResourceDecision, Status } from "../types.js";
import { gmailAccess, type GmailAccess } from "./accounts.js";
import { allPeople, GMAIL_ID, GmailHttpError, headerAddresses, NotSentError, rawView, sameDraft, type GmailWriteApi, type MailView, type RawDraft, type SavedDraft, type ThreadMessage, type WriteReads } from "./api.js";
import { withoutHidden } from "./characters.js";
import { bodyContent, checkEmail, emailHash, EmailInputError, exactMessageIds, MAX_BODY, MAX_SUBJECT, rawMessage, recipients, replyToHeader, replyToValue, subjectText, threadSubject, type EmailContent } from "./mime.js";
import type { AnswerQuery, DraftAgent, OriginQuery } from "./origins.js";
import type { GmailDecision, GmailTool, GmailWritePolicy } from "./policy.js";
import { attachmentWords, cardText, emailBody, emailRows, GMAIL_CARD, mailBlocks, mailRows, oldRows, originalText, start, visibleLine, type GmailCard } from "./text.js";
import type { StoredChange } from "../write-keys.js";

declare module "../types.js" {
  interface ConnectorToolNames extends Record<GmailTool, true> {}
}
declare module "../application/connector.js" {
  /** The fields that this connector adds to a check_request answer. */
  interface CheckFields extends Pick<GmailResponse, "account" | "draft_id" | "message_id" | "thread_id" | "label_ids" | "written"> {}
}

/** The answer for the agent. It never holds an address, a subject or a text of the mailbox. */
export interface GmailResponse {
  status: Status; source: "gmail"; account: string | null;
  draft_id: string | null; message_id: string | null; thread_id: string | null; label_ids: string[] | null;
  written: boolean; pending: PendingInfo | null; message: string | null;
}

interface Common { account?: string; purpose: string; task_id?: string | null }
export interface EmailInput extends Common {
  to?: string[]; cc?: string[]; bcc?: string[]; subject?: string; body?: string;
  threadId?: string; replyToMessageId?: string; forwardMessageId?: string;
}
export interface UpdateDraftInput extends Common {
  draftId: string; to?: string[]; cc?: string[]; bcc?: string[]; subject: string; body: string; threadId?: string;
}
export interface DraftInput extends Common { draftId: string }
export interface LabelsInput extends Common { messageId: string; addLabels?: string[]; removeLabels?: string[] }
export interface MessageInput extends Common { messageId: string }

/** The exact approved call. Warden runs it from here, never from new input. */
type GmailCall =
  | { kind: "create_draft" | "send_message"; email: EmailContent; hash: string }
  /** `before`: the hash of the draft that the owner saw. */
  | { kind: "update_draft"; draftId: string; before: string; email: EmailContent; hash: string }
  | { kind: "delete_draft"; draftId: string; hash: string }
  /** `raw`: the hash of the whole message with its attachments. Warden sends these exact bytes, or nothing. `hash`: the draft with format=full. */
  | { kind: "send_draft"; draftId: string; hash: string; raw: string }
  | { kind: "modify_labels"; messageId: string; add: string[]; remove: string[]; hash: string }
  | { kind: "trash_message"; messageId: string; hash: string };

/** Everything that the gate needs to find each person of a change again. It is the same for all tools. */
export interface GmailScope {
  /** The sender and every recipient of a new text, and the people of the message or draft that the call names. null: a header that Warden cannot read. */
  people: string[] | null;
  /** The thread that the change is in. null: a new email. */
  threadId: string | null;
  /** The message in this thread that the call changes, also the message of a draft. */
  self: string | null;
  /** The ID of the draft that the call names. Absent: the call names no draft ID. */
  draftId?: string;
  /** The Message-ID that the email or draft answers. Another message of the thread must have it. */
  answers: string | null;
  /** The Gmail IDs of the original messages that a new email or a draft of Warden answers or forwards. */
  origins: string[];
  /**
   * The people of each message that Warden read in full for this change, by message ID. A thread answer that does not name all of
   * them is not complete. An empty list: the message is a draft that names nobody yet.
   */
  known: Record<string, string[]>;
  /** The mailbox holds the message or draft already (GmailDecisionInput). */
  saved: boolean;
}

export interface GmailOperation {
  version: 1; source: "gmail"; tool: GmailTool;
  account: { id: string; address: string; created_at: string };
  call: GmailCall;
  scope: GmailScope;
  /** The people of the thread and of the original messages, as the gate found them before the approval. */
  originals?: string[] | null;
  /** The card does not show the whole text of the email or draft, so no rule can allow the change. */
  partial?: boolean;
  /** A reply only: what it answers, for the check of a repeated call (GmailFlow.replyTarget). */
  reply?: { target: string };
  /**
   * gmail_update_draft only: the SHA-256 of the raw draft, when it is one plain text without attachments and this agent owns it
   * (Dependencies.ownDraftHash). Without it, no rule allows the change. Each try of a write reads it again.
   */
  plain?: string;
  card: GmailCard;
  publicArgs: AuditArgs;
  /** What the purpose check compares with the purpose. It names no address and no text. */
  need: string; purposeFit: number | null;
}

/**
 * What stays of the operation after the request is finished: which change it was, on which account, draft or message. It has no
 * address, no subject and no text. The audit log has the same facts.
 */
export interface ClearedOperation {
  version: 1; source: "gmail"; cleared: true; tool: GmailTool;
  account: { id: string; created_at: string };
  call: { kind: GmailCall["kind"]; draftId?: string; messageId?: string; hash: string };
  publicArgs: AuditArgs;
}
type StoredOperation = GmailOperation | ClearedOperation;
const isCleared = (op: StoredOperation): op is ClearedOperation => "cleared" in op;

interface Dependencies {
  accounts: EmailAccountStore;
  tokens: Pick<GoogleTokenSource, "load">;
  apiFor: (account: EmailAccountRow) => GmailWriteApi;
  policy: GmailWritePolicy;
  /** The other addresses of the owner. A rule that asks about people does not ask about them, as for reads. A deny rule counts. */
  ownerAliases: () => string[];
  /** The SHA-256 of the raw draft that Gmail stored for the newest save of Warden. null: Warden has none. */
  savedDraftHash: (accountId: string, draftId: string) => string | null;
  /** The same, but only for a draft that this agent created through Warden and that no other agent changed. null: every other draft. */
  ownDraftHash: (agent: DraftAgent, accountId: string, draftId: string) => string | null;
  /** The IDs of the messages that a draft of Warden replies to or forwards. */
  originsOf: (draftId: string) => string[];
  /** The same for a draft, or an email that Warden sent, that a call names by its message ID. `threadId`: its thread, or null for a message that is not a draft now. */
  originsOfMessage: (messageId: string, threadId: string | null) => string[];
  /** The original messages that the audit log has at this moment, for each check of the gate. */
  originsNow: (query: OriginQuery) => string[];
  /** The message that a sent email of Warden answers, or the same message when Warden did not send it (answeredMessage). */
  answeredBy: (query: AnswerQuery) => { id: string; unsure: boolean };
  now?: () => Date;
  lifecycle: Lifecycle;
}
interface Frame {
  call: Call; ctx: CallContext; entry: AuditEntry; op?: StoredOperation;
  answer?: ItemAnswer; answerChanged?: boolean;
  /** A deny rule turned the owner's "allow" in the form into a denial. */
  defeated?: boolean;
  /** What the agent must do before it tries an approved request again, after a failed write. */
  retry?: string;
  /** The check before a repeated approval form runs. A deny or a changed draft then ends the request (GmailFlow.finish). */
  rechecks?: boolean;
  /** Gmail refused the change for good. The request then ends (GmailFlow.finish). */
  ends?: boolean;
  /** Warden only guesses which message the reply answers (answeredMessage). A finished earlier reply then proves nothing about this one. */
  unsure?: boolean;
}
/** What the gate and the rules read of an operation. */
type Judged = Pick<GmailOperation, "tool" | "account" | "scope" | "originals" | "partial" | "plain"> & { purposeFit?: number | null };
/** The gate before the approval, for the account of the call. It adds the recipients of the call. It gives the thread that it read. */
type OpenGate = (found: Partial<GmailScope>) => Promise<ThreadMessage[] | null>;
/** The gate right before a write. `draft`: the draft of the change, as this try read it. */
type WriteGate = (reads: WriteReads, draft?: MailView) => Promise<void>;
/** `stored`: the SHA-256 of the raw draft that Gmail holds after a create or an update. Absent: Warden could not read it. */
interface Result { draftId: string | null; messageId: string | null; threadId: string | null; labelIds: string[] | null; stored?: string }

class Refusal extends Error {
  /** `retry`: the step for an approved request that comes back. Without it, the agent can call check_request at once. */
  constructor(readonly status: Status, readonly note: string, readonly agentMessage: string | null, readonly retry?: string) { super(note); }
}
/** A rule stops the write at the last check. `decision`: the reason for the audit. */
class Stopped extends Refusal {
  constructor(note: "denied" | "rules_changed", readonly decision: ResourceDecision, message: string | null = null) { super("not_available", note, message); }
}
const EMPTY = (): GmailResponse => ({ status: "not_available", source: "gmail", account: null, draft_id: null, message_id: null, thread_id: null,
  label_ids: null, written: false, pending: null, message: null });
const SELF_WRITE = "A change to Gmail needs the owner's own answer. approve_request cannot approve it. " +
  "The request stays open: ask the owner to answer it in Warden, then call check_request.";
const SEND_UNKNOWN = "Warden does not know if Gmail sent this email. It can be in progress, or its result was lost. " +
  "Warden will not send it again. Do not submit it again. Tell the owner to check the Sent folder before a new try.";
const NAME_TARGET = "Warden cannot tell which message this reply answers. The newest message of the thread can be an earlier reply of Warden with this same text, or an email that the owner sent. " +
  "Warden sent and saved nothing. If you repeat the earlier reply, stop: it is already done. If this is a new reply, give replyToMessageId.";
const UNSURE_UNKNOWN = "If this is a reply to another message of the thread, give replyToMessageId.";
const THREAD_CHANGED = "Warden cannot find the original message or the whole thread of this email now. Warden made no change and sent nothing. Submit a new request.";
const SEND_DIRECT = "The owner can send this draft directly from Gmail.";
const ORIGINAL_GONE = "Warden cannot find the original message or the whole thread of this email, so it cannot check the people in it.";
const NO_ORIGINAL = `${ORIGINAL_GONE} The owner can make this change in Gmail.`;
const PEOPLE_UNREAD = "Warden cannot read every address in the headers of this email, its thread or its original message, so it cannot check the people in it.";
const UNREAD_SEND = `${PEOPLE_UNREAD} ${SEND_DIRECT}`;
const NO_RULE_NOW = "No rule allows this change of the draft now. Warden made no change. Submit a new request, so that the owner can answer it.";
const CLEARED: GmailCard["rows"] = [{ label: "Content", value: "Cleared, because this request is finished." }];
const UNREAD_PEOPLE = `${PEOPLE_UNREAD} The owner can make this change in Gmail.`;
const NO_RECIPIENT = "The draft has no recipient.";
const DRAFT_SOURCE = "Warden cannot reply to or forward an unsent draft. Use gmail_update_draft to change the draft, or give the id of a message that was sent or received.";
const HEADERS_LOST = "Warden cannot keep the reply headers of this draft as they are, or cannot find its original message.";
const KEEP_HEADERS = `${HEADERS_LOST} The owner can change the draft in Gmail.`;
const ONLY_SIMPLE = "Warden sends only plain-text drafts without attachments, so that the approval matches what is sent. This draft has HTML, an attachment, a file name, another character set or another structure. The owner can send it from Gmail.";
const DRAFT_CHANGED = "The draft changed or is gone since the request. Warden made no change and sent nothing. Submit a new request.";
const ONLY_SAVED = `Warden sends only a draft that Warden created or updated, and that nobody changed after that. ${SEND_DIRECT}`;
/** The last line of a forward that has not all of the original text. The owner and the reader both see it. */
const FORWARD_CUT = "\n\n[The original message is longer. The rest of it is not in this forward.]";
const PROVIDER = "Gmail";
const SENDS = new Set<GmailTool>(["gmail_send_message", "gmail_send_draft"]);
/** Gmail refused the request, so it made no change. A 408 or a 5xx, a time-out and a lost connection are NOT proof. */
const REFUSED = new Set([400, 401, 403, 404, 413, 429]);
const refusedByGmail = (error: unknown): boolean =>
  error instanceof NotSentError || error instanceof NeedsReconnectError || (error instanceof SourceUnavailableError && error.status !== undefined && REFUSED.has(error.status));
const statusOfGmail = (error: unknown): number | undefined => error instanceof NotSentError ? 401 : error instanceof SourceUnavailableError ? error.status : undefined;

const RETRY = "call check_request to retry this approved request.";
const NO_RETRY = "Do not retry this request: Gmail will refuse it again. Tell the owner.";
/** The wait in words. Without a time from Google, one minute. */
function waitWords(error: unknown): string {
  const ms = error instanceof GmailHttpError ? error.retryAfterMs : null;
  const seconds = ms === null ? 60 : Math.max(1, Math.ceil(ms / 1000));
  return `${ms === null ? "at least " : ""}${seconds} second${seconds === 1 ? "" : "s"}`;
}

const accountOf = (row: EmailAccountRow): GmailOperation["account"] => ({ id: row.id, address: row.address, created_at: row.created_at });
const sha256 = (data: unknown): string => createHash("sha256").update(JSON.stringify(data)).digest("hex");
/** gmail_modify_labels must never move a message to Trash or Spam. gmail_trash_message is the one way, and it always asks. */
const FORBIDDEN_LABELS = new Set(["TRASH", "SPAM"]);
const SYSTEM_LABELS: Readonly<Record<string, string>> = {
  INBOX: "Inbox", UNREAD: "Unread", STARRED: "Starred", IMPORTANT: "Important", CATEGORY_PERSONAL: "Category: Personal", CATEGORY_SOCIAL: "Category: Social",
  CATEGORY_PROMOTIONS: "Category: Promotions", CATEGORY_UPDATES: "Category: Updates", CATEGORY_FORUMS: "Category: Forums",
};
const MAX_LABELS = 50;
/** The hash of the content that the owner approved, for the audit. A draft goes out as its raw message. */
const contentHash = (call: GmailCall): string => call.kind === "send_draft" ? call.raw : call.hash;
/** The message ID that an email answers: In-Reply-To, or else the last one of References. null: it answers none. undefined: Warden cannot read it. */
const answeredId = (mail: Pick<MailView, "inReplyTo" | "references">): string | null | undefined => {
  const answers = exactMessageIds(mail.inReplyTo);
  const references = exactMessageIds(mail.references);
  return !answers || answers.length > 1 || !references ? undefined : answers[0] ?? references.at(-1) ?? null;
};
/** The tools that write a new email or a new text of a draft. Its From is always the address of the account, so that address is a person of the change. */
const COMPOSES: ReadonlySet<GmailTool> = new Set<GmailTool>(["gmail_create_draft", "gmail_update_draft", "gmail_send_message"]);
/** The tools that save the text of a draft. */
const DRAFT_SAVES: ReadonlySet<GmailTool> = new Set<GmailTool>(["gmail_create_draft", "gmail_update_draft"]);
/** The tools that change a draft and send nothing. The message of the call is then a draft, also without its label. */
const DRAFT_TOOLS: ReadonlySet<GmailTool> = new Set<GmailTool>(["gmail_update_draft", "gmail_delete_draft"]);
/**
 * True when the message says who is in it. It must name each person that its full answer named. Only a draft that the call changes
 * can name nobody, and only when its full answer named nobody too. A draft that goes out must always name someone.
 */
const namesPeople = (op: Pick<GmailOperation, "tool" | "scope">, message: Pick<MailView, "id" | "labelIds" | "people" | "addressed">): boolean => {
  const known = op.scope.known[message.id];
  if (known?.some((address) => !message.people?.includes(address))) return false;
  return message.addressed || message.id === op.scope.self && known?.length === 0 && op.tool !== "gmail_send_draft" && (DRAFT_TOOLS.has(op.tool) || message.labelIds.includes("DRAFT"));
};
const knownPeople = (mail: MailView): GmailScope["known"] => ({ [mail.id]: mail.people ?? [] });
const hasMessage = (thread: ThreadMessage[], messageId: string): boolean => thread.some((message) => exactMessageIds(message.messageId)?.includes(messageId));
const isStored = (value: unknown): value is GmailOperation => {
  const op = value as Partial<GmailOperation> | null;
  return !!op && typeof op === "object" && op.version === 1 && op.source === "gmail" && typeof op.tool === "string" &&
    !!op.call && typeof op.call.kind === "string" && op.tool === `gmail_${op.call.kind}` && !!op.account && !!op.card;
};
const isClearedOperation = (value: unknown): value is ClearedOperation => {
  const op = value as Partial<ClearedOperation> | null;
  return !!op && typeof op === "object" && op.cleared === true && op.version === 1 && op.source === "gmail" && typeof op.tool === "string" &&
    !!op.call && op.tool === `gmail_${op.call.kind}` && typeof op.account?.id === "string" && !!op.publicArgs;
};
/** ClearRule.clear. An operation that this Warden cannot read keeps nothing. */
export const clearedOperation = (value: unknown): ClearedOperation | { cleared: true } => {
  if (isClearedOperation(value)) return value;
  if (!isStored(value)) return { cleared: true };
  const { tool, account, call, publicArgs } = value;
  return { version: 1, source: "gmail", cleared: true, tool, account: { id: account.id, created_at: account.created_at },
    call: { kind: call.kind, ...("draftId" in call ? { draftId: call.draftId } : {}), ...("messageId" in call ? { messageId: call.messageId } : {}), hash: contentHash(call as GmailCall) }, publicArgs };
};
/**
 * Which change this is, for Call.once. A new email or a forward is its exact content. A reply is not: it takes its headers from the
 * newest message of the thread, and after a send that is the sent reply. So a reply counts by its recipients and its content without
 * these headers, and by the message that it answers (GmailOperation.reply). "unknown": what is stored of a reply does not say it.
 */
function changeOf(op: StoredOperation): Exclude<StoredChange, null> {
  const { tool, call, account, publicArgs } = op;
  const about = { tool, account: { id: account.id, created_at: account.created_at }, ...(isCleared(op) ? {} : { state: op.call }) };
  const hash = isCleared(op) ? op.call.hash : contentHash(op.call);
  switch (call.kind) {
    case "create_draft": case "send_message": {
      if (!publicArgs.thread_id) return { ...about, target: "email", change: hash };
      if (isCleared(op) || typeof op.reply?.target !== "string" || !("email" in op.call)) return "unknown";
      return { ...about, target: "email", change: { answers: op.reply.target, content: emailHash({ ...op.call.email, inReplyTo: null, references: [] }) } };
    }
    case "update_draft": return { ...about, target: `draft:${call.draftId}`, change: hash, sets: { draft: hash } };
    case "delete_draft": case "send_draft": return { ...about, target: `draft:${call.draftId}`, change: hash };
    case "modify_labels": return { ...about, target: messageUri(account.id, call.messageId!), change: hash,
      sets: Object.fromEntries([["add_labels", true], ["remove_labels", false]].flatMap(([field, on]) => String(publicArgs[field as string] ?? "").split(",").filter(Boolean).map((label) => [`label:${label}`, on]))) };
    case "trash_message": return { ...about, target: messageUri(account.id, call.messageId!), change: hash };
  }
}
/** The hash of the approved content is computed again, so a stored row that changed cannot run. */
const intact = (call: GmailCall): boolean => {
  switch (call.kind) {
    case "create_draft": case "send_message": case "update_draft": return emailHash(call.email) === call.hash;
    case "modify_labels": return sha256(["warden-labels-1", call.messageId, call.add, call.remove]) === call.hash;
    case "trash_message": return sha256(["warden-trash-1", call.messageId]) === call.hash;
    default: return true;
  }
};

/**
 * Gmail writes for agents. The owner approves the exact email, and Warden sends only the stored copy of it.
 * No rule allows a send, a trash or the deletion of a draft. The agent's own chat never approves any Gmail write.
 * Before the approval, Warden reads the message or draft that the prompt shows. That text goes to the owner, never to the agent.
 */
export class GmailFlow {
  readonly connector: Connector<StoredOperation>;
  constructor(private readonly deps: Dependencies) {
    this.connector = deps.lifecycle.register<Connector<StoredOperation>>({
      id: "gmail", source: "gmail", needsPurpose: true,
      tools: [
        { name: "gmail_create_draft", handler: (ctx, input: EmailInput) => this.createDraft(ctx, input) },
        { name: "gmail_update_draft", handler: (ctx, input: UpdateDraftInput) => this.updateDraft(ctx, input) },
        { name: "gmail_delete_draft", handler: (ctx, input: DraftInput) => this.deleteDraft(ctx, input) },
        { name: "gmail_send_draft", handler: (ctx, input: DraftInput) => this.sendDraft(ctx, input) },
        { name: "gmail_send_message", handler: (ctx, input: EmailInput) => this.sendMessage(ctx, input) },
        { name: "gmail_modify_labels", handler: (ctx, input: LabelsInput) => this.modifyLabels(ctx, input) },
        { name: "gmail_trash_message", handler: (ctx, input: MessageInput) => this.trashMessage(ctx, input) },
      ],
      available: () => this.available(),
      change: changeOf,
      payload: { version: 1, check: (_op, items) => assertWholeRequestItem(items, GMAIL_REQUEST_ITEM), adopt: () => null,
        read: (version, payload) => version === 1 && (isStored(payload) || isClearedOperation(payload)) ? payload : null, clear: { clear: clearedOperation, agentText: "clear" } },
      resume: async (ctx, requestId, answer) => ({ ...(await this.resume(ctx, requestId, answer)), items: [] }),
      owner: {
        // The request row and the audit log hold the headline only. The owner reads the full text here.
        summary: (request, op, writeState) => {
          const state = request.items.find((item) => item.state === "pending")?.state ?? request.items[0]?.state ?? "expired";
          const finished = state !== "pending" && !approved(state);
          const card = isCleared(op) ? { headline: request.question ?? "Gmail change", rows: CLEARED, blocks: [] } : op.card;
          return { ...ownerBase(request), question: cardText(card), operation: { op: op.tool, args: op.publicArgs }, granola: null, notion: null,
          items: [{ resource: GMAIL_REQUEST_ITEM, description: "Gmail change", reason: finished ? "" : "Allow this one Gmail change.",
            // The claim of the approval does not prove that Gmail made the change.
            state: state === "delivered" && ["intent", "outcome_unknown"].includes(writeState?.() ?? "") ? "outcome_unknown" : state, count: null }], [GMAIL_CARD]: card };
        },
        review: (request, op, answer, resource) => wholeRequestReview({ request, answer, resource, item: GMAIL_REQUEST_ITEM,
          what: "Gmail request", question: isCleared(op) ? request.question ?? "Gmail change" : op.card.headline, source: "gmail", args: op.publicArgs,
          // A deny rule of this moment defeats the owner's "allow". The gate checks everything again before the write.
          answers: (selected) => Object.fromEntries(selected.map((i) => [i.resource, answer === "allow_once" && this.deniedNow(op, { id: request.agent, created_at: "" }) ? "deny" as const : answer])) }),
      },
    });
  }

  private run(ctx: CallContext, opening: CallOpening, work: (frame: Frame) => Promise<GmailResponse>): Promise<GmailResponse> {
    let frame: Frame | undefined;
    const of = (call: Call): Frame => frame ??= { call, ctx: call.ctx, entry: call.entry };
    return this.deps.lifecycle.run(ctx, this.connector, opening, { work: (call) => work(of(call)), failure: (call, error) => this.failed(of(call), error), unavailable: EMPTY });
  }
  private tool(ctx: CallContext, tool: GmailTool, input: Common, work: (frame: Frame) => Promise<GmailResponse>): Promise<GmailResponse> {
    return this.run(ctx, { tool, purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      if (!textWithin(input.purpose, 2000) || !(input.task_id === undefined || input.task_id === null || typeof input.task_id === "string" && input.task_id.length <= 200) ||
        !(input.account === undefined || typeof input.account === "string" && ACCOUNT_ID.test(input.account))) throw this.bad();
      return work(frame);
    });
  }

  /** True when at least one Gmail API account can write. */
  available(): boolean { return this.access().some((a) => a.write); }
  access(): GmailAccess[] { return gmailAccess(this.deps.accounts, this.deps.tokens); }

  /* ---------- Tools ---------- */

  createDraft(ctx: CallContext, input: EmailInput): Promise<GmailResponse> { return this.compose(ctx, "create_draft", input); }
  sendMessage(ctx: CallContext, input: EmailInput): Promise<GmailResponse> { return this.compose(ctx, "send_message", input); }

  private compose(ctx: CallContext, kind: "create_draft" | "send_message", input: EmailInput): Promise<GmailResponse> {
    const tool: GmailTool = `gmail_${kind}`;
    return this.tool(ctx, tool, input, async (frame) => {
      // Everything that needs no Gmail call is checked first, so a bad header never causes a request.
      const given = { to: recipients("To", input.to), cc: recipients("Cc", input.cc), bcc: recipients("Bcc", input.bcc),
        subject: input.subject === undefined ? null : subjectText(input.subject), body: bodyContent(input.body ?? ""), threadId: this.threadRef(input.threadId) };
      const replyTo = input.replyToMessageId === undefined ? null : this.messageRef(input.replyToMessageId);
      const forward = input.forwardMessageId === undefined ? null : this.messageRef(input.forwardMessageId);
      if (forward && (replyTo || given.threadId)) throw this.bad("Give a reply or a forward, not both.");
      const { account, gate } = await this.open(frame, tool, input.account, [...given.to, ...given.cc, ...given.bcc], replyTo?.account, forward?.account, this.threadAccount(input.threadId));
      const api = this.deps.apiFor(account);
      const own = this.own(account.address);
      // The gate judges the whole thread and the original message before any answer that could show what the mailbox holds.
      const named = replyTo?.id ?? forward?.id;
      const known = named === undefined ? [] : [named];
      let thread = given.threadId ? await gate({ threadId: given.threadId, origins: known }) : null;
      const id = named ?? thread?.filter((m) => !m.labelIds.some((label) => label === "DRAFT" || label === "TRASH")).at(-1)?.id;
      const mail = id ? await this.read(() => api.message(id)) : null;
      if ((id || thread) && !mail) throw new Refusal("not_available", "unknown_message", null);
      let origins: string[] = [];
      if (mail) {
        const unsent = mail.labelIds.includes("DRAFT");
        // The text of an earlier forward has the text of its original message too, so the people of that message count.
        origins = [...new Set([mail.id, ...this.deps.originsOfMessage(mail.id, unsent ? mail.threadId : null)])];
        if (!thread || origins.length > 1) thread = await gate({ people: mail.people, threadId: forward ? null : mail.threadId, origins, known: knownPeople(mail) });
        if (unsent) throw new Refusal("not_available", "draft_source", DRAFT_SOURCE);
        if (mail.people === null) throw new Refusal("not_available", "unreadable_people", UNREAD_PEOPLE);
        // The gate read the message again. The text for the approval comes from this answer, so it must be complete too.
        if (!mail.addressed) throw new Refusal("not_available", "unknown_original", NO_ORIGINAL);
        if (given.threadId && mail.threadId !== given.threadId) throw this.bad("The message is not in this thread.");
      }

      let { to, subject, body } = given;
      // The reply headers come only from the message that Warden read. The agent cannot give them.
      let inReplyTo: string | null = null; let references: string[] = []; let threadId = given.threadId;
      const rows: GmailCard["rows"] = [];
      let partial = false;
      let headline = kind === "send_message" ? "Send a new email." : "Save a new draft.";
      if (mail && forward) {
        if (!mail.complete) throw new Refusal("not_available", "too_large", "Warden cannot read the full text of the original message.");
        const forwarded = this.forwarded(body, mail);
        body = forwarded.body; partial = forwarded.cut;
        subject ??= this.prefixed("Fwd", mail.subject);
        headline = kind === "send_message" ? "Forward an email." : "Save a draft that forwards an email.";
        rows.push({ label: "Forwarded message", value: this.mailLine(mail) });
        if (forwarded.html || partial) {
          rows.push({ label: "Forwarded text", value: [...(forwarded.html ? ["Rendered from HTML."] : []), ...(partial ? ["Cut, because the original message is too long."] : []), "Warden sends exactly the text below."].join(" ") });
        }
        if (mail.attachments.length) rows.push({ label: "Attachments not forwarded", value: attachmentWords(mail.attachments) });
      } else if (mail) {
        threadId = mail.threadId;
        // The thread, the subject and the reply headers come from one message.
        const [messageId, ...more] = exactMessageIds(mail.messageId) ?? [];
        if (!messageId || more.length) throw new Refusal("not_available", "no_message_id", "The original message has no valid Message-ID, so Warden cannot make a reply that stays in the thread. The owner can reply in Gmail.");
        // The whole list stays. Warden cuts nothing from it and drops nothing in it.
        const earlier = exactMessageIds(mail.references ?? mail.inReplyTo);
        if (!earlier) throw new Refusal("not_available", "invalid_references", "The original message has reply headers that are not valid, so Warden cannot make a reply that stays in the thread. The owner can reply in Gmail.");
        this.sameSubject(subject, mail.subject);
        inReplyTo = messageId; references = earlier.includes(messageId) ? earlier : [...earlier, messageId];
        if (input.to === undefined) to = this.replyAddresses(mail, own);
        subject ??= this.prefixed("Re", mail.subject);
        headline = kind === "send_message" ? "Send a reply." : "Save a draft of a reply.";
        rows.push({ label: "Reply to message", value: this.mailLine(mail) });
      }
      const email = checkEmail({ from: account.address, to, cc: given.cc, bcc: given.bcc, subject: subject ?? "", body, threadId, inReplyTo, references }, kind === "send_message");
      const hash = emailHash(email);
      const answers = mail && !forward ? this.replyTarget(account, mail, thread ?? [], replyTo !== null) : null;
      if (answers?.unsure) frame.unsure = true;
      return this.start(frame, account, { tool, call: { kind, email, hash }, scope: { people: allPeople([[email.from], email.to, email.cc, email.bcc]), threadId, self: null, answers: inReplyTo, origins, known: mail ? knownPeople(mail) : {}, saved: false },
        ...(partial ? { partial } : {}),
        card: { headline, rows: [this.accountRow(account), ...emailRows(email), ...rows], blocks: emailBody(email) },
        publicArgs: { account: account.id, ...(threadId ? { thread_id: threadId } : {}), ...(replyTo || !forward && mail ? { reply_to_message_id: mail!.id } : {}), ...(forward ? { forward_message_id: forward.id } : {}), ...this.counts(email), content_sha256: hash },
        need: kind === "send_message" ? "send one email from the owner's Gmail" : "save one draft in the owner's Gmail",
        ...(answers ? { reply: { target: answers.id } } : {}) });
    });
  }

  updateDraft(ctx: CallContext, input: UpdateDraftInput): Promise<GmailResponse> {
    return this.tool(ctx, "gmail_update_draft", input, async (frame) => {
      const given = { to: recipients("To", input.to), cc: recipients("Cc", input.cc), bcc: recipients("Bcc", input.bcc),
        subject: subjectText(input.subject), body: bodyContent(input.body), threadId: this.threadRef(input.threadId) };
      const draftId = this.draftRef(input.draftId);
      const { account, gate } = await this.open(frame, "gmail_update_draft", input.account, [...given.to, ...given.cc, ...given.bcc], this.threadAccount(input.threadId));
      const { draft, scope } = await this.findDraft(gate, account, draftId);
      const { blocks, rows, partial } = this.shown(draft, "old text of the draft", "Old body");
      // The new version replaces the text and the recipients. The thread and the reply headers of the draft always stay.
      const answers = exactMessageIds(draft.inReplyTo);
      const references = exactMessageIds(draft.references);
      if (!answers || answers.length > 1 || !references) throw new Refusal("not_available", "unreadable_draft", KEEP_HEADERS);
      const inReplyTo = answers[0] ?? null;
      const replyTo = replyToValue(draft.replyTo);
      // Throws before the approval when the header cannot stay the same.
      if (replyTo !== undefined) replyToHeader(replyTo);
      const removed = [...draft.attachments, ...draft.inlineFiles];
      if (given.threadId !== null && given.threadId !== draft.threadId) throw this.bad("The draft is in another thread. Warden cannot move a draft to another thread. Leave threadId out, or save a new draft.");
      if (inReplyTo || references.length) this.sameSubject(given.subject, draft.subject);
      const email = checkEmail({ from: account.address, ...given, threadId: draft.threadId, inReplyTo, references, ...(replyTo === undefined ? {} : { replyTo }) }, false);
      const hash = emailHash(email);
      // Only a draft of this agent can go without a question, so only then Warden needs its exact bytes.
      const own = this.deps.ownDraftHash(frame.ctx.agent, account.id, draftId);
      const plain = own === null ? null : await this.read(() => this.plainHash(this.deps.apiFor(account), draftId, draft));
      return this.start(frame, account, { tool: "gmail_update_draft", ...(plain === null ? {} : { plain }), call: { kind: "update_draft", draftId, before: draft.hash, email, hash },
        scope: { ...scope, people: allPeople([[email.from], email.to, email.cc, email.bcc, draft.people]) }, ...partial,
        card: { headline: "Change a draft. The new version replaces the old one.", rows: [this.accountRow(account), ...emailRows(email),
          ...oldRows(draft),
          ...(removed.length ? [{ label: "Attachments removed", value: attachmentWords(removed) }] : []), ...rows], blocks: [...emailBody(email), ...blocks] },
        publicArgs: { account: account.id, draft_id: draftId, ...this.counts(email), content_sha256: hash },
        need: "change one draft in the owner's Gmail" });
    });
  }

  deleteDraft(ctx: CallContext, input: DraftInput): Promise<GmailResponse> { return this.wholeDraft(ctx, "delete_draft", input); }
  sendDraft(ctx: CallContext, input: DraftInput): Promise<GmailResponse> { return this.wholeDraft(ctx, "send_draft", input); }
  private wholeDraft(ctx: CallContext, kind: "delete_draft" | "send_draft", input: DraftInput): Promise<GmailResponse> {
    const tool: GmailTool = `gmail_${kind}`;
    return this.tool(ctx, tool, input, async (frame) => {
      const draftId = this.draftRef(input.draftId);
      const { account, gate } = await this.open(frame, tool, input.account, []);
      const sends = kind === "send_draft";
      const { draft, scope } = await this.findDraft(gate, account, draftId, sends ? `${HEADERS_LOST} ${SEND_DIRECT}` : KEEP_HEADERS);
      const checkRecipients = (mail: MailView) => {
        const to = [mail.to, mail.cc, mail.bcc].map(headerAddresses);
        if (to.some((list) => list === null)) throw new Refusal("not_available", "unreadable_draft", `Warden cannot read the recipients of this draft. ${SEND_DIRECT}`);
        if (!to.flat().length) throw new Refusal("not_available", "no_recipient", NO_RECIPIENT);
      };
      /** What the owner sees. For a send, it comes from the exact bytes that go out, not from the other answer of Gmail. */
      let seen = draft;
      let call: GmailCall = { kind: "delete_draft", draftId, hash: draft.hash };
      let shown: ReturnType<GmailFlow["shown"]>;
      if (!sends) shown = this.shown(draft, "draft");
      else {
        const saved = this.deps.savedDraftHash(account.id, draftId);
        if (!saved) throw new Refusal("not_available", "not_saved_by_warden", ONLY_SAVED);
        const content = await this.read(() => this.deps.apiFor(account).rawDraft(draftId));
        if (!content || content.messageId !== draft.id) throw new Refusal("not_available", "stale_gmail_request", `The draft changed while Warden read it. Submit the request again. ${SEND_DIRECT}`);
        if (this.rawHash(content) !== saved) throw new Refusal("not_available", "not_saved_by_warden", ONLY_SAVED);
        this.sendable(draft);
        checkRecipients(draft);
        const exact = sameDraft(draft, content) ? rawView(content) : null;
        // The people of the original messages come from the reply headers of the other answer. Both must name the same message.
        if (!exact || answeredId(exact) !== answeredId(draft)) throw new Refusal("not_available", "unreadable_draft", "Warden cannot read the exact content of this draft. The owner can send it in Gmail.");
        shown = this.sendable(exact);
        checkRecipients(exact);
        if (exact.hidden) {
          // The check comes before any trim, on the decoded headers and the exact text.
          throw new Refusal("not_available", "hidden_characters", `This draft has a character that the approval cannot show (${exact.hidden}). Warden sends a draft only when the approval shows its exact text. The owner can send it from Gmail.`);
        }
        if (exact.subject !== exact.subject.trim()) {
          throw new Refusal("not_available", "hidden_characters", "The subject of this draft starts or ends with a space, and the approval cannot show it. The owner can send it from Gmail.");
        }
        seen = exact;
        call = { kind: "send_draft", draftId, hash: draft.hash, raw: this.rawHash(content) };
      }
      // The exact bytes can name a person that the other answer does not. The thread must then name that person too.
      const people = allPeople([draft.people, seen.people]);
      return this.start(frame, account, { tool, call, scope: { ...scope, people, known: { [draft.id]: people ?? [] } }, ...shown.partial,
        card: { headline: sends ? "Send a draft." : "Delete a draft. Gmail does not keep a copy.", rows: [this.accountRow(account), ...mailRows(seen, true), ...shown.rows], blocks: shown.blocks },
        publicArgs: { account: account.id, draft_id: draftId, message_id: draft.id, thread_id: draft.threadId, attachments: seen.attachments.length, content_sha256: contentHash(call) },
        need: sends ? "send one draft from the owner's Gmail" : "delete one draft in the owner's Gmail" });
    });
  }

  modifyLabels(ctx: CallContext, input: LabelsInput): Promise<GmailResponse> {
    return this.tool(ctx, "gmail_modify_labels", input, async (frame) => {
      const add = this.labelWords(input.addLabels); const remove = this.labelWords(input.removeLabels);
      if (!add.length && !remove.length) throw this.bad("Give at least one label in addLabels or removeLabels.");
      const ref = this.messageRef(input.messageId);
      const { account, gate } = await this.open(frame, "gmail_modify_labels", input.account, [], ref.account);
      const { mail, scope } = await this.findMessage(gate, account, ref.id);
      const all = [...add, ...remove].every((label) => Object.hasOwn(SYSTEM_LABELS, label.toUpperCase())) ? [] : await this.read(() => this.deps.apiFor(account).labels());
      const resolve = (label: string): { id: string; name: string } => {
        const system = label.toUpperCase();
        if (Object.hasOwn(SYSTEM_LABELS, system)) return { id: system, name: SYSTEM_LABELS[system]! };
        const own = all.filter((l) => l.type === "user" && GMAIL_ID.test(l.id) && !FORBIDDEN_LABELS.has(l.id.toUpperCase()));
        const exact = own.find((l) => l.id === label) ?? own.find((l) => l.name === label);
        const loose = own.filter((l) => l.name.toLowerCase() === label.toLowerCase());
        const found = exact ?? (loose.length === 1 ? loose[0] : undefined);
        if (!found) throw new Refusal("not_available", "unknown_label", "A label does not exist, or Warden cannot change it. Use INBOX, UNREAD, STARRED, IMPORTANT, a category, or a label that the owner made.");
        return { id: found.id, name: found.name };
      };
      const unique = (labels: string[]) => [...new Map(labels.map(resolve).map((l) => [l.id, l])).values()];
      const added = unique(add); const removed = unique(remove);
      if (added.some((l) => removed.some((r) => r.id === l.id))) throw this.bad("A label can be in addLabels or in removeLabels, not in both.");
      const ids = { add: added.map((l) => l.id), remove: removed.map((l) => l.id) };
      const names = (labels: Array<{ name: string }>) => labels.map((l) => visibleLine(l.name)).join(", ") || "(none)";
      const hash = sha256(["warden-labels-1", ref.id, ids.add, ids.remove]);
      const { blocks, rows, partial } = this.shown(mail, "email");
      return this.start(frame, account, { tool: "gmail_modify_labels", call: { kind: "modify_labels", messageId: ref.id, ...ids, hash }, scope, ...partial,
        card: { headline: "Change the labels of an email.", rows: [this.accountRow(account), { label: "Add labels", value: names(added) }, { label: "Remove labels", value: names(removed) },
          ...mailRows(mail, false), ...rows], blocks },
        publicArgs: { account: account.id, message_id: ref.id, add_labels: ids.add.join(","), remove_labels: ids.remove.join(","), content_sha256: hash },
        need: "change the labels of one email in the owner's Gmail" });
    });
  }

  trashMessage(ctx: CallContext, input: MessageInput): Promise<GmailResponse> {
    return this.tool(ctx, "gmail_trash_message", input, async (frame) => {
      const ref = this.messageRef(input.messageId);
      const { account, gate } = await this.open(frame, "gmail_trash_message", input.account, [], ref.account);
      const { mail, scope } = await this.findMessage(gate, account, ref.id);
      const hash = sha256(["warden-trash-1", ref.id]);
      const { blocks, rows, partial } = this.shown(mail, "email");
      return this.start(frame, account, { tool: "gmail_trash_message", call: { kind: "trash_message", messageId: ref.id, hash }, scope, ...partial,
        card: { headline: "Move an email to Trash.", rows: [this.accountRow(account), ...mailRows(mail, false), ...rows], blocks },
        publicArgs: { account: account.id, message_id: ref.id, content_sha256: hash },
        need: "move one email in the owner's Gmail to Trash" });
    });
  }

  /* ---------- Input ---------- */

  private bad(message: string | null = null): Refusal { return new Refusal("not_available", "invalid_input", message); }
  private messageRef(value: unknown): { account: string | null; id: string } {
    const uri = typeof value === "string" ? EMAIL_MESSAGE_URI.exec(value.trim()) : null;
    if (uri) return { account: uri[1]!, id: uri[2]! };
    if (typeof value !== "string" || !GMAIL_ID.test(value)) throw this.bad("Give a message id or a message uri from search_messages.");
    return { account: null, id: value };
  }
  private draftRef(value: unknown): string {
    if (typeof value !== "string" || !GMAIL_ID.test(value)) throw this.bad("Give the draft id from an earlier result.");
    return value;
  }
  private threadAccount(value: string | undefined): string | null { return EMAIL_THREAD_URI.exec(value?.trim() ?? "")?.[1] ?? null; }
  private threadRef(value: string | undefined): string | null {
    const thread = value === undefined ? null : EMAIL_THREAD_URI.exec(value.trim())?.[2] ?? value;
    if (thread !== null && !GMAIL_ID.test(thread)) throw this.bad("Give a thread id or a thread uri from search_messages.");
    return thread;
  }
  private labelWords(values: string[] | undefined): string[] {
    const labels = (values ?? []).map((value) => typeof value === "string" ? value.trim() : "");
    if (labels.length > MAX_LABELS || labels.some((label) => !label || label.length > 225)) throw this.bad("Give label names or label ids.");
    if (labels.some((label) => FORBIDDEN_LABELS.has(label.toUpperCase()))) {
      throw new Refusal("not_available", "forbidden_label", "gmail_modify_labels cannot add or remove TRASH or SPAM. Use gmail_trash_message to move an email to Trash.");
    }
    return labels;
  }
  private counts(e: EmailContent): AuditArgs {
    return { to_count: e.to.length, cc_count: e.cc.length, bcc_count: e.bcc.length, body_chars: e.body.length };
  }

  /* ---------- Email parts ---------- */

  private accountRow(account: EmailAccountRow) { return { label: "Account", value: `${account.address} (${account.id})` }; }
  private mailLine(mail: MailView): string {
    return `from ${visibleLine(mail.from).trim() || "(unknown)"}, ${visibleLine(mail.date).trim() || "no date"}, ${mail.subject.trim() ? `subject ${visibleLine(mail.subject)}` : "without a subject"}`;
  }
  /**
   * The text of an email or draft for a change that sends nothing. Warden shows what it can. When that is not all of it, a row
   * says why, and `partial` keeps every allow rule off, so the owner answers.
   */
  private shown(mail: MailView, what: string, name?: string): Pick<GmailCard, "blocks" | "rows"> & { partial: Pick<GmailOperation, "partial"> } {
    if (mail.missing) throw this.tooLarge("email");
    const { blocks, cut } = mailBlocks(mail, 2 * MAX_BODY, name);
    const why = [...(mail.unreadable ? ["Warden cannot read the character set of a part"] : mail.complete ? [] : ["a part is missing, or Warden cannot show its type"]), ...(cut ? ["the text is too long"] : [])];
    return why.length ? { blocks, rows: [{ label: "Not complete", value: `This does not show the whole ${what}: ${why.join(", and ")}. Look at it in Gmail before you allow the change.` }], partial: { partial: true } }
      : { blocks, rows: [], partial: {} };
  }
  /** The text of a draft that goes out as it is. Warden sends one plain text only, and only when the approval shows all of it. */
  private sendable(draft: MailView): ReturnType<GmailFlow["shown"]> {
    if (!draft.missing && !draft.simple) throw new Refusal("not_available", "unsupported_draft", ONLY_SIMPLE);
    if (draft.unreadable) throw new Refusal("not_available", "unreadable_body", "Warden cannot read the text of this draft, because of its character set. The owner can make this change in Gmail.");
    const shown = this.shown(draft, "draft");
    if (shown.partial.partial) throw this.tooLarge("draft");
    return shown;
  }
  private tooLarge(what: "email" | "draft"): Refusal {
    return new Refusal("not_available", "too_large", `The approval cannot show the full text of this ${what}. The owner can make this change in Gmail.`);
  }
  /** A reply keeps the subject of its thread. Another subject with the same reply headers would show as a part of a thread that it does not belong to. */
  private sameSubject(given: string | null, original: string): void {
    if (given === null) return;
    if (![original, this.oneLine(original)].some((subject) => threadSubject(subject) === threadSubject(given))) {
      throw this.bad("The subject does not match the thread. Leave the subject of a reply as it is, or write a new email.");
    }
  }
  private own(address: string): Set<string> { return new Set([address, ...this.deps.ownerAliases()].map((each) => each.toLowerCase())); }
  /** Reply-To, then From. A reply to the owner's own message goes to the people of that message. */
  private replyAddresses(mail: MailView, own: Set<string>): string[] {
    const from = headerAddresses(mail.replyTo.trim() ? mail.replyTo : mail.from);
    const to = from?.length && from.every((address) => own.has(address)) ? headerAddresses(mail.to) : from;
    if (!to?.length) throw this.bad("Warden cannot read the sender of the original message. Give the recipients in to.");
    return to;
  }
  /**
   * The message that a reply answers, for the check of a repeated call. `named`: the call names it, and then it is that one. Else it is
   * the newest message of the thread. After a send that is the sent reply, so a reply that Warden sent stands for the message that it
   * answers. An email that the owner sent without Warden is a message of its own. `unsure`: Warden cannot tell the two apart.
   */
  private replyTarget(account: EmailAccountRow, mail: MailView, thread: ThreadMessage[], named: boolean): { id: string; unsure: boolean } {
    const isSent = (id: string) => (id === mail.id ? mail : thread.find((message) => message.id === id))?.labelIds.includes("SENT") ?? false;
    return named ? { id: mail.id, unsure: false } : this.deps.answeredBy({ accountId: account.id, threadId: mail.threadId, messageId: mail.id, isSent });
  }
  private oneLine(text: string): string { return withoutHidden(text.replace(/[\p{Cc}\p{Cs}\u2028\u2029]+/gu, " ")).trim(); }
  /** The original subject comes from a third party. It loses the characters that a header cannot hold or that a reader cannot see. A reply never cuts it, because a cut subject can leave the thread. */
  private prefixed(prefix: "Re" | "Fwd", original: string): string {
    const subject = this.oneLine(original);
    const has = prefix === "Re" ? /^re\s*:/i : /^(?:fwd?|fw)\s*:/i;
    const whole = has.test(subject) ? subject : `${prefix}: ${subject}`;
    if (prefix === "Re" && whole.length > MAX_SUBJECT) throw this.bad(`The subject of the original message is too long for a reply. A subject can have at most ${MAX_SUBJECT} characters. The owner can reply in Gmail.`);
    return subjectText(withoutHidden(whole.slice(0, MAX_SUBJECT)).trim());
  }
  /**
   * The new text with the original message below it, as plain text. A long original message is cut, and its last line says so.
   * The original loses every character that a reader cannot see. The approval shows this one text, and Warden sends it.
   */
  private forwarded(body: string, mail: MailView): { body: string; html: boolean; cut: boolean } {
    const line = (label: string, value: string) => this.oneLine(value) ? [`${label}: ${this.oneLine(value)}`] : [];
    const original = originalText(mail);
    const text = withoutHidden(original.text.replace(/\r\n?|[\u2028\u2029]/g, "\n"));
    const head = [...(body ? [body, ""] : []), "---------- Forwarded message ---------", ...line("From", mail.from), ...line("Date", mail.date),
      ...line("Subject", mail.subject), ...line("To", mail.to), ...line("Cc", mail.cc), "", ""].join("\n");
    const room = MAX_BODY - head.length - FORWARD_CUT.length;
    const cut = head.length + text.length > MAX_BODY && room > 0;
    return { body: bodyContent(head + (cut ? withoutHidden(start(text, room)) + FORWARD_CUT : text)), html: original.html, cut };
  }

  /* ---------- Accounts and Gmail reads (Warden only; nothing of them reaches the agent) ---------- */

  private refuseAccess(a: GmailAccess): Refusal {
    if (a.problem === "mcp_path") {
      return new Refusal("not_available", "gmail_mcp_path", `The Google account "${a.account.id}" reads Gmail through the Gmail MCP server, which cannot write. Ask the owner to run: warden google path ${a.account.id} api`);
    }
    if (a.problem === "unavailable") {
      return new Refusal("not_available", "account_unavailable", `The Google account "${a.account.id}" is not available now. Ask the owner to run: warden google check ${a.account.id}`);
    }
    return new Refusal("not_available", a.problem === "missing_scopes" ? "missing_gmail_scope" : "needs_reconnect",
      `Changing Gmail is not enabled for the Google account "${a.account.id}". Ask the owner to run: ${reconsentCommand(a.account.id)}`);
  }
  /** `named`: the account in each uri of the call. All of them, and `account`, must be the same one. */
  private pickAccount(account: string | undefined, named: Array<string | null | undefined>): EmailAccountRow {
    const uris = [...new Set(named.filter((name) => name !== null && name !== undefined))];
    if (account !== undefined && uris.some((name) => name !== account)) throw this.bad("The uri belongs to another account.");
    if (uris.length > 1) throw this.bad("The uris belong to different accounts. Give uris of one account.");
    const wanted = account ?? uris[0];
    const all = this.access();
    if (wanted) {
      const found = all.find((a) => a.account.id === wanted);
      if (!found) throw new Refusal("not_available", "unknown_account", "No Google account has this name.");
      if (!found.write) throw this.refuseAccess(found);
      return found.account;
    }
    const usable = all.filter((a) => a.write);
    if (!usable.length) {
      if (all.length) throw this.refuseAccess(all[0]!);
      throw new Refusal("not_available", "no_account", `No Google account is connected. Ask the owner to run: ${GOOGLE_CONNECT}`);
    }
    if (usable.length > 1) throw new Refusal("clarify", "several_accounts", `Several Google accounts are connected. Give account: ${usable.map((a) => a.account.id).join(", ")}.`);
    return usable[0]!.account;
  }
  /** The account of the call, and its gate. The gate runs one time here, so a deny on the account, on its address as the sender or on a recipient ends the call before any request to Gmail. */
  private async open(frame: Frame, tool: GmailTool, wanted: string | undefined, recipients: string[], ...named: Array<string | null | undefined>): Promise<{ account: EmailAccountRow; gate: OpenGate }> {
    const account = this.pickAccount(wanted, named);
    const given = COMPOSES.has(tool) ? [account.address, ...recipients] : recipients;
    const gate: OpenGate = async (found) => {
      const { thread } = await this.read(() => this.gate(frame, { tool, account: accountOf(account), scope: { threadId: null, self: null, answers: null, origins: [], known: {}, saved: true, ...found, people: allPeople([given, found.people ?? (found.people === null ? null : [])]) } }, this.deps.apiFor(account).reads()));
      return thread;
    };
    await gate({});
    return { account, gate };
  }
  private sourceRefusal(error: unknown): Refusal {
    if (error instanceof NotSentError) return this.sourceRefusal(error.cause);
    if (error instanceof Refusal) return error;
    if (error instanceof EmailInputError) return this.bad(error.message);
    if (error instanceof NeedsReconnectError || error instanceof SourceUnavailableError && error.status === 401) {
      return new Refusal("not_available", "needs_reconnect", "The Google sign-in needs to be renewed. Ask the owner to run: warden google check", `After the owner renews the sign-in, ${RETRY}`);
    }
    const wait = waitWords(error);
    if (error instanceof GmailHttpError && error.limited) {
      return new Refusal("not_available", "rate_limited", `Gmail limits the number of requests now. This is temporary, and nothing changed. Wait ${wait} before the next try.`, `Wait ${wait}, then ${RETRY}`);
    }
    if (error instanceof SourceUnavailableError && [400, 403, 413].includes(error.status!)) return new Refusal("not_available", "gmail_refused", "Gmail refused this change. Nothing changed. This is not temporary, so the same request will fail again.", NO_RETRY);
    if (error instanceof SourceUnavailableError && error.status === 404) return new Refusal("not_available", "unknown_message", "Gmail did not find the message or the draft. Nothing changed.", NO_RETRY);
    if (error instanceof SourceUnavailableError) return new Refusal("not_available", "source_unavailable", `Gmail is not available now. This is temporary. Wait ${wait} before the next try.`, `Wait ${wait}, then ${RETRY}`);
    throw error;
  }
  private async read<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (error) { throw this.sourceRefusal(error); }
  }
  /** `unreadable`: the answer when Warden cannot read the reply headers of the draft. */
  private async findDraft(gate: OpenGate, account: EmailAccountRow, draftId: string, unreadable = KEEP_HEADERS): Promise<{ draft: MailView; scope: GmailScope }> {
    const draft = await this.read(() => this.deps.apiFor(account).draft(draftId));
    if (!draft) throw new Refusal("not_available", "unknown_draft", null);
    const answers = answeredId(draft);
    // A forward is in a thread of its own, so the audit log says which message it forwards.
    const scope: GmailScope = { people: draft.people, threadId: draft.threadId, self: draft.id, draftId, answers: answers ?? null, origins: this.deps.originsOf(draftId), known: knownPeople(draft), saved: true };
    await gate(scope);
    if (answers === undefined) throw new Refusal("not_available", "unreadable_draft", unreadable);
    return { draft, scope };
  }
  private async findMessage(gate: OpenGate, account: EmailAccountRow, id: string): Promise<{ mail: MailView; scope: GmailScope }> {
    const mail = await this.read(() => this.deps.apiFor(account).message(id));
    if (!mail) throw new Refusal("not_available", "unknown_message", null);
    const draft = mail.labelIds.includes("DRAFT");
    // A draft has the same checks here as in findDraft. An email that Warden sent needs its recorded original messages too.
    const answers = draft ? answeredId(mail) : null;
    const origins = this.deps.originsOfMessage(mail.id, draft ? mail.threadId : null);
    const scope: GmailScope = { people: mail.people, threadId: mail.threadId, self: mail.id, answers: answers ?? null, origins, known: knownPeople(mail), saved: true };
    await gate(scope);
    if (answers === undefined) throw new Refusal("not_available", "unreadable_draft", KEEP_HEADERS);
    if (!mail.missing && !mail.addressed && !draft) throw new Refusal("not_available", "unknown_original", NO_ORIGINAL);
    return { mail, scope };
  }

  /** The SHA-256 of the raw draft, when it is the draft of `view` and only one plain text. null: it has HTML, an attachment, another part or another form. */
  private async plainHash(reads: Pick<WriteReads, "rawDraft">, draftId: string, view: MailView): Promise<string | null> {
    const whole = (mail: MailView | null) => !!mail && mail.simple && mail.complete && !mail.unreadable && !mail.attachments.length && !mail.inlineFiles.length;
    if (!whole(view)) return null;
    const content = await reads.rawDraft(draftId);
    return content && sameDraft(view, content) && whole(rawView(content)) ? this.rawHash(content) : null;
  }

  /* ---------- Authorization ---------- */

  private decide(op: Judged, agent: DraftAgent, purposeFit = op.purposeFit ?? null): GmailDecision {
    const { people, saved, draftId } = op.scope;
    // A local read of the audit log, so each decision has the owner of the draft at this moment.
    const ownDraft = op.tool === "gmail_update_draft" && op.plain !== undefined && draftId !== undefined && this.deps.ownDraftHash(agent, op.account.id, draftId) === op.plain;
    return this.deps.policy.decide({ agent: agent.id, ownDraft, tool: op.tool, account: op.account.id, people, saved, own: this.own(op.account.address), ...(op.originals === undefined ? {} : { originals: op.originals }), ...(op.partial ? { partial: true } : {}), purposeFit });
  }
  /** True when a deny rule covers the stored people of the change at this moment. Local facts only, so an owner answer can use it in its transaction. */
  private deniedNow(op: StoredOperation, agent: DraftAgent): boolean { return !isCleared(op) && this.decide(op, agent).kind === "deny"; }
  /** The end of a call that a rule denies. When Warden only cannot read an address, the owner can still send the draft, so the agent hears how. */
  private denied(tool: GmailTool, decision: GmailDecision): Stopped { return new Stopped("denied", decision, this.deniedMessage(tool, decision)); }
  private deniedMessage(tool: GmailTool, decision: GmailDecision): string | null { return decision.unread && tool === "gmail_send_draft" ? UNREAD_SEND : null; }
  /** The account is still the same one, and it can still write. Local facts only, so no request comes between this and a write. */
  private usable(bound: GmailOperation["account"]): EmailAccountRow {
    const account = this.deps.accounts.get(bound.id);
    if (!account || account.created_at !== bound.created_at || account.address !== bound.address) throw new Refusal("not_available", "stale_gmail_request", "The Google account changed. Submit a new request.");
    const access = this.access().find((a) => a.account.id === bound.id);
    if (!access?.write) throw this.refuseAccess(access ?? { account, read: false, write: false, missing: [], problem: "no_token" });
    return account;
  }
  /**
   * The one gate of all seven tools. It runs before and after the purpose check, before each repeated approval form, and again before each try of
   * a write, with the token of that try. It checks the account, finds every person of the change now, and applies every deny rule to all of them.
   * `write`: how the change is permitted. A repeated form has the same check as the approved write. Absent: before the request exists.
   */
  private async gate(frame: Frame, op: Judged, reads: WriteReads, write?: { viaApproval: boolean }): Promise<{ thread: ThreadMessage[] | null; originals?: string[] | null }> {
    const judge = (now: Judged): GmailDecision => {
      this.usable(op.account);
      const decision = write ? this.decide(now, frame.ctx.agent) : this.decide(now, frame.ctx.agent, 1);
      if (decision.kind === "deny") throw this.denied(op.tool, decision);
      return decision;
    };
    // Without a request to Gmail when the known people are enough for a deny.
    judge(op);
    const { threadId, self, draftId, answers, origins } = op.scope;
    const found: Array<string[] | null> = [];
    let thread: ThreadMessage[] | null = null;
    let gone = false;
    if (threadId) {
      thread = await reads.thread(threadId);
      found.push(...(thread ?? []).map((message) => message.people));
      const others = (thread ?? []).filter((message) => message.id !== self);
      gone = !thread || self !== null && others.length === thread.length || answers !== null && !hasMessage(others, answers) ||
        thread.some((message) => !namesPeople(op, message));
    }
    const inThread = (thread ?? []).map((message) => message.id);
    const seen = new Set(inThread);
    const query: OriginQuery = { draftId: draftId ?? null, threadId, messageIds: [...new Set([...(self === null ? [] : [self]), ...inThread, ...origins])] };
    // Another call can record an original message at any moment, also during these reads. So the audit log is read again after them,
    // until it names no message that the gate did not read.
    for (;;) {
      const missing = [...new Set([...origins, ...this.deps.originsNow(query)])].filter((id) => !seen.has(id));
      if (!missing.length) break;
      for (const id of missing) {
        seen.add(id);
        const original = await reads.message(id);
        if (original) found.push(original.people);
        // Without a person, the answer is not complete, and a rule could deny someone that it does not name.
        if (!original || !namesPeople(op, original)) gone = true;
      }
    }
    // No request comes after this line. The rules and the account of this moment decide.
    const originals = found.length ? allPeople([op.originals === undefined ? [] : op.originals, ...found]) : op.originals;
    const decision = judge(originals === undefined ? op : { ...op, originals });
    // An address that Warden cannot read can be one that a rule denies. No approval can replace that check.
    const unread = op.scope.people === null || originals === null;
    if (unread && !write) throw new Refusal("not_available", "unreadable_people", op.tool === "gmail_send_draft" ? UNREAD_SEND : UNREAD_PEOPLE);
    if (gone && !write && op.tool === "gmail_send_draft" && self !== null && !op.scope.known[self]?.length) throw new Refusal("not_available", "no_recipient", NO_RECIPIENT);
    if (unread && op.tool === "gmail_send_draft") throw new Refusal("not_available", "stale_gmail_request", UNREAD_SEND);
    if (gone || unread) throw write ? new Refusal("not_available", "stale_gmail_request", THREAD_CHANGED) : new Refusal("not_available", "unknown_original", op.tool === "gmail_send_draft" ? `${ORIGINAL_GONE} ${SEND_DIRECT}` : NO_ORIGINAL);
    if (write && !write.viaApproval && decision.kind !== "allow") throw new Stopped("rules_changed", decision, op.tool === "gmail_update_draft" ? NO_RULE_NOW : null);
    return { thread, ...(originals === undefined ? {} : { originals }) };
  }
  private async start(frame: Frame, account: EmailAccountRow, input: Omit<GmailOperation, "version" | "source" | "purposeFit" | "account" | "originals">): Promise<GmailResponse> {
    const op: GmailOperation = { version: 1, source: "gmail", ...input, account: accountOf(account), purposeFit: null };
    frame.op = op; frame.entry.args = op.publicArgs;
    const reads = this.deps.apiFor(account).reads();
    const gate = async () => {
      const { originals } = await this.gate(frame, op, reads);
      if (originals !== undefined) op.originals = originals;
    };
    await this.read(gate);
    const change = changeOf(op);
    const ran = change === "unknown" ? undefined : frame.call.once(change);
    if (ran) {
      if (!frame.unsure) return this.receipt(frame, ran);
      // The same text to the same people: a repeat of that reply, or a new reply to an email that the owner sent after it.
      if (isUnsettled(ran)) return this.receipt(frame, ran, UNSURE_UNKNOWN);
      throw this.bad(NAME_TARGET);
    }
    op.purposeFit = await frame.call.purpose(op.need);
    // A deny rule can come during the purpose check. It makes no request.
    if (this.notDenied(frame, op).kind === "allow") return frame.call.byRule(() => this.execute(frame, false), (first) => this.receipt(frame, first));
    // The thread or the draft can change during the purpose check too. The owner then gets no request and no form.
    await this.current(op, gate, reads);
    // The row holds the headline. The payload holds the content, and only the owner's surfaces show it.
    const { request, earlier } = frame.call.askChange({ question: op.card.headline, items: [this.item()], payload: op });
    if (earlier) return this.receipt(frame, earlier);
    const stored = frame.call.payloadOf<GmailOperation>(request) ?? op;
    frame.op = stored; frame.entry.args = stored.publicArgs;
    await this.prompt(frame, request);
    return this.complete(frame);
  }
  /** Before each approval form: `gate` for all tools, and for a send also the exact draft that Warden saved last. */
  private async current({ call, account }: GmailOperation, gate: () => Promise<void>, reads: WriteReads): Promise<void> {
    await this.read(async () => { await (call.kind === "send_draft" ? this.approvedContent(call, account.id, gate, reads) : gate()); });
  }
  /** The decision of the rules now. A deny ends the call. */
  private notDenied(frame: Frame, op: GmailOperation): ResourceDecision {
    const decision = this.decide(op, frame.ctx.agent);
    if (decision.kind === "deny") throw this.denied(op.tool, decision);
    return decision;
  }
  /**
   * Before check_request shows the approval form again: the rules, the account, the people of the thread and the draft must still be
   * the ones of the request, as for the write itself. False: the request has an answer now, so no form opens and `complete` decides.
   */
  private async recheck(frame: Frame): Promise<boolean> {
    const op = this.live(frame);
    const waits = () => this.request(frame)?.items[0]?.state === "pending";
    frame.rechecks = true;
    try {
      // Without a request to Gmail when the known people are enough for a deny.
      this.notDenied(frame, op);
      const reads = this.deps.apiFor(this.usable(op.account)).reads();
      const gate = async () => { await this.gate(frame, op, reads, { viaApproval: true }); };
      await this.current(op, gate, reads);
    } catch (error) {
      // The owner answered during the check, and another call can have made the change. Its result is then the answer.
      if (waits()) throw error;
    }
    frame.rechecks = false;
    return waits();
  }
  /** The operation with its content. A finished request has none, and it can only give its result. */
  private live(frame: Frame): GmailOperation {
    if (!frame.op || isCleared(frame.op)) throw new Refusal("not_available", "stale_gmail_request", null);
    return frame.op;
  }
  private item(): ApprovalItem { return { uri: GMAIL_REQUEST_ITEM, description: "Gmail change", reason: "Approval required." }; }
  private request(frame: Frame): PendingRequest | undefined {
    frame.call.assertAuthorized();
    if (!frame.call.requestId) return undefined;
    const request = frame.call.request();
    const stored = frame.call.payloadOf<StoredOperation>(request);
    // Another surface can finish the request during this call. The row then has only the cleared form of the same operation.
    const known = stored && isCleared(stored) ? clearedOperation(frame.op) : frame.op;
    if (!request || request.agent !== frame.ctx.agent.id || !stored || JSON.stringify(stored) !== JSON.stringify(known)) throw new Error("The approval authority changed.");
    return request;
  }
  private async prompt(frame: Frame, request: PendingRequest): Promise<void> {
    // Chat approval lets an agent answer for itself, so a Gmail write never uses it.
    const path = changePath(frame.ctx);
    frame.entry.approval_path = path === "chat" ? "owner" : path; frame.entry.weak = false;
    if (request.items[0]?.state !== "pending") return;
    const result = await frame.call.prompt({ question: cardText(this.live(frame).card), purpose: request.purpose, items: [this.item()], gmail: true });
    const answer = result.kind === "answered" ? result.answers[GMAIL_REQUEST_ITEM] : undefined;
    if (answer !== undefined) this.answer(frame, answer === "allow_once" ? "allow_once" : "deny");
  }
  private answer(frame: Frame, answer: ItemAnswer): void {
    let denied = false;
    const changed = frame.call.answer(() => {
      denied = answer === "allow_once" && this.deniedNow(this.live(frame), frame.ctx.agent);
      return { [GMAIL_REQUEST_ITEM]: denied ? "deny" : answer };
    }).length > 0;
    frame.answer = answer; frame.answerChanged = changed && !denied; frame.defeated = changed && denied;
  }
  private complete(frame: Frame): Promise<GmailResponse> {
    return frame.call.exclusive(async () => {
      const state = this.request(frame)?.items[0]?.state ?? "expired";
      if (approved(state)) return await this.execute(frame, true);
      // A retry reads the first result. It does not claim again, and it does not call Gmail.
      const earlier = state === "delivered" ? frame.call.started(GMAIL_REQUEST_ITEM) : undefined;
      if (earlier) return this.receipt(frame, earlier);
      return this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state);
    });
  }
  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<GmailResponse> {
    return this.run(ctx, { tool: answer === undefined ? "check_request" : "approve_request", purpose: null, taskId: null }, async (frame) => {
      if (!textWithin(requestId, 100) || answer !== undefined && !["allow_once", "deny"].includes(answer)) throw this.bad();
      const request = frame.call.stored(requestId);
      const stored = frame.call.payloadOf<StoredOperation>(request);
      if (!request || !stored || request.agent !== ctx.agent.id) throw new Refusal("not_available", "unknown_request", null);
      frame.op = stored; frame.call.adopt(request);
      Object.assign(frame.entry, { purpose: request.purpose, task_id: request.task_id, args: stored.publicArgs });
      // The answer of approve_request is the agent's word. It never approves a Gmail write, for each approval mode.
      if (answer === "allow_once") throw new Refusal("not_available", "chat_approval_not_for_writes", SELF_WRITE);
      if (answer !== undefined) {
        if (!ctx.agent.chat_approval || request.approval_mode === "owner") throw new Refusal("not_available", "unknown_request", null);
        frame.entry.approval_path = "chat"; frame.entry.weak = true;
        this.answer(frame, answer);
      } else if (request.items[0]?.state !== "pending" || changePath(ctx) !== "elicitation" || await this.recheck(frame)) await this.prompt(frame, request);
      return this.complete(frame);
    });
  }

  /* ---------- The write ---------- */

  private unknownMessage(tool: GmailTool): string { return SENDS.has(tool) ? SEND_UNKNOWN : writeUnknownMessage(PROVIDER); }
  private receipt(frame: Frame, execution: WriteExecution, more?: string): GmailResponse {
    const receipt = frame.call.receipt(execution);
    if (receipt.unknown) return this.finish(frame, WRITE_UNKNOWN_NOTE, [this.unknownMessage(frame.op!.tool), ...(more ? [more] : [])].join(" "));
    return this.finish(frame, "already_delivered", receipt.done ? WRITE_DONE_MESSAGE : null);
  }
  /**
   * Step 1: ONE transaction reads the approval, the rules, the account and its scope again, claims the execution and appends
   * the write-intent entry. When any part fails, nothing is claimed and Gmail is not called.
   */
  private begin(frame: Frame, viaApproval: boolean): { decision: ResourceDecision; account: EmailAccountRow } | { response: GmailResponse } {
    const op = this.live(frame);
    return frame.call.intent((ledger) => {
      const request = this.request(frame);
      const earlier = ledger.started(GMAIL_REQUEST_ITEM);
      if (earlier) return { response: this.receipt(frame, earlier) };
      const decision = this.decide(op, frame.ctx.agent);
      if (decision.kind === "deny") {
        ledger.deny([GMAIL_REQUEST_ITEM]);
        return { response: this.finish(frame, "denied", this.deniedMessage(op.tool, decision)) };
      }
      if (!viaApproval && decision.kind !== "allow") return { response: this.finish(frame, "rules_changed", op.tool === "gmail_update_draft" ? NO_RULE_NOW : null) };
      let account: EmailAccountRow;
      try { account = this.usable(op.account); } catch (error) {
        if (error instanceof Refusal) return { response: this.finish(frame, error.note, error.agentMessage) };
        throw error;
      }
      if (!intact(op.call)) return { response: this.finish(frame, "stale_gmail_request", "The stored request is not the approved one. Submit a new request.") };
      let claimed = false;
      if (viaApproval) {
        claimed = !!request && ledger.claim([GMAIL_REQUEST_ITEM]).length > 0;
        if (!claimed) {
          const state = ledger.request()?.items[0]?.state ?? "expired";
          return { response: this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state) };
        }
      }
      const resource = this.resourceOf(op);
      const items: AuditItem[] = [{ resource, rule: decision.reason, rule_source: decision.ruleSource, decision: decision.kind, account: op.account.id, outcome: "intent" }];
      if (claimed) items.push({ resource: GMAIL_REQUEST_ITEM, rule: "query approval", decision: "ask", outcome: "claimed" });
      ledger.begin({ item: request ? GMAIL_REQUEST_ITEM : null, claimed: claimed ? [GMAIL_REQUEST_ITEM] : [], items, resource, tool: op.tool });
      return { decision, account };
    });
  }

  private async execute(frame: Frame, viaApproval: boolean): Promise<GmailResponse> {
    const begun = this.begin(frame, viaApproval);
    if ("response" in begun) return begun.response;
    const op = this.live(frame);
    const { decision } = begun;
    // A rule allows a change of a draft only while the draft belongs to this agent. So each try reads the exact draft again.
    const gate: WriteGate = async (reads, draft) => {
      let now: Judged = op;
      if (op.call.kind === "update_draft" && !viaApproval) {
        const { plain: _before, ...rest } = op;
        const plain = draft ? await this.plainHash(reads, op.call.draftId, draft) : null;
        now = plain === null ? rest : { ...rest, plain };
      }
      await this.gate(frame, now, reads, { viaApproval });
    };
    const api = this.deps.apiFor(begun.account);
    const sent = await frame.call.send((sending) => this.write(api, op, gate, sending), refusedByGmail, statusOfGmail);
    const record = (work: () => GmailResponse) => frame.call.result(work, () => ({ ...EMPTY(), message: WRITE_UNRECORDED_MESSAGE }));
    if ("error" in sent) {
      // Only proof that Gmail made no change gives the approval back.
      if (frame.call.write!.outcome !== "failed_before_send") return record(() => this.finish(frame, WRITE_UNKNOWN_NOTE, this.unknownMessage(op.tool)));
      let refusal: Refusal;
      try { refusal = this.sourceRefusal(sent.error); } catch { refusal = new Refusal("not_available", "operation_failed", null); }
      frame.retry = refusal.retry;
      // Gmail refuses the same change each time, so the approval has no more use, and the request ends.
      frame.ends = refusal.retry === NO_RETRY;
      return record(() => this.finish(frame, refusal.note, frame.ends ? `${refusal.agentMessage} ${NO_RETRY}` : refusal.agentMessage, undefined, refusal instanceof Stopped ? refusal.decision : undefined));
    }
    if (!frame.call.authorized) {
      // The change is made, and the audit says so. The caller is gone or lost its authority, so it gets nothing.
      record(() => this.finish(frame, "returned", null, sent.value, decision, "caller_gone"));
      throw new Error("The call is no longer authorized");
    }
    return record(() => this.finish(frame, "returned", null, sent.value, decision));
  }

  /** The exact draft that the owner approves, read again now. `gate` is the last request. */
  private async approvedContent(send: Extract<GmailCall, { kind: "send_draft" }>, accountId: string, gate: (reads: WriteReads) => Promise<void>, reads: WriteReads): Promise<RawDraft> {
    const stale = new Refusal("not_available", "stale_gmail_request", `${DRAFT_CHANGED} ${ONLY_SAVED}`);
    const draft = await reads.draft(send.draftId);
    const content = draft?.hash === send.hash ? await reads.rawDraft(send.draftId) : null;
    if (!content || content.messageId !== draft!.id || content.threadId !== draft!.threadId || this.rawHash(content) !== send.raw) throw stale;
    await gate(reads);
    // A local read, so no request comes between this check and the send.
    if (this.deps.savedDraftHash(accountId, send.draftId) !== send.raw) throw stale;
    return content;
  }

  /**
   * Step 2. A draft is read again right before the change, with the token of the change, and again after HTTP 401.
   * When it is not the one that the owner saw, the check throws, and Gmail gets no change. `gate` is the last request of each check.
   */
  private async write(api: GmailWriteApi, { call, account }: GmailOperation, gate: WriteGate, sending: () => void): Promise<Result> {
    const raw = (email: EmailContent) => rawMessage(email, this.deps.now?.());
    const none: Result = { draftId: null, messageId: null, threadId: null, labelIds: null };
    const same = (draftId: string, hash: string) => async (reads: WriteReads) => {
      const draft = await reads.draft(draftId);
      if (draft?.hash !== hash) throw new Refusal("not_available", "stale_gmail_request", DRAFT_CHANGED);
      await gate(reads, draft);
    };
    /** The reads with the token of the last try, which is the one that saved the draft. */
    let last: WriteReads | undefined;
    const keep = (check: (reads: WriteReads) => Promise<void>) => (reads: WriteReads) => { last = reads; return check(reads); };
    /** The save is made, so a failed read never changes its result. An edit that came before the read has another message ID, and it is not the draft of Warden. */
    const savedResult = async (draft: SavedDraft): Promise<Result> => {
      const result: Result = { ...none, draftId: draft.id, messageId: draft.messageId, threadId: draft.threadId };
      try {
        const content = await last!.rawDraft(draft.id);
        return content?.messageId === draft.messageId ? { ...result, stored: this.rawHash(content) } : result;
      } catch { return result; }
    };
    switch (call.kind) {
      case "create_draft": {
        return savedResult(await api.createDraft(raw(call.email), call.email.threadId, keep(gate), sending));
      }
      case "update_draft": {
        return savedResult(await api.updateDraft(call.draftId, raw(call.email), call.email.threadId, keep(same(call.draftId, call.before)), sending));
      }
      case "delete_draft":
        await api.deleteDraft(call.draftId, same(call.draftId, call.hash), sending);
        return { ...none, draftId: call.draftId };
      case "send_draft": {
        // The request carries the approved bytes, so an edit after the check cannot go out.
        const message = await api.sendDraft(call.draftId, (reads) => this.approvedContent(call, account.id, gate, reads), sending);
        return { ...none, messageId: message.id, threadId: message.threadId, labelIds: message.labelIds };
      }
      case "send_message": {
        const message = await api.sendMessage(raw(call.email), call.email.threadId, gate, sending);
        return { ...none, messageId: message.id, threadId: message.threadId, labelIds: message.labelIds };
      }
      case "modify_labels": {
        // The last guard before the request: this tool never moves a message to Trash or Spam.
        if ([...call.add, ...call.remove].some((id) => FORBIDDEN_LABELS.has(id.toUpperCase()))) throw new Refusal("not_available", "forbidden_label", null);
        const message = await api.modifyLabels(call.messageId, call.add, call.remove, gate, sending);
        return { ...none, messageId: message.id, threadId: message.threadId, labelIds: message.labelIds };
      }
      case "trash_message": {
        const message = await api.trash(call.messageId, gate, sending);
        return { ...none, messageId: message.id, threadId: message.threadId, labelIds: message.labelIds };
      }
    }
  }

  /* ---------- Answer and audit ---------- */

  private resourceOf(op: StoredOperation): string {
    return "messageId" in op.call && op.call.messageId !== undefined ? messageUri(op.account.id, op.call.messageId) : accountScope(op.account.id);
  }

  /** sha256 of the bytes of the raw message. */
  private rawHash(content: RawDraft): string { return createHash("sha256").update(Buffer.from(content.raw, "base64url")).digest("hex"); }

  /** One transaction: the result of the write, or the end without one, with its audit entry. */
  private finish(frame: Frame, outcome: string, message: string | null = null, result?: Result, decision?: ResourceDecision, note?: string): GmailResponse {
    const op = frame.op;
    const step = frame.call.write?.outcome ? frame.call.write : undefined;
    return frame.call.commit(() => op && !decision && !isCleared(op) ? this.decide(op, frame.ctx.agent) : undefined, (ledger, fresh): GmailResponse => {
      // A changed draft never becomes the approved one again, and a deny rule defeats the approval. So the approval ends here.
      if (frame.ends || (step?.outcome === "failed_before_send" || frame.rechecks) && (outcome === "stale_gmail_request" || outcome === "denied")) ledger.deny([GMAIL_REQUEST_ITEM]);
      // A deny in the audit also ends the request, also when this call only asked for its state. The owner cannot approve it after that.
      else if (fresh?.kind === "deny" && ledger.deny([GMAIL_REQUEST_ITEM]).length) { outcome = "denied"; message = this.deniedMessage(op!.tool, fresh); }
      const request = ledger.request();
      if (op) {
        // A finished request has no people any more, so no rule can judge it. The entry says only what became of it.
        const current: ResourceDecision = decision ?? fresh ?? { resource: this.resourceOf(op), kind: "ask", ruleSource: "default", reason: "the request is finished" };
        frame.entry.items.push({ resource: this.resourceOf(op), rule: current.reason, rule_source: current.ruleSource, decision: current.kind, account: op.account.id,
          outcome: result ? "written" : outcome === "already_delivered" || outcome === "denied" ? outcome : "not_returned", delivered_count: result ? 1 : 0,
          ...(result && !isCleared(op) ? { content_sha256: contentHash(op.call) } : {}) });
      }
      if (request && op) {
        const state = request.items[0]!.state;
        const claimed = !!step?.claimed.length;
        const item: AuditItem = { resource: GMAIL_REQUEST_ITEM, rule: "query approval", decision: frame.defeated ? "deny" : "ask",
          outcome: claimed && result ? "written" : claimed && step!.outcome === "outcome_unknown" ? "outcome_unknown" : state === "delivered" ? "already_delivered" : state, delivered_count: result ? 1 : 0 };
        if (frame.answer) { if (frame.answerChanged) item.approval = frame.answer; else item.ignored_answer = frame.answer; }
        frame.entry.items.push(item);
      }
      const pending = request && op ? this.pendingInfo(request, frame.retry) : null;
      const status: Status = result || request?.items[0]?.state === "pending" ? "ok" : "not_available";
      if (!result && outcome !== "pending") frame.entry.note = outcome;
      if (op && result) frame.entry.args = { ...op.publicArgs, written: true, ...(result.draftId ? { draft_id: result.draftId } : {}), ...(result.messageId ? { message_id: result.messageId } : {}),
        // gmail_send_draft sends only a draft with this exact raw message (savedDraftHash).
        ...(result.stored ? { stored_sha256: result.stored } : {}),
        // With the agent of the entry, it says which agent owns the draft (ownDraftHash).
        ...(DRAFT_SAVES.has(op.tool) ? { agent_added_at: frame.ctx.agent.created_at, ...(frame.ctx.agent.uid === undefined ? {} : { agent_uid: frame.ctx.agent.uid }) } : {}),
        // The thread finds the original messages again after an edit of a draft in Gmail (messageOrigins).
        ...((result.draftId || op.tool === "gmail_send_message") && result.threadId ? { thread_id: result.threadId } : {}) };
      if (note) frame.entry.note = note;
      frame.entry.status = status;
      return { status, source: "gmail", account: op?.account.id ?? null, draft_id: result?.draftId ?? null, message_id: result?.messageId ?? null,
        thread_id: result?.threadId ?? null, label_ids: result?.labelIds ?? null, written: !!result, pending,
        message: message ?? (outcome === "already_delivered" ? "This request was already used. Submit a new request." : null) };
    });
  }
  private pendingInfo(request: PendingRequest, retry = "Call check_request to retry this approved request."): PendingInfo | null {
    const state = request.items[0]?.state;
    if (state !== "pending" && !(state && approved(state))) return null;
    const ready = approved(state);
    return { request_id: request.id, expires_at: request.expires_at, items: [this.item().description],
      message: [ready ? "This Gmail request has approval, but Warden did not finish it." : "Warden needs the owner's approval for this Gmail request.", `Request: ${request.id}`,
        ready ? retry : this.deps.lifecycle.ownerText("ownerRun", request)].join("\n"), ...this.deps.lifecycle.pendingFields(request) };
  }
  private failed(frame: Frame, caught: unknown): GmailResponse {
    const error = caught instanceof EmailInputError ? this.bad(caught.message) : caught;
    if (error instanceof Refusal && frame.call.authorized) {
      try {
        const response = this.finish(frame, error.note, error.agentMessage, undefined, error instanceof Stopped ? error.decision : undefined);
        return { ...response, status: error.status === "clarify" ? "clarify" : response.status };
      } catch { /* fall through to the failure entry */ }
    }
    if (frame.call.audited) return EMPTY();
    frame.entry.status = "not_available"; frame.entry.note = "operation_failed"; frame.entry.items = [];
    return frame.call.fail(EMPTY());
  }
}
