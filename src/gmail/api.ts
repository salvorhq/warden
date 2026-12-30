import { createHash } from "node:crypto";
import emailAddresses from "email-addresses";
import { z } from "zod";
import { waitFor } from "../google/wait.js";
import { base64UrlBytes, decodeTextPart } from "../messages/email/body.js";
import { normalizeAddress } from "../messages/email/uri.js";
import { SourceUnavailableError } from "../messages/types.js";
import { hiddenCharacter } from "./characters.js";
import { contentTypeOf, isSimpleText, rawPart } from "./raw.js";

/** The reasons of a 403 that mean "too many requests now". Every other 403 is a refusal that a retry does not change. */
const LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "dailyLimitExceeded"]);

/** A read waits this long at most, and then tries one more time. Google's longer waits go to the agent. */
const MAX_INLINE_WAIT_MS = 2000;

/** An HTTP error of Gmail. `limited`: a rate limit, so a later try can work. `retryAfterMs`: the wait that Google asked for. */
export class GmailHttpError extends SourceUnavailableError {
  constructor(status: number, readonly limited: boolean, readonly retryAfterMs: number | null) {
    super(`Gmail HTTP ${status}`, { status });
    this.name = "GmailHttpError";
  }
}

/** Gmail answered HTTP 401 to a write, so it made no change, and the check before the second try failed. `cause`: why. */
export class NotSentError extends Error {
  constructor(cause: unknown) { super("Gmail made no change.", { cause }); this.name = "NotSentError"; }
}

