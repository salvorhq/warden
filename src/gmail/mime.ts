import { createHash } from "node:crypto";
import emailAddresses from "email-addresses";
import { parseAddress } from "../messages/email/uri.js";
import { hiddenCharacter } from "./characters.js";

/** The exact content of one email. Warden stores it with the request, and it sends only this. Addresses have no display name. */
export interface EmailContent {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  /** Plain text. Lines end with "\n". */
  body: string;
  threadId: string | null;
  inReplyTo: string | null;
  references: string[];
  /** The Reply-To header of a draft that an update keeps, as its value reads. Absent: the email has none. */
  replyTo?: string;
}

export class EmailInputError extends Error {
  constructor(message: string) { super(message); this.name = "EmailInputError"; }
}

export const MAX_RECIPIENTS = 100;
export const MAX_SUBJECT = 500;
/** The text that one approval can show in full. */
export const MAX_BODY = 100_000;
/** One message ID (RFC 2822, 3.6.4): a dot-atom or a quoted local part, one "@", and a dot-atom or a [literal] domain. */
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const DOT_ATOM = `${ATOM}(?:\\.${ATOM})*`;
const MESSAGE_ID = new RegExp(`^<(?:${DOT_ATOM}|"[!#-;=?A-Z^-~\\[\\]]+")@(?:${DOT_ATOM}|\\[[!-;=?A-Z^-~]+\\])>$`);
const MAX_MESSAGE_ID = 502;
const isMessageId = (value: string): boolean => value.length <= MAX_MESSAGE_ID && MESSAGE_ID.test(value);
/**
 * Every message ID in a header, for a lookup only, never for a header that goes out. A header that is not valid (exactMessageIds) can
 * still give the IDs that Warden can read. An ID in a comment never counts, because a comment is not a part of the value.
 */
export const messageIds = (header: string): string[] => exactMessageIds(header) ?? recoveredIds(header);
/** The valid message IDs outside the comments of a header that is not valid. A comment without an end goes on to the end of the header. */
function recoveredIds(header: string): string[] {
  const ids: string[] = [];
  const bracketed = /<[^<>]*>/y;
  const quoted = /"(?:[^"\\]|\\[^])*"/y;
  let depth = 0;
  // After one quote without an end, no other one has an end either.
  let quotes = true;
  for (let at = 0; at < header.length;) {
    if (depth) {
      if (header[at] === "\\") at++;
      else if (header[at] === "(") depth++;
      else if (header[at] === ")") depth--;
      at++;
      continue;
    }
    bracketed.lastIndex = at;
    const id = header[at] === "<" ? bracketed.exec(header)?.[0] : undefined;
    if (id !== undefined && isMessageId(id)) { ids.push(id); at += id.length; continue; }
    if (header[at] === '"' && quotes) {
      // A bracket in a quoted text starts no comment.
      quoted.lastIndex = at;
      const text = quoted.exec(header)?.[0];
      if (text !== undefined) { ids.push(...(text.match(/<[^<>]*>/g) ?? []).filter(isMessageId)); at += text.length; continue; }
      quotes = false;
    }
    if (header[at] === "(") depth++;
    at++;
  }
  return ids;
}
const CONTROL = /\p{Cc}/u;
/** The approval must show the exact text that goes out. So Warden refuses each character that is not in the allowlist. */
function readable(label: string, value: string, where: "line" | "subject" | "text"): void {
  const hidden = hiddenCharacter(value, where);
  if (hidden) throw new EmailInputError(`${label} has a character that the approval cannot show (${hidden}). Remove control characters, invisible characters, special spaces, and joiners that are not a part of an emoji.`);
}

/** One header value on one line. A line break here could add a header. */
function headerText(label: string, value: string, max: number, where: "line" | "subject" = "line"): string {
  if (CONTROL.test(value)) throw new EmailInputError(`${label} must be one line without control characters.`);
  readable(label, value, where);
  if (value.length > max) throw new EmailInputError(`${label} can have at most ${max} characters.`);
  return value;
}

/** Checked addresses without display names, each one time. A name such as "Your bank" must not hide the address in the prompt. */
export function recipients(label: string, values: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const value of values ?? []) {
    if (typeof value !== "string") throw new EmailInputError(`${label} needs email addresses.`);
    const address = parseAddress(headerText(label, value, 400))?.address;
    if (!address) throw new EmailInputError(`${label} has an invalid email address. Give one address in each entry, such as name@bank.example.`);
    if (!out.includes(address)) out.push(address);
  }
  return out;
}

/** The approval cannot show a space at an end of the subject, so Warden refuses it. A no-break space is a space here. */
export function subjectText(value: string): string {
  const subject = headerText("The subject", value, MAX_SUBJECT, "subject");
  if (subject.trim() !== subject) throw new EmailInputError("The subject cannot start or end with a space.");
  return subject;
}

