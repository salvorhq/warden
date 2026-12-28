import type { Part } from "./api.js";
import { hiddenCharacter } from "./characters.js";

/**
 * Reads the exact bytes of a draft (RFC 5322, RFC 2045 to 2047). The approval of a draft send comes from this, so it
 * shows the content that goes out. A message that two mail readers could read in different ways gives null, and Warden then
 * does not send it.
 */

class Unclear extends Error {}
type Header = { name: string; value: string };
const blank = (text: string): boolean => !/\S/.test(text);

/** `text` has one character for each byte. */
function readHeaders(text: string): Header[] {
  if (!text) return [];
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    // A line with spaces only ends the headers for some readers, and not for others.
    if (/[\r\0]/.test(line) || blank(line)) throw new Unclear();
    if (!/^[ \t]/.test(line)) lines.push(line);
    else if (lines.length) lines[lines.length - 1] += line;
    else throw new Unclear();
  }
  return lines.map((line) => {
    const found = /^([!-9;-~]+)[ \t]*:/.exec(line);
    if (!found) throw new Unclear();
    let value: string;
    try { value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(line.slice(found[0].length), "latin1")); } catch { throw new Unclear(); }
    // One space after the colon is usual. Every other character stays for the check, also a byte order mark or a second space.
    return { name: found[1]!, value: value.replace(/^[ \t]/, "") };
  });
}

