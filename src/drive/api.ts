import { randomBytes } from "node:crypto";
import { z } from "zod";
import { retryAfterMillis } from "../upstream/mcp.js";
import { SourceUnavailableError } from "../messages/types.js";
import { reconsentCommand } from "./accounts.js";
import { untilAborted, waitFor, type ReadOptions } from "../google/wait.js";

/** Google refused the call because the token lacks a Drive scope. The owner must sign in again. */
export class DriveScopeError extends Error {
  constructor(readonly account: string) {
    super(`Google Drive is not enabled for the Google account "${account}". Ask the owner to run: ${reconsentCommand(account)}`);
    this.name = "DriveScopeError";
  }
}
/** Google refused the call for this file: the owner may only view it, or the file cannot move there. */
export class DriveForbiddenError extends Error {
  constructor(readonly reason: string) { super(`Google Drive refused the change (${reason}).`); this.name = "DriveForbiddenError"; }
}

const personSchema = z.object({ displayName: z.string().optional(), emailAddress: z.string().optional(), me: z.boolean().optional() });
const fileSchema = z.object({
  id: z.string().min(1), name: z.string().optional(), mimeType: z.string().optional(), size: z.string().optional(),
  parents: z.array(z.string()).optional(), owners: z.array(personSchema).optional(), modifiedTime: z.string().optional(),
  createdTime: z.string().optional(), webViewLink: z.string().optional(), trashed: z.boolean().optional(), driveId: z.string().optional(),
  description: z.string().optional(), appProperties: z.record(z.string(), z.string()).optional(), version: z.string().optional(),
  capabilities: z.object({ canEdit: z.boolean().optional(), canAddChildren: z.boolean().optional(), canDownload: z.boolean().optional() }).optional(),
  shortcutDetails: z.object({ targetId: z.string().optional(), targetMimeType: z.string().optional() }).optional(),
});
export type ApiFile = z.infer<typeof fileSchema>;
export interface ParentInfo { parents: string[]; shared: boolean }
/**
 * Not in a shared drive and not owned by the owner, such as a folder in "Shared with me". Google leaves ownedByMe out for shared drives.
 * Outside a shared drive, a file without a sign that the owner owns it counts as shared (fail closed).
 */
export const sharedWithOwner = (f: { driveId?: string; ownedByMe?: boolean; owners?: Array<{ me?: boolean }> }): boolean =>
  !f.driveId && f.ownedByMe !== true && f.owners?.[0]?.me !== true;
export interface NewMedia { mimeType: string; data: Buffer }
export interface NewFileMeta { id: string; name: string; parents: string[]; mimeType: string; appProperties: Record<string, string> }
/** A download answers with the bytes, or `{ tooLarge }` when the file is over the cap. Warden stops the read at the cap. */
export type Download = Buffer | { tooLarge: number | null };

export const FILE_FIELDS = "id,name,mimeType,size,parents,owners(displayName,emailAddress,me),modifiedTime,createdTime,webViewLink,trashed,driveId," +
  "description,appProperties,version,capabilities(canEdit,canAddChildren,canDownload),shortcutDetails(targetId,targetMimeType)";

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new SourceUnavailableError("Google Drive returned an invalid response.");
  return result.data;
}