/** The end of the white space and the comments (CFWS of RFC 5322) that start at `at`. A comment can hold comments. null: a comment is not valid. */
function skipCfws(header: string, at: number): number | null {
  // Folding white space (3.2.2): a line break counts only with a space or a tab after it.
  const fws = /(?:[ \t]|\r\n[ \t])+/y;
  // The text of a comment without its brackets: printable ASCII, or a character after a backslash.
  const commentText = /(?:[!-'*-[\]-~]|\\[ -~\t])+/y;
  const skip = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const found = pattern.exec(header);
    if (found) at += found[0].length;
    return !!found;
  };
  for (let depth = 0; ;) {
    if (skip(fws)) continue;
    if (header[at] === "(") { depth++; at++; }
    else if (!depth) return at;
    else if (header[at] === ")") { depth--; at++; }
    else if (!skip(commentText)) return null;
  }
}

/**
 * Every message ID of a header that must stay as it is, or [] when the message does not have the header (null).
 * null: the header has no message ID, or it has other text than RFC 5322 permits. Then Warden cannot keep it intact.
 */
export function exactMessageIds(header: string | null): string[] | null {
  if (header === null) return [];
  const ids: string[] = [];
  for (let at = 0; ;) {
    const next = skipCfws(header, at);
    if (next === null) return null;
    if (next === header.length) return ids.length ? ids : null;
    const end = header.indexOf(">", next) + 1;
    const id = header.slice(next, end);
    if (!end || !isMessageId(id)) return null;
    ids.push(id);
    at = end;
  }
}

export function bodyContent(value: string): string {
  const text = value.replace(/\r\n/g, "\n");
  readable("The body", text, "text");
  if (text.length > MAX_BODY) throw new EmailInputError(`The body can have at most ${MAX_BODY} characters.`);
  return text;
}

export function checkEmail(email: EmailContent, sends: boolean): EmailContent {
  const count = email.to.length + email.cc.length + email.bcc.length;
  if (sends && !count) throw new EmailInputError("Give at least one recipient.");
  if (count > MAX_RECIPIENTS) throw new EmailInputError(`An email can have at most ${MAX_RECIPIENTS} recipients.`);
  return email;
}

/** The subject without its reply and forward prefixes, for a comparison. Upper case and repeated spaces do not count. */
export function threadSubject(subject: string): string {
  return subject.replace(/[\p{Cc}\s]+/gu, " ").trim().replace(/^(?:(?:re|fwd?)\s*:\s*)+/i, "").toLowerCase();
}

/** The hash of the exact approved content. The key order is fixed here, so the same content always gives the same hash. */
export function emailHash(e: EmailContent): string {
  return createHash("sha256").update(JSON.stringify(["warden-email-1", e.from, e.to, e.cc, e.bcc, e.subject, e.body, e.threadId, e.inReplyTo, e.references,
    ...(e.replyTo === undefined ? [] : [e.replyTo])])).digest("hex");
}

const ASCII = /^[\x20-\x7e]*$/;
/** RFC 2047. An ASCII subject that looks like an encoded word is encoded too, so the reader sees the approved text. */
const encodedSubject = (subject: string): string => ASCII.test(subject) && !subject.includes("=?") ? subject : encodedWords(subject);
function encodedWords(subject: string): string {
  const words: string[] = [];
  let chunk = "";
  for (const char of subject) {
    // 39 bytes give 52 base64 characters. With the frame and "Subject: ", the line stays below 76.
    if (Buffer.byteLength(chunk + char) > 39) { words.push(chunk); chunk = ""; }
    chunk += char;
  }
  words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`).join("\r\n ");
}

const unfolded = (header: string): string => header.replace(/\r?\n(?=[ \t])/g, "");
/**
 * A Reply-To value of an existing draft on one line. undefined: the draft has none. A tab right after a comma or right before
 * a "<" only separates, so it reads as a space. Every other tab stays, and replyToHeader refuses it: it is a part of a name,
 * an address or a comment.
 */
export function replyToValue(header: string): string | undefined {
  const value = unfolded(header).replace(/^[ \t]+|(?<![ \t])[ \t]+$/g, "");
  const spaced = value.includes("(") ? value
    : value.replace(/"(?:\\.|[^"\\])*"|[ \t]+/g, (part, at: number) =>
      !part.startsWith('"') && (value[at - 1] === "," || value[at + part.length] === "<") ? part.replace(/\t/g, " ") : part);
  return spaced || undefined;
}

/** An address that can stay as it is written: a dot-atom or a quoted local part, and a dot-atom or a [literal] domain. ASCII only. */
const EXACT_ADDRESS = `(?:${DOT_ATOM}|"(?:[ !#-[\\]-~]|\\\\[ -~])*")@(?:${DOT_ATOM}|\\[[!-Z^-~]*\\])`;
/** One address of a list with the comma or the end after it: a quoted or a plain name before <address>, or the address alone. */
const EXACT_MAILBOX = ` *(?:("(?:\\\\.|[^"\\\\])*" *|(?:[^ "<>(),:;@\\\\][^"<>(),:;@\\\\]*)?)< *(${EXACT_ADDRESS}) *>|(${EXACT_ADDRESS})) *(,|$)`;
/** `source`: the name as the header writes it, with its quotes. `name`: the name that a reader sees, with every space. "": no name. */
interface Mailbox { source: string; name: string; address: string }
/** The exact names and addresses. null: Warden cannot tell exactly what one of them is. A parser would drop quotes and spaces. */
function mailboxes(value: string): Mailbox[] | null {
  const out: Mailbox[] = [];
  const next = new RegExp(EXACT_MAILBOX, "uy");
  for (;;) {
    const found = next.exec(value);
    if (!found) return null;
    const source = (found[1] ?? "").replace(/ +$/, "");
    out.push({ source, name: source.startsWith('"') ? source.slice(1, -1).replace(/\\(.)/gu, "$1") : source, address: found[2] ?? found[3]! });
    if (!found[4]) return out;
  }
}
/** The names and addresses for a comparison. The encoded words of Warden read as their text. */
const readBack = (header: string): string => JSON.stringify(mailboxes(unfolded(header))?.map(({ name, address }) => [
  name.replace(/\?= =\?/g, "?==?").replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_m, word: string) => Buffer.from(word, "base64").toString("utf8")), address]));

