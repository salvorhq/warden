import { createHash } from "node:crypto";
import { retryAfterMillis } from "../../upstream/mcp.js";
import { z } from "zod";
import { SourceUnavailableError } from "../types.js";
import { documentType } from "../../attachments.js";
import { participantFields, type AttachmentBytes, type AttachmentRef, type GmailAdapter, type MessageBody, type MessageMeta, type MessageSnapshot,
  type PartReadOptions, type SnapshotPart, type ThreadMeta } from "./adapter.js";
import { decodeBase64Url } from "./body.js";
import { untilAborted, waitFor } from "../../google/wait.js";

interface Part { partId?: string; mimeType?: string; filename?: string; headers?: Array<{ name: string; value: string }>; body?: { size?: number; data?: string; attachmentId?: string }; parts?: Part[] }
interface ApiMessage { id: string; threadId: string; labelIds?: string[]; internalDate?: string; payload?: Part }

const partSchema: z.ZodType<Part> = z.lazy(() => z.object({
  partId: z.string().optional(), mimeType: z.string().optional(), filename: z.string().optional(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
  body: z.object({ size: z.number().nonnegative().optional(), data: z.string().optional(), attachmentId: z.string().optional() }).optional(),
  parts: z.array(partSchema).optional(),
}));
const messageSchema = z.object({ id: z.string().min(1), threadId: z.string().min(1), labelIds: z.array(z.string()).optional(),
  internalDate: z.string().regex(/^\d+$/).optional(), payload: partSchema.optional() });
const threadSchema = z.object({ id: z.string().min(1), messages: z.array(messageSchema).optional() });
function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new SourceUnavailableError("Gmail API returned an invalid response.");
  return result.data;
}
const headersOf = (p: Part | undefined, name: string) => p?.headers?.filter((h) => h.name.toLowerCase() === name.toLowerCase()).map((h) => h.value) ?? [];
const headerOf = (p: Part | undefined, name: string) => p?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

export function toMeta(m: ApiMessage): MessageMeta {
  return {
    id: m.id, threadId: m.threadId, labelIds: m.labelIds ?? [],
    ...participantFields(headersOf(m.payload, "From").join(", "), headersOf(m.payload, "To"), headersOf(m.payload, "Cc")),
    at: new Date(Number(m.internalDate ?? 0)).toISOString(),
  };
}

/** The stable key of a file part: the part ID, else the attachment ID. */
const partKey = (part: Part): string | null => part.partId || part.body?.attachmentId || null;

/** Every part of the MIME tree, in order. */
const allParts = (part: Part | undefined, out: Part[] = []): Part[] => {
  if (part) { out.push(part); for (const child of part.parts ?? []) allParts(child, out); }
  return out;
};
/**
 * The content revision of the file parts of one message (review round 3, finding 4). Gmail changes no part of a message
 * after it exists, only its labels. The revision is a sha256 hex of the fields of the same response that Gmail never
 * changes: the internalDate, and for every part of the MIME tree its part ID, MIME type, file name, body size, headers
 * and any inline data, plus the part ID of the file part. It leaves out the attachment ID (it changes between reads),
 * the labels and the history ID. It stays in memory. null: the message has no internalDate or the part has no part ID.
 */
function revisions(m: ApiMessage): (part: Part) => string | null {
  if (!m.internalDate) return () => null;
  const tree = allParts(m.payload).map((p) => [p.partId ?? null, p.mimeType ?? null, p.filename ?? null, p.body?.size ?? null,
    (p.headers ?? []).map((h) => [h.name, h.value]), p.body?.data ?? null]);
  const base = JSON.stringify(["gmail-revision-1", m.internalDate, tree]);
  return (part) => part.partId ? createHash("sha256").update(base).update("\n").update(part.partId).digest("hex") : null;
}

