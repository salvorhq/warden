/**
 * The Google Drive requests of gdrive_trash_file, gdrive_restore_file, gdrive_copy_file and gdrive_share_file. Self-hosted only.
 * Google Drive has no conditional write. So each try of a write reads the file, its folders and the access lists again, and the
 * check of the caller runs on that read right before the write. There is no request here that deletes a file.
 */
import { z } from "zod";
import { SourceUnavailableError } from "../messages/types.js";
import { Ancestry, AncestryError } from "./ancestry.js";
import { DriveScopeError, sharedWithOwner } from "./api.js";
import { DRIVE_ID, FOLDER_MIME } from "./uri.js";

const capability = z.boolean().optional();
const rawFile = z.object({
  id: z.string().min(1), name: z.string().optional(), mimeType: z.string().optional(), parents: z.array(z.string()).optional(),
  owners: z.array(z.object({ displayName: z.string().optional(), emailAddress: z.string().optional(), me: z.boolean().optional() })).optional(),
  ownedByMe: z.boolean().optional(), shared: z.boolean().optional(), trashed: z.boolean().optional(), explicitlyTrashed: z.boolean().optional(), driveId: z.string().optional(),
  capabilities: z.object({ canTrash: capability, canUntrash: capability, canCopy: capability, canShare: capability, canAddChildren: capability }).optional(),
});
/** A file or a folder as Google gives it. src/drive/edit-file.ts decides what Warden can show and change. */
export type RawFile = z.infer<typeof rawFile>;
const FILE_FIELDS = "id,name,mimeType,parents,owners(displayName,emailAddress,me),ownedByMe,shared,trashed,explicitlyTrashed,driveId,capabilities(canTrash,canUntrash,canCopy,canShare,canAddChildren)";
const ACCESS_FIELDS = "nextPageToken,permissions(id,type,role,emailAddress,domain,displayName,allowFileDiscovery,deleted,pendingOwner,expirationTime,view)";

/** One file or folder with everything that the approval and the rules need. All of it comes from one pass of reads. */
export interface RawNode {
  file: RawFile;
  /** The entries of the access list. null: Google does not give the whole list. */
  access: unknown[] | null;
  /** The folders above, nearest first, as in DriveTarget. Level 0 of a folder is the folder itself. */
  levels: string[][];
  /** Warden could not follow the whole chain of folders. The caller must deny. */
  unresolved: boolean;
  /** Each folder in `levels`, by ID. */
  above: ReadonlyMap<string, RawFile>;
  /** The access lists of the direct folders. Only for a restore. */
  folderAccess: ReadonlyMap<string, unknown[] | null>;
}
/** null: Google does not show it. */
export interface RawState { file: RawNode | null; dest: RawNode | null }
export interface ReadTarget { file: string; dest: string | null; /** Read the access lists of the direct folders too. */ folderAccess: boolean }

/** Google answered a request with an HTTP error. */
export class DriveHttpError extends SourceUnavailableError {
  constructor(status: number, /** Google limits the number of requests now. */ readonly limited: boolean) {
    super(`Google Drive HTTP ${status}`, { status });
    this.name = "DriveHttpError";
  }
}
/** Google answered HTTP 401 to a write, so it made no change, and the second try stopped before its write. `cause`: why. */
export class NotSentError extends Error {
  constructor(cause: unknown) { super("Warden did not send the change.", { cause }); this.name = "NotSentError"; }
}

export type Role = "reader" | "commenter" | "writer";
/** The one request that changes Google Drive. */
export type DriveWrite =
  | { kind: "trash" | "restore"; file: string }
  | { kind: "copy"; file: string; name: string; dest: string }
  | { kind: "share"; file: string; email: string; role: Role; notify: boolean };
/**
 * Runs on a fresh read before each try of a write. It throws when the change is not permitted any more. It is synchronous, so
 * no request and no wait comes between the check and the write.
 */
export type WriteCheck = (state: RawState) => DriveWrite;

/** An access list with more entries is refused, because nobody can read it in an approval. */
export const MAX_ACCESS = 200;
const MAX_PAGES = 10;
const SCOPE_REASONS = new Set(["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]);
const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "sharingRateLimitExceeded", "RATE_LIMIT_EXCEEDED"]);
async function reasonsOf(res: Response): Promise<string[]> {
  const body = (await res.json().catch(() => null)) as { error?: { status?: unknown; errors?: Array<{ reason?: unknown }>; details?: Array<{ reason?: unknown }> } } | null;
  const lists = [body?.error?.errors, body?.error?.details].flatMap((list) => Array.isArray(list) ? list.map((e) => e?.reason) : []);
  return [body?.error?.status, ...lists].filter((r): r is string => typeof r === "string");
}
const invalid = () => new SourceUnavailableError("Google Drive returned an invalid response.");

