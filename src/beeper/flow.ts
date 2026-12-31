/**
 * Beeper for agents, in self-hosted Warden only. Reads follow the normal approval and rule model. A draft asks, unless an
 * exact rule allows it. A send always needs the owner's own answer. A write uses the shared three-step protocol.
 * One approval of a write is one attempt: after a failure the agent makes a new request, so no text stays for a retry.
 */
import type { AuditItem } from "../audit.js";
import { CHAT_REQUEST, type Connector } from "../application/connector.js";
import { approvalPath, approved, changePath, intWithin, textWithin, type CallContext } from "../application/context.js";
import type { Call, CallOpening, Lifecycle } from "../application/lifecycle.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../application/owner.js";
import { chatApprovalText } from "../approvals/wording.js";
import { WRITE_DONE_MESSAGE, WRITE_UNKNOWN_NOTE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage, type WriteExecution } from "../executions.js";
import type { PendingRequest } from "../pending.js";
import { tightenOnly } from "../policy.js";
import { oneLine, quotedName } from "../text.js";
import type { ApprovalItem, ItemAnswer, PendingInfo, ResourceDecision, Status } from "../types.js";
import { BeeperError, supportsDrafts, type BeeperApi, type BeeperChat, type BeeperMessage } from "./api.js";
import { accountNames, readableAccountNames, UNKNOWN_PERSON } from "./account-names.js";
import { bindingOf, type BeeperConnection } from "./credentials.js";
import { openCursor, sealCursor, type PagePlace } from "./cursor.js";
import { argsOf, chatRequestOf, finishedOf, genericWords, isStoredBeeper, isWrite, LIST_GIVES, needOf, opOf, outgoingOf, promptOf, summaryOf, type BeeperCall, type BeeperFacts, type BeeperOperation, type BeeperTool, type ChatDetails, type ShownChat } from "./operation.js";
import type { BeeperInput, BeeperPolicy } from "./policy.js";
import { checkText, sha256, sourceOf } from "./text.js";
import { ALL_BEEPER, beeperAccountUri, beeperChatUri, BEEPER_REQUEST_ITEM, isBeeperId, parseBeeperAccount, parseBeeperChat } from "./uri.js";

export interface BeeperChatOut {
  chat: string; account: string; network: string; title: string; type: "single" | "group"; participants: string[]; participant_count: number; last_activity: string | null;
}
export interface BeeperMessageOut {
  chat: string; account: string; chat_title: string; sender: string; from_owner: boolean; time: string; text: string | null; text_truncated: boolean; type: string | null; attachments: number;
}
export interface BeeperData {
  chats: BeeperChatOut[]; messages: BeeperMessageOut[]; next_cursor: string | null;
  /** The draft that this call wrote. `can_send`: beeper_send_draft can send it. */
  draft: { draft_id: string; chat: string; can_send: boolean } | null;
  /** Beeper accepted the message. It is not a proof of delivery. */
  sent: boolean;
}
export interface BeeperResponse { status: Status; source: "beeper"; untrusted: true; beeper: BeeperData; pending: PendingInfo | null; message: string | null }
declare module "../application/connector.js" {
  /** The field that this connector adds to a check_request answer. */
  interface CheckFields { beeper: BeeperData }
}

interface Common { purpose: string; task_id?: string | null }
export interface ListChatsInput extends Common { account?: string; query?: string; limit?: number; cursor?: string }
export interface SearchInput extends Common { query: string; account?: string; chat?: string; after?: string; before?: string; limit?: number; cursor?: string }
export interface ReadInput extends Common { chat: string; cursor?: string }
export interface WriteInput extends Common { chat: string; text: string }
export interface SendDraftInput extends Common { draft_id: string }

/** A draft that Warden wrote, as the audit log records it. It holds hashes, never the text. */
/** `connection`: the binding of the request that wrote it (bindingOf). */
export interface DraftRecord { account: string; chat: string; textSha: string; draftSha: string; connection: string }
/** What the write protocol knows about earlier Beeper writes. */
export interface BeeperRecords {
  draft(id: string, agent: string): DraftRecord | null;
  /** Warden found the draft changed or removed, or it started a later draft in the chat. The ID never becomes valid again. */
  draftEnded(id: string): boolean;
  /** The draft of Warden that can still be in this chat, for any agent. */
  liveDraft(chatUri: string): { id: string; draftSha: string } | null;
  /** Records at once that the draft changed or went away. */
  endDraft(id: string, note: DraftChange): void;
  /** A send of this draft started, and it is not known that Beeper refused it. */
  draftUsed(id: string, chatUri: string): boolean;
  /** A send to this chat has no known result. */
  sendOpen(chatUri: string): boolean;
}
export interface BeeperDeps {
  connection: () => BeeperConnection | null;
  apiFor: (c: BeeperConnection) => BeeperApi;
  policy: BeeperPolicy;
  records: BeeperRecords;
  lifecycle: Lifecycle;
  /** Called when a request starts to wait. */
  onAsk?: () => void;
}

export type DraftChange = "draft_removed" | "draft_changed";
/** The audit notes that end a draft ID (BeeperRecords.draftEnded). */
export const DRAFT_ENDED: ReadonlySet<string> = new Set<DraftChange>(["draft_removed", "draft_changed"]);
/** A send request lives one hour. An approved send lives 15 minutes. */
const SEND_TTL_HOURS = 1;
const SEND_APPROVED_MINUTES = 15;
const MAX_MESSAGE_CHARS = 4000;
/** Beeper gives at most 20 found messages at a time. */
const PAGE = { chats: 50, search: 20 } as const;
const MAX_PAGES = 50;
const BAD_CURSOR = "Use the next_cursor of the earlier answer, with the same query, account, chat and times.";
const PROVIDER = "Beeper";
const NO_NAME = "no name";
const EMPTY_DATA = (): BeeperData => ({ chats: [], messages: [], next_cursor: null, draft: null, sent: false });
const EMPTY = (): BeeperResponse => ({ status: "not_available", source: "beeper", untrusted: true, beeper: EMPTY_DATA(), pending: null, message: null });
const requestItem = (): ApprovalItem => ({ uri: BEEPER_REQUEST_ITEM, description: "Beeper request", reason: "Approval required." });

/** The same answer for a chat that does not exist, an account that is not selected and a deny rule, so an agent learns nothing. */
export const CHAT_UNAVAILABLE = "This Beeper chat is not available for this request. Use a chat from beeper_list_chats.";
const MERGED = "This chat joins chats of several accounts. Warden does not write in it.";
const HAS_DRAFT = "This chat already has a draft in Beeper. Warden does not overwrite it. Tell the owner to send it or clear it in Beeper.";
const SEND_OPEN = "Warden does not know the result of an earlier send to this chat, so it sends nothing more there. Tell the owner to look at the chat in Beeper, and then to run warden beeper status.";
const CHANGED = "The Beeper connection, the account or the chat changed after the request. Submit a new request.";
const ACCOUNT_CHANGED = "A Beeper account is not the one that the owner chose: it has another user now, or it is gone. Tell the owner to choose the accounts again: warden beeper accounts.";
const PEOPLE_UNKNOWN = "Beeper did not give all participants of this chat, so the owner cannot check who gets the message. Warden sent nothing.";
const DRAFT_VOID = "This draft_id is not valid any more: the draft changed, was removed, or Warden started a later one in this chat, or the Beeper connection or account changed. Warden sent nothing. Write a new draft or use beeper_send_message.";
const CHAT_WRITE = "A Beeper draft or message needs the owner's own answer. approve_request cannot approve it. " +
  "The request stays open: ask the owner to answer it in Warden, then call check_request.";
const LEFT_DRAFT = " The draft can still be in Beeper. Tell the owner to clear it there, so that nobody sends it again.";
const SENT = "Beeper accepted the message. Warden does not know if it was delivered.";

class Refusal extends Error {
  /** `over`: a retry of the same request cannot work, so the request ends. */
  constructor(readonly note: string, readonly agentMessage: string | null, readonly over = false) { super(note); }
}
const unavailable = (note = "unknown_chat") => new Refusal(note, CHAT_UNAVAILABLE, true);

