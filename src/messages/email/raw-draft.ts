import type { OriginHeaders } from "./adapter.js";

export type ReplyHeaders = Pick<OriginHeaders, "messageId" | "inReplyTo" | "references">;

/** Google does not document how it encodes `raw`. A header block always has a colon, and base64 never has one. */
const BASE64 = /^[A-Za-z0-9+/_=\s-]+$/;
/** A header name (RFC 5322, 2.2) and its value. */
const HEADER = /^([!-9;-~]+)[ \t]*:([^]*)$/;
/** RFC 2045, 5.1: the characters of a type and of a parameter without quotes. */
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
/** RFC 2045, 5.1: a Content-Type always has a subtype. RFC 2183, 2: a Content-Disposition never has one. */
const TYPE = new RegExp(`^${TOKEN}/${TOKEN}`);
const DISPOSITION = new RegExp(`^${TOKEN}`);
const PARAMETER = `[ \\t]*;[ \\t]*(${TOKEN})=(${TOKEN}|"(?:[^"\\\\]|\\\\[^])*")`;
/** RFC 2046, 5.1.1: 1 to 70 characters, without a space at the end. */
const BOUNDARY = /^[0-9A-Za-z'()+_,\-./:=? ]{0,69}[0-9A-Za-z'()+_,\-./:=?]$/;
const IDENTITY = /^(?:7bit|8bit|binary)$/i;
const ENCODING = /^(?:7bit|8bit|binary|quoted-printable|base64)$/i;

interface Block { values: (name: string) => string[]; body: string }
/** The headers before the first empty line. null: there is no such line, a line is not a header, or a carriage return has no line feed. */
function headerBlock(text: string): Block | null {
  const end = /\r?\n\r?\n/.exec(text);
  // Some readers start a new line at a bare carriage return, so it can hide a header.
  if (!end || /\r(?!\n)/.test(text.slice(0, end.index))) return null;
  const headers: Array<{ name: string; value: string }> = [];
  for (const line of text.slice(0, end.index).replace(/\r?\n(?=[ \t])/g, "").split(/\r?\n/)) {
    const found = HEADER.exec(line);
    if (!found) return null;
    headers.push({ name: found[1]!.toLowerCase(), value: found[2]!.trim() });
  }
  return { values: (name) => headers.filter((h) => h.name === name).map((h) => h.value), body: text.slice(end.index + end[0].length) };
}

interface Typed { type: string; params: Map<string, string> }
/** A Content-Type (TYPE) or a Content-Disposition (DISPOSITION) with its parameters. null: it has other text, or a parameter comes two times. */
function parameters(value: string, syntax: RegExp): Typed | null {
  const type = syntax.exec(value)?.[0];
  if (type === undefined) return null;
  const params = new Map<string, string>();
  const next = new RegExp(PARAMETER, "y");
  let at = type.length;
  for (;;) {
    next.lastIndex = at;
    const found = next.exec(value);
    if (!found) break;
    const name = found[1]!.toLowerCase();
    if (params.has(name)) return null;
    params.set(name, found[2]!.startsWith('"') ? found[2]!.slice(1, -1).replace(/\\([^])/g, "$1") : found[2]!);
    at = next.lastIndex;
  }
  return /^[ \t]*;?[ \t]*$/.test(value.slice(at)) ? { type: type.toLowerCase(), params } : null;
}
/** RFC 2231 can split a name into `name*0` and more. */
const namesFile = (params: Map<string, string>, ...names: string[]): boolean => [...params.keys()].some((key) => names.includes(key.split("*")[0]!));
/** At most one Content-Transfer-Encoding, with a value that `known` has. */
const encodedAs = ({ values }: Block, known: RegExp): boolean => { const found = values("content-transfer-encoding"); return found.length <= 1 && found.every((value) => known.test(value)); };

/** The Content-Type of the whole draft or of one part. undefined: it has none. "unsupported": it is a file, or it has a file name. */
function contentType({ values }: Block): Typed | undefined | "unsupported" | "malformed" {
  const [types, places] = [values("content-type"), values("content-disposition")];
  const type = types.length ? parameters(types[0]!, TYPE) : undefined;
  const place = places.length ? parameters(places[0]!, DISPOSITION) : undefined;
  if (type === null || place === null || types.length > 1 || places.length > 1) return "malformed";
  return place && (place.type !== "inline" || namesFile(place.params, "name", "filename")) || type && namesFile(type.params, "name") ? "unsupported" : type;
}

/** The parts between the delimiters. null: the structure is not complete, or text follows its end. RFC 2046 lets a reader ignore the text before the first part. */
function partsOf(body: string, boundary: string): string[] | null {
  const parts: string[][] = [];
  let ended = false;
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith(`--${boundary}`)) {
      const rest = line.slice(boundary.length + 2).trimEnd();
      if (ended || rest !== "" && (rest !== "--" || !parts.length)) return null;
      if (rest) ended = true; else parts.push([]);
    } else if (ended) { if (line.trim()) return null; }
    else parts.at(-1)?.push(line);
  }
  // The line break before a delimiter is a part of the delimiter. An empty text needs it back.
  return ended ? parts.map((lines) => `${lines.join("\r\n")}\r\n`) : null;
}

/** The type of one text part. "unsupported": a file or another type. */
function textPart(text: string): "text/plain" | "text/html" | "unsupported" | "malformed" {
  const block = headerBlock(text);
  if (!block) return "malformed";
  const type = contentType(block);
  if (!type || !encodedAs(block, ENCODING)) return "malformed";
  if (typeof type === "string") return type;
  return type.type === "text/plain" || type.type === "text/html" ? type.type : "unsupported";
}

/** multipart/alternative with exactly one plain text and one HTML part. */
function alternative(block: Block, params: Map<string, string>): "ok" | "unsupported" | "malformed" {
  const boundary = params.get("boundary");
  if (boundary === undefined || !BOUNDARY.test(boundary) || !encodedAs(block, IDENTITY)) return "malformed";
  const kinds = partsOf(block.body, boundary)?.map(textPart);
  if (!kinds || kinds.includes("malformed")) return "malformed";
  return kinds.sort().join() === "text/html,text/plain" ? "ok" : "unsupported";
}

/**
 * The reply headers of a raw draft from Google's MCP tools. The draft must be one simple text part, or multipart/alternative with one plain
 * text and one HTML part. "unsupported": it has a file, an image or another part. "malformed": Warden cannot read its structure.
 * The text of a part never counts.
 */
export function rawReplyHeaders(raw: string): ReplyHeaders | "unsupported" | "malformed" {
  const block = headerBlock(BASE64.test(raw) ? Buffer.from(raw, "base64").toString("utf8") : raw);
  if (!block) return "malformed";
  const { values } = block;
  const type = contentType(block);
  if (!values("from").length) return "malformed";
  if (typeof type === "string") return type;
  if (type && type.type !== "text/plain" && type.type !== "text/html") {
    const result = type.type === "multipart/alternative" ? alternative(block, type.params) : "unsupported";
    if (result !== "ok") return result;
  } else if (!encodedAs(block, ENCODING)) return "malformed";
  return { messageId: values("message-id"), inReplyTo: values("in-reply-to"), references: values("references") };
}
