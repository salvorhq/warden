import { z } from "zod";
import { GoogleMcpReader, ResponseTooLargeError, UnsupportedWriteError, type GoogleMcpOptions } from "../google/mcp-read.js";
import type { ReadOptions } from "../google/wait.js";
import { SourceUnavailableError } from "../messages/types.js";
import { DriveScopeError, sharedWithOwner, type ApiFile, type Download, type DriveApi, type ParentInfo } from "./api.js";
import { DriveQueryError, toMcpDriveQuery } from "./mcp-query.js";
import { FOLDER_MIME } from "./uri.js";

/**
 * The only Drive MCP tools that Warden may call. All are read only. DriveApi needs three of them: get_file_metadata,
 * search_files and download_file_content. read_file_content can leave out text of a large file, so no read uses it.
 */
export const DRIVE_MCP_ALLOWLIST = ["get_file_metadata", "search_files", "download_file_content", "read_file_content", "get_file_permissions",
  "list_recent_files", "list_shared_drives"] as const;

const SERVICE = "Google Drive";
const fileSchema = z.object({
  id: z.string().min(1), title: z.string().optional(), mimeType: z.string().optional(), fileSize: z.string().optional(), parentId: z.string().min(1).optional(),
  owner: z.string().optional(), ownerName: z.string().optional(), modifiedTime: z.string().optional(), createdTime: z.string().optional(), viewUrl: z.string().optional(),
  trashed: z.boolean().optional(), sharedDriveId: z.string().optional(), description: z.string().optional(),
  /** An opaque ID that changes with each change of the file. It takes the place of the REST `version`. */
  etag: z.string().min(1).optional(),
  capabilities: z.object({ canEdit: z.boolean().optional(), canAddChildren: z.boolean().optional() }).optional(),
  shortcutDetails: z.object({ targetFileId: z.string().optional(), targetMimeType: z.string().optional() }).optional(),
});
type McpFile = z.infer<typeof fileSchema>;
const searchSchema = z.object({ files: z.array(fileSchema).optional(), nextPageToken: z.string().optional() });
const contentSchema = z.object({ id: z.string().min(1), content: z.string() });
/** No snippets: Warden reads metadata before the approval, and a snippet is file content. */
const METADATA = { excludeContentSnippets: true, includeRichMetadata: true };
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new SourceUnavailableError("Google Drive MCP returned an invalid response.");
  return result.data;
}
const byName = (a: ApiFile, b: ApiFile): number => (a.name ?? "").localeCompare(b.name ?? "", "en", { numeric: true, sensitivity: "base" });
const folderFirst = (a: ApiFile, b: ApiFile): number => Number(b.mimeType === FOLDER_MIME) - Number(a.mimeType === FOLDER_MIME) || byName(a, b);
/** search_files cannot sort by name. Warden sorts each page itself, so the order holds in a page and not across pages. */
const PAGE_SORT = new Map([["name", byName], ["folder,name", folderFirst]]);
const SERVER_SORT = new Set(["modifiedTime", "modifiedTime desc", "modifiedTime asc", "viewedByMeTime desc"]);

/** Google Drive through Google's Drive MCP server. Warden Cloud uses it for reads. Self-hosted Warden uses GoogleDriveApi. */
export class DriveMcpApi implements DriveApi {
  // PENDING JAY'S DECISION (HAR-136 Gap #3b: Drive folder ancestry — direct parent vs parentId walk)
  // get_file_metadata gives one parentId and not the whole chain. Until the decision, Ancestry (./ancestry.js) walks
  // parentId up with one get_file_metadata call for each folder, so a rule on a higher folder still works. The walk
  // reads no folder twice, so a cycle ends. A chain over this depth fails closed: the policy denies the file.
  readonly ancestryLimits = { maxDepth: 10 };
  private readonly mcp: GoogleMcpReader<(typeof DRIVE_MCP_ALLOWLIST)[number]>;
  constructor(private readonly o: GoogleMcpOptions) {
    this.mcp = new GoogleMcpReader(o, { name: SERVICE, allowlist: DRIVE_MCP_ALLOWLIST, timeoutMs: 60_000, scopeError: (account) => new DriveScopeError(account) });
  }