interface Found { account: string; chat: string }
interface Result { chats: Array<Found & { out: BeeperChatOut }>; messages: Array<Found & { out: BeeperMessageOut }>; next: string | null;
  /** The chat of the next result, when `next` names a result. */
  nextAt: Found | null; draft: { sha: string | null; canSend: boolean } | null; sent: boolean }
interface Frame { call: Call; ctx: CallContext; op?: BeeperOperation; answer?: ItemAnswer; answerChanged?: boolean; /** A deny rule defeated the "allow" of this call. */ defeated?: boolean }
type ReadCall = Exclude<BeeperCall, { kind: "draft" | "send" }>;
type Judge = (input: BeeperInput) => ResourceDecision;
interface Ending { message?: string | null; result?: Result; viaApproval?: boolean; decision?: ResourceDecision; note?: string; over?: boolean;
  /** The rules at the start of a read. */
  before?: Judge }

/** Proof that Beeper did not write the draft or take the message. A time-out and a server error are not proof. */
const refusedBy = (statuses: readonly number[]) => (error: unknown): boolean =>
  error instanceof Refusal || error instanceof BeeperError && (error.unsent || error.status !== undefined && statuses.includes(error.status));
const DRAFT_REFUSED = refusedBy([400, 401, 403, 404, 405, 409, 413, 422, 429]);
const SEND_REFUSED = refusedBy([401, 403, 404, 405, 429]);

/**
 * The participants, and which of them is the owner. The participant ID of the owner can have another form than the user ID of the account
 * ("@ba_1:local-whatsapp.localhost" and "ba_1"), so Warden compares it with the one of the request, not with the account.
 */
const peopleSha = ({ participants: { total, people } }: BeeperChat): string =>
  sha256(JSON.stringify([total, people.map((p) => p.id).sort(), people.filter((p) => p.self).map((p) => p.id).sort()]));
/**
 * What a write does: the tool, the connection, the chat with its people, the exact text and the draft. The facts are only words for the owner,
 * and some of them change all the time, such as the last activity. Warden checks the people again before the write.
 */
const changeOf = (payload: unknown): unknown => ({ ...payload as BeeperOperation, facts: null, purposeFit: null });
/** What happened to a draft of Warden with this hash. null: it is unchanged. */
const draftChange = (chat: BeeperChat, sha: string): DraftChange | null =>
  !chat.draft ? "draft_removed" : chat.draft.attachments || sha256(chat.draft.text) !== sha ? "draft_changed" : null;
/** The message is one that the owner sees in this chat. */
const shows = (m: BeeperMessage, chat: BeeperChat): boolean => m.account === chat.account && !m.hidden && !m.deleted;
/** A rule names at most this many people of a chat. */
const SHOWN_PEOPLE = 10;
/** Two names that look the same to the owner. */
const looksOf = (title: string): string => oneLine(title, 200).normalize("NFKC").toLowerCase();
/** The details of a chat as the owner sees them. Warden does not cut a person: the phone number at the end can be the only difference. */
const detailsOf = (chat: BeeperChat): ChatDetails => {
  const at = Date.parse(chat.lastActivity ?? "");
  return { type: chat.type, lastActivity: Number.isNaN(at) ? null : new Date(at).toISOString(), total: chat.participants.total,
    participants: chat.participants.people.filter((p) => !p.self).map((p) => p.named ? oneLine(p.handles.length ? `${p.name} (${p.handles.join(", ")})` : p.name, Number.MAX_SAFE_INTEGER) : UNKNOWN_PERSON) };
};
const minuteOf = (time: string | null) => time === null ? null : Math.floor(Date.parse(time) / 60_000);
/** true: the owner can see a difference. A person compares the last activity to the minute. A list that is not complete proves nothing. */
function lookDifferent(a: BeeperChat, b: BeeperChat): boolean {
  const [x, y] = [detailsOf(a), detailsOf(b)];
  const names = (d: ChatDetails) => JSON.stringify(d.participants.map(looksOf).sort());
  return x.type !== y.type || x.total !== y.total || x.lastActivity !== null && y.lastActivity !== null && minuteOf(x.lastActivity) !== minuteOf(y.lastActivity) ||
    a.participants.complete && b.participants.complete && names(x) !== names(y);
}

export class BeeperFlow {
  readonly connector: Connector<BeeperOperation>;
  constructor(private readonly deps: BeeperDeps) {
    this.connector = deps.lifecycle.register<Connector<BeeperOperation>>({
      id: "beeper", source: "beeper", needsPurpose: true,
      tools: [
        { name: "beeper_list_chats", handler: (ctx, input: ListChatsInput) => this.listChats(ctx, input) },
        { name: "beeper_search_messages", handler: (ctx, input: SearchInput) => this.search(ctx, input) },
        { name: "beeper_read_messages", handler: (ctx, input: ReadInput) => this.read(ctx, input) },
        { name: "beeper_create_draft", handler: (ctx, input: WriteInput) => this.createDraft(ctx, input) },
        { name: "beeper_send_draft", handler: (ctx, input: SendDraftInput) => this.sendDraft(ctx, input) },
        { name: "beeper_send_message", handler: (ctx, input: WriteInput) => this.sendMessage(ctx, input) },
      ],
      available: () => this.available(),
      payload: { version: 1, adopt: () => null, clean: finishedOf,
        check: (op, items) => { assertWholeRequestItem(items, BEEPER_REQUEST_ITEM); if (op.finished || !isStoredBeeper(op)) throw new Error("The Beeper operation is not consistent."); },
        read: (version, payload, request) => version === 1 && isStoredBeeper(payload, request) ? payload : null },
      resume: async (ctx, requestId, answer) => ({ ...(await this.resume(ctx, requestId, answer)), items: [] }),
      owner: {
        summary: (request, op) => {
          const outgoing = outgoingOf(op);
          return { ...ownerBase(request), question: summaryOf(op), operation: { op: op.op, args: argsOf(op) }, [CHAT_REQUEST]: chatRequestOf(op),
            items: [{ resource: BEEPER_REQUEST_ITEM, description: "Beeper request", reason: "Allow this one Beeper request.", state: request.items[0]?.state ?? "expired", count: null }],
            ...(outgoing ? { outgoing } : {}) };
        },
        review: (request, op, answer, resource) => wholeRequestReview({ request, answer, resource, item: BEEPER_REQUEST_ITEM, what: "Beeper request", question: genericWords(op.tool), source: "beeper", args: argsOf(op),
          // A deny rule of this moment defeats the owner's "allow". The flow checks everything again before the write.
          answers: (selected) => Object.fromEntries(selected.map((i) => [i.resource, answer === "allow_once" && this.deniedNow(op, request.agent) ? "deny" as const : answer])) }),
      },
    });
  }

  /** Beeper is connected and the owner chose an account. Local facts only. */
  available(): boolean { try { return !!this.deps.connection()?.accounts.length; } catch { return false; } }

  private run(ctx: CallContext, opening: CallOpening, work: (frame: Frame) => Promise<BeeperResponse>): Promise<BeeperResponse> {
    let frame: Frame | undefined;
    const of = (call: Call): Frame => frame ??= { call, ctx: call.ctx };
    return this.deps.lifecycle.run(ctx, this.connector, opening, { work: (call) => work(of(call)), failure: (call, error) => this.failed(of(call), error), unavailable: EMPTY });
  }
  private tool(ctx: CallContext, tool: BeeperTool, input: Common, work: (frame: Frame, c: BeeperConnection) => Promise<BeeperResponse>): Promise<BeeperResponse> {
    return this.run(ctx, { tool, purpose: input.purpose, taskId: input.task_id ?? null }, (frame) => {
      if (!textWithin(input.purpose, 2000) || !(input.task_id === undefined || input.task_id === null || typeof input.task_id === "string" && input.task_id.length <= 200)) throw this.bad();
      return work(frame, this.connected());
    });
  }

  /* ---------- Tools ---------- */

