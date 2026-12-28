import { createHash } from "node:crypto";
import { withNames } from "./characters.js";
import { MAX_VERSIONS, type MailBody, type MailFile, type MailView } from "./api.js";
import { htmlToExactText } from "./html.js";
import type { EmailContent } from "./mime.js";

/** What the owner reads before a Gmail change. The surfaces show each part in full. The values are text of third parties and of the agent. */
export interface GmailCard {
  headline: string;
  rows: Array<{ label: string; value: string }>;
  /** Longer texts, each with its line breaks. The body of the email is the first one. */
  blocks: Array<{ label: string; value: string }>;
}
/** The card of a Gmail request on its owner summary. A symbol keeps it out of the printed JSON, which has the same text in `question`. */
export const GMAIL_CARD = Symbol("gmail card");
declare module "../application/connector.js" {
  interface OwnerSummary { [GMAIL_CARD]?: GmailCard }
}

/** Every character that is not in the allowlist gets a visible name. An email that Warden sends has no such character, so its text stays as it is. */
export const visible = (text: string): string => withNames(text.replace(/\r\n?/g, "\n"));
/** One line of the prompt. A line break in it is visible, so it cannot start another line. */
export const visibleLine = (text: string): string => visible(text).replace(/[\n\t]/g, " ");

const NONE = "(none)";
export const listed = (addresses: readonly string[]): string => addresses.length ? addresses.join(", ") : NONE;
const orNone = (text: string): string => text.trim() ? visibleLine(text) : NONE;
/** An empty text has its state in the label and no value. So it never looks like a text such as "(empty)" or "(no subject)". */
const orEmpty = (label: string, value: string): { label: string; value: string } => ({ label: value ? label : `${label} (empty)`, value });
const plain = (text: string): string => text.replace(/\s+/g, " ").trim();
const sizeWords = (size: number | null): string => size === null ? "" : size < 1024 ? `, ${size} bytes` : size < 1024 * 1024 ? `, ${Math.round(size / 1024)} KB` : `, ${(size / 1024 / 1024).toFixed(1)} MB`;

export const attachmentWords = (files: readonly MailFile[]): string =>
  files.map((a) => `${visibleLine(a.name) || "(no name)"} (${visibleLine(a.type)}${sizeWords(a.size)})`).join("; ");

export const emailRows = (e: EmailContent): GmailCard["rows"] => [
  ...(e.replyTo === undefined ? [] : [{ label: "Reply-To", value: visibleLine(e.replyTo) }]),
  { label: "To", value: listed(e.to) }, { label: "Cc", value: listed(e.cc) }, { label: "Bcc", value: listed(e.bcc) },
  orEmpty("Subject", visibleLine(e.subject)),
];
export const emailBody = (e: EmailContent): GmailCard["blocks"] => [orEmpty("Body", visible(e.body))];

/** The message or draft as Gmail holds it: every address with its name, as its header gives it. */
export function mailRows(mail: MailView, draft: boolean): GmailCard["rows"] {
  return [
    { label: "From", value: orNone(mail.from) },
    ...(draft && mail.replyTo ? [{ label: "Reply-To", value: orNone(mail.replyTo) }] : []),
    { label: "To", value: orNone(mail.to) },
    { label: "Cc", value: orNone(mail.cc) }, { label: "Bcc", value: orNone(mail.bcc) },
    orEmpty("Subject", visibleLine(mail.subject)),
    ...(mail.date && !draft ? [{ label: "Date", value: visibleLine(mail.date) }] : []),
    ...(mail.attachments.length ? [{ label: "Attachments", value: attachmentWords(mail.attachments) }] : []),
  ];
}
/** What an update of a draft replaces: each recipient list that the draft has, and its subject. */
export const oldRows = (mail: MailView): GmailCard["rows"] => [
  { label: "Old To", value: orNone(mail.to) },
  ...(mail.cc.trim() ? [{ label: "Old Cc", value: orNone(mail.cc) }] : []),
  ...(mail.bcc.trim() ? [{ label: "Old Bcc", value: orNone(mail.bcc) }] : []),
  orEmpty("Old subject", visibleLine(mail.subject)),
];
/**
 * The text of one part. `source`: the hash of its HTML or text. `pre`: its HTML has a <pre> or another element that keeps spaces.
 * `cut`: the text is longer than the limit, and `value` is its start.
 */
interface Leaf { value: string; source: string; html: boolean; pre: boolean; cut: boolean }
/** One text that a mail reader can show for the whole body: independent parts, one after the other. An empty part adds no line. */
type Version = Leaf[];
/** The start of a text, without a half character at its end. */
export const start = (text: string, max: number): string => text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/, "");
const leaf = (body: { kind: "text" | "html"; value: string }, max: number): Version => {
  const html = body.kind === "html";
  const source = body.value.replace(/\r\n?/g, "\n");
  const text = html ? htmlToExactText(source) : source;
  return text ? [{ value: start(text, max), cut: text.length > max, source: createHash("sha256").update(source).digest("hex"), html, pre: html && /<(?:pre|listing|textarea|xmp)[\s/>]/i.test(body.value) }] : [];
};
const textOf = (version: Version): string => version.map((part) => part.value).join("\n");
const hasHtml = (version: Version): boolean => version.some((part) => part.html);
/** Every text that a reader can show, with the plain text first. Each part of the body is in at least one of them. */
function versions(body: MailBody, max: number): Version[] {
  if ("value" in body) return [leaf(body, max)];
  const parts = body.parts.map((part) => versions(part, max));
  // An email with more versions than this is not complete (viewOf), and the approval says so.
  if (body.kind === "alternatives") return parts.flat().sort((a, b) => Number(hasHtml(a)) - Number(hasHtml(b))).slice(0, MAX_VERSIONS);
  return Array.from({ length: Math.max(...parts.map((part) => part.length)) }, (_, i) => parts.flatMap((part) => part[Math.min(i, part.length - 1)]!));
}
/** The one text for a forward. Of real alternatives, the last plain text that is not blank, or else the last other one. */
function chosen(body: MailBody): Version {
  if ("value" in body) return leaf(body, Infinity);
  const parts = body.parts.map(chosen);
  if (body.kind === "sequence") return parts.flat();
  const filled = parts.filter((part) => textOf(part).trim());
  return filled.filter((part) => !hasHtml(part)).at(-1) ?? filled.at(-1) ?? parts[0]!;
}

