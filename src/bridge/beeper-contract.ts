/**
 * The Beeper operations of the bridge: the capabilities, the static tool lists, and the arguments and result of each operation.
 * Portable, as ./protocol.ts. An operation that is not in this file does not exist on the wire: there is no attachment, no new chat,
 * and no change of a chat other than its draft.
 *
 * Hosted Warden sends its own limits with each wide read: the accounts that its rules permit, and the chats that its rules
 * deny. The Mac applies them together with the local policy of the owner, so a hidden result never counts toward the limit.
 *
 * beeper/2 is read-only. beeper/3 adds a draft and a send. Each write carries an authorization, and the Mac checks it again
 * (checkBeeperAuthorization in ./validate.ts).
 */
import type { ProviderCapability } from "./protocol.js";
import { sha256Hex } from "./sha256.js";

export const BEEPER_READ_TOOLS = Object.freeze(["beeper_list_chats", "beeper_search_messages", "beeper_read_messages"] as const);
export const BEEPER_WRITE_TOOLS = Object.freeze(["beeper_create_draft", "beeper_send_draft", "beeper_send_message"] as const);
export const BEEPER_TOOLS = Object.freeze([...BEEPER_READ_TOOLS, ...BEEPER_WRITE_TOOLS] as const);
export type BeeperTool = (typeof BEEPER_TOOLS)[number];

/** The only operations of each tool. listAccounts and getChat serve the rules and the approval flow. They are not MCP tools. */
export const BEEPER_TOOL_OPERATIONS = Object.freeze({
  beeper_list_chats: Object.freeze(["listAccounts", "listChats"] as const),
  beeper_search_messages: Object.freeze(["listAccounts", "getChat", "search"] as const),
  beeper_read_messages: Object.freeze(["getChat", "read"] as const),
  beeper_create_draft: Object.freeze(["getChat", "createDraft"] as const),
  beeper_send_draft: Object.freeze(["getChat", "sendDraft"] as const),
  beeper_send_message: Object.freeze(["getChat", "sendMessage"] as const),
});

/**
 * The read-only Beeper capability. The Mac announces all of it, and only to a server that names its version (announcedCapabilities).
 * In a hello it also has `connection`: 32 random hexadecimal characters. The value stays the same during a pause, an outage, a
 * new socket and a restart. It is another one after the owner disconnected Beeper or turned every account off. So a server that
 * sees another value knows that Beeper was removed since the last hello, also when no hello came in between.
 * Version 1 had no `connection`, and its server refused a hello without a provider. No release had it.
 */
export const BEEPER_CAPABILITY: ProviderCapability = Object.freeze({
  provider: "beeper", version: 2, readOnly: true, tools: BEEPER_READ_TOOLS,
});
/** The same with the writes. A Mac whose owner turned the writes on there announces it in place of version 2 to a server that names version 3. */
export const BEEPER_WRITE_CAPABILITY: ProviderCapability = Object.freeze({
  provider: "beeper", version: 3, readOnly: false, tools: BEEPER_TOOLS,
});
/** True when the hello of the Mac has the writes. Only then can the server send a write, and only then does getChat give BeeperChatDetails. */
export const hasBeeperWrites = (capabilities: readonly ProviderCapability[]): boolean =>
  capabilities.some((c) => c.provider === BEEPER_WRITE_CAPABILITY.provider && c.version === BEEPER_WRITE_CAPABILITY.version);

export const BEEPER_LIMITS = Object.freeze({
  maxAccounts: 200, maxDenyChats: 10_000, maxQueryChars: 200, maxCursorChars: 4_000, maxChats: 100, maxSearch: 50, maxRead: 50,
  maxTextChars: 4_000, maxNameChars: 200, maxParticipants: 10, maxIdChars: 200,
  /** The JSON of `people` in BeeperChatDetails. A chat with more people counts as not complete, so nobody can send there. */
  maxPeopleBytes: 262_144,
});

