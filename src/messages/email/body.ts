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
