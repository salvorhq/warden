/**
 * The Beeper operations of the bridge: the capability, the static read-only tool list, and the arguments and result of each
 * operation. Portable, as ./protocol.ts. An operation that is not in this file does not exist on the wire: there is no send, no
 * draft, no attachment and no new chat.
 *
 * Hosted Warden sends its own limits with each wide read: the accounts that its rules permit, and the chats that its rules
 * deny. The Mac applies them together with the local policy of the owner, so a hidden result never counts toward the limit.
 */
import type { ProviderCapability } from "./protocol.js";

export const BEEPER_READ_TOOLS = Object.freeze(["beeper_list_chats", "beeper_search_messages", "beeper_read_messages"] as const);
export type BeeperTool = (typeof BEEPER_READ_TOOLS)[number];

/** The only operations of each tool. listAccounts and getChat serve the rules and the approval flow. They are not MCP tools. */
export const BEEPER_TOOL_OPERATIONS = Object.freeze({
  beeper_list_chats: Object.freeze(["listAccounts", "listChats"] as const),
  beeper_search_messages: Object.freeze(["listAccounts", "getChat", "search"] as const),
  beeper_read_messages: Object.freeze(["getChat", "read"] as const),
});

/**
 * The one Beeper capability. The Mac announces all of it, and only to a server that names its version (announcedCapabilities).
 * In a hello it also has `connection`: 32 random hexadecimal characters. The value stays the same during a pause, an outage, a
 * new socket and a restart. It is another one after the owner disconnected Beeper or turned every account off. So a server that
 * sees another value knows that Beeper was removed since the last hello, also when no hello came in between.
 * Version 1 had no `connection`, and its server refused a hello without a provider. No release had it.
 */
export const BEEPER_CAPABILITY: ProviderCapability = Object.freeze({
  provider: "beeper", version: 2, readOnly: true, tools: BEEPER_READ_TOOLS,
});

export const BEEPER_LIMITS = Object.freeze({
  maxAccounts: 200, maxDenyChats: 10_000, maxQueryChars: 200, maxCursorChars: 4_000, maxChats: 100, maxSearch: 50, maxRead: 50,
  maxTextChars: 4_000, maxNameChars: 200, maxParticipants: 10,
});

export interface BeeperListAccountsArgs { op: "listAccounts" }
/** `accounts`: Beeper account IDs. Required: an empty list gives an empty result. `denyChats`: chat URIs. `query`: words in the name of the chat. */
export interface BeeperListChatsArgs { op: "listChats"; accounts: string[]; denyChats: string[]; query?: string; limit: number; cursor?: string }
export interface BeeperGetChatArgs { op: "getChat"; chat: string }
/** `chat`: one chat, whose account is in `accounts`. The times are UTC. */
export interface BeeperSearchArgs { op: "search"; accounts: string[]; denyChats: string[]; chat?: string; query: string; after?: string; before?: string; limit: number; cursor?: string }
export interface BeeperReadArgs { op: "read"; chat: string; limit: number; cursor?: string }

export type BeeperOperation = BeeperListAccountsArgs | BeeperListChatsArgs | BeeperGetChatArgs | BeeperSearchArgs | BeeperReadArgs;
export type BeeperArgs<T extends BeeperTool = BeeperTool> =
  Extract<BeeperOperation, { op: (typeof BEEPER_TOOL_OPERATIONS)[T][number] }>;

export interface BeeperAccountRef { account: string; network: string }
/** `uri`: beeper:chat:<account>:<chat>. `participants`: the names of the first ones, without the owner. */
export interface BeeperChatRef { uri: string; network: string; title: string; kind: "person" | "group"; participants: string[]; participantCount: number; lastActivityAt: string | null }
/** `attachments`: only their number. */
export interface BeeperMessage { chat: string; chatTitle: string; from: string; fromOwner: boolean; at: string | null; text: string | null; textTruncated: boolean; type: string | null; attachments: number }

/** `next`: an encrypted cursor of the Mac. It fits only the same request with the same scope. The limit can change. */
export interface BeeperResults {
  listAccounts: BeeperAccountRef[];
  listChats: { chats: BeeperChatRef[]; next: string | null };
  getChat: BeeperChatRef;
  search: { messages: BeeperMessage[]; next: string | null };
  read: { messages: BeeperMessage[]; next: string | null };
}
export type BeeperResult = BeeperResults[keyof BeeperResults];