  listChats(ctx: CallContext, input: ListChatsInput): Promise<BeeperResponse> {
    return this.tool(ctx, "beeper_list_chats", input, async (frame, c) => {
      const limit = input.limit ?? 25;
      if (!intWithin(limit, 100) || input.query !== undefined && !textWithin(input.query, 200)) throw this.bad();
      const accounts = this.scope(c, input.account, ctx.agent.id);
      return this.start(frame, c, "beeper_list_chats", { kind: "chats", accounts, query: input.query?.trim() ?? null, limit, cursor: this.cursor(input.cursor) }, this.wideFacts(c, accounts));
    });
  }

  search(ctx: CallContext, input: SearchInput): Promise<BeeperResponse> {
    return this.tool(ctx, "beeper_search_messages", input, async (frame, c) => {
      const limit = input.limit ?? 20;
      if (!intWithin(limit, 50) || !textWithin(input.query, 200)) throw this.bad();
      const [after, before] = [this.time(input.after), this.time(input.before)];
      let accounts = this.scope(c, input.account, ctx.agent.id);
      let chat: BeeperChat | null = null;
      if (input.chat !== undefined) {
        const target = this.target(input.chat);
        if (!accounts.includes(target.account)) throw unavailable("account_not_selected");
        accounts = [target.account];
        chat = await this.open(ctx.agent.id, c, target, "search");
      }
      return this.start(frame, c, "beeper_search_messages", { kind: "search", accounts, chat: chat?.id ?? null, query: input.query.trim(), after, before, limit, cursor: this.cursor(input.cursor) },
        { ...this.wideFacts(c, accounts), title: chat ? oneLine(chat.title, 200) : null }, chat);
    });
  }

  read(ctx: CallContext, input: ReadInput): Promise<BeeperResponse> {
    return this.tool(ctx, "beeper_read_messages", input, async (frame, c) => {
      const target = this.target(input.chat);
      const cursor = this.cursor(input.cursor);
      const chat = await this.open(ctx.agent.id, c, target, "read");
      return this.start(frame, c, "beeper_read_messages", { kind: "messages", ...target, cursor }, { ...this.wideFacts(c, [target.account]), title: oneLine(chat.title, 200) }, chat);
    });
  }

  createDraft(ctx: CallContext, input: WriteInput): Promise<BeeperResponse> {
    return this.tool(ctx, "beeper_create_draft", input, async (frame, c) => {
      const target = this.target(input.chat);
      const text = this.text(input.text);
      if (!supportsDrafts(c.version)) throw new Refusal("drafts_not_supported", "This version of Beeper has no drafts for other apps. Tell the owner to update Beeper to 4.2.808 or later.");
      const chat = await this.open(ctx.agent.id, c, target, "create");
      const call: BeeperCall = { kind: "draft", ...target, text, text_sha256: sha256(text), chars: text.length };
      this.fits(chat, call);
      return this.start(frame, c, "beeper_create_draft", call, this.chatFacts(c, chat), chat, peopleSha(chat));
    });
  }

  sendMessage(ctx: CallContext, input: WriteInput): Promise<BeeperResponse> {
    return this.tool(ctx, "beeper_send_message", input, async (frame, c) => {
      const target = this.target(input.chat);
      const text = this.text(input.text);
      return this.startSend(frame, c, "beeper_send_message", { kind: "send", ...target, text, text_sha256: sha256(text), chars: text.length, draft: null });
    });
  }

  sendDraft(ctx: CallContext, input: SendDraftInput): Promise<BeeperResponse> {
    return this.tool(ctx, "beeper_send_draft", input, async (frame, c) => {
      const record = textWithin(input.draft_id, 100) ? this.deps.records.draft(input.draft_id, ctx.agent.id) : null;
      if (!record) throw new Refusal("unknown_draft", "Warden has no draft with this ID. Use the draft_id from beeper_create_draft.");
      const target = { account: record.account, chat: record.chat };
      // The entry names the draft from here on, so a change that Warden finds now ends the ID.
      frame.call.entry.args = { account: record.account, chat: beeperChatUri(record.account, record.chat), draft_id: input.draft_id };
      this.draftOpen(input.draft_id);
      if (record.connection !== bindingOf(c, [record.account])) throw new Refusal("draft_not_valid", DRAFT_VOID, true);
      const chat = await this.open(ctx.agent.id, c, target, "send");
      this.sameDraft(chat, record.draftSha);
      const text = sourceOf(chat.draft!.text, record.textSha);
      if (text === null) throw new Refusal("draft_not_exact", "Beeper changed the format of this draft, so Warden cannot read back the exact text. Use beeper_send_message with the text.");
      return this.startSend(frame, c, "beeper_send_draft", { kind: "send", ...target, text, text_sha256: record.textSha, chars: text.length, draft: { id: input.draft_id, sha256: record.draftSha } }, chat);
    });
  }

  private async startSend(frame: Frame, c: BeeperConnection, tool: BeeperTool, call: Extract<BeeperCall, { kind: "send" }>, known?: BeeperChat): Promise<BeeperResponse> {
    const chat = known ?? await this.open(frame.ctx.agent.id, c, call, "send");
    this.fits(chat, call);
    this.sendable(call);
    return this.start(frame, c, tool, call, this.chatFacts(c, chat), chat, peopleSha(chat));
  }

  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<BeeperResponse> {
    return this.run(ctx, { tool: answer === undefined ? "check_request" : "approve_request", purpose: null, taskId: null }, async (frame) => {
      if (!textWithin(requestId, 100) || answer !== undefined && (!ctx.agent.chat_approval || !["allow_once", "deny"].includes(answer))) throw this.bad();
      const request = frame.call.stored(requestId);
      const stored = frame.call.payloadOf<BeeperOperation>(request);
      if (!request || !stored || request.agent !== ctx.agent.id || answer !== undefined && request.approval_mode === "owner") throw new Refusal("unknown_request", null);
      frame.op = stored; frame.call.adopt(request);
      Object.assign(frame.call.entry, { purpose: request.purpose, task_id: request.task_id, args: argsOf(stored) });
      // approve_request carries the agent's word, not the owner's. It can never approve a draft or a send.
      if (isWrite(stored) && answer === "allow_once") throw new Refusal("chat_approval_not_for_writes", CHAT_WRITE);
      if (answer !== undefined) {
        frame.call.entry.approval_path = "chat"; frame.call.entry.weak = true;
        this.answer(frame, answer);
      } else await this.prompt(frame, request);
      return this.complete(frame);
    });
  }

  /* ---------- Input and targets ---------- */

