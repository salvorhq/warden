import type { OriginHeaders } from "./adapter.js";

export type ReplyHeaders = Pick<OriginHeaders, "messageId" | "inReplyTo" | "references">;

/** Google does not document how it encodes `raw`. A header block always has a colon, and base64 never has one. */
const BASE64 = /^[A-Za-z0-9+/_=\s-]+$/;
/** A header name (RFC 5322, 2.2) and its value. */
const HEADER = /^([!-9;-~]+)[ \t]*:([^]*)$/;

/**
 * The reply headers of a raw draft from Google's MCP tools. null: the text is not a complete header block, or the draft is not one
 * simple text part. Then Warden does not use it. It reads nothing after the headers.
 */
export function rawReplyHeaders(raw: string): ReplyHeaders | null {
  const mime = BASE64.test(raw) ? Buffer.from(raw, "base64").toString("utf8") : raw;
  const end = /\r?\n\r?\n/.exec(mime);
  if (!end) return null;
  const headers: Array<{ name: string; value: string }> = [];
  for (const line of mime.slice(0, end.index).replace(/\r?\n(?=[ \t])/g, "").split(/\r?\n/)) {
    const found = HEADER.exec(line);
    if (!found) return null;
    headers.push({ name: found[1]!.toLowerCase(), value: found[2]!.trim() });
  }
  const values = (name: string) => headers.filter((h) => h.name === name).map((h) => h.value);
  const [types, places] = [values("content-type"), values("content-disposition")];
  if (!values("from").length || types.length > 1 || !types.every((type) => /^text\/(?:plain|html)\s*(?:;|$)/i.test(type))
    || !places.every((place) => /^inline\s*(?:;|$)/i.test(place))) return null;
  return { messageId: values("message-id"), inReplyTo: values("in-reply-to"), references: values("references") };
}
