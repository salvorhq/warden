import { CHAT_URI, type ChatKind, type MessageSource } from "../messages/types.js";
import type { ChatNames } from "./words.js";

/** The page waits at most this long for the reader. After that it shows numbers. */
export const NAME_WAIT_MS = 2_000;
/** One answer from the reader serves every page for this long. */
export const NAME_TTL_MS = 60_000;

const KINDS = new Set<ChatKind>(["person", "group"]);

/**
 * chat names come from the reader's listChats answer, which reads the WhatsApp database read-only.
 * Warden stores no chat names. Any failure gives an empty map, so the pages show numbers.
 */
export async function lookupChatNames(source: Pick<MessageSource, "listChats">, waitMs = NAME_WAIT_MS): Promise<ChatNames> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const chats: unknown = await Promise.race([
      source.listChats({ includeArchived: true }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The reader did not answer in time.")), waitMs); }),
    ]);
    const names = new Map<string, { name: string; kind: ChatKind }>();
    for (const chat of Array.isArray(chats) ? chats : []) {
      const { uri, name, kind } = (chat ?? {}) as { uri?: unknown; name?: unknown; kind?: unknown };
      if (typeof uri !== "string" || !CHAT_URI.test(uri) || typeof name !== "string") continue;
      const text = name.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
      // The reader gives the JID when it knows no name. A number is no better than the fallback.
      if (!text || text.includes("@") || /^\+?[\d\s]+$/.test(text)) continue;
      names.set(uri, { name: text.slice(0, 100), kind: KINDS.has(kind as ChatKind) ? kind as ChatKind : "person" });
    }
    return names;
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

/** Caches one lookup for NAME_TTL_MS. Pages that load at the same time share one reader request. */
export function chatNameCache(source: Pick<MessageSource, "listChats">, now: () => number = Date.now, waitMs = NAME_WAIT_MS): () => Promise<ChatNames> {
  let cached: { at: number; names: Promise<ChatNames> } | undefined;
  return () => {
    if (!cached || now() - cached.at >= NAME_TTL_MS) cached = { at: now(), names: lookupChatNames(source, waitMs) };
    return cached.names;
  };
}