  private bad(message: string | null = null): Refusal { return new Refusal("invalid_input", message); }
  private text(value: unknown): string { const found = checkText(value); if ("refused" in found) throw this.bad(found.refused); return found.text; }
  private cursor(value: string | undefined): string | null {
    if (value === undefined) return null;
    if (!textWithin(value, 2000) || !/^[\x21-\x7e]+$/.test(value)) throw this.bad(BAD_CURSOR);
    return value;
  }
  /** What a cursor belongs to: the agent, the connection, the accounts with their people, and the query. The page size can change. */
  private cursorScope(c: BeeperConnection, agent: string, call: ReadCall): string {
    const { accounts, chat } = this.scopeOf(call);
    return JSON.stringify([call.kind, agent, bindingOf(c, accounts), chat, ...(call.kind === "messages" ? [] : [call.query]), ...(call.kind === "search" ? [call.after, call.before] : [])]);
  }
  private place(c: BeeperConnection, agent: string, call: ReadCall): PagePlace {
    const place = openCursor(c.token, this.cursorScope(c, agent, call), call.cursor);
    if (!place) throw new Refusal("invalid_input", BAD_CURSOR, true);
    return place;
  }
  private time(value: string | undefined): string | null {
    if (value === undefined) return null;
    if (typeof value !== "string" || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(value) || Number.isNaN(Date.parse(value))) throw this.bad("Use ISO 8601 with a time zone, such as 2026-10-16T09:00:00Z.");
    return new Date(value).toISOString();
  }
  private target(value: unknown): Found {
    const target = typeof value === "string" ? parseBeeperChat(value) : null;
    if (!target) throw this.bad("Give a chat from beeper_list_chats, such as beeper:chat:<account>:<chat>.");
    return { account: target.account, chat: target.chat };
  }
  private connected(): BeeperConnection {
    let c: BeeperConnection | null;
    try { c = this.deps.connection(); } catch { throw new Refusal("unreadable_connection", "Warden cannot read its Beeper connection. Tell the owner to connect Beeper again."); }
    if (!c) throw new Refusal("not_connected", "Beeper is not connected. Tell the owner to run: warden connect beeper.");
    if (!c.accounts.length) throw new Refusal("no_account", "The owner has not chosen a Beeper account for Warden. Tell the owner to run: warden beeper accounts.");
    return c;
  }
  private scope(c: BeeperConnection, account: string | undefined, agent: string): string[] {
    if (account === undefined) {
      const all = c.accounts.map((a) => a.id);
      // An account with a deny rule stays out of the request, so the owner sees only what the agent can get.
      const open = all.filter((id) => this.decide(agent, "search", id, null).kind !== "deny");
      return open.length ? open : all;
    }
    if (!isBeeperId(account) || !c.accounts.some((a) => a.id === account)) throw new Refusal("account_not_selected", "No Beeper account with this ID is available. Use an account from beeper_list_chats.");
    return [account];
  }
  private wideFacts(c: BeeperConnection, accounts: readonly string[]): BeeperFacts {
    const names = accountNames(c.accounts);
    return { accounts: accounts.map((id) => names.get(id) ?? id), title: null, sameTitle: false, participants: [], total: 0, shown: { accounts: [], chat: null } };
  }
  /** The names of the chosen accounts for the web pages. Beeper gives the handles only when two of them have the same name. */
  private async shownAccounts(c: BeeperConnection): Promise<Map<string, string>> {
    const plain = readableAccountNames(c.accounts);
    if (new Set(plain.values()).size === c.accounts.length) return plain;
    try {
      const live = await this.deps.apiFor(c).accounts();
      return readableAccountNames(c.accounts, new Map(live.filter((a) => c.accounts.some((b) => b.id === a.id && b.userId === a.userId)).map((a) => [a.id, a.handles])));
    } catch { return plain; }
  }
  /** The other chats of the account with the same name. null: Warden cannot tell. The account shows anyway, so only its chats count. */
  private async namesakes(c: BeeperConnection, chat: BeeperChat, title: string): Promise<BeeperChat[] | null> {
    if (!title.trim() || title === NO_NAME) return null;
    try {
      const { items, next } = await this.deps.apiFor(c).titled(chat.account, title);
      const same = items.filter((i) => i.account === chat.account && looksOf(i.title) === looksOf(title));
      const others = same.filter((i) => i.id !== chat.id);
      // The search must also find the chat itself, once. If not, it cannot find a chat with the same name.
      return next !== null || others.length !== same.length - 1 ? null : others;
    } catch { return null; }
  }
  private async sameName(c: BeeperConnection, chat: BeeperChat, title: string): Promise<ShownChat["sameName"]> {
    const others = await this.namesakes(c, chat, title);
    return others?.length === 0 ? null : !others || others.some((i) => !lookDifferent(chat, i)) ? "alike" : "distinct";
  }
  /**
   * For the owner's web pages only. No tool reaches it: the names of these rule targets, without an ID. A target that is not chosen,
   * not found or merged is not in the answer. `lastActivity` is set when the name of the chat is not enough. It only reads. Unlike look(), it ends no draft.
   */
  async targetNames(resources: readonly string[]): Promise<Array<{ resource: string; name: string; lastActivity: string | null }>> {
    const c = this.deps.connection();
    if (!c?.accounts.length) return [];
    const api = this.deps.apiFor(c);
    // Without an answer, the saved names of the accounts are still true, but no chat can have a name.
    const live = await api.accounts().catch(() => null);
    const chosen = c.accounts.filter((a) => !live || live.some((b) => b.id === a.id && b.userId === a.userId));
    const names = readableAccountNames(c.accounts, new Map(live?.map((a) => [a.id, a.handles])));
    const found = await Promise.all(resources.map(async (resource) => {
      const target = parseBeeperChat(resource);
      const account = target?.account ?? parseBeeperAccount(resource);
      if (account === null || !chosen.some((a) => a.id === account)) return [];
      const where = names.get(account)!;
      if (!target) return [{ resource, account, name: where, lastActivity: null }];
      if (!live) return [];
      try {
        const chat = await api.chat(target.chat);
        if (chat.id !== target.chat || chat.account !== account || chat.merged || chat.inMerged) return [];
        const { words, lastActivity } = await this.chatWords(c, chat, [...names.values()].filter((name) => name === where).length > 1);
        return [{ resource, account, name: `${words}, in ${where}`, lastActivity }];
      } catch { return []; }
    }));
    // The owner can change the accounts while Beeper answers.
    const now = this.deps.connection();
    return found.flat().filter(({ account }) => now?.accounts.some((a) => a.id === account) && bindingOf(now, [account]) === bindingOf(c, [account])).map(({ resource, name, lastActivity }) => ({ resource, name, lastActivity }));
  }
  /** The name of a chat in quotes. The people and the last activity come with it when the name is not enough. `sameAccounts`: another account looks the same as the one of the chat. */
  private async chatWords(c: BeeperConnection, chat: BeeperChat, sameAccounts: boolean): Promise<{ words: string; lastActivity: string | null }> {
    const title = oneLine(chat.title, 200);
    const others = await this.namesakes(c, chat, title);
    const name = title ? quotedName(title) : "without a name";
    if (others?.length === 0 && !sameAccounts) return { words: name, lastActivity: null };
    const people = (of: BeeperChat) => {
      const { type, participants, total } = detailsOf(of);
      const more = Math.max(0, total - 1 - Math.min(participants.length, SHOWN_PEOPLE));
      const who = [...participants.slice(0, SHOWN_PEOPLE), ...(more ? [`${more} more`] : [])];
      return `a ${type === "group" ? "group" : "direct"} chat${who.length ? ` with ${who.join(", ")}` : ""}`;
    };
    const { lastActivity } = detailsOf(chat);
    const same = others?.some((i) => people(i) === people(chat) && minuteOf(detailsOf(i).lastActivity) === minuteOf(lastActivity));
    return { words: `${name}, ${people(chat)}${same ? " (another chat looks the same)" : ""}`, lastActivity };
  }
  private chatFacts(c: BeeperConnection, chat: BeeperChat): BeeperFacts {
    return { ...this.wideFacts(c, [chat.account]), title: oneLine(chat.title, 200) || NO_NAME, participants: chat.participants.people.filter((p) => !p.self).map((p) => oneLine(p.name, 100)), total: chat.participants.total };
  }

  private decide(agent: string, op: BeeperOperation["op"], account: string, chat: string | null, purposeFit: number | null = 1): ResourceDecision {
    return op === "send" ? this.deps.policy.send(agent, account, chat!) : this.deps.policy.decide({ agent, operation: op, account, chat, purposeFit });
  }

  /** An account ID can get another person in Beeper. The owner chose the person, so each access checks both. */
  private async samePeople(c: BeeperConnection, accounts: readonly string[]): Promise<void> {
    const now = new Map((await this.deps.apiFor(c).accounts()).map((a) => [a.id, a.userId]));
    const wrong = accounts.filter((id) => { const chosen = c.accounts.find((a) => a.id === id); return !chosen || now.get(id) !== chosen.userId; });
    // An account that is only missing can come back, so its request stays.
    if (wrong.length) throw new Refusal("account_changed", ACCOUNT_CHANGED, wrong.some((id) => now.has(id)));
  }

  /** The only way to get the details of one chat from Beeper. A draft of Warden that is changed or gone ends here, whatever happens to the rest of the call. */
  private async look(c: BeeperConnection, target: Found): Promise<BeeperChat> {
    const live = this.deps.records.liveDraft(beeperChatUri(target.account, target.chat));
    let chat: BeeperChat;
    try { chat = await this.deps.apiFor(c).chat(target.chat); }
    catch (error) { throw error instanceof BeeperError && error.kind === "not_found" ? unavailable() : error; }
    // Beeper also takes a short local ID. Rules and approvals name the full one, so only that one counts.
    if (chat.id !== target.chat || chat.account !== target.account) throw unavailable("other_chat");
    const change = live && draftChange(chat, live.draftSha);
    if (live && change) this.deps.records.endDraft(live.id, change);
    return chat;
  }