export interface BeeperListAccountsArgs { op: "listAccounts" }
/** `accounts`: Beeper account IDs. Required: an empty list gives an empty result. `denyChats`: chat URIs. `query`: words in the name of the chat. */
export interface BeeperListChatsArgs { op: "listChats"; accounts: string[]; denyChats: string[]; query?: string; limit: number; cursor?: string }
export interface BeeperGetChatArgs { op: "getChat"; chat: string }
/** `chat`: one chat, whose account is in `accounts`. The times are UTC. */
export interface BeeperSearchArgs { op: "search"; accounts: string[]; denyChats: string[]; chat?: string; query: string; after?: string; before?: string; limit: number; cursor?: string }
export interface BeeperReadArgs { op: "read"; chat: string; limit: number; cursor?: string }

/** The owner approved exactly this write. `contentHash`: beeperWriteContentHash of the write. `expiresAt`: UTC, as every time here. */
export interface BeeperOwnerApproval { kind: "owner_approved"; approvalId: string; contentHash: string; expiresAt: string }
/** The rules of Hosted Warden allow this new draft without a question. `requestId`: the one of the write. Never valid for a send. */
export interface BeeperDraftPolicyGrant { kind: "draft_policy"; requestId: string; contentHash: string; expiresAt: string }

/**
 * `requestId`: the Mac takes each one once, also after a restart. It counts as used from the moment right before the write, so a write
 * that failed an earlier check can come again with the same IDs. `text`: checkText (src/beeper/check-text.ts) must return it unchanged.
 */
export interface BeeperCreateDraftArgs { op: "createDraft"; requestId: string; chat: string; text: string; authorization: BeeperOwnerApproval | BeeperDraftPolicyGrant }
/** `draftFingerprint`: the one that createDraft or getChat gave. The Mac sends `text`, never the text in Beeper. */
export interface BeeperSendDraftArgs { op: "sendDraft"; requestId: string; chat: string; text: string; participantsHash: string; draftFingerprint: string; authorization: BeeperOwnerApproval }
export interface BeeperSendMessageArgs { op: "sendMessage"; requestId: string; chat: string; text: string; participantsHash: string; authorization: BeeperOwnerApproval }

export type BeeperReadOperation = BeeperListAccountsArgs | BeeperListChatsArgs | BeeperGetChatArgs | BeeperSearchArgs | BeeperReadArgs;
export type BeeperWriteOperation = BeeperCreateDraftArgs | BeeperSendDraftArgs | BeeperSendMessageArgs;
export type BeeperOperation = BeeperReadOperation | BeeperWriteOperation;
export const isBeeperWrite = (args: { op: string }): args is BeeperWriteOperation => args.op === "createDraft" || args.op === "sendDraft" || args.op === "sendMessage";
export type BeeperArgs<T extends BeeperTool = BeeperTool> =
  Extract<BeeperOperation, { op: (typeof BEEPER_TOOL_OPERATIONS)[T][number] }>;

export interface BeeperAccountRef { account: string; network: string }
/** `uri`: beeper:chat:<account>:<chat>. `participants`: the names of the first ones, without the owner. */
export interface BeeperChatRef { uri: string; network: string; title: string; kind: "person" | "group"; participants: string[]; participantCount: number; lastActivityAt: string | null }
/** One person in a chat. `named` false: `name` is only an ID. `handles`: the user name, phone number and email address that `name` does not show. `self`: the owner. */
export interface BeeperPerson { id: string; name: string; named: boolean; handles: string[]; self: boolean }
/**
 * Whether another chat of the account has the same name, as self-hosted Warden shows it. null: no. "distinct": yes, and the owner can
 * see a difference in the type, the number of people, the last activity or the people. "alike": another chat can have the same details
 * too, or the Mac cannot tell. It counts each chat of the account, also one that a rule or the local policy closes. It names none of them.
 */