/** The value without its comments. A comment can hold comments, and a quoted text can hold brackets. null: a comment or a quote never closes. */
function withoutComments(value: string): string | null {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let at = 0; at < value.length; at++) {
    const char = value[at]!;
    if (char === "\\" && (depth || quoted)) { if (!depth) out += char + (value[at + 1] ?? ""); at++; continue; }
    if (char === '"' && !depth) quoted = !quoted;
    if (!quoted && char === "(") { depth++; out += " "; }
    else if (depth) { if (char === ")") depth--; }
    else out += char;
  }
  return depth || quoted ? null : out;
}
/** The first word in lower case, and the parameters. null: the value has other text, or a parameter two times, so two readers can read it in different ways. */
function structured(value: string): { word: string; params: Map<string, string> } | null {
  const whole = withoutComments(value);
  if (whole === null) return null;
  // A semicolon at the end has no parameter after it.
  const text = whole.trimEnd().replace(/;$/, "");
  const end = text.indexOf(";");
  const params = new Map<string, string>();
  const next = /;\s*([^\s=;"]+)\s*=\s*("(?:\\.|[^"\\])*"|[^\s;"]+)\s*/y;
  for (let at = end < 0 ? text.length : end; at < text.length; at = next.lastIndex) {
    next.lastIndex = at;
    const found = next.exec(text);
    const name = found?.[1]!.toLowerCase();
    if (!found || params.has(name!)) return null;
    params.set(name!, found[2]!.startsWith('"') ? found[2]!.slice(1, -1).replace(/\\(.)/g, "$1") : found[2]!);
  }
  return { word: (end < 0 ? text : text.slice(0, end)).trim().toLowerCase(), params };
}

const valuesOf = (part: Part, name: string): string[] => (part.headers ?? []).filter((header) => header.name.toLowerCase() === name).map((header) => header.value);
/** The Content-Type of a part. `charset`: null when the header names none. */
export interface ContentType { word: string; params: Map<string, string>; charset: string | null }
/**
 * The one parser of Content-Type. The check of a draft and the text of each approval both use this answer, so they always have
 * the same charset. null: the part has the header two times, or two readers can read it in different ways.
 */
export function contentTypeOf(part: Part): ContentType | null {
  const values = valuesOf(part, "content-type");
  const type = values.length > 1 ? null : structured(values[0] ?? "text/plain");
  // A split or coded charset (RFC 2231) is a charset for some readers only.
  if (!type || [...type.params.keys()].some((name) => name.startsWith("charset*"))) return null;
  return { ...type, charset: type.params.get("charset")?.toLowerCase() ?? null };
}

/** A file name in any form of a Content-Disposition, also the coded and the split ones of RFC 2231. */
const NAMES_FILE = /\*|^(?:file)?name$/;
/**
 * The only draft that Warden sends: one text/plain in UTF-8 or US-ASCII. It has no other part, no file name in any header, and
 * no disposition other than "inline". Without a charset, the text is US-ASCII (RFC 2046, 4.1.2). Content-Type has no other
 * parameter: with format=flowed, a reader joins lines that the approval shows as two (RFC 3676, 4.1).
 */
export function isSimpleText(root: Part): boolean {
  const dispositions = valuesOf(root, "content-disposition");
  if (root.mimeType?.toLowerCase() !== "text/plain" || root.filename || root.parts?.length || dispositions.length > 1) return false;
  const type = contentTypeOf(root);
  const disposition = structured(dispositions[0] ?? "inline");
  if (type?.word !== "text/plain" || disposition?.word !== "inline") return false;
  if ([...type.params.keys()].some((name) => name !== "charset") || [...disposition.params.keys()].some((name) => NAMES_FILE.test(name))) return false;
  return fitsCharset(type.charset ?? "us-ascii", Buffer.from(root.body?.data ?? "", "base64url"));
}

/** The only character sets of a draft that Warden sends, in its body and in each encoded word. TextDecoder reads "us-ascii" and "iso-8859-1" as windows-1252, so a byte above 127 would show another character. */
const fitsCharset = (charset: string, bytes: Buffer): boolean => charset === "utf-8" || charset === "us-ascii" && !bytes.some((byte) => byte > 127);
/** null: another character set, or bytes that are not valid in it. */
function decoded(bytes: Buffer, charset: string): string | null {
  if (!fitsCharset(charset, bytes)) return null;
  // A byte order mark stays, because it is an invisible character of the text.
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
}
/**
 * The bytes of the base64 text of an encoded word. null: it is empty, has a cut last group, another character or wrong padding,
 * or has leftover bits. Buffer.from drops such data without an error, and another reader can show it.
 */
function wordBytes(text: string): Buffer | null {
  if (!text.length || text.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}
const WORD = "=\\?[^?\\s]+\\?[bq]\\?[^?\\s]*\\?=";
/** Encoded words with only spaces between them. The spaces do not count (RFC 2047, 6.2). */
const WORDS = `${WORD}(?:[ \\t]+${WORD})*`;
/** The whole text of a Q word (RFC 2047, 4.2): printable ASCII without a space, "?" or "=", or "=" with two hexadecimal digits. */
const Q_TEXT = /^(?:[\x21-\x3C\x3E\x40-\x7E]|=[0-9A-Fa-f]{2})+$/;
/** null: Warden cannot read one of the words. Each word must have whole characters of its own (RFC 2047, 5), because some readers decode each word alone. */
function decodeWords(run: string): string | null {
  const texts: string[] = [];
  for (const [, label, kind, text] of run.matchAll(/=\?([^?\s]+)\?([bq])\?([^?\s]*)\?=/gi)) {
    let bytes: Buffer;
    if (kind!.toLowerCase() === "b") {
      const read = wordBytes(text!);
      if (!read) return null;
      bytes = read;
    } else {
      if (!Q_TEXT.test(text!)) return null;
      bytes = Buffer.from(text!.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), "latin1");
    }
    const word = decoded(bytes, label!.split("*")[0]!.toLowerCase());
    if (word === null) return null;
    texts.push(word);
  }
  const text = texts.join("");
  // One line of the approval cannot show a line break or a tab of a word as it is.
  if (/[\r\n\t]/.test(text)) throw new Unclear();
  return text;
}
/** The value with each encoded word as its text. Each word has a space, a tab or the end of the value on both sides (RFC 2047, 5). */
function plainOf(value: string): string {
  const runs = new RegExp(`(?<![^ \\t])${WORDS}(?![^ \\t])`, "gi");
  // An encoded word that is not valid, that touches other text, or that has an unknown coding, reads as text for some readers only.
  if (/=\?[^?\s]+\?(?:[bq]\?|[^?]*\?[^?]*\?=)/i.test(value.replace(runs, ""))) throw new Unclear();
  return value.replace(runs, (run) => { const text = decodeWords(run); if (text === null) throw new Unclear(); return text; });
}
/**
 * An encoded name becomes readable. It gets quotes when it has a sign, so it cannot look like an address of the list.
 * A quote that never closes takes the rest of the value, so a long header stays fast.
 */
const addressesOf = (value: string): string => value.replace(new RegExp(`"(?:\\\\.|[^"\\\\])*(?:"|\\\\?$)|${WORDS}`, "gi"), (part) => {
  const text = part.startsWith('"') ? null : decodeWords(part);
  if (text === null) { if (part.startsWith('"')) return part; throw new Unclear(); }
  return /[^\p{L}\p{M}\p{N} ]/u.test(text) ? `"${text.replace(/["\\]/g, "\\$&")}"` : text;
});

const PLAIN_CODING: ReadonlySet<string> = new Set(["", "7bit", "8bit", "binary"]);
/** The bytes of a part. null: the coding is unknown, or the text is not valid in it. */
function contentOf(coding: string, body: string): Buffer | null {
  if (PLAIN_CODING.has(coding)) return Buffer.from(body, "latin1");
  if (coding === "base64") {
    const digits = body.replace(/[ \t\r\n]+/g, "");
    const bytes = Buffer.from(digits, "base64");
    return bytes.toString("base64") === digits ? bytes : null;
  }
  if (coding !== "quoted-printable") return null;
  const lines = body.split("\n");
  let out = "";
  for (const [i, line] of lines.entries()) {
    const last = i === lines.length - 1;
    const end = !last && line.endsWith("\r") ? "\r\n" : last ? "" : "\n";
    // Spaces at the end of a line come from the transport (RFC 2045, 6.7).
    let size = line.length - (end === "\r\n" ? 1 : 0);
    while (size && (line[size - 1] === " " || line[size - 1] === "\t")) size--;
    const soft = line[size - 1] === "=";
    const text = line.slice(0, soft ? size - 1 : size);
    if (/=(?![0-9a-f]{2})/i.test(text)) return null;
    out += text.replace(/=([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))) + (soft ? "" : end);
  }
  return Buffer.from(out, "latin1");
}

/** The headers that a message has one time at most (RFC 5322, 3.6). With two of them, each reader can show another one. */
const SINGLE_HEADERS = ["date", "from", "sender", "reply-to", "to", "cc", "bcc", "message-id", "in-reply-to", "references", "subject"];
/** The message without the parts of a multipart. Warden sends no multipart, so it does not read one. */
function readMessage(source: string): Part {
  const start = /^\r?\n/.exec(source) ?? /\r?\n\r?\n/.exec(source);
  const headers = readHeaders(start ? source.slice(0, start.index) : source.replace(/\r?\n$/, ""));
  const body = start ? source.slice(start.index + start[0].length) : "";
  const only = (name: string): string | undefined => {
    const found = headers.filter((header) => header.name.toLowerCase() === name);
    if (found.length > 1) throw new Unclear();
    return found[0]?.value;
  };
  for (const name of SINGLE_HEADERS) only(name);
  const type = structured(only("content-type") ?? "text/plain");
  const coding = structured(only("content-transfer-encoding") ?? "");
  if (!type || !coding || !/^[^\s/]+\/[^\s/]+$/.test(type.word)) throw new Unclear();
  const part: Part = { partId: "", mimeType: type.word, filename: "", headers };
  if (type.word.startsWith("multipart/")) return { ...part, body: { size: 0 } };
  const bytes = contentOf(coding.word, body);
  // Only the approval of a text needs its content. A text without a size and without data does not count as complete.
  part.body = bytes === null ? {} : { size: bytes.length, ...(type.word.startsWith("text/") ? { data: bytes.toString("base64url") } : {}) };
  return part;
}

const ADDRESSES: ReadonlySet<string> = new Set(["from", "reply-to", "to", "cc", "bcc", "sender", "delivered-to"]);
/**
 * The message in the form that Gmail gives with format=full. null: Warden cannot tell exactly what a mail reader shows.
 * `hidden`: the first refused character that an encoded word holds, in any header, also in one that the approval does not show.
 */
export function rawPart(raw: string): { part: Part; hidden: string | null } | null {
  try {
    const root = readMessage(Buffer.from(raw, "base64url").toString("latin1"));
    const shown = (name: string, value: string) => ADDRESSES.has(name) ? addressesOf(value) : name === "subject" ? plainOf(value) : value;
    let hidden: string | null = null;
    // Every header, also an encoded word in quotes, which some readers decode. A word that is not valid ends the check here.
    for (const { name, value } of root.headers!) { const text = plainOf(value); hidden ??= hiddenCharacter(text, name.toLowerCase() === "subject" ? "subject" : "header"); }
    return { part: { ...root, headers: root.headers!.map(({ name, value }) => ({ name, value: shown(name.toLowerCase(), value) })) }, hidden };
  } catch (error) {
    if (error instanceof Unclear) return null;
    throw error;
  }
}
