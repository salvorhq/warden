/**
 * The WhatsApp operations of the bridge: the capability, the static read-only tool list, and the arguments and result of
 * each operation. Portable, as ./protocol.ts. An operation that is not in this file does not exist on the wire.
 */
import type { ChatRef, DigestEntry, Message, ReadRange, SearchFilter } from "../messages/types.js";
import type { TextStatus } from "../ports/attachment-text.js";
import type { ProviderCapability } from "./protocol.js";

export const WHATSAPP_READ_TOOLS = Object.freeze(["get_messages", "search_messages", "message_digest", "get_attachment"] as const);
export type WhatsAppTool = (typeof WHATSAPP_READ_TOOLS)[number];

/** The only operations of each tool. listChats serves the approval flow. It is not a fifth MCP tool. */
export const WHATSAPP_TOOL_OPERATIONS = Object.freeze({
  get_messages: Object.freeze(["listChats", "read"] as const),
  search_messages: Object.freeze(["listChats", "search"] as const),
  message_digest: Object.freeze(["listChats", "since"] as const),
  get_attachment: Object.freeze(["attachment"] as const),
});

/** The one capability of version 1. The Mac announces all of it. */
export const WHATSAPP_CAPABILITY: ProviderCapability = Object.freeze({
  provider: "whatsapp", version: 1, readOnly: true, tools: WHATSAPP_READ_TOOLS,
});

export const WHATSAPP_LIMITS = Object.freeze({
  maxTerms: 20, maxTermChars: 500, maxFromChars: 200, maxChats: 10_000, maxSearch: 50, maxRead: 100, maxPerChat: 200,
});

export interface ListChatsArgs { op: "listChats"; includeArchived: boolean }
/** The scope is required on the wire. An empty scope gives an empty result with no reader call. */
export interface SearchArgs { op: "search"; filter: SearchFilter & { chats: string[] } }
export interface ReadArgs { op: "read"; chat: string; range: ReadRange }
export interface SinceArgs { op: "since"; time: string; includeArchived: boolean; perChat: number; chats: string[] }
export interface AttachmentArgs { op: "attachment"; message: string; item: number; maxBytes: number; format?: "text" }

export type WhatsAppOperation = ListChatsArgs | SearchArgs | ReadArgs | SinceArgs | AttachmentArgs;
export type WhatsAppArgs<T extends WhatsAppTool = WhatsAppTool> =
  Extract<WhatsAppOperation, { op: (typeof WHATSAPP_TOOL_OPERATIONS)[T][number] }>;

export type WireAttachment =
  | { kind: "bytes"; name: string; type: string; size: number; data: string }
  | { kind: "text"; name: string; type: string; size: number; text: { status: TextStatus; chars: number; truncated: boolean; text?: string } }
  | { kind: "too_large"; size: number }
  | { kind: "missing" };

/** The result of each operation. */
export interface WhatsAppResults {
  listChats: ChatRef[];
  search: Message[];
  read: Message[];
  since: DigestEntry[];
  attachment: WireAttachment;
}
export type WhatsAppResult = WhatsAppResults[keyof WhatsAppResults];