  /** Opens one chat for a call. The account and the rules decide first, so a chat that is not open makes no call to Beeper. */
  private async open(agent: string, c: BeeperConnection, target: Found, op: BeeperOperation["op"]): Promise<BeeperChat> {
    if (!c.accounts.some((a) => a.id === target.account)) throw unavailable("account_not_selected");
    if (this.decide(agent, op, target.account, target.chat).kind === "deny") throw unavailable("denied");
    await this.samePeople(c, [target.account]);
    const chat = await this.look(c, target);
    if (chat.merged) throw op === "search" || op === "read" ? unavailable("merged_chat") : new Refusal("merged_chat", MERGED, true);
    return chat;
  }

  /** The checks of the chat before a draft or a send. */
  private fits(chat: BeeperChat, call: Extract<BeeperCall, { kind: "draft" | "send" }>): void {
    if (chat.merged || chat.inMerged) throw new Refusal("merged_chat", MERGED, true);
    if (chat.readOnly) throw new Refusal("read_only_chat", "Nobody can write in this chat.", true);
    if (chat.maxText !== null && call.chars > chat.maxText) throw this.bad(`This chat takes at most ${chat.maxText} characters.`);
    if (call.kind === "draft" && chat.draft) throw new Refusal("draft_exists", HAS_DRAFT, true);
    if (call.kind === "send" && !chat.participants.complete) throw new Refusal("participants_incomplete", PEOPLE_UNKNOWN, true);
    if (call.kind === "send" && call.draft) this.sameDraft(chat, call.draft.sha256);
  }
  private draftOpen(id: string): void { if (this.deps.records.draftEnded(id)) throw new Refusal("draft_not_valid", DRAFT_VOID, true); }
  private sameDraft(chat: BeeperChat, sha: string): void {
    const change = draftChange(chat, sha);
    if (change) throw new Refusal(change, `${change === "draft_removed" ? "The draft is not in Beeper any more." : "The draft in Beeper changed after Warden wrote it."} Warden sent nothing.`, true);
  }
  private sendable(call: Extract<BeeperCall, { kind: "send" }>): void {
    const uri = beeperChatUri(call.account, call.chat);
    if (this.deps.records.sendOpen(uri)) throw new Refusal("earlier_send_open", SEND_OPEN);
    if (!call.draft) return;
    this.draftOpen(call.draft.id);
    if (this.deps.records.draftUsed(call.draft.id, uri)) throw new Refusal("draft_used", "Warden sent this draft already. Submit a new message.", true);
  }

  /* ---------- Authorization ---------- */

  private async start(frame: Frame, c: BeeperConnection, tool: BeeperTool, call: BeeperCall, facts: BeeperFacts, opened: BeeperChat | null = null, people: string | null = null): Promise<BeeperResponse> {
    if (call.kind !== "draft" && call.kind !== "send") this.place(c, frame.ctx.agent.id, call);
    const { accounts, chat } = this.scopeOf(call);
    const op: BeeperOperation = { source: "beeper", tool, op: opOf(tool), connection: bindingOf(c, accounts), call, facts, people, denied: chat === null ? this.deps.policy.deniedTargets(frame.ctx.agent.id, "search", accounts) : [], purposeFit: null, finished: false };
    frame.op = op; frame.call.entry.args = argsOf(op);
    if (this.current(frame).kind === "deny") return this.finish(frame, "denied", { message: CHAT_UNAVAILABLE });
    // A send always asks, so its purpose changes nothing and does not leave Warden.
    if (op.op !== "send") op.purposeFit = await frame.call.purpose(needOf(tool));
    if (!this.needsApproval(frame)) return frame.call.exclusive(() => this.execute(frame, false));
    // The owner sees the names of these accounts, so they must still be true. open() checked the account of one chat.
    if (chat === null) await this.samePeople(c, accounts);
    if (opened && facts.title !== null) {
      const sameName = await this.sameName(c, opened, facts.title);
      facts.sameTitle = sameName !== null;
      facts.shown.chat = { ...detailsOf(opened), sameName };
    }
    const names = await this.shownAccounts(c);
    facts.shown.accounts = accounts.map((id) => names.get(id) ?? "Beeper");
    // The connection can end while Beeper or the purpose check answers. A request for it would keep its content for nobody.
    if (!this.bound(op)) return this.finish(frame, "stale_beeper_request", { message: CHANGED });
    const send = op.op === "send";
    const request = frame.call.ask({ question: genericWords(tool), items: [requestItem()], payload: op, reuse: isWrite(op) && changeOf,
      sameRead: isWrite(op) ? undefined : (stored: BeeperOperation) => [stored.connection, stored.denied, this.scopeOf(stored.call)],
      ...(send ? { ttlHours: SEND_TTL_HOURS, approvedMinutes: SEND_APPROVED_MINUTES } : {}) });
    // A waiting request of the same call keeps its own facts, times and purpose fit.
    frame.op = frame.call.payloadOf<BeeperOperation>(request) ?? op;
    if (frame.call.reused) frame.call.entry.args = argsOf(frame.op);
    this.deps.onAsk?.();
    await this.prompt(frame, request);
    return this.complete(frame);
  }

  private scopeOf(call: BeeperCall): { accounts: string[]; chat: string | null } {
    return call.kind === "chats" ? { accounts: call.accounts, chat: null } : call.kind === "search" ? { accounts: call.accounts, chat: call.chat } : { accounts: [call.account], chat: call.chat };
  }
  /** The current rule decision for the whole call. A wide call is denied only when every account is denied. The results are filtered later. */
  private current(frame: Frame): ResourceDecision { return this.currentOf(frame.op!, frame.ctx.agent.id); }
  /**
   * A Deny rule of this moment defeats an "allow". A list or a search goes on without the targets that were closed when it started.
   * A target that a rule closed later ends it: the request could not keep that rule, and the owner can remove the rule before the read.
   */
  private deniedNow(op: BeeperOperation, agent: string): boolean {
    if (this.currentOf(op, agent).kind === "deny") return true;
    const { accounts, chat } = this.scopeOf(op.call);
    return chat === null && this.deps.policy.deniedTargets(agent, "search", accounts).some((target) => !op.denied.includes(target));
  }
  /** The rules at the start of the read, and the targets that were closed when the request started. */
  private fixedRules(op: BeeperOperation): Judge {
    const rules = this.deps.policy.fixed();
    return (input) => {
      const { account, chat } = input;
      const closed = account !== null && op.denied.find((d) => d === ALL_BEEPER || d === beeperAccountUri(account) || chat !== null && d === beeperChatUri(account, chat));
      return closed ? { resource: closed, kind: "deny", ruleSource: "default", reason: "rule: deny (at the start of the request)" } : rules(input);
    };
  }
  private currentOf(op: BeeperOperation, agent: string): ResourceDecision {
    const { accounts, chat } = this.scopeOf(op.call);
    const all = accounts.map((account) => this.decide(agent, op.op, account, chat, op.purposeFit));
    return all.find((d) => d.kind === "ask") ?? all.find((d) => d.kind === "allow") ?? all[0]!;
  }
  private needsApproval(frame: Frame): boolean {
    const op = frame.op!; const { accounts, chat } = this.scopeOf(op.call);
    if (op.op === "send") return true;
    return chat === null ? this.deps.policy.wideNeedsApproval(frame.ctx.agent.id, op.op, accounts, op.purposeFit) : this.current(frame).kind !== "allow";
  }