/**
 * The Reply-To header with the same names and addresses. ASCII stays as it is, with line breaks after the commas.
 * Gmail can give a name as Unicode, so such a name becomes an encoded word again. Throws when the header cannot stay the same.
 */
export function replyToHeader(value: string): string {
  const refuse = (): never => { throw new EmailInputError("Warden cannot keep the Reply-To header of this draft as it is. The owner can change the draft in Gmail."); };
  if (CONTROL.test(value) || hiddenCharacter(value, "line")) return refuse();
  if (!emailAddresses.parseAddressList({ input: value, partial: false, strict: false, rfc6532: true })?.length) return refuse();
  let header: string;
  if (ASCII.test(value)) {
    header = value.replace(/, /g, ",\r\n ");
    if (unfolded(header) !== value) return refuse();
  } else {
    // A group, a comment or an encoded word next to Unicode text would not come back the same.
    const list = value.includes("=?") ? null : mailboxes(value);
    if (!list) return refuse();
    header = list.map(({ source, name, address }) => source ? `${ASCII.test(name) ? source : encodedWords(name)}\r\n <${address}>` : address).join(",\r\n ");
    // The header that goes out must read as the one that the owner approved.
    if (readBack(header) !== JSON.stringify(list.map(({ name, address }) => [name, address]))) return refuse();
  }
  // RFC 5322, 2.1.1: a line has at most 998 characters.
  return header.split("\r\n").some((line) => line.length > 900) ? refuse() : header;
}

/** The RFC 5322 (RFC 2822) date-time in UTC, such as "Thu, 15 Oct 2026 12:00:00 +0000". */
export const mailDate = (at: Date): string => at.toUTCString().replace(/GMT$/, "+0000");

/** The RFC 5322 message. The body is base64, so no line of it can act as MIME. `now`: the time of the Date header. */
export function buildMime(e: EmailContent, now: Date = new Date()): string {
  const list = (values: string[]) => values.join(",\r\n ");
  const headers = [
    `Date: ${mailDate(now)}`,
    `From: ${e.from}`,
    ...(e.replyTo === undefined ? [] : [`Reply-To: ${replyToHeader(e.replyTo)}`]),
    ...(e.to.length ? [`To: ${list(e.to)}`] : []),
    ...(e.cc.length ? [`Cc: ${list(e.cc)}`] : []),
    ...(e.bcc.length ? [`Bcc: ${list(e.bcc)}`] : []),
    `Subject: ${encodedSubject(e.subject)}`,
    ...(e.inReplyTo ? [`In-Reply-To: ${e.inReplyTo}`] : []),
    ...(e.references.length ? [`References: ${e.references.join("\r\n ")}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  const body = Buffer.from(e.body.replace(/\n/g, "\r\n"), "utf8").toString("base64").replace(/.{76}(?=.)/g, "$&\r\n");
  return `${headers.join("\r\n")}\r\n\r\n${body}\r\n`;
}

export const rawMessage = (e: EmailContent, now?: Date): string => Buffer.from(buildMime(e, now), "utf8").toString("base64url");
