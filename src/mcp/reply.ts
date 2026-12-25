import type { EventOut } from "../calendar/flow.js";
import type { FileOut } from "../drive/flow.js";
import type { EmailAccountStore } from "../messages/email/accounts.js";
import type { MessageOut, MessageResponse } from "../messages/types.js";
import type { NotionResponse } from "../notion/types.js";
import type { Item, PendingInfo } from "../types.js";

// Only Warden's descriptions and identifiers. Never rewrite a provider's text or a vault value.
function plainText(text: string): string {
  return text.replace(/\bemail:\/\/addr\//g, "").replace(/\bemail:\/\/domain\//g, "@")
    .replace(/\b(?:email|whatsapp|vault|warden|gmail|calendar|drive|granola|notion|file):\/\//g, "");
}

function pending(p: PendingInfo) {
  return { ...p, items: p.items.map(plainText), message: plainText(p.message) };
}

function message({ uri, thread, ...fields }: MessageOut, address?: string) {
  // Output IDs can contain characters that the stricter around input does not accept.
  const id = /^(?:email:\/\/[^/]+|whatsapp:\/\/chat\/[^/]+)\/msg\/(.+)$/.exec(uri)?.[1];
  const threadId = thread && /^email:\/\/[^/]+\/thread\/(.+)$/.exec(thread)?.[1];
  return {
    ...fields,
    ...(id && { message_id: id }),
    ...(threadId && { thread_id: threadId }),
    ...(address && id && id.isWellFormed() && !id.startsWith("d-") && {
      web_url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(address)}#all/${encodeURIComponent(id)}`,
    }),
  };
}

function webLink(link: string | null) {
  return link?.startsWith("https://") && URL.canParse(link) ? { web_url: link } : {};
}

function notionLink<T extends { id: string }>(item: T) {
  return { ...item, web_url: `https://www.notion.so/${item.id}` };
}

type ResponseFields = Pick<MessageResponse, "pending" | "message"> &
  Partial<Pick<MessageResponse, "chats" | "candidates" | "more_pending"> & Pick<NotionResponse, "results" | "page">> &
  { items?: Item[]; events?: EventOut[]; files?: FileOut[] };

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
    message: r.message && plainText(r.message).replace(/Choose one (chat|correspondent) URI/g, "Choose one $1"),
    pending: r.pending && pending(r.pending),
    ...(r.more_pending && { more_pending: r.more_pending.map(pending) }),
    ...(r.items && { items: r.items.map(item => ({ ...item, resource: plainText(item.resource) })) }),
    ...(r.candidates && { candidates: r.candidates.map(c => ({ ...c, chat: plainText(c.chat) })) }),
    ...(r.chats && { chats: r.chats.map(c => ({ ...c, chat: plainText(c.chat), messages: c.messages.map(renderMessage) })) }),
    ...(r.events && { events: r.events.map(e => ({ ...e, ...webLink(e.html_link) })) }),
    ...(r.files && { files: r.files.map(f => ({ ...f, ...webLink(f.web_link) })) }),
    ...(r.results && { results: r.results.map(notionLink) }),
    ...(r.page && { page: notionLink(r.page) }),
  };
  return { content: [{ type: "text" as const, text: JSON.stringify(out) }], structuredContent: out };
}