function walk(part: Part | undefined, out: { text: string[]; html: string[]; attachments: MessageBody["attachments"]; parts: Array<string | null>; revisions: Array<string | null> },
  revision: (part: Part) => string | null): void {
  if (!part) return;
  if (part.filename) {
    out.attachments.push({ name: part.filename, type: part.mimeType ?? "application/octet-stream", size: part.body?.size ?? null });
    out.parts.push(partKey(part));
    out.revisions.push(revision(part));
    return;
  } else if (part.mimeType === "text/plain" && part.body?.data) out.text.push(decodeBase64Url(part.body.data));
  else if (part.mimeType === "text/html" && part.body?.data) out.html.push(decodeBase64Url(part.body.data));
  for (const child of part.parts ?? []) walk(child, out, revision);
}

function fileParts(part: Part | undefined, revision: (part: Part) => string | null, out: SnapshotPart[] = []): SnapshotPart[] {
  if (!part) return out;
  if (part.filename) out.push({ name: part.filename, type: part.mimeType ?? "application/octet-stream", size: part.body?.size ?? null, part: partKey(part),
    revision: revision(part), ...(part.body?.attachmentId ? { attachmentId: part.body.attachmentId } : {}), ...(part.body?.data ? { data: part.body.data } : {}) });
  else for (const child of part.parts ?? []) fileParts(child, revision, out);
  return out;
}

const unreachable = (error: unknown): never => { throw new SourceUnavailableError("Gmail API unreachable", { cause: error }); };
/** The base64 length of `bytes` bytes: 4 characters for each 3 bytes, with padding. */
const encodedLength = (bytes: number) => Math.ceil(bytes / 3) * 4;
/** The JSON around the data of one attachment answer (size, attachmentId, quotes, spaces): far less than this. */
const ATTACHMENT_ENVELOPE = 4096;
/**
 * The JSON of `res`, read through the body stream with at most `limit` bytes (review round 5, finding 26). A larger
 * Content-Length or body gives { over }, and the read is cancelled at once. `took` gets the size of each chunk read.
 */
async function boundedJson(res: Response, limit: number, took: (bytes: number) => void): Promise<{ over: true } | { json: unknown }> {
  const length = res.headers.get("content-length");
  if (length !== null && Number(length) > limit) { await res.body?.cancel().catch(() => {}); return { over: true }; }
  const chunks: Uint8Array[] = []; let total = 0;
  const reader = res.body?.getReader();
  try {
    for (;;) {
      const next = reader ? await reader.read() : { done: true as const, value: undefined };
      if (next.done) break;
      total += next.value.byteLength; took(next.value.byteLength);
      if (total > limit) { await reader!.cancel().catch(() => {}); return { over: true }; }
      chunks.push(next.value);
    }
  } catch (error) { unreachable(error); }
  try { return { json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown }; }
  catch (error) { throw new SourceUnavailableError("Gmail API returned invalid JSON.", { cause: error }); }
}

/** The `api` path: the Gmail REST API with Warden's bearer token. */
export class GmailApiAdapter implements GmailAdapter {
  readonly path = "api" as const;
  readonly marksSpam = true;
  constructor(private readonly o: { base: string; bearer: () => Promise<string>; refresh: () => Promise<void>; fetchImpl?: typeof fetch }) {}

  private async get<T>(path: string, params: Record<string, string | string[]> = {}, allowMissing = true): Promise<T | null> {
    const res = await this.respond(path, params, allowMissing);
    if (res === null) return null;
    try { return (await res.json()) as T; }
    catch (error) { throw new SourceUnavailableError("Gmail API returned invalid JSON.", { cause: error }); }
  }