  /** Chat approval lets the agent pass the answer itself. So it covers reads only. A write that does not wait shows no form (changePath). */
  private path(frame: Frame): ReturnType<typeof approvalPath> {
    const write = isWrite(frame.op!);
    const path = write ? changePath(frame.ctx) : approvalPath(frame.ctx);
    return path === "chat" && write ? "owner" : path;
  }
  private request(frame: Frame): PendingRequest | undefined {
    frame.call.assertAuthorized();
    if (!frame.call.requestId) return undefined;
    const request = frame.call.request();
    const stored = frame.call.payloadOf<BeeperOperation>(request);
    const expected = stored?.finished ? finishedOf(frame.op!) : frame.op;
    if (!request || request.agent !== frame.ctx.agent.id || !stored || JSON.stringify(stored) !== JSON.stringify(expected)) throw new Error("The approval authority changed.");
    return request;
  }
  private async prompt(frame: Frame, request: PendingRequest): Promise<void> {
    const path = this.path(frame);
    frame.call.entry.approval_path = path; frame.call.entry.weak = path === "chat";
    if (request.items[0]?.state !== "pending") return;
    // The owner gets no form for a request that cannot run any more. The request ends, and its content goes.
    if (!this.bound(frame.op!)) throw new Refusal("stale_beeper_request", CHANGED, true);
    if (this.current(frame).kind === "deny") throw unavailable("denied");
    const result = await frame.call.prompt({ question: promptOf(frame.op!), purpose: request.purpose, items: [requestItem()], beeper: { write: isWrite(frame.op!) } });
    if (result.kind === "answered" && result.answers[BEEPER_REQUEST_ITEM] !== undefined) this.answer(frame, result.answers[BEEPER_REQUEST_ITEM] === "allow_once" ? "allow_once" : "deny");
  }
  private answer(frame: Frame, answer: ItemAnswer): void {
    let denied = false;
    const changed = frame.call.answer(() => {
      denied = answer === "allow_once" && this.deniedNow(frame.op!, frame.ctx.agent.id);
      return { [BEEPER_REQUEST_ITEM]: denied ? "deny" : answer };
    }).length > 0;
    frame.answer = answer; frame.answerChanged = changed && !denied; frame.defeated = changed && denied;
  }
  private complete(frame: Frame): Promise<BeeperResponse> {
    return frame.call.exclusive(async () => {
      const state = this.request(frame)?.items[0]?.state ?? "expired";
      if (approved(state)) return this.execute(frame, true);
      // A retry of a write reads the first result. It never calls Beeper again.
      const earlier = isWrite(frame.op!) ? frame.call.started(BEEPER_REQUEST_ITEM) : undefined;
      if (earlier && state !== "pending") return this.receipt(frame, earlier);
      return this.finish(frame, state === "delivered" ? "already_delivered" : state);
    });
  }
  private receipt(frame: Frame, execution: WriteExecution): BeeperResponse {
    const receipt = frame.call.receipt(execution);
    if (receipt.unknown) return this.finish(frame, WRITE_UNKNOWN_NOTE, { message: writeUnknownMessage(PROVIDER) });
    return this.finish(frame, receipt.done ? "already_delivered" : "not_done", { message: receipt.done ? WRITE_DONE_MESSAGE : "Beeper did not take this. Submit a new request." });
  }

  /** The connection, the accounts and the chosen people of the request are the current ones. */
  private bound(op: BeeperOperation): BeeperConnection | null {
    let c: BeeperConnection | null;
    try { c = this.deps.connection(); } catch { return null; }
    const { accounts } = this.scopeOf(op.call);
    return c && op.connection === bindingOf(c, accounts) && accounts.every((id) => c.accounts.some((a) => a.id === id)) ? c : null;
  }

  private async execute(frame: Frame, viaApproval: boolean): Promise<BeeperResponse> {
    const op = frame.op!; const agent = frame.ctx.agent.id;
    // These early checks save a call to Beeper. The transaction of the claim or the delivery decides again.
    if (this.current(frame).kind === "deny") return this.finish(frame, "denied", { over: true });
    if (!viaApproval && this.needsApproval(frame)) return this.finish(frame, "rules_changed");
    const c = this.bound(op);
    if (!c) return this.finish(frame, "stale_beeper_request", { message: CHANGED, over: true });
    const { call } = op;
    if (call.kind !== "draft" && call.kind !== "send") {
      const before = this.fixedRules(op);
      const { accounts } = this.scopeOf(call);
      await this.samePeople(c, accounts);
      const result = await this.fetch(frame, c, call, before, viaApproval);
      // The person can change while Beeper answers.
      await this.samePeople(c, accounts);
      if (!frame.call.authorized) throw new Error("The call is no longer authorized");
      return this.finish(frame, "returned", { result, viaApproval, before });
    }
    if (call.kind === "send") return this.executeWrite(frame, viaApproval, c, call);
    // Two drafts for one chat at the same time could both find it empty, and the second would overwrite the first. A draft without
    // a request has no queue of its own, so each draft waits for the earlier one of its chat.
    const release = await this.deps.lifecycle.queues.reserve(`beeper-draft:${beeperChatUri(call.account, call.chat)}`);
    try { return await this.executeWrite(frame, viaApproval, c, call); } finally { release(); }
  }

  private async executeWrite(frame: Frame, viaApproval: boolean, c: BeeperConnection, call: Extract<BeeperCall, { kind: "draft" | "send" }>): Promise<BeeperResponse> {
    const op = frame.op!; const agent = frame.ctx.agent.id;
    const api = this.deps.apiFor(c);
    // The first look at the chat. When Beeper is off, it fails here, and the approval stays for a retry until it expires.
    await this.verify(agent, c, op, call);
    const begun = this.begin(frame, viaApproval);
    if ("response" in begun) return begun.response;
    const sent = await frame.call.send(async (sending) => {
      // The last look, right before the write: the same chat, the same people, and the same draft.
      await this.verify(agent, c, op, call);
      // The person can change while Beeper gives the chat. This is the last question to Beeper before the write.
      await this.samePeople(c, [call.account]);
      if (!frame.call.authorized) throw new Refusal("caller_gone", null);
      // The owner can change the accounts, the connection or a rule while Beeper answers. Nothing waits between these checks and the write.
      if (!this.bound(op)) throw new Refusal("stale_beeper_request", CHANGED, true);
      if (this.current(frame).kind === "deny") throw unavailable("denied");
      if (!viaApproval && this.needsApproval(frame)) throw new Refusal("rules_changed", null, true);
      if (call.kind === "send" && call.draft) this.draftOpen(call.draft.id);
      sending();
      return call.kind === "draft" ? this.writeDraft(c, call) : this.sendText(api, call);
    }, call.kind === "draft" ? DRAFT_REFUSED : SEND_REFUSED, (error) => error instanceof BeeperError ? error.status : undefined);
    if ("error" in sent) return this.writeFailed(frame, sent.error, begun.decision);
    const unrecorded = () => ({ ...EMPTY(), message: WRITE_UNRECORDED_MESSAGE });
    const response = frame.call.result(() => this.finish(frame, "returned", { result: sent.value, viaApproval, decision: begun.decision,
      message: this.doneMessage(call, sent.value), ...(frame.call.authorized ? {} : { note: "caller_gone" }) }), unrecorded);
    if (!frame.call.authorized) throw new Error("The call is no longer authorized");
    return response;
  }

  private doneMessage(call: Extract<BeeperCall, { kind: "draft" | "send" }>, result: Result): string {
    if (call.kind === "send") return SENT + (call.draft ? LEFT_DRAFT : "");
    return `The draft is in Beeper. It is not sent. ${result.draft?.canSend ? "To send it, call beeper_send_draft with its draft_id. The owner approves every send."
      : "Warden cannot read back its exact text, so beeper_send_draft cannot send it. The owner can send it in Beeper."}`;
  }

  private async verify(agent: string, c: BeeperConnection, op: BeeperOperation, call: Extract<BeeperCall, { kind: "draft" | "send" }>): Promise<void> {
    const chat = await this.open(agent, c, call, op.op);
    this.fits(chat, call);
    if (peopleSha(chat) !== op.people) throw new Refusal("chat_changed", CHANGED, true);
  }