  private toFile(f: McpFile): ApiFile {
    const { id, mimeType, modifiedTime, createdTime, trashed, description, capabilities } = f;
    const shortcut = f.shortcutDetails;
    return { id, mimeType, modifiedTime, createdTime, trashed, description, capabilities, name: f.title, size: f.fileSize, webViewLink: f.viewUrl, driveId: f.sharedDriveId, version: f.etag,
      ...(f.parentId ? { parents: [f.parentId] } : {}),
      // The answer has no "me" mark. Another address than the account's own counts as another owner.
      ...(f.owner ? { owners: [{ emailAddress: f.owner, displayName: f.ownerName, me: f.owner.toLowerCase() === this.o.address.toLowerCase() }] } : {}),
      ...(shortcut ? { shortcutDetails: { targetId: shortcut.targetFileId, targetMimeType: shortcut.targetMimeType } } : {}) };
  }

  async get(id: string, read?: ReadOptions): Promise<ApiFile | null> {
    const found = await this.mcp.call("get_file_metadata", { fileId: id, ...METADATA }, { target: id, ...(read ? { read } : {}) });
    if (found === null) return null;
    const file = this.toFile(parse(fileSchema, found));
    // "root" is an alias. Google answers with the real ID.
    if (id !== "root" && file.id !== id) throw new SourceUnavailableError("Google Drive returned another file.");
    return file;
  }

  async parents(id: string): Promise<ParentInfo | null> {
    const file = await this.get(id);
    return file && { parents: file.parents ?? [], shared: sharedWithOwner(file) };
  }

  async list(q: string, o: { limit: number; pageToken: string | null; orderBy?: string }): Promise<{ files: ApiFile[]; nextPageToken: string | null }> {
    const sort = o.orderBy === undefined ? undefined : PAGE_SORT.get(o.orderBy);
    if (o.orderBy !== undefined && !sort && !SERVER_SORT.has(o.orderBy)) throw new DriveQueryError("the sort order is not supported");
    const list = parse(searchSchema, await this.mcp.call("search_files", { query: toMcpDriveQuery(q), pageSize: Math.min(100, Math.max(1, o.limit)), ...METADATA,
      ...(o.orderBy !== undefined && !sort ? { orderBy: o.orderBy } : {}), ...(o.pageToken ? { pageToken: o.pageToken } : {}) }));
    const files = (list.files ?? []).map((f) => this.toFile(f)).slice(0, o.limit);
    return { files: sort ? files.sort(sort) : files, nextPageToken: list.nextPageToken || null };
  }

  download(id: string, maxBytes: number): Promise<Download> { return this.bytes({ fileId: id }, maxBytes); }
  export(id: string, mimeType: string, maxBytes: number): Promise<Download> { return this.bytes({ fileId: id, exportMimeType: mimeType }, maxBytes); }

  private async bytes(args: { fileId: string; exportMimeType?: string }, maxBytes: number): Promise<Download> {
    const encoded = Math.ceil(maxBytes / 3) * 4;
    let found: Record<string, unknown> | null;
    // An MCP answer can hold the content two times: in structuredContent and as text.
    try { found = await this.mcp.call("download_file_content", args, { maxResponseBytes: 2 * encoded + 65_536 }); }
    catch (error) { if (error instanceof ResponseTooLargeError) return { tooLarge: null }; throw error; }
    const file = parse(contentSchema, found);
    if (file.id !== args.fileId) throw new SourceUnavailableError("Google Drive returned another file.");
    if (file.content.length > encoded) return { tooLarge: null };
    if (file.content.length % 4 !== 0 || !BASE64.test(file.content)) throw new SourceUnavailableError("Google Drive MCP returned invalid base64.");
    const data = Buffer.from(file.content, "base64");
    return data.length > maxBytes ? { tooLarge: data.length } : data;
  }

  /* ---------- Writes: this client only reads. Each method fails and sends nothing. Warden Cloud writes through GoogleDriveApi (readsAndWritesDrive). ---------- */

  async generateId(): Promise<never> { throw new UnsupportedWriteError(SERVICE, "create file"); }
  async create(): Promise<never> { throw new UnsupportedWriteError(SERVICE, "create file"); }
  // PENDING JAY'S DECISION (HAR-136 Gap #3a: Drive restore from trash)
  // Google's Drive MCP server has no tool that restores a file from the trash. DriveApi has no restore method of its own:
  // it would be an update, and every update fails here.
  async update(): Promise<never> { throw new UnsupportedWriteError(SERVICE, "change file"); }
}