export interface DriveEditApiOptions {
  base: string; account: string;
  /** The one transport. There is no default, so no context gets these writes by accident. */
  fetchImpl: typeof fetch;
  bearer: () => Promise<string>; refresh: () => Promise<void>;
}

export class DriveEditApi {
  constructor(private readonly o: DriveEditApiOptions) {}

  private url(path: string, params: Record<string, string>): URL {
    const url = new URL(`${this.o.base}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url;
  }
  private send(url: URL, token: string, init: { method: "GET" | "PATCH" | "POST"; body?: unknown; ms: number }): Promise<Response> {
    return this.o.fetchImpl(url, { method: init.method, redirect: "error", signal: AbortSignal.timeout(init.ms),
      headers: { Authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { "Content-Type": "application/json; charset=UTF-8" }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) })
      .catch((error: unknown) => { throw new SourceUnavailableError("Google Drive unreachable", { cause: error }); });
  }
  private async refusal(res: Response): Promise<Error> {
    const reasons = res.status === 403 ? await reasonsOf(res) : [];
    if (reasons.some((r) => SCOPE_REASONS.has(r))) return new DriveScopeError(this.o.account);
    return new DriveHttpError(res.status, res.status === 429 || reasons.some((r) => RATE_REASONS.has(r)));
  }

  /* ---------- Reads. They do not refresh the token: the caller decides what an HTTP 401 means. ---------- */

  private async one(id: string, token: string): Promise<RawFile | null> {
    // supportsAllDrives: without it, Google hides a file of a shared drive, and Warden could not say why it refuses the file.
    const res = await this.send(this.url(`/files/${encodeURIComponent(id)}`, { fields: FILE_FIELDS, supportsAllDrives: "true" }), token, { method: "GET", ms: 30_000 });
    if (res.status === 404) return null;
    if (!res.ok) throw await this.refusal(res);
    const file = rawFile.safeParse(await res.json().catch(() => null));
    if (!file.success || file.data.id !== id) throw invalid();
    return file.data;
  }
  /** The whole access list, with the access to a published version. Google leaves that out when a request does not ask for it. null when Google refuses it, when it is too long, or when an answer is not a list. */
  private async access(id: string, token: string): Promise<unknown[] | null> {
    const found: unknown[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.send(this.url(`/files/${encodeURIComponent(id)}/permissions`, { fields: ACCESS_FIELDS, pageSize: "100", supportsAllDrives: "true", includePermissionsForView: "published", ...(pageToken ? { pageToken } : {}) }),
        token, { method: "GET", ms: 30_000 });
      if (!res.ok) {
        const error = await this.refusal(res);
        if (error instanceof DriveHttpError && !error.limited && [403, 404].includes(error.status!)) return null;
        throw error;
      }
      const list = z.object({ permissions: z.array(z.unknown()), nextPageToken: z.string().optional() }).safeParse(await res.json().catch(() => null));
      if (!list.success) return null;
      found.push(...list.data.permissions);
      if (found.length > MAX_ACCESS) return null;
      pageToken = list.data.nextPageToken;
      if (!pageToken) return found;
    }
    return null;
  }
  private async node(id: string, folderAccess: boolean, token: string): Promise<RawNode | null> {
    const file = await this.one(id, token);
    if (!file) return null;
    const above = new Map<string, RawFile>();
    const parents = file.parents ?? [];
    const chain = async (): Promise<Pick<RawNode, "levels" | "unresolved">> => {
      const ancestry = new Ancestry(async (folder) => {
        const found = await this.one(folder, token);
        if (!found) return null;
        above.set(folder, found);
        return { parents: found.parents ?? [], shared: sharedWithOwner(found) };
      });
      try {
        ancestry.seed(file.id, { parents, shared: sharedWithOwner(file) });
        if (file.mimeType === FOLDER_MIME) above.set(file.id, file);
        return { levels: await ancestry.levels(file.mimeType === FOLDER_MIME ? [file.id] : parents), unresolved: false };
      } catch (error) {
        // A folder that Google does not show could hide a deny rule. A lost connection is an error of this call only.
        if (error instanceof AncestryError) return { levels: [], unresolved: true };
        throw error;
      }
    };
    const direct = folderAccess ? parents.filter((p) => DRIVE_ID.test(p)) : [];
    const [found, access, lists] = await Promise.all([chain(), this.access(id, token), Promise.all(direct.map(async (p) => [p, await this.access(p, token)] as const))]);
    return { file, access, above, folderAccess: new Map(lists), ...found };
  }
  private async state(target: ReadTarget, token: string): Promise<RawState> {
    const [file, dest] = await Promise.all([this.node(target.file, target.folderAccess, token), target.dest === null ? null : this.node(target.dest, false, token)]);
    return { file, dest };
  }

  async read(target: ReadTarget): Promise<RawState> {
    try { return await this.state(target, await this.o.bearer()); }
    catch (error) {
      if (!(error instanceof DriveHttpError) || error.status !== 401) throw error;
      await this.o.refresh();
      return this.state(target, await this.o.bearer());
    }
  }

  /* ---------- The write ---------- */

  /**
   * `check` gives the request of each try. `sending` runs right before the request that changes Google Drive.
   * A write never repeats after a time-out, a lost connection, a rate limit or a server error. It repeats one time after HTTP 401,
   * because Google then did nothing. The second try is a complete new one: a new token, new reads and a new check.
   * Returns the ID of the file in Google's answer: for a copy, the new file.
   */
  async write(target: ReadTarget, check: WriteCheck, sending: () => void): Promise<string> {
    /** True after Google answered HTTP 401 to the write itself. */
    let refused = false;
    for (let attempt = 1; ; attempt++) {
      let token: string;
      let change: DriveWrite;
      try {
        token = await this.o.bearer();
        change = check(await this.state(target, token));
      } catch (error) {
        if (attempt === 1 && error instanceof DriveHttpError && error.status === 401) { await this.o.refresh(); continue; }
        throw refused ? new NotSentError(error) : error;
      }
      sending();
      const res = await this.request(change, token);
      if (res.status === 401 && attempt === 1) {
        refused = true;
        try { await this.o.refresh(); } catch (error) { throw new NotSentError(error); }
        continue;
      }
      if (!res.ok) throw await this.refusal(res);
      return confirmed(change, await res.json().catch(() => null));
    }
  }
  /** No write says supportsAllDrives. So Google refuses it when the file went to a shared drive after the last read. */
  private request(change: DriveWrite, token: string): Promise<Response> {
    const path = `/files/${encodeURIComponent(change.file)}`;
    const ms = 60_000;
    switch (change.kind) {
      case "trash": case "restore":
        return this.send(this.url(path, { fields: "id,trashed" }), token, { method: "PATCH", body: { trashed: change.kind === "trash" }, ms });
      case "copy":
        // Without ignoreDefaultVisibility, a Google Workspace can share each new file with the whole organization.
        return this.send(this.url(`${path}/copy`, { fields: "id,name,parents", ignoreDefaultVisibility: "true" }), token, { method: "POST", body: { name: change.name, parents: [change.dest] }, ms });
      case "share":
        return this.send(this.url(`${path}/permissions`, { fields: "id,type,role,emailAddress", sendNotificationEmail: String(change.notify) }), token,
          { method: "POST", body: { type: "user", role: change.role, emailAddress: change.email }, ms });
    }
  }
}

/** An answer that does not show the approved change is no proof. The change can be done, or another one. */
function confirmed(change: DriveWrite, answer: unknown): string {
  const got = z.looseObject({ id: z.string().min(1) }).safeParse(answer);
  if (!got.success) throw invalid();
  const a = got.data;
  if (change.kind === "copy") {
    if (!DRIVE_ID.test(a.id) || a.id === change.file || a.name !== change.name || JSON.stringify(a.parents) !== JSON.stringify([change.dest])) throw invalid();
    return a.id;
  }
  if (change.kind === "share") {
    const email = a.emailAddress;
    if (a.type !== "user" || a.role !== change.role || typeof email !== "string" || email.toLowerCase() !== change.email.toLowerCase()) throw invalid();
    return change.file;
  }
  if (a.id !== change.file || a.trashed !== (change.kind === "trash")) throw invalid();
  return change.file;
}
