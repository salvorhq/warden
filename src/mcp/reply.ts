import { plainChat } from "../messages/operation.js";
import type { ChatCandidate, ChatResult, MessageOut, MessageResponse } from "../messages/types.js";

const WHATSAPP = "whatsapp://chat/";

/** A WhatsApp message gives its short message_id. An email message keeps its URI and each other field. */
function message({ uri, ...fields }: MessageOut) {
  // Output IDs can contain characters that the stricter around input does not accept.
  const id = /^whatsapp:\/\/chat\/[^/]+\/msg\/(.+)$/.exec(uri)?.[1];
  return { ...fields, ...(id && { message_id: id }) };
}
const chat = (c: ChatResult) => c.chat.startsWith(WHATSAPP) ? { ...c, chat: plainChat(c.chat), messages: c.messages.map(message) } : c;
const candidate = (c: ChatCandidate) => c.chat.startsWith(WHATSAPP) ? { ...c, chat: plainChat(c.chat) } : c;

type ResponseFields = Partial<Pick<MessageResponse, "chats" | "candidates">> & { items?: unknown[] };

/** The frame of one message in an event stream. A plain JSON answer has none, so the size is then a little too high. */
const SSE_FRAME = "event: message\ndata: \n\n";
/** The size in bytes of one complete MCP response: the JSON-RPC envelope with the request ID of the client, and the event frame. */
export function mcpResponseBytes(result: object, requestId: string | number): number {
  return new TextEncoder().encode(SSE_FRAME + JSON.stringify({ jsonrpc: "2.0", id: requestId, result })).length;
}
/** Stands in for the request ID when a caller has no MCP request. The MCP server always gives the real one. */
const NO_REQUEST_ID = "x".repeat(4_096);
/** The size in bytes of the MCP response for a message answer. The answer holds its data two times: as text and as structured content. */
export function messageReplyBytes(r: ResponseFields, requestId: string | number = NO_REQUEST_ID): number {
  return mcpResponseBytes(toolReply(r), requestId);
}

/**
 * Direct tools and approval resumes use the same presentation, after the flow commits its audit. Only the WhatsApp parts
 * change. The answers of Gmail and of each other connector keep the shape that the hosted service already has.
 */
export function toolReply(r: ResponseFields) {
  const out: Record<string, unknown> = { ...r, ...(r.candidates && { candidates: r.candidates.map(candidate) }), ...(r.chats && { chats: r.chats.map(chat) }) };
  return { content: [{ type: "text" as const, text: JSON.stringify(out) }], structuredContent: out };
}