/**
 * Only a text and its HTML can differ in spaces and line breaks and still be the same, because HTML has its own layout.
 * Two plain texts and a <pre> are the same only when every character is. Two HTML texts are the same only when their HTML is.
 */
const alike = (a: Leaf, b: Leaf): boolean => a.html === b.html ? a.source === b.source : a.pre || b.pre ? a.value === b.value : plain(a.value) === plain(b.value);
function same(a: Version, b: Version): boolean {
  if (a.length === b.length) return a.every((part, i) => alike(part, b[i]!));
  // Other parts, such as one text next to an HTML of two parts. The rule above needs one kind on each side.
  const whole = (version: Version): Leaf => ({ value: textOf(version), source: JSON.stringify(version.map((part) => part.source)), html: hasHtml(version), pre: version.some((part) => part.pre), cut: version.some((part) => part.cut) });
  const oneKind = (version: Version) => version.every((part) => part.html === hasHtml(version));
  return oneKind(a) && oneKind(b) ? alike(whole(a), whole(b)) : !(hasHtml(a) && hasHtml(b)) && textOf(a) === textOf(b);
}

/**
 * The versions that the owner must see. A version with the same characters as an earlier one goes. A difference in layout
 * only counts as the same just between one text and one HTML. With a third version, one that looks like the text could
 * hide that two others differ. Of two or more HTML versions that are not identical, the owner sees every one.
 */
function distinct(all: Version[]): Version[] {
  // Spaces and line breaks alone are text too. The owner sees them, not the word "empty".
  const filled = all.filter((version) => version.length);
  const kinds = [...new Map(filled.map((version) => [JSON.stringify(version.map((part) => [part.source, part.html])), version])).values()];
  if (kinds.length === 2 && same(kinds[0]!, kinds[1]!)) return [kinds[0]!];
  if (kinds.filter(hasHtml).length > 1) return kinds;
  const known = new Set<string>();
  return kinds.filter((version) => { const text = textOf(version); return !known.has(text) && known.add(text); });
}

const htmlIn = (body: MailBody | null): boolean => !!body && ("value" in body ? body.kind === "html" : body.parts.some(htmlIn));
const RENDERED = "rendered from HTML";

/**
 * A mail can hold a text version and an HTML version. The reader sees one of them, so the owner sees both when they differ.
 * The text of an HTML part is a rendering without CSS, and its label says so. All blocks together have at most `max` characters.
 * `cut`: a version has more text than that, also one that is not shown. The label of a cut block says so too.
 */
export function mailBlocks(mail: MailView, max: number, name = "Body"): { blocks: GmailCard["blocks"]; cut: boolean } {
  const all = mail.body ? versions(mail.body, max) : [];
  let cut = all.some((version) => version.some((part) => part.cut) || visible(textOf(version)).length > max);
  const label = (first: boolean, ...notes: string[]) => `${name}${first ? "" : " in another version"}${notes.length ? ` (${notes.join(", ")})` : ""}`;
  let left = max;
  const blocks = distinct(all).map((version, i) => {
    const text = visible(textOf(version));
    const value = start(text, left);
    left -= value.length;
    const short = value.length < text.length || version.some((part) => part.cut);
    cut ||= short;
    return { label: label(!i, ...(hasHtml(version) ? [RENDERED] : []), ...(!value ? ["not shown"] : short ? [`cut to ${value.length.toLocaleString("en-US")} characters`] : [])), value };
  });
  return { cut, blocks: blocks.length ? blocks : [{ label: label(true, ...(htmlIn(mail.body) ? [RENDERED] : []), mail.complete ? "empty" : "not shown"), value: "" }] };
}
/** The whole text for a forward. `html`: a part of it is rendered from HTML. */
export function originalText(mail: MailView): { text: string; html: boolean } {
  const version = mail.body ? chosen(mail.body) : [];
  return { text: textOf(version), html: hasHtml(version) };
}

/**
 * The card as text, for the local command and the form of an agent client. Each line of a body starts with "| ", so text of
 * an email cannot look like a line of Warden. A label without a colon has no value.
 */
export function cardText(card: GmailCard): string {
  return [card.headline, ...card.rows.map((row) => row.value ? `${row.label}: ${row.value}` : row.label),
    ...card.blocks.flatMap((block) => !block.value ? [block.label] : [`${block.label}:`, ...block.value.split("\n").map((line) => `| ${line}`)])].join("\n");
}