/** The whole wait of a Retry-After header: seconds or a date. null: no header, or one that Warden cannot read. */
function retryAfter(value: string | null): number | null {
  if (value === null) return null;
  const text = value.trim();
  const ms = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

const errorSchema = z.object({ error: z.object({ status: z.string().optional(), errors: z.array(z.object({ reason: z.string().optional() })).optional() }) });
export async function httpError(res: Response): Promise<GmailHttpError> {
  let limited = res.status === 429;
  if (res.status === 403) {
    const parsed = errorSchema.safeParse(await res.json().catch(() => null));
    if (parsed.success) {
      const { status, errors = [] } = parsed.data.error;
      limited = status === "RESOURCE_EXHAUSTED" || errors.some((e) => e.reason !== undefined && LIMIT_REASONS.has(e.reason));
    }
  } else await res.body?.cancel();
  return new GmailHttpError(res.status, limited, retryAfter(res.headers.get("retry-after")));
}

/** The ID of a Gmail message, draft, thread or label. */
export const GMAIL_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** One MIME part, as Gmail gives it with format=full. */
export interface Part {
  partId?: string; mimeType?: string; filename?: string; headers?: Array<{ name: string; value: string }>;
  body?: { size?: number; data?: string; attachmentId?: string }; parts?: Part[];
}
const partSchema: z.ZodType<Part> = z.lazy(() => z.object({
  partId: z.string().optional(), mimeType: z.string().optional(), filename: z.string().optional(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
  body: z.object({ size: z.number().nonnegative().optional(), data: z.string().optional(), attachmentId: z.string().optional() }).optional(),
  parts: z.array(partSchema).optional(),
}));
const id = z.string().regex(GMAIL_ID);
const messageSchema = z.object({ id, threadId: id, labelIds: z.array(z.string()).optional(), snippet: z.string().optional(), payload: partSchema.optional() });
const draftSchema = z.object({ id, message: messageSchema });
const sentSchema = z.object({ id, threadId: id, labelIds: z.array(z.string()).optional() });
const rawDraftSchema = z.object({ id, message: z.object({ id, threadId: id, raw: z.string().min(1) }) });
const savedDraftSchema = z.object({ id, message: z.object({ id, threadId: id }) });

/**
 * The text parts that a mail reader can show, in the order of the message. `alternatives`: versions of one content, and a
 * reader shows one of them (RFC 2046, 5.1.4). `sequence`: independent parts, and a reader shows all of them.
 */
export type MailBody = { kind: "text" | "html"; value: string } | { kind: "sequence" | "alternatives"; parts: MailBody[] };
/** The approval shows each version of a body in full. A message with more versions than this is not a usual email. */
export const MAX_VERSIONS = 10;
/** More emails than this with one Message-ID: Warden cannot tell which one is the original. */
export const MAX_MATCHES = 5;
const versionCount = (body: MailBody): number => "value" in body ? 1
  : body.parts.map(versionCount).reduce((a, b) => body.kind === "alternatives" ? a + b : Math.max(a, b), 0);

export interface MailFile { name: string; type: string; size: number | null }
/** One message or draft, as Gmail holds it now. Only the owner sees it, in the approval prompt. It never goes to the agent. */
export interface MailView {
  id: string;
  threadId: string;
  labelIds: string[];
  snippet: string;
  /** The header values as Gmail gives them. A missing header is "". */
  from: string; replyTo: string; to: string; cc: string; bcc: string; subject: string; date: string;
  /** null: the message does not have the header. "" is a header without a value. */
  messageId: string | null; inReplyTo: string | null; references: string | null;
  /** Every address in the headers that can name a person (PERSON_HEADERS). null: Warden cannot read one of them, so no rule can judge the people. */
  people: string[] | null;
  /** true: Warden can read these headers, and they name at least one person. Otherwise the answer does not say who is in the message. */
  addressed: boolean;
  /** null: the message has no text part that Warden can show. */
  body: MailBody | null;
  attachments: MailFile[];
  /** The text parts that have a file name, or a type that Warden cannot show, and that are not attachments. They belong to the body. */
  inlineFiles: MailFile[];
  /** false: a text part of the body is missing or unreadable, so Warden cannot show all of it. */
  complete: boolean;
  /** true: a text part has a charset that Warden does not support, or bytes that are not valid in its charset. */
  unreadable: boolean;
  /** true: one plain text without a file name and without another part. Warden sends a draft with this structure only (isSimpleText). */
  simple: boolean;
  /** The first character of a header or of the body that the approval cannot show, such as "U+200B". null: there is none. */
  hidden: string | null;
  /** true: Gmail gave no content or no headers, so nothing says which email this is. */
  missing: boolean;
  /** sha256 of the message ID, the thread and every part. A change to a draft gives another message ID and another hash. */
  hash: string;
}
export interface GmailLabel { id: string; name: string; type: string }
/** One message of a thread. `people`, `addressed` and `messageId`: as in MailView. */
export interface ThreadMessage { id: string; labelIds: string[]; people: string[] | null; addressed: boolean; messageId: string | null }
export interface SentMessage { id: string; threadId: string; labelIds: string[] }
/** The exact RFC 5322 message of a draft, as base64url. Gmail gives a changed draft another `messageId`. */
export interface RawDraft { raw: string; messageId: string; threadId: string }
/** Reads a message, a draft or a thread. For a write, each read uses the token of the write that comes next. */
export interface WriteReads {
  message: (messageId: string) => Promise<MailView | null>;
  draft: (draftId: string) => Promise<MailView | null>; rawDraft: (draftId: string) => Promise<RawDraft | null>;
  thread: (threadId: string) => Promise<ThreadMessage[] | null>;
  /** The IDs of the emails that Gmail finds for a Message-ID, also in Spam and Trash. The caller compares the Message-ID again. null: too many. */
  byMessageId: (messageId: string) => Promise<string[] | null>;
}
export type WriteCheck<T> = (reads: WriteReads) => Promise<T>;
export interface SavedDraft { id: string; messageId: string; threadId: string }

/** The addresses in one header. null: Warden cannot read it. Unlike the search path, a name can have any Unicode letter. */
export function headerAddresses(raw: string): string[] | null {
  if (!raw.trim()) return [];
  const parsed = emailAddresses.parseAddressList({ input: raw, partial: false, strict: false, rfc6532: true });
  if (!parsed) return null;
  const out: string[] = [];
  for (const node of parsed) for (const mailbox of node.type === "group" ? node.addresses : [node]) {
    const address = normalizeAddress(mailbox.address);
    if (!address) return null;
    out.push(address);
  }
  return [...new Set(out)];
}

/**
 * The people in one header, for the rules only. Also an address that is valid but unusual, such as "user name"@example.org. No
 * address rule can name it, but the rules for its domain apply, so it must count. null: Warden cannot read the header.
 */
export function headerPeople(raw: string): string[] | null {
  if (!raw.trim()) return [];
  const parsed = emailAddresses.parseAddressList({ input: raw, partial: false, strict: false, rfc6532: true });
  if (!parsed) return null;
  const people = parsed.flatMap((node) => node.type === "group" ? node.addresses : [node]).map((mailbox) => {
    const domain = normalizeAddress(`x@${mailbox.domain}`)?.slice(2);
    return normalizeAddress(mailbox.address) ?? (domain && mailbox.local ? `${mailbox.local.toLowerCase()}@${domain}` : null);
  });
  return people.includes(null) ? null : [...new Set(people as string[])];
}

/** The addresses in the From, Reply-To, To, Cc and Bcc headers of a raw message, for a comparison with the view that the owner sees. */
function rawAddresses(raw: string): Array<string[] | null> {
  const source = Buffer.from(raw, "base64url").toString("utf8");
  const head = source.split(/\r?\n\r?\n/, 1)[0]!.replace(/\r?\n(?=[ \t])/g, "").split(/\r?\n/);
  return ["from", "reply-to", "to", "cc", "bcc"].map((name) =>
    headerAddresses(head.filter((line) => line.slice(0, line.indexOf(":")).trim().toLowerCase() === name).map((line) => line.slice(line.indexOf(":") + 1).trim()).join(", ")));
}
/** True when `content` is the draft of `view`: the same message, and the same people in each header. */
export function sameDraft(view: MailView, content: RawDraft): boolean {
  if (content.messageId !== view.id || content.threadId !== view.threadId) return false;
  const shown = [view.from, view.replyTo, view.to, view.cc, view.bcc].map(headerAddresses);
  return rawAddresses(content.raw).every((list, i) => list !== null && shown[i] !== null && [...list].sort().join() === [...shown[i]!].sort().join());
}

/** The type of a Content-Disposition value in lower case, without its parameters and its comments (RFC 5322, 3.2.2). A comment can hold comments. */
function dispositionType(value: string): string {
  let text = "";
  let depth = 0;
  for (let at = 0; at < value.length; at++) {
    const char = value[at]!;
    if (depth && char === "\\") at++;
    else if (char === "(") { depth++; text += " "; }
    else if (depth) { if (char === ")") depth--; }
    else if (char === ";") break;
    else text += char;
  }
  return /[^\s",]+/.exec(text)?.[0].toLowerCase() ?? "";
}
/**
 * True when the part says that it is an attachment, with or without a file name. One such header is enough, also next to
 * another one. A mail reader shows a text without that word in the body (RFC 2183).
 */
const saysAttachment = (part: Part): boolean =>
  (part.headers ?? []).some((h) => h.name.toLowerCase() === "content-disposition" && dispositionType(h.value) === "attachment");

/** Every address of the lists, one time. null: Warden cannot read one of the lists. */
export const allPeople = (lists: ReadonlyArray<string[] | null>): string[] | null =>
  lists.some((list) => list === null) ? null : [...new Set(lists.flat() as string[])];

/** The draft as its exact bytes hold it. null: Warden cannot tell exactly what a mail reader shows. */
export function rawView(content: RawDraft): MailView | null {
  const read = rawPart(content.raw);
  if (!read) return null;
  const view = viewOf({ id: content.messageId, threadId: content.threadId, payload: read.part });
  return { ...view, hidden: view.hidden ?? read.hidden };
}

/** The headers that the approval shows as one line. */
const SHOWN_HEADERS: ReadonlySet<string> = new Set(["from", "reply-to", "to", "cc", "bcc", "subject"]);
/** The character policy of a header. Only a subject can have each emoji and a no-break space. */
const headerKind = (name: string): "subject" | "line" | "header" => name === "subject" ? "subject" : SHOWN_HEADERS.has(name) ? "line" : "header";
/**
 * The headers that can name a person. This is the one list for the deny rules and for the check that a message is complete.
 * Each sent or received message has an address in at least one of them.
 */
const PERSON_HEADERS: ReadonlySet<string> = new Set(["from", "to", "cc", "bcc", "reply-to", "sender", "delivered-to"]);
function viewOf(m: z.infer<typeof messageSchema>): MailView {
  const headers = m.payload?.headers ?? [];
  const header = (name: string) => headers.filter((h) => h.name.toLowerCase() === name).map((h) => h.value).join(", ");
  // Each header on its own: two broken headers cannot become one that Warden can read.
  const people = allPeople(headers.filter((h) => PERSON_HEADERS.has(h.name.toLowerCase())).map((h) => headerPeople(h.value)));
  const maybe = (name: string) => headers.some((h) => h.name.toLowerCase() === name) ? header(name) : null;
  const attachments: MailFile[] = []; const inlineFiles: MailFile[] = [];
  const tree: unknown[] = [];
  // A message without a payload has no body to show.
  let complete = m.payload !== undefined;
  let unreadable = false;
  let hidden: string | null = null;
  /** The text of the part, or null when it has none to show. */
  const walk = (part: Part, shown: boolean): MailBody | null => {
    const type = (part.mimeType ?? "").toLowerCase();
    tree.push([part.partId ?? null, type, part.filename ?? "", part.body?.size ?? null, (part.headers ?? []).map((h) => [h.name, h.value]), part.body?.data ?? null]);
    hidden ??= hiddenCharacter(part.filename ?? "", "line");
    // Only a header that the approval does not show can have a tab, such as one between two parameters.
    for (const h of part.headers ?? []) hidden ??= hiddenCharacter(h.value, headerKind(h.name.toLowerCase()));
    const kind = type === "text/plain" ? "text" : type === "text/html" ? "html" : null;
    let body: MailBody | null = null;
    const container = type.startsWith("multipart/");
    // Also the whole message can say that it is an attachment. Its parts are then not the body.
    if (container && shown && saysAttachment(part)) {
      attachments.push({ name: part.filename ?? "", type, size: null });
      shown = false;
    }
    if (shown && !container) {
      const file: MailFile = { name: part.filename ?? "", type: type || "unknown", size: part.body?.size ?? null };
      // A part without a type can be a text. A text without a name stays in the body when Warden can show it.
      const textual = !type || type.startsWith("text/");
      const attached = !textual || saysAttachment(part);
      if (!attached && (part.filename || !kind)) inlineFiles.push(file);
      if (attached) attachments.push(file);
      // The mail reader can show this text, and the approval cannot.
      else if (!kind) complete = false;
      else if (part.parts?.length) complete = false;
      else if (part.body?.data) {
        const bytes = base64UrlBytes(part.body.data);
        if (bytes === null || part.body.size !== undefined && part.body.size !== bytes.length) complete = false;
        else {
          const declared = contentTypeOf(part);
          const decoded = declared && decodeTextPart(part.body.data, declared.charset);
          if (decoded === null) { complete = false; unreadable = true; } else {
            body = { kind, value: decoded };
            // The decoder drops a byte order mark, and the bytes that go out still have it.
            hidden ??= /^(?:efbbbf|feff|fffe)/.test(bytes.subarray(0, 3).toString("hex")) ? "U+FEFF" : hiddenCharacter(decoded.replace(/\r\n/g, "\n"));
          }
        }
      } else if (part.body?.attachmentId || (part.body?.size ?? 0) > 0) complete = false;
      else if (part.body?.data !== undefined) body = { kind, value: "" };
      // Gmail gives an empty text the size 0. Without a size and without data, the text is missing.
      else if (part.body?.size === undefined) complete = false;
    }
    // A container has parts and no data of its own. Otherwise a part of the message is missing.
    if (shown && container && (!part.parts?.length || part.body?.data || part.body?.attachmentId || (part.body?.size ?? 0) > 0)) complete = false;
    // An attached email is one attachment. Its own parts count in the hash only.
    const parts = (part.parts ?? []).map((child) => walk(child, shown && container)).filter((child) => child !== null);
    if (!shown || !container || !parts.length) return body;
    return parts.length === 1 ? parts[0]! : { kind: type === "multipart/alternative" ? "alternatives" : "sequence", parts };
  };
  let body: MailBody | null = null;
  // A message with no content type is plain text.
  const root = m.payload && (m.payload.mimeType ? m.payload : { ...m.payload, mimeType: "text/plain" });
  if (root) {
    body = walk(root, true);
    if (body && versionCount(body) > MAX_VERSIONS) complete = false;
  }
  return {
    id: m.id, threadId: m.threadId, labelIds: m.labelIds ?? [], snippet: m.snippet ?? "",
    from: header("from"), replyTo: header("reply-to"), to: header("to"), cc: header("cc"), bcc: header("bcc"), subject: header("subject"),
    date: header("date"), messageId: maybe("message-id"), inReplyTo: maybe("in-reply-to"), references: maybe("references"),
    people, addressed: !!people?.length,
    body, attachments, inlineFiles, complete, unreadable, simple: !!root && isSimpleText(root), hidden, missing: !headers.length,
    hash: createHash("sha256").update(JSON.stringify(["warden-draft-1", m.id, m.threadId, tree])).digest("hex"),
  };
}

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  // No status: after a write, this answer does not prove that Gmail made no change.
  if (!result.success) throw new SourceUnavailableError("Gmail returned an invalid answer.");
  return result.data;
}

/**
 * The Gmail calls of the write tools. There is no call that deletes a message for good.
 * `sending` runs right before a request that changes the mailbox. A write never repeats after a time-out, a lost
 * connection or a server error. It repeats one time after HTTP 401, because Gmail then did nothing.
 * `check` runs before each try, with the token of that try. So no token request comes between the check and the write.
 * It gives the body of the request. When it throws, the write ends there.
 */
export class GmailWriteApi {
  constructor(private readonly o: { base: string; bearer: () => Promise<string>; refresh: () => Promise<void>; fetchImpl: typeof fetch }) {}

  /** `fixed`: the token of the write that this read checks. With it, HTTP 401 goes to that write, which gets the new token. */
  private async request(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, sending?: () => void, check?: WriteCheck<unknown>, fixed?: string): Promise<unknown> {
    const renew = async () => {
      try { await this.o.refresh(); }
      catch (error) { throw new SourceUnavailableError("The Google sign-in failed.", { cause: error, status: 401 }); }
    };
    /** True after Gmail answered HTTP 401 to the write itself. */
    let refused = false;
    for (let attempt = 1; ; attempt++) {
      let token: string;
      try { token = fixed ?? await this.o.bearer(); }
      catch (error) {
        // The first request got HTTP 401, so Gmail made no change, also when the new token fails.
        if (attempt > 1) throw new SourceUnavailableError("The Google sign-in failed.", { cause: error, status: 401 });
        throw error;
      }
      if (check) {
        try { body = await check(this.reads(token)); }
        catch (error) {
          if (attempt === 1 && error instanceof GmailHttpError && error.status === 401) { await renew(); continue; }
          throw refused ? new NotSentError(error) : error;
        }
      }
      sending?.();
      let res: Response;
      try {
        res = await this.o.fetchImpl(`${this.o.base}${path}`, {
          method, redirect: "error", signal: AbortSignal.timeout(sending ? 60_000 : 30_000),
          headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json; charset=UTF-8" } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch (error) { throw new SourceUnavailableError("Gmail is not reachable.", { cause: error }); }
      if (res.status === 401 && attempt === 1 && fixed === undefined) {
        await res.body?.cancel();
        refused = true;
        await renew();
        continue;
      }
      if (res.status === 429 && attempt === 1 && !sending) {
        const wait = retryAfter(res.headers.get("retry-after")) ?? 1000;
        // A try before the end of the wait would ignore the limit of Google. The agent gets the whole wait.
        if (wait > MAX_INLINE_WAIT_MS) throw await httpError(res);
        await res.body?.cancel();
        await waitFor(wait);
        continue;
      }
      if (!res.ok) throw await httpError(res);
      if (method === "DELETE" || res.status === 204) { await res.body?.cancel(); return null; }
      try { return await res.json(); }
      catch (error) { throw new SourceUnavailableError("Gmail returned invalid JSON.", { cause: error }); }
    }
  }
  private async find(path: string, token?: string): Promise<unknown> {
    try { return await this.request("GET", path, undefined, undefined, undefined, token); }
    catch (error) {
      if (error instanceof SourceUnavailableError && error.status === 404) return null;
      throw error;
    }
  }

  /** `token`: the token of a write. Without it, each read gets its own one. */
  reads(token?: string): WriteReads {
    return { message: (id) => this.message(id, token), draft: (id) => this.draft(id, token), rawDraft: (id) => this.rawDraft(id, token), thread: (id) => this.thread(id, token),
      byMessageId: (id) => this.byMessageId(id, token) };
  }
  async message(messageId: string, token?: string): Promise<MailView | null> {
    const json = await this.find(`/messages/${encodeURIComponent(messageId)}?format=full`, token);
    if (json === null) return null;
    const m = parse(messageSchema, json);
    if (m.id !== messageId) throw new SourceUnavailableError("Gmail returned another message.");
    return viewOf(m);
  }
  async draft(draftId: string, token?: string): Promise<MailView | null> {
    const json = await this.find(`/drafts/${encodeURIComponent(draftId)}?format=full`, token);
    if (json === null) return null;
    const d = parse(draftSchema, json);
    if (d.id !== draftId) throw new SourceUnavailableError("Gmail returned another draft.");
    return viewOf(d.message);
  }
  /** The whole draft with its attachments, byte for byte. */
  async rawDraft(draftId: string, token?: string): Promise<RawDraft | null> {
    const json = await this.find(`/drafts/${encodeURIComponent(draftId)}?format=raw`, token);
    if (json === null) return null;
    const d = parse(rawDraftSchema, json);
    if (d.id !== draftId) throw new SourceUnavailableError("Gmail returned another draft.");
    if (base64UrlBytes(d.message.raw) === null) throw new SourceUnavailableError("Gmail returned an invalid draft.");
    return { raw: d.message.raw, messageId: d.message.id, threadId: d.message.threadId };
  }
  /**
   * Every message of a thread, the oldest first, also a draft and a message in Trash. null: no such thread.
   * An answer without messages, or with a message without headers or with an empty list of them, does not say who is in the thread, so it is an error.
   */
  async thread(threadId: string, token?: string): Promise<ThreadMessage[] | null> {
    const json = await this.find(`/threads/${encodeURIComponent(threadId)}?format=metadata`, token);
    if (json === null) return null;
    const t = parse(z.object({ id, messages: z.array(messageSchema).min(1) }), json);
    if (t.id !== threadId) throw new SourceUnavailableError("Gmail returned another thread.");
    return t.messages.map((m) => {
      if (!m.payload?.headers?.length || m.threadId !== threadId) throw new SourceUnavailableError("Gmail returned an incomplete thread.");
      const { people, addressed, messageId } = viewOf(m);
      return { id: m.id, labelIds: m.labelIds ?? [], people, addressed, messageId };
    });
  }
  async byMessageId(messageId: string, token?: string): Promise<string[] | null> {
    const query = new URLSearchParams({ q: `rfc822msgid:${messageId.slice(1, -1)}`, includeSpamTrash: "true", maxResults: String(MAX_MATCHES + 1) });
    const list = parse(z.object({ messages: z.array(z.object({ id })).optional(), nextPageToken: z.string().optional() }),
      await this.request("GET", `/messages?${query}`, undefined, undefined, undefined, token));
    const ids = (list.messages ?? []).map((message) => message.id);
    return list.nextPageToken || ids.length > MAX_MATCHES ? null : ids;
  }
  async labels(): Promise<GmailLabel[]> {
    return parse(z.object({ labels: z.array(z.object({ id: z.string().min(1), name: z.string(), type: z.string().default("user") })) }),
      await this.request("GET", "/labels")).labels;
  }

  /** `check`: throws when a rule or the thread no longer permits the draft. */
  async createDraft(raw: string, threadId: string | null, check: WriteCheck<void>, sending: () => void): Promise<SavedDraft> {
    return saved(await this.request("POST", "/drafts", undefined, sending, async (reads) => {
      await check(reads);
      return { message: { raw, ...(threadId ? { threadId } : {}) } };
    }));
  }
  /** `check`: throws when the draft is not the approved one. */
  async updateDraft(draftId: string, raw: string, threadId: string | null, check: WriteCheck<void>, sending: () => void): Promise<SavedDraft> {
    return saved(await this.request("PUT", `/drafts/${encodeURIComponent(draftId)}`, undefined, sending, async (reads) => {
      await check(reads);
      return { id: draftId, message: { raw, ...(threadId ? { threadId } : {}) } };
    }));
  }
  async deleteDraft(draftId: string, check: WriteCheck<void>, sending: () => void): Promise<void> {
    await this.request("DELETE", `/drafts/${encodeURIComponent(draftId)}`, undefined, sending, check);
  }
  /**
   * Sends the approved bytes, never the ID alone: with the ID alone, Gmail sends the draft as it is at that moment.
   * With `message.raw`, Gmail puts this content in the draft and sends it. `approved`: gives the approved bytes, or throws.
   * Gmail has no conditional send (no ETag, no If-Match). An edit while the request is on its way is lost with the draft.
   */
  async sendDraft(draftId: string, approved: WriteCheck<RawDraft>, sending: () => void): Promise<SentMessage> {
    return sent(await this.request("POST", "/drafts/send", undefined, sending, async (reads) => {
      const content = await approved(reads);
      return { id: draftId, message: { raw: content.raw, threadId: content.threadId } };
    }));
  }
  /** `check`: throws when a rule or the thread no longer permits the email. */
  async sendMessage(raw: string, threadId: string | null, check: WriteCheck<void>, sending: () => void): Promise<SentMessage> {
    return sent(await this.request("POST", "/messages/send", undefined, sending, async (reads) => {
      await check(reads);
      return { raw, ...(threadId ? { threadId } : {}) };
    }));
  }
  /** `check`: throws when a rule, the account or the thread no longer permits the change. */
  async modifyLabels(messageId: string, addLabelIds: string[], removeLabelIds: string[], check: WriteCheck<void>, sending: () => void): Promise<SentMessage> {
    return this.same(messageId, await this.request("POST", `/messages/${encodeURIComponent(messageId)}/modify`, undefined, sending, async (reads) => {
      await check(reads);
      return { addLabelIds, removeLabelIds };
    }));
  }
  async trash(messageId: string, check: WriteCheck<void>, sending: () => void): Promise<SentMessage> {
    return this.same(messageId, await this.request("POST", `/messages/${encodeURIComponent(messageId)}/trash`, undefined, sending, check));
  }
  private same(messageId: string, json: unknown): SentMessage {
    const message = sent(json);
    if (message.id !== messageId) throw new SourceUnavailableError("Gmail changed another message.");
    return message;
  }
}

function saved(json: unknown): SavedDraft {
  const d = parse(savedDraftSchema, json);
  return { id: d.id, messageId: d.message.id, threadId: d.message.threadId };
}
function sent(json: unknown): SentMessage {
  const m = parse(sentSchema, json);
  return { id: m.id, threadId: m.threadId, labelIds: m.labelIds ?? [] };
}
