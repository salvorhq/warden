import type { EventOut } from "../calendar/flow.js";
import { vaultId } from "../catalog.js";
import type { FileOut } from "../drive/flow.js";
import type { EmailAccountStore } from "../messages/email/accounts.js";
import { plainChat } from "../messages/operation.js";
import { IS_DRAFT, type MessageOut, type MessageResponse } from "../messages/types.js";
import { DATA_SOURCE, type NotionResponse } from "../notion/types.js";
import type { Item } from "../types.js";

function message({ uri, thread, [IS_DRAFT]: draft, ...fields }: MessageOut, address?: string) {
  // Output IDs can contain characters that the stricter around input does not accept.
  const id = /^(?:email:\/\/[^/]+|whatsapp:\/\/chat\/[^/]+)\/msg\/(.+)$/.exec(uri)?.[1];
  const threadId = thread && /^email:\/\/[^/]+\/thread\/(.+)$/.exec(thread)?.[1];
  return {
    ...fields,
    ...(id && { message_id: id }),
    ...(threadId && { thread_id: threadId }),
    ...(address && id && id.isWellFormed() && !draft && fields.folder !== "drafts" && !id.startsWith("d-") && {
      web_url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(address)}#all/${encodeURIComponent(id)}`,
    }),
  };
}

function webLink(link: string | null) {
  return link?.startsWith("https://") && URL.canParse(link) ? { web_url: link } : {};
}

function notionLink<T extends { id: string; [DATA_SOURCE]?: boolean }>({ [DATA_SOURCE]: dataSource, ...item }: T) {
  return { ...item, ...(!dataSource && { web_url: `https://www.notion.so/${item.id}` }) };
}

type ResponseFields = Pick<MessageResponse, "pending" | "message"> &
  Partial<Pick<MessageResponse, "chats" | "candidates" | "more_pending"> & Pick<NotionResponse, "results" | "page">> &
  { items?: Item[]; events?: EventOut[]; files?: FileOut[] };

/** The frame of one message in an event stream. A plain JSON answer has none, so the size is then a little too high. */
const SSE_FRAME = "event: message\ndata: \n\n";
/** The size in bytes of one complete MCP response: the JSON-RPC envelope with the request ID of the client, and the event frame. */
export function mcpResponseBytes(result: object, requestId: string | number): number {
  return new TextEncoder().encode(SSE_FRAME + JSON.stringify({ jsonrpc: "2.0", id: requestId, result })).length;
}
/** Stands in for the request ID when a caller has no MCP request. The MCP server always gives the real one. */
const NO_REQUEST_ID = "x".repeat(4_096);
/** The size in bytes of the MCP response for a message answer. The answer holds its data two times: as text and as structured content. */
export function messageReplyBytes(r: ResponseFields, accounts?: Pick<EmailAccountStore, "get">, requestId: string | number = NO_REQUEST_ID): number {
  return mcpResponseBytes(toolReply(r, accounts), requestId);
}

/** Direct tools and approval resumes use the same presentation, after the flow commits its audit. */
export function toolReply(r: ResponseFields, accounts?: Pick<EmailAccountStore, "get">) {
  const addresses = new Map<string, string | undefined>();
  function renderMessage(m: MessageOut) {
    if (!m.account) return message(m);
    if (!addresses.has(m.account)) addresses.set(m.account, accounts?.get(m.account)?.address);
    return message(m, addresses.get(m.account));
  }

  const out = {
    ...r,
    ...(r.items && { items: r.items.map(item => ({ ...item, resource: vaultId(item.resource) })) }),
    ...(r.candidates && { candidates: r.candidates.map(c => ({ ...c, chat: plainChat(c.chat) })) }),
    ...(r.chats && { chats: r.chats.map(c => ({ ...c, chat: plainChat(c.chat), messages: c.messages.map(renderMessage) })) }),
    ...(r.events && { events: r.events.map(e => ({ ...e, ...webLink(e.html_link) })) }),
    ...(r.files && { files: r.files.map(f => ({ ...f, ...webLink(f.web_link) })) }),
    ...(r.results && { results: r.results.map(notionLink) }),
    ...(r.page && { page: notionLink(r.page) }),
  };
  return { content: [{ type: "text" as const, text: JSON.stringify(out) }], structuredContent: out };
}