  private async writeDraft(c: BeeperConnection, call: Extract<BeeperCall, { kind: "draft" }>): Promise<Result> {
    await this.deps.apiFor(c).draft(call.chat, call.text!);
    // The draft exists now. Beeper can store it as rich text, so Warden records the hash of what Beeper stored.
    let stored: string | null = null;
    try {
      const { draft } = await this.look(c, call);
      if (draft && !draft.attachments && sourceOf(draft.text, call.text_sha256) !== null) stored = draft.text;
    } catch { /* The draft is there, but Warden cannot send it later. */ }
    return { ...this.none(), draft: { sha: stored === null ? null : sha256(stored), canSend: stored !== null } };
  }
  private async sendText(api: BeeperApi, call: Extract<BeeperCall, { kind: "send" }>): Promise<Result> {
    const receipt = await api.send(call.chat, call.text!);
    if (receipt.chat !== call.chat) throw new BeeperError("invalid");
    return { ...this.none(), sent: true };
  }
  private none(): Result { return { chats: [], messages: [], next: null, nextAt: null, draft: null, sent: false }; }

  /** Step 1 of a write: one transaction reads the approval, the rules and the account again, claims the request and appends the intent. */
  private begin(frame: Frame, viaApproval: boolean): { decision: ResourceDecision } | { response: BeeperResponse } {
    const op = frame.op!; const call = op.call as Extract<BeeperCall, { kind: "draft" | "send" }>;
    return frame.call.intent((ledger) => {
      const request = this.request(frame);
      const earlier = request ? ledger.started(BEEPER_REQUEST_ITEM) : undefined;
      if (earlier) return { response: this.receipt(frame, earlier) };
      const decision = this.current(frame);
      if (decision.kind === "deny") return { response: this.finish(frame, "denied", { over: true }) };
      if (!viaApproval && this.needsApproval(frame)) return { response: this.finish(frame, "rules_changed") };
      if (!this.bound(op)) return { response: this.finish(frame, "stale_beeper_request", { message: CHANGED, over: true }) };
      if (call.kind === "send") {
        try { this.sendable(call); } catch (error) {
          if (!(error instanceof Refusal)) throw error;
          return { response: this.finish(frame, error.note, { message: error.agentMessage, over: error.over }) };
        }
      }
      let claimed = false;
      if (viaApproval) {
        claimed = !!request && ledger.claim([BEEPER_REQUEST_ITEM]).length > 0;
        if (!claimed) {
          const state = ledger.request()?.items[0]?.state ?? "expired";
          return { response: this.finish(frame, state === "delivered" ? "already_delivered" : state) };
        }
      }
      const resource = beeperChatUri(call.account, call.chat);
      const items: AuditItem[] = [{ resource, rule: decision.reason, rule_source: decision.ruleSource, decision: decision.kind, account: call.account, outcome: "intent" }];
      if (claimed) items.push({ resource: BEEPER_REQUEST_ITEM, rule: "query approval", decision: "ask", outcome: "claimed" });
      ledger.begin({ item: request ? BEEPER_REQUEST_ITEM : null, claimed: claimed ? [BEEPER_REQUEST_ITEM] : [], items, resource, tool: op.tool });
      return { decision };
    });
  }

  private writeFailed(frame: Frame, error: unknown, decision: ResourceDecision): BeeperResponse {
    const unrecorded = () => ({ ...EMPTY(), message: WRITE_UNRECORDED_MESSAGE });
    if (frame.call.write!.outcome !== "failed_before_send") {
      const hint = frame.op!.op === "send" ? " Warden sends nothing more to this chat until the owner answers warden beeper status." : "";
      return frame.call.result(() => this.finish(frame, WRITE_UNKNOWN_NOTE, { message: writeUnknownMessage(PROVIDER) + hint, decision }), unrecorded);
    }
    const refusal = this.refusalOf(error) ?? new Refusal("operation_failed", null);
    // One approval is one attempt. The claim cleared the text, so the request ends here.
    return frame.call.result(() => this.finish(frame, refusal.note, { message: `${refusal.agentMessage ?? "Warden stopped before the write."} Nothing was written or sent. Submit a new request.`, over: true,
      // The entry names the Deny rule that stopped the write.
      ...(refusal.note === "denied" ? {} : { decision }) }), unrecorded);
  }

  /* ---------- Reads ---------- */

  /** `before`, `viaApproval`: only a result that they permit counts. */
  private async fetch(frame: Frame, c: BeeperConnection, call: ReadCall, before: Judge, viaApproval: boolean): Promise<Result> {
    const api = this.deps.apiFor(c);
    const found = this.none();
    if (call.kind === "messages") {
      const place = this.place(c, frame.ctx.agent.id, call);
      const chat = await this.look(c, call);
      if (chat.merged) throw unavailable("merged_chat");
      const page = await api.messages(call.chat, place.cursor);
      found.next = page.next === null ? null : sealCursor(c.token, this.cursorScope(c, frame.ctx.agent.id, call), { cursor: page.next, skip: 0 });
      for (const m of page.items) if (m.chat === chat.id && shows(m, chat)) this.addMessage(found, m, chat);
      return found;
    }
    const accounts = new Set(call.accounts);
    const permits = (account: string, chat: string): boolean => {
      if (!accounts.has(account)) return false;
      const { kind } = before({ agent: frame.ctx.agent.id, operation: "search", account, chat, purposeFit: frame.op!.purposeFit });
      return kind !== "deny" && (viaApproval || kind === "allow");
    };
    const known = new Map<string, BeeperChat | null>();
    const chatOf = async (m: BeeperMessage, given: BeeperChat | undefined): Promise<BeeperChat | null> => {
      let chat = given ?? known.get(m.chat);
      if (chat === undefined) { try { chat = await this.look(c, m); } catch { chat = null; } }
      known.set(m.chat, chat);
      return chat;
    };
    type Hit = Found & { add: () => void };
    const load = async (cursor: string | null): Promise<{ next: string | null; hits: Array<() => Promise<Hit | null>> }> => {
      if (call.kind === "chats") {
        const got = await api.chats({ accounts: call.accounts, limit: PAGE.chats, cursor });
        const words = call.query?.toLowerCase();
        return { next: got.next, hits: got.items.map((chat) => async () => !permits(chat.account, chat.id) || chat.merged || words && !chat.title.toLowerCase().includes(words) ? null
          : { account: chat.account, chat: chat.id, add: () => { found.chats.push({ account: chat.account, chat: chat.id, out: this.chatOut(chat) }); } }) };
      }
      const got = await api.search({ accounts: call.accounts, chat: call.chat, query: call.query!, after: call.after, before: call.before, limit: PAGE.search, cursor });
      return { next: got.next, hits: got.items.map((m) => async () => {
        if (!permits(m.account, m.chat) || call.chat !== null && m.chat !== call.chat) return null;
        // Without the facts of the chat, Warden cannot know its account, so the message stays out.
        const chat = await chatOf(m, got.chats.get(m.chat));
        return chat && chat.id === m.chat && !chat.merged && shows(m, chat) ? { account: chat.account, chat: chat.id, add: () => this.addMessage(found, m, chat) } : null;
      }) };
    };
    // Only a permitted result counts toward the limit, and only one more of them gives a cursor. So the answer does not tell that a
    // chat matched that the agent may not see. For the same reason, the end of MAX_PAGES looks like the end of the results.
    let { cursor, skip } = this.place(c, frame.ctx.agent.id, call);
    for (let page = 0; page < MAX_PAGES; page++) {
      if (!frame.call.authorized) throw new Error("The call is no longer authorized");
      const { next, hits } = await load(cursor);
      for (const [index, look] of hits.entries()) {
        const hit = index < skip ? null : await look();
        if (!hit) continue;
        if (found.chats.length + found.messages.length >= call.limit) {
          found.next = sealCursor(c.token, this.cursorScope(c, frame.ctx.agent.id, call), { cursor, skip: index });
          found.nextAt = { account: hit.account, chat: hit.chat };
          return found;
        }
        hit.add();
      }
      if (next === null) break;
      cursor = next; skip = 0;
    }
    return found;
  }
  private addMessage(found: Result, m: BeeperMessage, chat: BeeperChat): void {
    const text = m.text;
    found.messages.push({ account: chat.account, chat: chat.id, out: { chat: beeperChatUri(chat.account, chat.id), account: chat.account, chat_title: chat.title, sender: m.sender, from_owner: m.mine, time: m.at,
      text: text === null ? null : text.slice(0, MAX_MESSAGE_CHARS), text_truncated: text !== null && text.length > MAX_MESSAGE_CHARS, type: m.type, attachments: m.attachments } });
  }
  private chatOut(chat: BeeperChat): BeeperChatOut {
    return { chat: beeperChatUri(chat.account, chat.id), account: chat.account, network: chat.network ?? "", title: chat.title, type: chat.type,
      participants: chat.participants.people.filter((p) => !p.self).slice(0, 10).map((p) => p.name), participant_count: chat.participants.total, last_activity: chat.lastActivity };
  }