  /**
   * One Gmail answer with an ok status, or null for a 404 when `allowMissing`. No signal: as on main (674cc37), the token
   * first and then the 30 s timeout (review round 5, finding 25). `signal` (the hosted issuance read only): the token
   * wait, the refresh, the request and a retry wait also stop when it aborts (review round 5, minor 28).
   */
  private async respond(path: string, params: Record<string, string | string[]>, allowMissing: boolean, signal?: AbortSignal): Promise<Response | null> {
    const url = new URL(`${this.o.base}${path}`);
    for (const [k, v] of Object.entries(params)) for (const value of [v].flat()) url.searchParams.append(k, value);
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      if (signal) {
        const token = await untilAborted(this.o.bearer(), signal);
        res = await (this.o.fetchImpl ?? fetch)(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
          .catch(unreachable);
      } else {
        res = await (this.o.fetchImpl ?? fetch)(url, { headers: { Authorization: `Bearer ${await this.o.bearer()}` }, signal: AbortSignal.timeout(30_000) })
          .catch(unreachable);
      }
      if (res.status === 404 && allowMissing) return null;
      if (res.status === 401 && attempt === 1) { await (signal ? untilAborted(this.o.refresh(), signal) : this.o.refresh()); continue; }
      if (res.status === 429 && attempt === 1) {
        if (signal) await waitFor(retryAfterMillis(res.headers.get("retry-after")), signal);
        else await new Promise((r) => setTimeout(r, retryAfterMillis(res.headers.get("retry-after"))));
        continue;
      }
      if (!res.ok) throw new SourceUnavailableError(`Gmail API HTTP ${res.status}`);
      return res;
    }
  }

  async search(q: string, opts: { pageToken?: string; pageSize: number }): Promise<{ threads: ThreadMeta[]; next: string | null }> {
    const list = parse(z.object({ threads: z.array(z.object({ id: z.string().min(1) })).optional(), nextPageToken: z.string().optional() }),
      await this.get("/threads", { q, maxResults: String(opts.pageSize), includeSpamTrash: "true", fields: "threads/id,nextPageToken",
        ...(opts.pageToken ? { pageToken: opts.pageToken } : {}) }, false));
    const threads: ThreadMeta[] = [];
    const ids = (list.threads ?? []).map((t) => t.id);
    if (ids.length > opts.pageSize) throw new SourceUnavailableError("Gmail exceeded the requested page size.");
    for (let i = 0; i < ids.length; i += 8) {
      for (const t of await Promise.all(ids.slice(i, i + 8).map((id) => this.thread(id)))) if (t) threads.push(t);
    }
    return { threads, next: list.nextPageToken ?? null };
  }

  async thread(id: string): Promise<ThreadMeta | null> {
    const t = await this.get<{ id: string; messages?: ApiMessage[] }>(`/threads/${encodeURIComponent(id)}`,
      { format: "metadata", metadataHeaders: ["From", "To", "Cc", "Date"],
        fields: "id,messages(id,threadId,labelIds,internalDate,payload/headers)" });
    if (t === null) return null;
    const checked = parse(threadSchema, t);
    try { return { id: checked.id, messages: (checked.messages ?? []).map(toMeta) }; }
    catch (error) { throw new SourceUnavailableError("Gmail API returned invalid metadata.", { cause: error }); }
  }

  async threadOf(messageId: string): Promise<string | null> {
    const response = await this.get(`/messages/${encodeURIComponent(messageId)}`, { format: "metadata", fields: "id,threadId", metadataHeaders: ["From", "To", "Cc"] });
    if (response === null) return null;
    const message = parse(z.object({ id: z.string().min(1), threadId: z.string().min(1) }), response);
    if (message.id !== messageId) throw new SourceUnavailableError("Gmail API returned another message.");
    return message.threadId;
  }

  async body(messageId: string): Promise<MessageBody | null> {
    const response = await this.get(`/messages/${encodeURIComponent(messageId)}`, { format: "full" });
    if (response === null) return null;
    const m = parse(messageSchema, response);
    if (m.id !== messageId) throw new SourceUnavailableError("Gmail API returned another message.");
    const out = { text: [] as string[], html: [] as string[], attachments: [] as MessageBody["attachments"], parts: [] as Array<string | null>, revisions: [] as Array<string | null> };
    const revision = revisions(m);
    walk(m.payload, out, revision);
    return { id: m.id, subject: headerOf(m.payload, "Subject"), text: out.text.join("\n"), html: out.html.length ? out.html.join("\n") : null, attachments: out.attachments,
      parts: out.parts, revisions: out.revisions, files: fileParts(m.payload, revision) };
  }

