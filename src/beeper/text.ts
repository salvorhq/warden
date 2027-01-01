import { createHash } from "node:crypto";

export { checkText, MAX_TEXT } from "./check-text.js";

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
/** The plain text of a simple rich draft. Only the caller's hash check decides if it is the text that Warden wrote. */
export function plainOf(rich: string): string {
  return rich.replace(/<br\s*\/?>\n?/gi, "\n").replace(/<\/p>\s*<p>/gi, "\n\n").replace(/<[^<>]*>/g, "")
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(\w{1,8}));/gi, (all, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (name) return ENTITY[name.toLowerCase()] ?? all;
      const code = dec ? Number(dec) : Number.parseInt(hex!, 16);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : all;
    });
}

/** The text that Warden wrote, read back from the draft in Beeper. null: Beeper does not give it back exactly. */
export function sourceOf(draft: string, sourceSha: string): string | null {
  return [draft, plainOf(draft), plainOf(draft).trim()].find((text) => sha256(text) === sourceSha) ?? null;
}