  /* ---------- Delivery and audit ---------- */

  /**
   * One transaction: the delivery claim of a read, or the result of a write, with its audit entry. A read is judged again here
   * by the current connection, accounts and rules, for each chat, so a change during the call to Beeper stops the delivery.
   */
  private finish(frame: Frame, outcome: string, { message = null, result, viaApproval = false, decision, note, over = false, before }: Ending = {}): BeeperResponse {
    const op = frame.op; const { entry } = frame.call;
    const step = frame.call.write?.outcome ? frame.call.write : undefined;
    return frame.call.commit(() => op && !decision ? this.current(frame) : decision, (ledger, now): BeeperResponse => {
      if (over) ledger.deny([BEEPER_REQUEST_ITEM]);
      if (result && op && !step) {
        if (now!.kind === "deny") { ledger.deny([BEEPER_REQUEST_ITEM]); result = undefined; outcome = "denied"; }
        else if (!viaApproval && this.needsApproval(frame)) { result = undefined; outcome = "rules_changed"; }
        else if (!this.bound(op)) { ledger.deny([BEEPER_REQUEST_ITEM]); result = undefined; outcome = "stale_beeper_request"; message = CHANGED; }
        else {
          // A denial from the start of the read stays, also when the owner removed its rule during the call.
          const open = ({ account, chat }: Found) => {
            const now = this.decide(frame.ctx.agent.id, op.op, account, chat, op.purposeFit);
            const d = before && op.op !== "send" ? tightenOnly(before({ agent: frame.ctx.agent.id, operation: op.op, account, chat, purposeFit: op.purposeFit }), now).decision : now;
            return d.kind !== "deny" && (viaApproval || d.kind === "allow");
          };
          const [chats, messages] = [result.chats.filter(open), result.messages.filter(open)];
          // After a change of the rules, the cursor could tell that a hidden chat has a result.
          const cut = chats.length < result.chats.length || messages.length < result.messages.length || result.nextAt !== null && !open(result.nextAt);
          result = { ...result, chats, messages, next: cut ? null : result.next };
        }
      }
      let request = ledger.request();
      const claimed = result && viaApproval && request ? (step ? step.claimed.length > 0 : ledger.claim([BEEPER_REQUEST_ITEM]).length > 0) : false;
      const delivered = !!result && (!viaApproval || claimed);
      request = ledger.request();
      const done = delivered ? result!.sent ? "sent" : result!.draft ? "drafted" : "returned" : null;
      const count = delivered ? result!.chats.length + result!.messages.length : 0;
      if (op && now) {
        const { accounts, chat } = this.scopeOf(op.call);
        entry.items.push({ resource: chat !== null ? beeperChatUri(accounts[0]!, chat) : accounts.length === 1 ? beeperAccountUri(accounts[0]!) : ALL_BEEPER,
          rule: now.reason, rule_source: now.ruleSource, decision: now.kind, ...(accounts.length === 1 ? { account: accounts[0]! } : {}),
          outcome: done ?? (["already_delivered", "denied", WRITE_UNKNOWN_NOTE].includes(outcome) ? outcome : "not_returned"), delivered_count: count });
      }
      const state = request?.items[0]?.state;
      if (request) {
        const item: AuditItem = { resource: BEEPER_REQUEST_ITEM, rule: "query approval", decision: "ask",
          outcome: claimed ? done! : step?.claimed.length && step.outcome === "outcome_unknown" ? "outcome_unknown" : state === "delivered" ? "already_delivered" : state!, delivered_count: count };
        if (frame.answer) { if (frame.answerChanged) item.approval = frame.answer; else item.ignored_answer = frame.answer; }
        if (frame.defeated) item.decision = "deny";
        entry.items.push(item);
      }
      const status: Status = delivered || state === "pending" ? "ok" : "not_available";
      if (!delivered && !["pending", "returned"].includes(outcome)) entry.note = outcome;
      if (note) entry.note = note;
      const draftSha = delivered ? result!.draft?.sha : undefined;
      if (op && step && draftSha) entry.args = { ...argsOf(op), draft_sha256: draftSha, connection: op.connection };
      entry.status = status;
      return { ...EMPTY(), status, pending: request && op ? this.pendingInfo(frame, request) : null,
        beeper: delivered ? { chats: result!.chats.map((x) => x.out), messages: result!.messages.map((x) => x.out), next_cursor: result!.next, sent: result!.sent,
          draft: result!.draft && step && op ? { draft_id: step.commandId, chat: String(argsOf(op).chat), can_send: result!.draft.canSend } : null } : EMPTY_DATA(),
        message: message ?? (outcome === "already_delivered" ? "This request was already used. Submit a new request." : null) };
    });
  }

  /** The text for the agent names no chat, no person and no text: the owner did not share them yet. */
  private pendingInfo(frame: Frame, request: PendingRequest): PendingInfo | null {
    const state = request.items[0]?.state;
    if (state !== "pending" && !(state && approved(state))) return null;
    const action = approved(state) ? "Call check_request to retry this approved request."
      : this.path(frame) === "chat" ? chatApprovalText() : this.deps.lifecycle.ownerText("ownerRun", request);
    const send = frame.op!.op === "send" ? state === "pending" ? "The owner must approve every send within 1 hour of its request." : "Call it soon: the approval of a send ends after 15 minutes." : "";
    // In a chat approval the agent names only the items to the owner, so the item of a list says what the agent gets.
    const list = frame.op!.tool === "beeper_list_chats" ? `${genericWords(frame.op!.tool)} ${LIST_GIVES}` : null;
    return { request_id: request.id, expires_at: request.expires_at, items: [list ?? "Beeper request"],
      message: [approved(state) ? "This Beeper request has approval, but Warden did not finish it." : "Warden needs the owner's approval for this Beeper request.", `Request: ${request.id}`, list ?? genericWords(frame.op!.tool),
        ...(send ? [send] : []), `Purpose: ${oneLine(request.purpose, 2000)}`, action].join("\n"), ...this.deps.lifecycle.pendingFields(request) };
  }

  private refusalOf(error: unknown): Refusal | null {
    if (error instanceof Refusal) return error;
    if (!(error instanceof BeeperError)) return null;
    switch (error.kind) {
      case "offline": return new Refusal("source_unavailable", "Beeper does not answer on the Warden Mac. Tell the owner to open Beeper, then try again.");
      case "unauthorized": case "forbidden": return new Refusal("token_refused", "Beeper refused the Warden token. Tell the owner to run warden connect beeper with a new token.");
      default: return new Refusal(`beeper_${error.kind}`, error.message);
    }
  }
  /** A refusal gets its own entry. Every other error gets one failure entry and the empty answer. */
  private failed(frame: Frame, error: unknown): BeeperResponse {
    const refusal = this.refusalOf(error);
    if (refusal && frame.call.authorized && !frame.call.audited) {
      try { return this.finish(frame, refusal.note, { message: refusal.agentMessage, over: refusal.over }); } catch { /* fall through to the failure entry */ }
    }
    if (frame.call.audited) return EMPTY();
    Object.assign(frame.call.entry, { status: "not_available", note: "operation_failed", items: [] });
    return frame.call.fail(EMPTY());
  }
}