export type BeeperSameName = "distinct" | "alike" | null;
/** The facts for the approval of a write and for its checks. The text of a draft never leaves the Mac. */
export interface BeeperChatDetails extends BeeperChatRef {
  /** All people, with the owner. Empty when Beeper did not give all of them, or when they are too many (maxPeopleBytes). */
  people: BeeperPerson[];
  participantsComplete: boolean;
  /** participantsHash of `people`. null exactly when they are not complete: no send is possible. */
  participantsHash: string | null;
  hasDraft: boolean;
  /** draftFingerprint of the text that Beeper keeps. null: no draft, or a draft with an attachment. */
  draftFingerprint: string | null;
  /** The chat is a part of a merged chat. It can be read, and nobody can write there. The merged chat itself is never shown. */
  isMerged: boolean;
  isReadOnly: boolean;
  /** The longest text of this chat, in characters. null: Beeper gave no limit. */
  maxTextChars: number | null;
  sameName: BeeperSameName;
}
export const isBeeperChatDetails = (chat: BeeperChatRef): chat is BeeperChatDetails => Object.hasOwn(chat, "participantsHash");
/**
 * The new draft. It has no list of people, so its size does not grow with the chat and the Mac knows before the write that the answer fits.
 * `chat`: the chat URI of the request. `accountId`: the account in it. `participantsHash`: as in BeeperChatDetails, from the newest facts that the Mac has.
 * `draftFingerprint`: of the text that Beeper keeps. null: Warden cannot read the draft back exactly, so no send of it is possible.
 */
export interface BeeperDraftReceipt { chat: string; accountId: string; hasDraft: true; draftFingerprint: string | null; participantsHash: string | null }
/** Beeper accepted the message. It is no proof of delivery. */
export interface BeeperSent { sent: true; chat: string; messageId: string }
/** `attachments`: only their number. */
export interface BeeperMessage { chat: string; chatTitle: string; from: string; fromOwner: boolean; at: string | null; text: string | null; textTruncated: boolean; type: string | null; attachments: number }

/** `next`: an encrypted cursor of the Mac. It fits only the same request with the same scope. The limit can change. */
export interface BeeperResults {
  listAccounts: BeeperAccountRef[];
  listChats: { chats: BeeperChatRef[]; next: string | null };
  /** BeeperChatDetails with beeper/3, BeeperChatRef with beeper/2. */
  getChat: BeeperChatRef | BeeperChatDetails;
  search: { messages: BeeperMessage[]; next: string | null };
  read: { messages: BeeperMessage[]; next: string | null };
  createDraft: BeeperDraftReceipt;
  sendDraft: BeeperSent;
  sendMessage: BeeperSent;
}
export type BeeperResult = BeeperResults[keyof BeeperResults];

/* ---------- The hashes ---------- */

/** The SHA-256 of the text of a draft, as self-hosted Warden computes it. */
export const draftFingerprint = (text: string): string => sha256Hex(text);

const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
/** The IDs of all people and which of them is the owner, in one order. A new name of a person changes nothing. */
export const participantsHash = (people: ReadonlyArray<Pick<BeeperPerson, "id" | "self">>): string =>
  sha256Hex(JSON.stringify(["warden-beeper-people-1", people.map((p) => JSON.stringify([p.id, p.self])).sort(compare)]));

/** What the owner approves. The other fields of a write, such as its IDs, do not count. */
export type BeeperWritePayload =
  | Pick<BeeperCreateDraftArgs, "op" | "chat" | "text">
  | Pick<BeeperSendDraftArgs, "op" | "chat" | "text" | "participantsHash" | "draftFingerprint">
  | Pick<BeeperSendMessageArgs, "op" | "chat" | "text" | "participantsHash">;
export function beeperWriteContentHash(payload: BeeperWritePayload): string {
  return sha256Hex(JSON.stringify(["warden-beeper-write-1", payload.op, payload.chat, payload.text,
    payload.op === "createDraft" ? null : payload.participantsHash, payload.op === "sendDraft" ? payload.draftFingerprint : null]));
}