  /**
   * One current read of a message for the hosted attachment fetch: the participants and the file parts of the same
   * response (review round 1, M4).
   */
  async snapshot(messageId: string): Promise<MessageSnapshot | null> {
    const response = await this.get(`/messages/${encodeURIComponent(messageId)}`, { format: "full" });
    if (response === null) return null;
    const m = parse(messageSchema, response);
    if (m.id !== messageId) throw new SourceUnavailableError("Gmail API returned another message.");
    let meta: MessageMeta;
    try { meta = toMeta(m); }
    catch (error) { throw new SourceUnavailableError("Gmail API returned invalid metadata.", { cause: error }); }
    return { meta, parts: fileParts(m.payload, revisions(m)) };
  }

  /**
   * The bytes of one part of a snapshot. An answer of another size than the part is not this part, so it fails. The
   * read is bounded (review round 5, finding 26): the answer body stops at the base64 length of `maxBytes` plus the
   * JSON envelope, and a longer data value is refused before it is decoded. A cut read gives { tooLarge } with a size
   * just over the cap. `budget`: a declared size over the bytes left is not read, the read stops at the bytes left
   * (null, no bytes), and each chunk read is taken from it. An inline part needs no read and takes nothing.
   */
  async partBytes(messageId: string, file: SnapshotPart, maxBytes: number, opts: PartReadOptions = {}): Promise<AttachmentBytes | null> {
    const type = documentType(file.name, file.type);
    if (!type) return null;
    if (file.size !== null && file.size > maxBytes) return { tooLarge: file.size };
    const encodedMax = encodedLength(maxBytes);
    const over = { tooLarge: maxBytes + 1 };
    let data: Buffer;
    if (file.attachmentId) {
      const budget = opts.budget;
      const limit = encodedMax + ATTACHMENT_ENVELOPE;
      const bound = budget ? Math.min(limit, budget.left) : limit;
      if (bound <= 0 || budget && file.size !== null && encodedLength(file.size) > budget.left) return null;
      const res = await this.respond(`/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(file.attachmentId)}`, {}, false, opts.signal);
      if (!res) return null;
      const read = await boundedJson(res, bound, (bytes) => { if (budget) budget.left -= bytes; });
      if ("over" in read) return bound < limit ? null : over;
      const body = parse(z.object({ size: z.number().nonnegative().optional(), data: z.string() }), read.json);
      // 4 more characters than the padded length of the cap decode to a few bytes over it at most, refused below.
      if (body.data.length > encodedMax + 4) return over;
      data = Buffer.from(body.data, "base64url");
      if (body.size !== undefined && body.size !== data.length) throw new SourceUnavailableError("Gmail API returned an attachment of another size.");
    } else if (file.data !== undefined) {
      if (file.data.length > encodedMax + 4) return over;
      data = Buffer.from(file.data, "base64url");
    } else return null;
    if (file.size !== null && file.size !== data.length) throw new SourceUnavailableError("The attachment does not fit its message part.");
    if (data.length > maxBytes) return { tooLarge: data.length };
    return { name: file.name, type, size: data.length, data };
  }

  /**
   * The attachment ID changes between reads, so the file is found again by its name and position, or (hosted) by its
   * stable part and position.
   */
  async attachment(messageId: string, ref: AttachmentRef, maxBytes: number): Promise<AttachmentBytes | null> {
    const response = await this.get(`/messages/${encodeURIComponent(messageId)}`, { format: "full" });
    if (response === null) return null;
    const m = parse(messageSchema, response);
    if (m.id !== messageId) throw new SourceUnavailableError("Gmail API returned another message.");
    const file = fileParts(m.payload, () => null).filter((f) => "part" in ref ? f.part === ref.part : f.name === ref.name)[ref.nth];
    const type = file && documentType(file.name, file.type);
    if (!file || !type) return null;
    if (file.size !== null && file.size > maxBytes) return { tooLarge: file.size };
    let data: Buffer;
    if (file.attachmentId) {
      const body = parse(z.object({ size: z.number().nonnegative().optional(), data: z.string() }),
        await this.get(`/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(file.attachmentId)}`));
      data = Buffer.from(body.data, "base64url");
    } else if (file.data !== undefined) data = Buffer.from(file.data, "base64url");
    else return null;
    if (data.length > maxBytes) return { tooLarge: data.length };
    return { name: file.name, type, size: data.length, data };
  }
}
