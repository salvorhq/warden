/**
 * The Google Drive requests of gdrive_trash_file, gdrive_restore_file, gdrive_copy_file and gdrive_share_file. Self-hosted only.
 * Google Drive has no conditional write. So each try of a write reads the file, its folders and the access lists again, and the
 * check of the caller runs on that read right before the write. There is no request here that deletes a file.
 */
import { z } from "zod";
import { SourceUnavailableError } from "../messages/types.js";
import { Ancestry, AncestryError, MAX_DEPTH } from "./ancestry.js";
import { DriveScopeError, sharedWithOwner } from "./api.js";
import { DRIVE_ID, FOLDER_MIME } from "./uri.js";

const capability = z.boolean().optional();
const rawFile = z.object({
  id: z.string().min(1), name: z.string().optional(), mimeType: z.string().optional(), parents: z.array(z.string()).optional(),
  owners: z.array(z.object({ displayName: z.string().optional(), emailAddress: z.string().optional(), me: z.boolean().optional() })).optional(),
  ownedByMe: z.boolean().optional(), shared: z.boolean().optional(), trashed: z.boolean().optional(), explicitlyTrashed: z.boolean().optional(), driveId: z.string().optional(),
  capabilities: z.object({ canTrash: capability, canUntrash: capability, canCopy: capability, canShare: capability, canAddChildren: capability, canListChildren: capability }).optional(),
});
/** A file or a folder as Google gives it. src/drive/edit-file.ts decides what Warden can show and change. */
export type RawFile = z.infer<typeof rawFile>;
const FILE_FIELDS = "id,name,mimeType,parents,owners(displayName,emailAddress,me),ownedByMe,shared,trashed,explicitlyTrashed,driveId,capabilities(canTrash,canUntrash,canCopy,canShare,canAddChildren,canListChildren)";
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
  /** Every item inside a folder, when the read asks for it. null: Warden could not read all of them. The caller must refuse. */
  items: RawItem[] | null;
  /** Google gave two records of one folder that do not agree, so the folder changed during the reads. The caller must refuse. */
  changed: boolean;
}
/** One item inside a folder, at each depth. `parent`: the folder that holds it. A folder comes before the items in it. */
export interface RawItem { file: RawFile; parent: string }
/** null: Google does not show it. */
export interface RawState { file: RawNode | null; dest: RawNode | null; /** As in RawNode, for the file, the destination and the folders above both. */ changed: boolean }
export interface ReadTarget { file: string; dest: string | null; /** Read the access lists of the direct folders too. */ folderAccess: boolean; /** Read the items inside the file, when it is a folder. */ contents: boolean }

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
/** Limits of the look inside a folder. A folder with more items, more pages, more levels or a slower answer is refused. */
export const MAX_ITEMS = 1000;
export const MAX_LISTS = 100;
/** How many subfolders Warden reads again after their lists. These reads do not count as lists. */
export const MAX_SUBFOLDER_READS = 100;
export const MAX_CONTENTS_MS = 45_000;
/** How many folders Warden lists at the same time. */
const LISTS_AT_ONCE = 8;
const ITEM_FIELDS = "nextPageToken,incompleteSearch,files(id,name,mimeType,parents,owners(displayName,emailAddress,me),ownedByMe,trashed,driveId,capabilities(canListChildren))";
/** Without this permission, Google gives an empty list for the folder and no error. So only an explicit true makes a list count. */
const canList = (folder: RawFile): boolean => folder.capabilities?.canListChildren === true;
/** The facts of a folder that the deny rules and the approval use, and its shared drive. They must be the same in each record that Google gives of the folder during one pass of reads. */
const factsOf = (f: RawFile): string => JSON.stringify([f.id, f.name, f.mimeType, f.parents ?? [], (f.owners ?? []).map((o) => [o.emailAddress, o.me]), f.ownedByMe, f.trashed, f.driveId]);
/** Warden did not read all the items in a folder, or a subfolder changed during the look inside. */
class ContentsError extends Error {}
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

  private async one(id: string, token: string, ms = 30_000): Promise<RawFile | null> {
    // supportsAllDrives: without it, Google hides a file of a shared drive, and Warden could not say why it refuses the file.
    const res = await this.send(this.url(`/files/${encodeURIComponent(id)}`, { fields: FILE_FIELDS, supportsAllDrives: "true" }), token, { method: "GET", ms });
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
  /** The direct items of one folder, from each page. `spend` counts the lists of the whole look inside. */
  private async children(folder: string, token: string, spend: () => void): Promise<RawItem[]> {
    const found: RawItem[] = [];
    let pageToken: string | undefined;
    do {
      spend();
      // Without the word "trashed", Google gives the items in the trash and the others. A deny rule covers both.
      const q = `'${folder}' in parents`;
      const res = await this.send(this.url("/files", { q, fields: ITEM_FIELDS, pageSize: "1000", spaces: "drive", supportsAllDrives: "true", includeItemsFromAllDrives: "true", ...(pageToken ? { pageToken } : {}) }),
        token, { method: "GET", ms: 30_000 });
      if (!res.ok) throw await this.refusal(res);
      const page = z.object({ files: z.array(rawFile), nextPageToken: z.string().optional(), incompleteSearch: z.boolean().optional() }).safeParse(await res.json().catch(() => null));
      if (!page.success || page.data.incompleteSearch) throw new ContentsError();
      found.push(...page.data.files.map((file) => ({ file, parent: folder })));
      pageToken = page.data.nextPageToken;
    } while (pageToken);
    return found;
  }
  /**
   * Every item inside a folder, level by level. null: a limit, an item that Google lists more than once, the folder itself among its items, a subfolder that the account cannot list or that changes meanwhile, an item that is
   * in a folder outside too, or an error of Google. Only a refused token or a missing scope goes up, because the caller has an answer to each.
   */
  private async items(root: string, token: string): Promise<RawItem[] | null> {
    const found: RawItem[] = [];
    /** Each subfolder as the list of its parent gave it. */
    const folders = new Map<string, RawFile | null>([[root, null]]);
    /** Every listed ID. An item can move during the look inside, and two records of it can have different facts. So a second record of any item, or a record of the folder itself, makes the check incomplete. */
    const seen = new Set([root]);
    const end = Date.now() + MAX_CONTENTS_MS;
    let lists = 0;
    const spend = () => { if (++lists > MAX_LISTS || Date.now() > end) throw new ContentsError(); };
    let reads = 0;
    const look = async (id: string): Promise<RawItem[]> => {
      const items = await this.children(id, token, spend);
      if (id === root) return items; // node() reads the folder itself again after the whole look inside.
      // The account can lose the access after the list of the parent. Then this list is empty without an error, so read the subfolder again.
      // The caller uses the facts from the list of the parent, so a subfolder with other facts now does not count as checked.
      const left = end - Date.now();
      if (++reads > MAX_SUBFOLDER_READS || left <= 0) throw new ContentsError();
      const folder = await this.one(id, token, Math.min(left, 30_000));
      if (!folder || !canList(folder) || factsOf(folder) !== factsOf(folders.get(id)!)) throw new ContentsError();
      return items;
    };
    try {
      for (let level = [root], depth = 0; level.length; depth++) {
        if (depth >= MAX_DEPTH) return null;
        const next: string[] = [];
        for (let i = 0; i < level.length; i += LISTS_AT_ONCE) {
          const items = (await Promise.all(level.slice(i, i + LISTS_AT_ONCE).map(look))).flat();
          found.push(...items);
          if (found.length > MAX_ITEMS) return null;
          for (const { file } of items) {
            if (!DRIVE_ID.test(file.id) || seen.has(file.id)) return null;
            seen.add(file.id);
            if (file.mimeType !== FOLDER_MIME) continue;
            if (!canList(file)) return null;
            folders.set(file.id, file); next.push(file.id);
          }
        }
        level = next;
      }
    } catch (error) {
      if (error instanceof DriveScopeError || error instanceof DriveHttpError && error.status === 401) throw error;
      return null;
    }
    // A deny rule on a folder outside could cover such an item, and Warden did not read the folders above it.
    return found.some(({ file }) => file.parents?.some((id) => !folders.has(id))) ? null : found;
  }
  private async node(id: string, folderAccess: boolean, contents: boolean, token: string): Promise<RawNode | null> {
    const first = await this.one(id, token);
    if (!first) return null;
    let file = first;
    let items: RawItem[] | null = null;
    let changed = false;
    // Warden refuses My Drive itself, so it does not look inside it.
    if (contents && file.mimeType === FOLDER_MIME && (file.parents?.length || sharedWithOwner(file))) {
      if (canList(file)) items = await this.items(id, token);
      // The look inside can take some seconds. The facts of the folder itself come after it, so they are the newest.
      const last = await this.one(id, token);
      if (!last) return null;
      file = last;
      // The items belong to the first record. When the folder changed meanwhile, they can be out of date.
      changed = factsOf(first) !== factsOf(last);
      if (changed || !canList(last)) items = null;
    }
    const self = file;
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
        ancestry.seed(self.id, { parents, shared: sharedWithOwner(self) });
        if (self.mimeType === FOLDER_MIME) above.set(self.id, self);
        return { levels: await ancestry.levels(self.mimeType === FOLDER_MIME ? [self.id] : parents), unresolved: false };
      } catch (error) {
        // A folder that Google does not show could hide a deny rule. A lost connection is an error of this call only.
        if (error instanceof AncestryError) return { levels: [], unresolved: true };
        throw error;
      }
    };
    const direct = folderAccess ? parents.filter((p) => DRIVE_ID.test(p)) : [];
    const [found, access, lists] = await Promise.all([chain(), this.access(id, token), Promise.all(direct.map(async (p) => [p, await this.access(p, token)] as const))]);
    // A folder cannot be inside this folder and above it. It moved between the two reads.
    if (items?.some((item) => above.has(item.file.id))) { items = null; changed = true; }
    return { file, access, above, folderAccess: new Map(lists), items, changed, ...found };
  }
  private async state(target: ReadTarget, token: string): Promise<RawState> {
    const [file, dest] = await Promise.all([this.node(target.file, target.folderAccess, target.contents, token), target.dest === null ? null : this.node(target.dest, false, false, token)]);
    // The two chains can share folders, and the destination can be the folder of the file. Each chain reads them on its own.
    const differ = !!file && !!dest && [...file.above].some(([id, folder]) => { const other = dest.above.get(id); return !!other && factsOf(folder) !== factsOf(other); });
    return { file, dest, changed: differ || !!file?.changed || !!dest?.changed };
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