/** Google reports a missing scope, a rate limit and a file permission with HTTP 403. The reason tells them apart. */
async function reasonsOf(res: Response): Promise<string[]> {
  const body = (await res.json().catch(() => ({}))) as { error?: { status?: unknown; errors?: Array<{ reason?: unknown }>; details?: Array<{ reason?: unknown }> } };
  return [body.error?.status, ...(body.error?.errors ?? []).map((e) => e.reason), ...(body.error?.details ?? []).map((d) => d.reason)]
    .filter((r): r is string => typeof r === "string");
}
const SCOPE_REASONS = new Set(["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]);
const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED"]);
const SIZE_REASONS = new Set(["exportSizeLimitExceeded"]);

export interface DriveApi {
  /** Limits of the folder walk that this API needs (Ancestry). Absent: the defaults of Ancestry. */
  readonly ancestryLimits?: { maxDepth: number };
  /**
   * `signal`: the caller stops the read, the token wait and a retry wait too (the hosted approval display at its
   * deadline). `readOnly`: the token comes from bearer({ readOnly }), and a 401 fails instead of a refresh.
   */
  get(id: string, o?: ReadOptions): Promise<ApiFile | null>;
  /**
   * only the parent IDs of one file (files.get, fields=id,parents,ownedByMe,driveId). null when Drive does not show the file.
   * `shared` is true for a file that someone else owns outside a shared drive, such as a folder in "Shared with me".
   */
  parents(id: string): Promise<ParentInfo | null>;
  /** `q` is a Drive query that Warden built. The agent never writes it. */
  list(q: string, o: { limit: number; pageToken: string | null; orderBy?: string }): Promise<{ files: ApiFile[]; nextPageToken: string | null }>;
  /** The search for an earlier file of the same create call (appProperties). Absent: list() can do it. */
  listForWrite?(q: string, o: { limit: number; pageToken: string | null }): Promise<{ files: ApiFile[]; nextPageToken: string | null }>;
  download(id: string, maxBytes: number): Promise<Download>;
  export(id: string, mimeType: string, maxBytes: number): Promise<Download>;
  generateId(): Promise<string>;
  /** "exists" means that a file with this ID is already there: an earlier try made it. */
  create(meta: NewFileMeta, media: NewMedia | null): Promise<ApiFile | "exists">;
  update(id: string, patch: { name?: string; description?: string }, o: { media?: NewMedia | null; addParents?: string[]; removeParents?: string[] }): Promise<ApiFile | null>;
}

interface Call { method: "GET" | "POST" | "PATCH"; url: URL; body?: { type: string; data: Buffer }; read?: ReadOptions }

/** the Google Drive REST API v3 with Warden's bearer token. Same pattern as the Gmail API adapter. */
export class GoogleDriveApi implements DriveApi {
  constructor(private readonly o: { base: string; upload: string; account: string; bearer: (o?: ReadOptions) => Promise<string>; refresh: () => Promise<void>; fetchImpl?: typeof fetch }) {}

  private url(base: string, path: string, params: Record<string, string>): URL {
    const url = new URL(`${base}${path}`);
    // Shared drives: every call must say that Warden supports them, or Google hides their files.
    url.searchParams.set("supportsAllDrives", "true");
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url;
  }

  /** One call. A 401 refreshes once. A 429 or a 403 rate limit waits for Retry-After and tries once more. */
  private async send(call: Call): Promise<Response> {
    const stop = call.read?.signal;
    for (let attempt = 1; ; attempt++) {
      // The 60 second timeout starts before the token wait, as on main: it covers the token and the response (review round 3, finding 20).
      const res = await (this.o.fetchImpl ?? fetch)(call.url, {
        method: call.method, signal: stop ? AbortSignal.any([stop, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
        headers: { Authorization: `Bearer ${await (call.read ? untilAborted(this.o.bearer(call.read), stop) : this.o.bearer())}`, ...(call.body ? { "Content-Type": call.body.type } : {}) },
        ...(call.body ? { body: new Uint8Array(call.body.data) } : {}),
      }).catch((error: unknown) => { throw new SourceUnavailableError("Google Drive unreachable", { cause: error }); });
      // A display read makes no token maintenance: no refresh after a 401.
      if (res.status === 401 && attempt === 1 && !call.read?.readOnly) { await res.body?.cancel(); await this.o.refresh(); continue; }
      if (res.status === 403) {
        const reasons = await reasonsOf(res);
        if (reasons.some((r) => SCOPE_REASONS.has(r))) throw new DriveScopeError(this.o.account);
        if (attempt === 1 && reasons.some((r) => RATE_REASONS.has(r))) { await this.wait(res, stop); continue; }
        if (reasons.some((r) => SIZE_REASONS.has(r))) return new Response(null, { status: 413 });
        throw new DriveForbiddenError(reasons[0] ?? "forbidden");
      }
      if (res.status === 429 && attempt === 1) { await res.body?.cancel(); await this.wait(res, stop); continue; }
      return res;
    }
  }
  private wait(res: Response, signal?: AbortSignal): Promise<void> {
    return waitFor(retryAfterMillis(res.headers.get("retry-after")), signal);
  }
  private async json(call: Call, accept: number[] = []): Promise<{ status: number; json: unknown }> {
    const res = await this.send(call);
    if (accept.includes(res.status)) { await res.body?.cancel(); return { status: res.status, json: null }; }
    if (!res.ok) { await res.body?.cancel(); throw new SourceUnavailableError(`Google Drive HTTP ${res.status}`, { status: res.status }); }
    try { return { status: res.status, json: await res.json() }; }
    catch (error) { throw new SourceUnavailableError("Google Drive returned invalid JSON.", { cause: error }); }
  }

  async get(id: string, o?: ReadOptions): Promise<ApiFile | null> {
    const { status, json } = await this.json({ method: "GET", url: this.url(this.o.base, `/files/${encodeURIComponent(id)}`, { fields: FILE_FIELDS }),
      ...(o ? { read: o } : {}) }, [404]);
    if (status === 404) return null;
    const file = parse(fileSchema, json);
    // "root" is an alias. Google answers with the real ID.
    if (id !== "root" && file.id !== id) throw new SourceUnavailableError("Google Drive returned another file.");
    return file;
  }

  async parents(id: string): Promise<ParentInfo | null> {
    const { status, json } = await this.json({ method: "GET", url: this.url(this.o.base, `/files/${encodeURIComponent(id)}`, { fields: "id,parents,ownedByMe,driveId" }) }, [404]);
    if (status === 404) return null;
    const file = parse(z.object({ id: z.string().min(1), parents: z.array(z.string()).optional(), ownedByMe: z.boolean().optional(), driveId: z.string().optional() }), json);
    if (id !== "root" && file.id !== id) throw new SourceUnavailableError("Google Drive returned another file.");
    return { parents: file.parents ?? [], shared: sharedWithOwner(file) };
  }

  async list(q: string, o: { limit: number; pageToken: string | null; orderBy?: string }): Promise<{ files: ApiFile[]; nextPageToken: string | null }> {
    const { json } = await this.json({ method: "GET", url: this.url(this.o.base, "/files", {
      q, pageSize: String(Math.min(100, Math.max(1, o.limit))), fields: `nextPageToken,files(${FILE_FIELDS})`,
      includeItemsFromAllDrives: "true", corpora: "allDrives", ...(o.orderBy ? { orderBy: o.orderBy } : {}), ...(o.pageToken ? { pageToken: o.pageToken } : {}),
    }) });
    const list = parse(z.object({ files: z.array(fileSchema).optional(), nextPageToken: z.string().optional() }), json);
    return { files: (list.files ?? []).slice(0, o.limit), nextPageToken: list.nextPageToken ?? null };
  }

  download(id: string, maxBytes: number): Promise<Download> {
    return this.bytes({ method: "GET", url: this.url(this.o.base, `/files/${encodeURIComponent(id)}`, { alt: "media" }) }, maxBytes);
  }
  export(id: string, mimeType: string, maxBytes: number): Promise<Download> {
    return this.bytes({ method: "GET", url: this.url(this.o.base, `/files/${encodeURIComponent(id)}/export`, { mimeType }) }, maxBytes);
  }
  /** Reads at most maxBytes + 1 bytes. A larger file stops the read and gives `{ tooLarge }`. */
  private async bytes(call: Call, maxBytes: number): Promise<Download> {
    const res = await this.send(call);
    if (res.status === 413) return { tooLarge: null };
    if (!res.ok || !res.body) { await res.body?.cancel(); throw new SourceUnavailableError(`Google Drive HTTP ${res.status}`); }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) { await res.body.cancel(); return { tooLarge: declared }; }
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel(); return { tooLarge: null }; }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }

  async generateId(): Promise<string> {
    const { json } = await this.json({ method: "GET", url: this.url(this.o.base, "/files/generateIds", { count: "1", space: "drive", type: "files" }) });
    const id = parse(z.object({ ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)).min(1) }), json).ids[0]!;
    return id;
  }

  async create(meta: NewFileMeta, media: NewMedia | null): Promise<ApiFile | "exists"> {
    const call: Call = media
      ? { method: "POST", url: this.url(this.o.upload, "/files", { uploadType: "multipart", fields: FILE_FIELDS }), body: multipart(meta, media) }
      : { method: "POST", url: this.url(this.o.base, "/files", { fields: FILE_FIELDS }), body: { type: "application/json; charset=UTF-8", data: Buffer.from(JSON.stringify(meta)) } };
    const { status, json } = await this.json(call, [409]);
    if (status === 409) return "exists";
    const created = parse(fileSchema, json);
    if (created.id !== meta.id) throw new SourceUnavailableError("Google Drive created another file ID.");
    return created;
  }

  async update(id: string, patch: { name?: string; description?: string }, o: { media?: NewMedia | null; addParents?: string[]; removeParents?: string[] }): Promise<ApiFile | null> {
    const params = { fields: FILE_FIELDS, ...(o.addParents?.length ? { addParents: o.addParents.join(",") } : {}),
      ...(o.removeParents?.length ? { removeParents: o.removeParents.join(",") } : {}) };
    const path = `/files/${encodeURIComponent(id)}`;
    const call: Call = o.media
      ? { method: "PATCH", url: this.url(this.o.upload, path, { ...params, uploadType: "multipart" }), body: multipart(patch, o.media) }
      : { method: "PATCH", url: this.url(this.o.base, path, params), body: { type: "application/json; charset=UTF-8", data: Buffer.from(JSON.stringify(patch)) } };
    const { status, json } = await this.json(call, [404]);
    if (status === 404) return null;
    const file = parse(fileSchema, json);
    if (file.id !== id) throw new SourceUnavailableError("Google Drive changed another file.");
    return file;
  }
}

/** A multipart/related body: the JSON metadata, then the bytes. */
function multipart(meta: unknown, media: NewMedia): { type: string; data: Buffer } {
  const boundary = `warden_${randomBytes(12).toString("hex")}`;
  const data = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${media.mimeType}\r\n\r\n`),
    media.data,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  return { type: `multipart/related; boundary=${boundary}`, data };
}
