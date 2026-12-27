const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

function numericEntity(entity: string, original: string): string {
  const hex = /^#x[0-9a-f]+$/i.test(entity);
  if (!hex && !/^#\d+$/.test(entity)) return original;
  const value = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
  return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : original;
}

function linkDestination(attributes: string): string | undefined {
  // Consume complete quoted attributes, so data attributes cannot masquerade as href.
  for (const attr of attributes.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    if (attr[1]!.toLowerCase() === "href") return attr[2] ?? attr[3] ?? attr[4];
  }
  return undefined;
}

export function decodeBase64Url(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
}

/**
 * The bytes of strict base64url (RFC 4648, 5). null: another character, padding of a wrong length, a cut last group or
 * leftover bits. Buffer.from drops such data without an error, so a part of the text would disappear.
 */
export function base64UrlBytes(data: string): Buffer | null {
  const digits = data.replace(/={1,2}$/, "");
  if (!/^[A-Za-z0-9_-]*$/.test(digits) || digits.length !== data.length && data.length % 4 !== 0) return null;
  const bytes = Buffer.from(digits, "base64url");
  return bytes.toString("base64url") === digits ? bytes : null;
}

/**
 * The text of one MIME part. `declared`: the charset that its Content-Type header names, from the one parser of that header
 * (contentTypeOf in src/gmail/raw.ts). This function never reads the header itself. null: it names none, so the text reads as UTF-8.
 * US-ASCII has 7 bits, so a byte above 127 is not valid in it.
 * null: the charset is not supported, or the bytes are not valid in it. The caller must then say that the text is unreadable.
 */
export function decodeTextPart(data: string, declared: string | null): string | null {
  const bytes = base64UrlBytes(data);
  if (bytes === null) return null;
  const ascii = declared === "us-ascii" || declared === "ascii";
  if (ascii && bytes.some((byte) => byte > 127)) return null;
  let label = declared === null || ascii ? "utf-8" : declared;
  // TextDecoder reads "utf-16" as little endian only. The byte order mark of the text decides.
  if (label === "utf-16" && bytes[0] === 0xfe && bytes[1] === 0xff) label = "utf-16be";
  try { return new TextDecoder(label, { fatal: true }).decode(bytes); } catch { return null; }
}

/** Spec §4.6: local conversion. Drops images, scripts and styles. Links stay as text. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/<a\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/gi, (_m, attrs: string, label: string) => {
      const href = linkDestination(attrs);
      return href === undefined ? label : `${label} (${href})`;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#?\w+);/g, (m, e: string) => ENTITIES[e] ?? (e.startsWith("#") ? numericEntity(e, m) : m))
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

export function bodyText(body: { text: string; html: string | null }, max: number): { text: string; truncated: boolean } {
  const text = body.text.trim() ? body.text : body.html ? htmlToText(body.html) : "";
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}
