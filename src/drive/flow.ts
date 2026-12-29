import { createHash } from "node:crypto";
import type { AuditEntry, AuditItem } from "../audit.js";
import type { Connector } from "../application/connector.js";
import { approvalPath, approved, changePath, intWithin, textWithin, type CallContext } from "../application/context.js";
import type { Call, CallOpening, Lifecycle } from "../application/lifecycle.js";
import { GOOGLE_CONNECT } from "../google/account-id.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../application/owner.js";
import type { Config } from "../config.js";
import { WRITE_DONE_MESSAGE, WRITE_UNKNOWN_NOTE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage, type WriteExecution } from "../executions.js";
import { hostedConnectionOf, NO_CONNECTION_ID_MESSAGE, sameHostedConnection, type GoogleTokenSource } from "../ports/google-tokens.js";
import type { ReadOptions } from "../google/wait.js";
import type { EmailAccountRow, EmailAccountStore } from "../messages/email/accounts.js";
import { ACCOUNT_ID } from "../messages/email/uri.js";
import { DRIVE_REQUEST_ITEM, HOSTED_OPERATION_FORMAT, isDriveOperation, SourceUnavailableError, type DriveCall, type DriveMedia, type DriveOperation,
  type DriveOperationName, type DriveTool, type StoredOperation } from "../messages/types.js";
import type { PendingRequest } from "../pending.js";
import type { ItemAnswer, PendingInfo, ResourceDecision, Status } from "../types.js";
import { driveAccess, reconsentCommand, type DriveAccess } from "./accounts.js";
import { NeedsReconnectError } from "../google/oauth.js";
import { Ancestry } from "./ancestry.js";
import { DriveForbiddenError, DriveScopeError, sharedWithOwner, type ApiFile, type DriveApi, type NewMedia } from "./api.js";
import { isWrite, type DrivePolicy, type DriveTarget } from "./policy.js";
import { fileWords, foldersWords, GOOGLE_DOC, GOOGLE_DRAWING, GOOGLE_SHEET, GOOGLE_SLIDES, quoted, sizeWords, typeWords } from "./summary.js";
import { oneLine } from "../text.js";
import { ALL_DRIVE, DRIVE_ID, driveIdOf, fileUri, FOLDER_MIME, folderUri, SHORTCUT_MIME } from "./uri.js";
import { chatApprovalText } from "../approvals/wording.js";
import type { WriteChange } from "../write-keys.js";

export interface FileOut {
  uri: string; id: string; name: string; type: string; mime_type: string | null; size: number | null;
  /** The direct parent folders, as Warden URIs. Empty for a file with no folder that the owner can see. */
  folders: string[];
  owner: string | null; modified_at: string | null; created_at: string | null; web_link: string | null;
  is_folder: boolean; trashed: boolean; shortcut_to: string | null; can_edit: boolean | null; account: string;
}
export interface ContentOut {
  format: string; mime_type: string; size: number; encoding: "text" | "base64";
  text: string | null; data_base64: string | null; truncated: boolean; sha256: string;
}
export interface DriveResponse {
  status: Status; source: "gdrive"; untrusted: true; account: string | null;
  files: FileOut[]; next_page_token: string | null; content: ContentOut | null; written: boolean;
  pending: PendingInfo | null; message: string | null;
  /**
   * On every search and list when the agent has no Full Drive access: the rules can always leave files out.
   * With Full Drive access, when the rules left out a file (a deny, or a file that asks, such as one shared with the owner),
   * or when any Drive deny rule exists for the agent or for all agents.
   * It never says which files or how many.
   */
  notice?: typeof FILTERED_NOTICE;
}
export const FILTERED_NOTICE = "Results filtered by the access rules. The list may be incomplete.";

interface Common { account?: string; purpose: string; task_id?: string | null }
export type DriveKind = "document" | "spreadsheet" | "presentation" | "pdf" | "folder" | "image";
export interface SearchInput extends Common { query?: string; type?: DriveKind; limit?: number; page_token?: string }
export interface ListFolderInput extends Common { folder?: string; limit?: number; page_token?: string }
export interface GetFileInput extends Common { file: string }
export interface ReadFileInput extends Common { file: string; format?: string }
export interface CreateFileInput extends Common {
  name: string; folder?: string; type: "document" | "spreadsheet" | "presentation" | "folder" | "file"; content?: string; content_type?: string;
}
export interface UploadFileInput extends Common { name: string; folder?: string; mime_type: string; data_base64: string }
export interface UpdateFileInput extends Common {
  file: string; name?: string; description?: string; content?: string; content_type?: string; data_base64?: string; mime_type?: string;
}
export interface MoveFileInput extends Common { file: string; folder: string }

interface Dependencies {
  accounts: EmailAccountStore;
  tokens: Pick<GoogleTokenSource, "load" | "peek">;
  apiFor: (account: EmailAccountRow) => DriveApi;
  policy: DrivePolicy; config: Config;
  now?: () => Date;
  /** The shared request lifecycle: the approval store, the audit log, the purpose check and the write protocol. */
  lifecycle: Lifecycle;
  /**
   * The hosted profile (review B1): a pending request stores selectors only. Its summary names files and folders by
   * their IDs, and the stored call holds no account address. The approval page reads the names again from Google
   * (ownerDisplay). Default false: the summary and the stored call of self-hosted Warden, as before.
   */
  hosted?: boolean;
}
/** One tool call. `call` is the lifecycle's handle; `ctx` and `entry` are its context and its audit entry. */
interface Frame {
  call: Call; ctx: CallContext; entry: AuditEntry; op?: DriveOperation;
  answer?: ItemAnswer; answerChanged?: boolean;
  /** the place of the call, read fresh from Drive. The audit uses it. */
  target?: DriveTarget;
  /** A new file under a rule: the key that an older Warden gave to the same file (newFile). */
  oldKey?: string;
}
const isStored = (value: unknown): value is DriveOperation => !!value && typeof value === "object" && isDriveOperation(value as StoredOperation);
const EMPTY = (): DriveResponse => ({ status: "not_available", source: "gdrive", untrusted: true, account: null, files: [], next_page_token: null,
  content: null, written: false, pending: null, message: null });
interface Result {
  files: FileOut[]; nextPageToken: string | null; content: ContentOut | null; written: boolean; filtered?: boolean;
  /** search and list: the place of each file, so the delivery transaction can judge each file again by the current rules. */
  places?: Map<string, DriveTarget>;
}
export class Refusal extends Error {
  constructor(readonly status: Status, readonly note: string, readonly agentMessage: string | null) { super(note); }
}

const SELF_WRITE = "A change to Google Drive needs the owner's own answer. approve_request cannot approve it. " +
  "The request stays open: ask the owner to answer it in Warden, then call check_request.";
const KIND_QUERY: Record<DriveKind, string> = {
  document: `mimeType = '${GOOGLE_DOC}'`, spreadsheet: `mimeType = '${GOOGLE_SHEET}'`, presentation: `mimeType = '${GOOGLE_SLIDES}'`,
  pdf: "mimeType = 'application/pdf'", folder: `mimeType = '${FOLDER_MIME}'`, image: "mimeType contains 'image/'",
};
const KIND_WORDS: Record<DriveKind, string> = {
  document: "Google Docs", spreadsheet: "Google Sheets", presentation: "Google Slides", pdf: "PDFs", folder: "folders", image: "images",
};
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
/** the export formats of Google files. The first one is the default. */
export const EXPORTS: Record<string, Record<string, string>> = {
  [GOOGLE_DOC]: { markdown: "text/markdown", text: "text/plain", html: "text/html", pdf: "application/pdf", docx: DOCX },
  [GOOGLE_SHEET]: { csv: "text/csv", pdf: "application/pdf", xlsx: XLSX },
  [GOOGLE_SLIDES]: { text: "text/plain", pdf: "application/pdf", pptx: PPTX },
  [GOOGLE_DRAWING]: { pdf: "application/pdf", png: "image/png", svg: "image/svg+xml" },
};
const FORMAT_WORDS: Record<string, string> = { markdown: "Markdown", text: "plain text", html: "HTML", pdf: "PDF", docx: "Word", csv: "CSV",
  xlsx: "Excel", pptx: "PowerPoint", png: "PNG image", svg: "SVG image", original: "the original file" };
/** New Google files and the text types that Google can convert into them. */
const CREATE_TYPES: Record<CreateFileInput["type"], { mime: string | null; content: string[] }> = {
  document: { mime: GOOGLE_DOC, content: ["text/markdown", "text/plain", "text/html"] },
  spreadsheet: { mime: GOOGLE_SHEET, content: ["text/csv"] },
  presentation: { mime: GOOGLE_SLIDES, content: [] },
  folder: { mime: FOLDER_MIME, content: [] },
  file: { mime: null, content: ["text/plain", "text/markdown", "text/csv", "text/html", "application/json"] },
};
const MIME = /^[a-z]+\/[a-z0-9][a-z0-9.+-]{0,100}$/;
const TEXT_MIMES = new Set(["application/json", "application/xml", "image/svg+xml", "application/javascript"]);
const isText = (mime: string) => mime.startsWith("text/") || TEXT_MIMES.has(mime);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const PAGE_TOKEN = /^[\x21-\x7e]{1,1000}$/;

/** Both make the same file from the same name, bytes and media type, so a file that one of them made is not made again by the other one. */
const NEW_FILE_TOOLS = ["gdrive_create_file", "gdrive_upload_file"] as const;
/** What a change does, for Call.once. The media type counts: Google makes another file from the same bytes as text and as HTML. It leaves out the summary and the ID of a new file: a folder can get a new name, and Google gives a new ID for each call. */
function changeOf({ tool, call, account, publicArgs }: DriveOperation): WriteChange | null {
  const about = { tool, account: { id: account.id, created_at: account.created_at } };
  switch (call.kind) {
    case "create": return { ...about, target: folderUri(call.folder), change: { content: publicArgs.content_sha256, media: call.media?.mimeType ?? null }, tool: NEW_FILE_TOOLS[0], tools: NEW_FILE_TOOLS };
    case "update": return { ...about, target: fileUri(call.file), change: { content: publicArgs.content_sha256, media: call.media?.mimeType ?? null }, state: { parents: [...call.parents].sort(), version: call.version },
      sets: { ...(call.name !== null ? { name: call.name } : {}), ...(call.description !== null ? { description: call.description } : {}), ...(call.media ? { content: [call.media.sha256, call.media.mimeType] } : {}) } };
    case "move": return { ...about, target: fileUri(call.file), change: { to: call.to }, state: { parents: [...call.parents].sort() }, sets: { place: call.to } };
    default: return null;
  }
}
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const PROVIDER = "Google Drive";
/**
 * Proof that Drive made no change, also after Warden sent the request: Drive refused it (rate limit, sign-in, permission, scope).
 * A time-out, a lost connection, a server error or an answer that Warden cannot read is NOT proof.
 */
const refusedByDrive = (error: unknown): boolean =>
  error instanceof DriveScopeError || error instanceof DriveForbiddenError || error instanceof NeedsReconnectError ||
  (error instanceof SourceUnavailableError && (error.status === 429 || error.status === 401 || error.status === 403));
/** The HTTP status of Drive's answer, for the result entry of a give-back. The two typed refusals come from an HTTP 403. */
const statusOfDrive = (error: unknown): number | undefined =>
  error instanceof SourceUnavailableError ? error.status : error instanceof DriveScopeError || error instanceof DriveForbiddenError ? 403 : undefined;
const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");
/** Drive query strings quote with '. Warden builds every query; agent words only enter as an escaped literal. */
const literal = (text: string) => `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const parentsOf = (f: ApiFile) => (f.parents ?? []).filter((p) => DRIVE_ID.test(p));
const nameOf = (f: ApiFile) => oneLine(f.name ?? "Untitled", 200);
/** Google calls the root of My Drive "My Drive". It has no parent and the owner owns it. A shared folder without a visible parent is not the root. */
const isRoot = (f: ApiFile) => !f.parents?.length && !f.driveId && f.owners?.[0]?.me === true && f.name === "My Drive" && f.mimeType === FOLDER_MIME;
const cleanName = (v: unknown): string | null => textWithin(v, 255) && !/[\u0000-\u001f\u007f]/.test(v as string) ? (v as string).trim() : null;

/** one folder for the owner's rule form. */
export interface OwnerFolder { resource: string; name: string; detail: string | null }
/** the owner's folders, and the addresses whose list failed or stopped at the page limit. */
export interface OwnerFolders { folders: OwnerFolder[]; failed: string[]; truncated: string[] }

/**
 * Google Drive for agents. Same approval model as Calendar and email: Warden authorizes the exact call before
 * it returns any file data or writes anything. Before the approval, Warden reads only the metadata that the prompt shows
 * (file name, type, size, owner and folder names). That metadata goes to the owner, never to the agent.
 * A call on one file has the file as its approval item. Its content goes only with that file's approval.
 * Every write asks, unless an exact write rule on the folder allows it.
 */
declare module "../application/connector.js" {
  /** The fields that this connector adds to a check_request answer. */
  interface CheckFields extends Pick<DriveResponse, "account" | "files" | "next_page_token" | "content" | "written" | "notice"> {}
}

export class DriveFlow {
  private readonly now: () => Date;
  /** The connector value that the lifecycle knows (plan 3.7). The methods of this class are its tool handlers. */
  readonly connector: Connector<DriveOperation>;
  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? (() => new Date());
    this.connector = deps.lifecycle.register<Connector<DriveOperation>>({
      id: "gdrive", source: "gdrive", needsPurpose: true, change: changeOf,
      tools: [
        { name: "gdrive_search", handler: (ctx, input: SearchInput) => this.search(ctx, input) },
        { name: "gdrive_list_folder", handler: (ctx, input: ListFolderInput) => this.listFolder(ctx, input) },
        { name: "gdrive_get_file", handler: (ctx, input: GetFileInput) => this.getFile(ctx, input) },
        { name: "gdrive_read_file", handler: (ctx, input: ReadFileInput) => this.readFile(ctx, input) },
        { name: "gdrive_create_file", handler: (ctx, input: CreateFileInput) => this.createFile(ctx, input) },
        { name: "gdrive_upload_file", handler: (ctx, input: UploadFileInput) => this.uploadFile(ctx, input) },
        { name: "gdrive_update_file", handler: (ctx, input: UpdateFileInput) => this.updateFile(ctx, input) },
        { name: "gdrive_move_file", handler: (ctx, input: MoveFileInput) => this.moveFile(ctx, input) },
      ],
      available: () => this.available(),
      // Hosted (review round 2, finding 18): only a request in the hosted format. An older row is unreadable here, so its
      // summary is never shown, returned or copied.
      payload: { version: 2, check: (op, items) => assertWholeRequestItem(items, op.item), adopt: (stored) => this.readable(stored) ? stored : null,
        read: (version, payload) => version === 2 && this.readable(payload) ? payload : null },
      // check_request has an `items` key. This connector returns its data in its own fields, so the key is empty.
      resume: async (ctx, requestId, answer) => ({ ...(await this.resume(ctx, requestId, answer)), items: [] }),
      owner: {
        // The owner list shows the summary of the call and one generic item. The two null keys are part of the printed shape.
        summary: (request, op) => ({ ...ownerBase(request), question: op.summary, operation: { op: op.op, args: op.publicArgs }, granola: null, notion: null,
          items: [{ resource: op.item, description: op.op === "search" || op.op === "read" ? "Google Drive request" : "Google Drive change", reason: "Allow this one Drive request.",
            state: request.items.find((item) => item.state === "pending")?.state ?? request.items[0]?.state ?? "expired", count: null }] }),
        review: (request, op, answer, resource) => wholeRequestReview({ request, answer, resource, item: op.item,
          what: "Google Drive request", question: `${op.op} Google Drive`, source: "gdrive", args: op.publicArgs }),
        display: (_request, op, signal) => this.ownerDisplay(op, signal),
      },
    });
  }

  /** One tool call through the lifecycle: it ends with a committed audit entry, or with the empty answer. */
  private run(ctx: CallContext, opening: CallOpening, work: (frame: Frame) => Promise<DriveResponse>): Promise<DriveResponse> {
    let frame: Frame | undefined;
    const of = (call: Call): Frame => frame ??= { call, ctx: call.ctx, entry: call.entry };
    return this.deps.lifecycle.run(ctx, this.connector, opening, { work: (call) => work(of(call)), failure: (call, error) => this.failed(of(call), error), unavailable: EMPTY });
  }

  get limits(): { maxReadBytes: number; maxUploadBytes: number } {
    return { maxReadBytes: this.deps.config.drive.max_read_bytes, maxUploadBytes: this.deps.config.drive.max_upload_bytes };
  }

  /** True when at least one Google account has a token with a Drive scope. */
  available(): boolean { return this.access().some((a) => a.read); }
  access(): DriveAccess[] { return driveAccess(this.deps.accounts, this.deps.tokens); }

  /* ---------- Read tools ---------- */

  search(ctx: CallContext, input: SearchInput): Promise<DriveResponse> {
    return this.run(ctx, { tool: "gdrive_search", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const limit = input.limit ?? 20;
      const query = input.query === undefined ? null : input.query.trim();
      if (!intWithin(limit, 100) || (input.query !== undefined && !textWithin(input.query, 200)) ||
        (input.type !== undefined && !Object.hasOwn(KIND_QUERY, input.type)) || !this.pageToken(input.page_token)) throw this.bad();
      const account = this.pickAccount(input.account, "search");
      const type = input.type ?? null;
      const what = type ? ` (${KIND_WORDS[type]} only)` : "";
      return this.start(frame, { target: { levels: [], search: true }, tool: "gdrive_search", op: "search", account, item: DRIVE_REQUEST_ITEM,
        call: { kind: "search", query, type, limit, pageToken: input.page_token ?? null },
        publicArgs: { account: account.id, query, type, limit, next_page: input.page_token !== undefined },
        summary: (query ? `Search your Google Drive for ${quoted(query)}${what}.` : `List your most recently changed Google Drive files${what}.`) +
          ` Warden shows the names and details of up to ${limit} files. No file content.`,
        need: query ? `names and details of the owner's Drive files that match "${query}"` : "names and details of the owner's recent Drive files" });
    });
  }

  listFolder(ctx: CallContext, input: ListFolderInput): Promise<DriveResponse> {
    return this.run(ctx, { tool: "gdrive_list_folder", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const limit = input.limit ?? 50;
      if (!intWithin(limit, 100) || !this.pageToken(input.page_token)) throw this.bad();
      const { account, folder, target } = await this.findFolder(input.folder ?? "root", input.account, "search", frame.ctx.agent.id);
      return this.start(frame, { target, tool: "gdrive_list_folder", op: "search", account, item: DRIVE_REQUEST_ITEM,
        call: { kind: "list", folder: folder.id, limit, pageToken: input.page_token ?? null },
        publicArgs: { account: account.id, folder: folderUri(folder.id), limit, next_page: input.page_token !== undefined },
        summary: listWords(this.folderWords(folder), limit),
        need: "names and details of the files in one folder of the owner's Drive" });
    });
  }

  getFile(ctx: CallContext, input: GetFileInput): Promise<DriveResponse> {
    return this.run(ctx, { tool: "gdrive_get_file", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const { account, file, target } = await this.findFile(input.file, input.account, "read", frame);
      return this.start(frame, { target, tool: "gdrive_get_file", op: "read", account, item: fileUri(file.id),
        call: { kind: "get", file: file.id, parents: parentsOf(file) }, publicArgs: { account: account.id, file: fileUri(file.id) },
        summary: getWords(await this.fileWords(account, file)),
        need: "the details of one file in the owner's Drive" });
    });
  }

  readFile(ctx: CallContext, input: ReadFileInput): Promise<DriveResponse> {
    return this.run(ctx, { tool: "gdrive_read_file", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      if (input.format !== undefined && !(typeof input.format === "string" && /^[a-z]{2,10}$/.test(input.format))) throw this.bad();
      const { account, file, target } = await this.findFile(input.file, input.account, "read", frame);
      const mime = file.mimeType ?? "application/octet-stream";
      const exports = EXPORTS[mime];
      let format: string; let exportMime: string | null = null;
      if (mime === FOLDER_MIME) throw new Refusal("not_available", "is_folder", "This is a folder. Use gdrive_list_folder.");
      if (mime === SHORTCUT_MIME) {
        throw new Refusal("not_available", "is_shortcut", file.shortcutDetails?.targetId && DRIVE_ID.test(file.shortcutDetails.targetId)
          ? "This is a shortcut. Its details (gdrive_get_file) name the file that it points to." : "This is a shortcut to a file that Warden cannot see.");
      }
      if (exports) {
        format = input.format ?? Object.keys(exports)[0]!;
        exportMime = exports[format] ?? null;
        if (!exportMime) throw this.bad(`This ${typeWords(mime)} can be read as: ${Object.keys(exports).join(", ")}.`);
      } else if (mime.startsWith("application/vnd.google-apps.")) {
        throw new Refusal("not_available", "no_content", `Warden cannot read the content of a ${typeWords(mime)}.`);
      } else {
        if (input.format !== undefined && input.format !== "original") throw this.bad("Only Google Docs, Sheets, Slides and Drawings have other formats. Leave out format.");
        format = "original";
        const size = file.size !== undefined ? Number(file.size) : null;
        if (size !== null && size > this.deps.config.drive.max_read_bytes) {
          throw new Refusal("not_available", "too_large", `The file is larger than the ${sizeWords(this.deps.config.drive.max_read_bytes)} limit.`);
        }
      }
      return this.start(frame, { target, tool: "gdrive_read_file", op: "read", account, item: fileUri(file.id),
        call: { kind: "read", file: file.id, parents: parentsOf(file), format, exportMime },
        publicArgs: { account: account.id, file: fileUri(file.id), format },
        summary: readWords(await this.fileWords(account, file), format),
        need: "the content of one file in the owner's Drive" });
    });
  }

  /* ---------- Write tools ---------- */

  createFile(ctx: CallContext, input: CreateFileInput): Promise<DriveResponse> {
    return this.run(ctx, { tool: "gdrive_create_file", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const name = cleanName(input.name);
      const spec = typeof input.type === "string" && Object.hasOwn(CREATE_TYPES, input.type) ? CREATE_TYPES[input.type] : null;
      if (!name || !spec) throw this.bad();
      let media: DriveMedia | null = null;
      if (input.content !== undefined) {
        const contentType = input.content_type ?? spec.content[0];
        if (typeof input.content !== "string" || !contentType || !spec.content.includes(contentType)) {
          throw this.bad(spec.content.length ? `For this type, content_type must be one of: ${spec.content.join(", ")}.` : "This type takes no content.");
        }
        media = this.media(contentType, Buffer.from(input.content, "utf8"));
      } else if (input.content_type !== undefined) throw this.bad("Give content with content_type.");
      const mimeType = spec.mime ?? media?.mimeType ?? "text/plain";
      return this.newFile(frame, { tool: "gdrive_create_file", name, folder: input.folder, account: input.account, mimeType, media });
    });
  }

  uploadFile(ctx: CallContext, input: UploadFileInput): Promise<DriveResponse> {
    return this.run(ctx, { tool: "gdrive_upload_file", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const name = cleanName(input.name);
      if (!name || typeof input.mime_type !== "string" || !MIME.test(input.mime_type) || input.mime_type.startsWith("application/vnd.google-apps.")) {
        throw this.bad("Give a name and a media type, such as application/pdf.");
      }
      const media = this.media(input.mime_type, this.decode(input.data_base64));
      return this.newFile(frame, { tool: "gdrive_upload_file", name, folder: input.folder, account: input.account, mimeType: media.mimeType, media });
    });
  }

  updateFile(ctx: CallContext, input: UpdateFileInput): Promise<DriveResponse> {
    return this.run(ctx, { tool: "gdrive_update_file", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const name = input.name === undefined ? null : cleanName(input.name);
      if (input.name !== undefined && !name) throw this.bad("Give a name of 1 to 255 characters on one line.");
      if (input.description !== undefined && !(typeof input.description === "string" && input.description.length <= 4000)) throw this.bad();
      if (input.content !== undefined && input.data_base64 !== undefined) throw this.bad("Give content or data_base64, not both.");
      const { account, file, target } = await this.findFile(input.file, input.account, "update", frame);
      const mime = file.mimeType ?? "application/octet-stream";
      let media: DriveMedia | null = null;
      if (input.content !== undefined || input.data_base64 !== undefined) {
        if (mime === FOLDER_MIME || mime === SHORTCUT_MIME) throw this.bad("A folder or a shortcut has no content.");
        const convert = Object.values(CREATE_TYPES).find((t) => t.mime === mime);
        if (input.content !== undefined) {
          const allowed = convert ? convert.content : CREATE_TYPES.file.content;
          const contentType = input.content_type ?? allowed[0];
          if (typeof input.content !== "string" || !contentType || !allowed.includes(contentType)) {
            throw this.bad(allowed.length ? `For this file, content_type must be one of: ${allowed.join(", ")}.` : "Warden cannot replace the content of this file type.");
          }
          media = this.media(contentType, Buffer.from(input.content, "utf8"));
        } else {
          if (mime.startsWith("application/vnd.google-apps.")) throw this.bad("To change a Google file, give text content.");
          if (typeof input.mime_type !== "string" || !MIME.test(input.mime_type)) throw this.bad("Give the media type of data_base64.");
          media = this.media(input.mime_type, this.decode(input.data_base64));
        }
      } else if (input.content_type !== undefined || input.mime_type !== undefined) throw this.bad("Give the content with its type.");
      if (name === null && input.description === undefined && !media) throw this.bad("Give a new name, a description or new content.");
      const description = input.description ?? null;
      return this.start(frame, { target, tool: "gdrive_update_file", op: "update", account, item: fileUri(file.id),
        call: { kind: "update", file: file.id, parents: parentsOf(file), version: file.version ?? null, name, description, media },
        // The audit holds hashes and sizes, never the new name, text or bytes.
        publicArgs: { account: account.id, file: fileUri(file.id), rename: name !== null, description: description !== null,
          size: media?.size ?? null, mime_type: media?.mimeType ?? null, content_sha256: sha256(JSON.stringify({ name, description, media: media?.sha256 ?? null })) },
        summary: updateWords(await this.fileWords(account, file), name, description, media),
        need: "change one file in the owner's Drive" });
    });
  }

  moveFile(ctx: CallContext, input: MoveFileInput): Promise<DriveResponse> {
    return this.run(ctx, { tool: "gdrive_move_file", purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      this.common(input);
      const { account, file } = await this.findFile(input.file, input.account, "move", frame);
      const { folder } = await this.findFolder(input.folder, account.id, "move", frame.ctx.agent.id);
      if (folder.id === file.id) throw this.bad("A folder cannot go into itself.");
      // every folder that the file leaves and the folder that it enters need access, each on its own.
      const target = await this.moveTarget(this.ancestry(account), file, folder.id);
      return this.start(frame, { target, tool: "gdrive_move_file", op: "move", account, item: fileUri(file.id),
        call: { kind: "move", file: file.id, parents: parentsOf(file), to: folder.id },
        publicArgs: { account: account.id, file: fileUri(file.id), to: folderUri(folder.id), from_count: parentsOf(file).length },
        summary: moveWords(await this.fileWords(account, file, "from"), this.folderWords(folder)),
        need: "move one file to another folder in the owner's Drive" });
    });
  }

  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<DriveResponse> {
    return this.run(ctx, { tool: answer === undefined ? "check_request" : "approve_request", purpose: null, taskId: null }, async (frame) => {
      if (!textWithin(requestId, 100) || answer !== undefined && (!ctx.agent.chat_approval || !["allow_once", "deny"].includes(answer))) throw this.bad();
      const request = frame.call.stored(requestId);
      const stored = frame.call.payloadOf<DriveOperation>(request);
      if (!request || !stored || request.agent !== ctx.agent.id ||
        answer !== undefined && request.approval_mode === "owner") throw new Refusal("not_available", "unknown_request", null);
      frame.op = stored; frame.call.adopt(request);
      Object.assign(frame.entry, { purpose: request.purpose, task_id: request.task_id, args: stored.publicArgs });
      // An approve_request answer is the agent's word, not the owner's. It cannot approve a change on any path,
      // also when the client can show forms (the Notion guard). A deny stays possible.
      if (answer === "allow_once" && isWrite(stored.op)) {
        throw new Refusal("not_available", "chat_approval_not_for_writes", SELF_WRITE);
      }
      if (answer !== undefined) {
        frame.entry.approval_path = "chat"; frame.entry.weak = true;
        this.answer(frame, answer);
      } else await this.prompt(frame, request);
      return this.complete(frame);
    });
  }

  /**
   * Owner only: the web app lists folders to name rule targets, and a later "always allowed" picker can use the same list.
   * No agent path calls this. Each folder has a rule resource URI, a name and a detail line.
   * the result also names the accounts whose list failed or stopped at the page limit, so a name never binds a rule
   * to a folder of the wrong account.
   */
  async ownerFolders(): Promise<OwnerFolders> {
    const failed: string[] = [];
    const truncated: string[] = [];
    // Accounts list in parallel, so the 2-second wait of the web page covers all of them.
    const lists = await Promise.all(this.access().filter((a) => a.read).map(async (access) => {
      const out: OwnerFolder[] = [];
      try {
        const api = this.deps.apiFor(access.account);
        const root = await api.get("root");
        if (root && DRIVE_ID.test(root.id)) out.push({ resource: folderUri(root.id), name: "My Drive", detail: access.account.address });
        let pageToken: string | null = null;
        for (let page = 0; page < 5; page++) {
          const found: { files: ApiFile[]; nextPageToken: string | null } = await api.list(`mimeType = '${FOLDER_MIME}' and trashed = false`, { limit: 100, pageToken, orderBy: "name" });
          // Only the owner's own folders and shared drives. A folder that someone else shared needs a link, so a name cannot bind a rule to it.
          for (const f of found.files) if (DRIVE_ID.test(f.id) && (f.owners?.[0]?.me === true || f.driveId)) out.push({ resource: folderUri(f.id), name: nameOf(f), detail: access.account.address });
          pageToken = found.nextPageToken;
          if (!pageToken) break;
        }
        if (pageToken) truncated.push(access.account.address);
      } catch { failed.push(access.account.address); /* One account fails alone. The others still list. */ }
      return out;
    }));
    return { folders: lists.flat(), failed, truncated };
  }

  /* ---------- Input ---------- */

  private bad(message: string | null = null): Refusal { return new Refusal("not_available", "invalid_input", message); }
  private common(input: { purpose: unknown; task_id?: unknown; account?: unknown }): void {
    if (!textWithin(input.purpose, 2000) || !(input.task_id === undefined || input.task_id === null || typeof input.task_id === "string" && input.task_id.length <= 200) ||
      !(input.account === undefined || typeof input.account === "string" && ACCOUNT_ID.test(input.account))) throw this.bad();
  }
  private pageToken(value: unknown): boolean { return value === undefined || typeof value === "string" && PAGE_TOKEN.test(value); }
  private decode(value: unknown): Buffer {
    const text = typeof value === "string" ? value.replace(/\s+/g, "") : "";
    if (!text || text.length % 4 !== 0 || !BASE64.test(text)) throw this.bad("data_base64 must be standard base64.");
    return Buffer.from(text, "base64");
  }
  private media(mimeType: string, data: Buffer): DriveMedia {
    const max = this.deps.config.drive.max_upload_bytes;
    if (data.length > max) throw this.bad(`New content can be at most ${sizeWords(max)}.`);
    return { mimeType, base64: data.toString("base64"), size: data.length, sha256: sha256(data) };
  }

  /* ---------- Accounts, files and folders (Warden only; nothing reaches the agent before authorization) ---------- */

  private usable(a: DriveAccess, op: DriveOperationName): boolean { return isWrite(op) ? a.write : a.read; }
  private refuseAccess(a: DriveAccess, op: DriveOperationName): Refusal {
    const what = a.problem === "missing_scopes" && isWrite(op) && a.read ? "Changing Google Drive files is" : "Google Drive is";
    return new Refusal("not_available", a.problem === "missing_scopes" ? "missing_drive_scope" : "needs_reconnect",
      `${what} not enabled for the Google account "${a.account.id}". Ask the owner to run: ${reconsentCommand(a.account.id)}`);
  }
  private candidates(account: string | undefined, op: DriveOperationName): EmailAccountRow[] {
    const all = this.access();
    if (account !== undefined) {
      const found = all.find((a) => a.account.id === account);
      if (!found) throw new Refusal("not_available", "unknown_account", "No Google account has this name.");
      if (!this.usable(found, op)) throw this.refuseAccess(found, op);
      return [found.account];
    }
    const usable = all.filter((a) => this.usable(a, op));
    if (!usable.length) {
      if (all.length) throw this.refuseAccess(all[0]!, op);
      throw new Refusal("not_available", "no_account", `No Google account is connected. Ask the owner to run: ${this.deps.hosted ? "warden google connect" : GOOGLE_CONNECT}`);
    }
    return usable.map((a) => a.account);
  }
  private pickAccount(account: string | undefined, op: DriveOperationName): EmailAccountRow {
    const list = this.candidates(account, op);
    if (list.length > 1) throw new Refusal("clarify", "several_accounts", `Several Google accounts are connected. Give account: ${list.map((a) => a.id).join(", ")}.`);
    return list[0]!;
  }
  private sourceRefusal(error: unknown): Refusal {
    if (error instanceof DriveScopeError) return new Refusal("not_available", "missing_drive_scope", error.message);
    if (error instanceof NeedsReconnectError) return new Refusal("not_available", "needs_reconnect", "The Google sign-in needs to be renewed. Ask the owner to run: warden google check");
    if (error instanceof DriveForbiddenError) return new Refusal("not_available", "drive_refused", "Google Drive refused this change. The owner may only have view access.");
    if (error instanceof Refusal) return error;
    if (error instanceof SourceUnavailableError) return new Refusal("not_available", "source_unavailable", "Google Drive is not available now. Try again later.");
    throw error;
  }
  private async get(account: EmailAccountRow, id: string, read?: ReadOptions): Promise<ApiFile | null> {
    try { return await this.deps.apiFor(account).get(id, ...(read ? [read] : [])); }
    catch (error) { throw this.sourceRefusal(error); }
  }
  /** A stored Drive operation. Hosted: also in the hosted format. */
  private readable(value: unknown): value is DriveOperation {
    return isStored(value) && (!this.deps.hosted || value.format === HOSTED_OPERATION_FORMAT);
  }
  /**
   * A file ID, URI or link. The first account that can see the file serves it.
   * A deny rule ends the call here, before any message that could show that the file exists.
   */
  private async findFile(value: unknown, account: string | undefined, op: DriveOperationName, frame: Frame): Promise<{ account: EmailAccountRow; file: ApiFile; target: DriveTarget }> {
    const id = typeof value === "string" ? driveIdOf(value) : null;
    if (!id || id === "root") throw this.bad("Give a file uri from an earlier result, such as gdrive:file:<id>, or a Drive link.");
    for (const row of this.candidates(account, op)) {
      const file = await this.get(row, id);
      if (!file) continue;
      const target = await this.fileTarget(this.ancestry(row), file);
      if (this.deps.policy.decide({ agent: frame.ctx.agent.id, operation: op, target, purposeFit: 1 }).kind === "deny") {
        throw new Refusal("not_available", "denied", null);
      }
      return { account: row, file, target };
    }
    throw new Refusal("not_available", "unknown_file", null);
  }
  /** For DriveEditFlow (self-hosted): the accounts that a write can use, with the refusals of the other write tools. */
  editAccounts(account: string | undefined): EmailAccountRow[] { return this.candidates(account, "update"); }
  /** For DriveEditFlow: the account can still write. It throws the refusal of the missing access. Local facts only. */
  assertWritable(account: EmailAccountRow): void {
    const access = this.access().find((a) => a.account.id === account.id) ?? { account, read: false, write: false, missing: [], problem: "no_token" as const };
    if (!this.usable(access, "update")) throw this.refuseAccess(access, "update");
  }
  /** For DriveEditFlow: the refusal of an error of Google Drive. */
  refusalOf(error: unknown): Refusal { return this.sourceRefusal(error); }
  /** "root" (My Drive) needs one account. Another folder uses the first account that can see it. */
  private async findFolder(value: unknown, account: string | undefined, op: DriveOperationName, agent: string): Promise<{ account: EmailAccountRow; folder: ApiFile; target: DriveTarget }> {
    const id = typeof value === "string" ? (value.trim() === "root" ? "root" : driveIdOf(value)) : null;
    if (!id) throw this.bad("Give a folder uri from an earlier result, such as gdrive:folder:<id>, a Drive folder link, or root.");
    const list = this.candidates(account, op);
    if (id === "root" && list.length > 1) throw new Refusal("clarify", "several_accounts", `Several Google accounts are connected. Give account: ${list.map((a) => a.id).join(", ")}.`);
    for (const row of list) {
      const folder = await this.get(row, id);
      if (!folder) continue;
      // A deny on the folder ends the call before any message that could show what the ID is.
      const target = await this.folderTarget(this.ancestry(row), folder.id, folder);
      if (this.deps.policy.decide({ agent, operation: op, target, purposeFit: 1 }).kind === "deny") {
        throw new Refusal("not_available", "denied", null);
      }
      if (folder.mimeType !== FOLDER_MIME || !DRIVE_ID.test(folder.id)) throw this.bad("This is not a folder.");
      return { account: row, folder, target };
    }
    throw new Refusal("not_available", "unknown_folder", null);
  }
  /** the folders above a file or a folder come from Drive for this call only. Nothing is kept for the next call. */
  private ancestry(account: EmailAccountRow): Ancestry {
    const api = this.deps.apiFor(account);
    return new Ancestry((id) => api.parents(id));
  }
  /**
   * A file's place: its direct parents and the folders above them. A folder's place starts with the folder itself. A failure fails closed.
   * Every parent ID counts: an invalid one fails closed too, so it cannot hide a deny rule. `shared` marks a folder above that someone else shared.
   */
  private async fileTarget(ancestry: Ancestry, f: ApiFile): Promise<DriveTarget> {
    const parents = f.parents ?? [];
    const folder = f.mimeType === FOLDER_MIME;
    const base = { ...(folder ? {} : { file: f.id }), orphan: parents.length === 0 };
    try {
      ancestry.seed(f.id, { parents, shared: sharedWithOwner(f) });
      const levels = await ancestry.levels(folder ? [f.id] : parents);
      return { ...base, levels, ...(ancestry.sharedIn(levels) ? { shared: true } : {}) };
    } catch { return { ...base, levels: [], unresolved: true }; }
  }
  /** `known` is the folder as Warden has just read it, so its parents need no second lookup. */
  private async folderTarget(ancestry: Ancestry, id: string, known?: ApiFile): Promise<DriveTarget> {
    try {
      if (known) ancestry.seed(id, { parents: known.parents ?? [], shared: sharedWithOwner(known) });
      const levels = await ancestry.levels([id]);
      return { levels, ...(ancestry.sharedIn(levels) ? { shared: true } : {}) };
    } catch { return { levels: [], unresolved: true }; }
  }
  /**
   * a move takes the file out of every current parent. Each parent's chain must have access on its own, not only one of them.
   * The target folder must have access too. A chain that Warden cannot read fails closed.
   */
  private async moveTarget(ancestry: Ancestry, file: ApiFile, to: string): Promise<DriveTarget> {
    const from = await this.fileTarget(ancestry, file);
    const into = await this.folderTarget(ancestry, to);
    const each: string[][][] = [];
    try { for (const parent of parentsOf(file)) each.push(await ancestry.levels([parent])); }
    catch { return { ...from, levels: [], dest: into.levels, unresolved: true }; }
    return { ...from, each, dest: into.levels, unresolved: from.unresolved || into.unresolved, ...(from.shared || into.shared ? { shared: true } : {}) };
  }
  /** Hosted: the folder by its ID, not its name, because the text is stored with the request (review B1). */
  private folderWords(folder: ApiFile, names = !this.deps.hosted): string {
    return isRoot(folder) ? "your My Drive" : names ? `the folder ${quoted(folder.name ?? "Untitled")}` : `the folder ${folderUri(folder.id)}`;
  }
  /**
   * The file and its folders for the prompt: “Budget” (Google Sheet, 24 KB, owned by you) in the folder “Finance”.
   * Hosted: the file and folder IDs only, with no Drive call. `link` joins the file and its folders.
   */
  private async fileWords(account: EmailAccountRow, file: ApiFile, link = "in", names = !this.deps.hosted, read?: ReadOptions): Promise<string> {
    if (!names) {
      const parents = parentsOf(file);
      return `${fileUri(file.id)}${parents.length ? ` ${link} ${parents.length === 1 ? "the folder" : "the folders"} ${parents.slice(0, 5).map(folderUri).join(", ")}` : ""}`;
    }
    return `${fileWords(file)} ${link} ${await this.parentWords(account, file, read)}`;
  }

  /**
   * Owner only, hosted: the names of a stored request for the approval page, read again from Google with the owner's token.
   * Nothing is written. null: the request names no file or folder, or a read failed (the page then shows the IDs only).
   */
  async ownerDisplay(op: DriveOperation, signal?: AbortSignal): Promise<string | null> {
    const row = this.deps.accounts.get(op.account.id);
    // The bound account, its connection and a current read access, before any Google call (review round 1, M8).
    // The token comes from peek(), with no maintenance write. A port without it gives no names (round 2, finding 8).
    const access = this.access().find((a) => a.account.id === op.account.id);
    const hosted = !!this.deps.hosted;
    if (!row || !this.bound(row, op) || !access?.read || op.call.kind === "search" || hosted && !this.deps.tokens.peek) return null;
    const call = op.call;
    const api = this.deps.apiFor(row);
    const stop: ReadOptions | undefined = hosted ? { signal, readOnly: true } : signal ? { signal } : undefined;
    const folder = async (id: string) => { const f = await api.get(id, stop); return f ? this.folderWords(f, true) : null; };
    if (call.kind === "list" || call.kind === "create") {
      const words = await folder(call.folder);
      if (!words) return null;
      return call.kind === "list" ? listWords(words, call.limit) : newFileWords(op.tool, call.name, call.mimeType, call.media, words);
    }
    const file = await api.get(call.file, stop);
    if (!file) return null;
    switch (call.kind) {
      case "get": return getWords(await this.fileWords(row, file, "in", true, stop));
      case "read": return readWords(await this.fileWords(row, file, "in", true, stop), call.format);
      case "update": return updateWords(await this.fileWords(row, file, "in", true, stop), call.name, call.description, call.media);
      case "move": {
        const to = await folder(call.to);
        return to ? moveWords(await this.fileWords(row, file, "from", true, stop), to) : null;
      }
    }
  }
  /**
   * The account row is the one that the request bound. Self-hosted compares created_at and the address. Hosted compares
   * created_at and the connection ID (review round 1, M5): a reconnect that keeps the account row still changes it.
   */
  private bound(row: EmailAccountRow, op: DriveOperation): boolean {
    if (row.created_at !== op.account.created_at) return false;
    return this.deps.hosted ? sameHostedConnection(op.account.generation, hostedConnectionOf(this.deps.tokens, row.id)) : row.address === op.account.address;
  }
  private connectionField(account: string): { generation?: string } {
    const generation = this.deps.hosted ? hostedConnectionOf(this.deps.tokens, account) : undefined;
    return generation !== undefined ? { generation } : {};
  }
  /** Hosted (review round 1, M6): the bound account, its connection and the connector scope, right before delivery. */
  private connected(op: DriveOperation): boolean {
    const row = this.deps.accounts.get(op.account.id);
    const access = this.access().find((a) => a.account.id === op.account.id);
    return !!row && this.bound(row, op) && !!access && this.usable(access, op.op);
  }
  /** Folder names for the prompt, at most five lookups. A folder that the owner cannot open has no name. */
  private async parentWords(account: EmailAccountRow, file: ApiFile, read?: ReadOptions): Promise<string> {
    const names: string[] = [];
    for (const id of parentsOf(file).slice(0, 5)) {
      const folder = await this.get(account, id, read);
      names.push(folder ? (isRoot(folder) ? "My Drive" : folder.name ?? "Untitled") : "a folder that you cannot open");
    }
    return foldersWords(names);
  }

  /** gdrive_create_file and gdrive_upload_file. Warden gets the new file ID before the approval, so a retry never makes a second file. */
  private async newFile(frame: Frame, o: { tool: DriveTool; name: string; folder: string | undefined; account: string | undefined; mimeType: string;
    media: DriveMedia | null }): Promise<DriveResponse> {
    const { account, folder, target } = await this.findFolder(o.folder ?? "root", o.account, "create", frame.ctx.agent.id);
    const agent = frame.ctx.agent.id;
    let id: string;
    try { id = await this.deps.apiFor(account).generateId(); }
    catch (error) { throw this.sourceRefusal(error); }
    const contentSha = sha256(JSON.stringify({ name: o.name, mimeType: o.mimeType, media: o.media?.sha256 ?? null }));
    // The same agent, account, folder, name and content give the same key. A repeat finds the first file by this key.
    // Google converts the bytes by their media type, so the type is a part of the key. The key of an older Warden did not have it. That
    // key still counts, but not when the same bytes can have more than one type, as for a document. The hosted profile keeps the old key.
    const oldKey = sha256(JSON.stringify({ agent, account: account.id, folder: folder.id, content: contentSha })).slice(0, 40);
    const key = this.deps.hosted ? oldKey : sha256(JSON.stringify(["warden-file-2", frame.ctx.agent.uid, account.id, account.created_at, folder.id, contentSha, o.media?.mimeType ?? null])).slice(0, 40);
    const oneType = !o.media || o.media.mimeType === o.mimeType || Object.values(CREATE_TYPES).find((t) => t.mime === o.mimeType)?.content.length === 1;
    if (!this.deps.hosted && oneType) frame.oldKey = oldKey;
    return this.start(frame, { target, tool: o.tool, op: "create", account, item: DRIVE_REQUEST_ITEM,
      call: { kind: "create", id, key, name: o.name, folder: folder.id, mimeType: o.mimeType, media: o.media },
      publicArgs: { account: account.id, folder: folderUri(folder.id), file: fileUri(id), mime_type: o.mimeType, size: o.media?.size ?? null, content_sha256: contentSha },
      summary: newFileWords(o.tool, o.name, o.mimeType, o.media, this.folderWords(folder)), need: "create one file in the owner's Drive" });
  }

  /* ---------- Authorization ---------- */

  /** A rough place from the stored call, for an audit line when the flow has no fresh place. Decisions never use it. */
  private target(op: DriveOperation): DriveTarget {
    const call = op.call;
    switch (call.kind) {
      case "search": return { levels: [], search: true };
      case "list": case "create": return { levels: [[call.folder]] };
      case "get": case "read": case "update": return { file: call.file, levels: call.parents.length ? [call.parents] : [], orphan: call.parents.length === 0 };
      case "move": return { file: call.file, levels: call.parents.length ? [call.parents] : [], each: call.parents.map((p) => [[p]]), dest: [[call.to]], orphan: call.parents.length === 0 };
    }
  }
  private async start(frame: Frame, input: Omit<DriveOperation, "version" | "source" | "purposeFit"> & { target: DriveTarget }): Promise<DriveResponse> {
    const { target, ...base } = input;
    frame.target = target;
    // Hosted: no account address in the stored call. The account ID, its created_at and the connection ID of the token
    // port (when it gives one) bind it.
    const op: DriveOperation = { version: 2, source: "gdrive", ...base, purposeFit: null, ...(this.deps.hosted ? { format: HOSTED_OPERATION_FORMAT } : {}),
      account: { id: base.account.id, address: this.deps.hosted ? "" : base.account.address, created_at: base.account.created_at, ...this.connectionField(base.account.id) } };
    frame.op = op; frame.entry.args = op.publicArgs;
    frame.entry.question = op.call.kind === "search" ? op.call.query : null;
    const agent = frame.ctx.agent.id;
    // Hosted (review round 2, finding 5): no request and no read without the connection ID of the account.
    if (this.deps.hosted && op.account.generation === undefined) return this.finish(frame, "no_connection_id", NO_CONNECTION_ID_MESSAGE);
    // A current deny ends the call before Jev sees anything.
    if (this.deps.policy.decide({ agent, operation: op.op, target, purposeFit: 1 }).kind === "deny") return this.finish(frame, "denied");
    const change = changeOf(op);
    const ran = change ? frame.call.once(change) : undefined;
    if (ran) return this.receipt(frame, ran);
    // The lifecycle runs the purpose check. The fit goes to the policy, which can only keep a rule result or make it stricter.
    op.purposeFit = await frame.call.purpose(op.need);
    if (!this.deps.policy.requiresApproval({ agent, operation: op.op, target, purposeFit: op.purposeFit })) return frame.call.byRule(() => this.execute(frame, false), (first) => this.receipt(frame, first));
    const { request, earlier } = frame.call.askChange({ question: op.summary, items: [this.itemOf(op)], payload: op });
    if (earlier) return this.receipt(frame, earlier);
    // The open request of the same change has the file ID of its own call.
    frame.op = frame.call.payloadOf<DriveOperation>(request) ?? op;
    frame.entry.args = frame.op.publicArgs;
    await this.prompt(frame, request);
    return this.complete(frame);
  }
  /**
   * Chat approval lets the agent pass the answer itself. For a read that is the accepted weak path.
   * A change is not allowed on it: a prompt-injected agent could approve its own write. So a change waits for the owner's own answer.
   */
  private path(frame: Frame): ReturnType<typeof approvalPath> {
    const write = isWrite(frame.op!.op);
    const path = write ? changePath(frame.ctx) : approvalPath(frame.ctx);
    return path === "chat" && write ? "owner" : path;
  }
  private itemOf(op: DriveOperation): { uri: string; description: string; reason: string } {
    const write = isWrite(op.op);
    return { uri: op.item, description: op.item === DRIVE_REQUEST_ITEM ? (write ? "Google Drive change" : "Google Drive request") : write ? "Change to a Google Drive file" : "Google Drive file",
      reason: "Approval required." };
  }

  private request(frame: Frame): PendingRequest | undefined {
    frame.call.assertAuthorized();
    if (!frame.call.requestId) return undefined;
    const request = frame.call.request();
    const stored = frame.call.payloadOf<DriveOperation>(request);
    if (!request || request.agent !== frame.ctx.agent.id || !stored || JSON.stringify(stored) !== JSON.stringify(frame.op)) {
      throw new Error("The approval authority changed.");
    }
    return request;
  }
  private async prompt(frame: Frame, request: PendingRequest): Promise<void> {
    const path = this.path(frame);
    frame.entry.approval_path = path; frame.entry.weak = path === "chat";
    if (request.items[0]?.state !== "pending") return;
    const op = frame.op!;
    const result = await frame.call.prompt({ question: op.summary,
      purpose: request.purpose, items: [this.itemOf(op)], drive: { write: isWrite(op.op) } });
    if (result.kind === "answered" && result.answers[op.item] !== undefined) {
      this.answer(frame, result.answers[op.item] === "allow_once" ? "allow_once" : "deny");
    }
  }
  private answer(frame: Frame, answer: ItemAnswer): void {
    frame.answer = answer;
    // The answer is recorded at once, and the call takes its place in the request's queue.
    frame.answerChanged = frame.call.answer({ [frame.op!.item]: answer }).length > 0;
  }
  private complete(frame: Frame): Promise<DriveResponse> {
    return frame.call.exclusive(async () => {
      const state = this.request(frame)?.items[0]?.state ?? "expired";
      if (approved(state)) return await this.execute(frame, true);
      // A retry of a write reads the first result. It does not claim again and it does not call Drive.
      const earlier = state === "delivered" && frame.op && isWrite(frame.op.op) ? frame.call.started(frame.op.item) : undefined;
      if (earlier) return this.receipt(frame, earlier);
      return this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state);
    });
  }

  /** The answer to a retry of a write that already started. An unknown result is refused until the owner reconciles it. */
  private receipt(frame: Frame, execution: WriteExecution): DriveResponse {
    const op = frame.op!;
    // The first call made the file, under its own ID. The new ID of this call names no file.
    const id = op.call.kind === "create" ? driveIdOf(execution.resource) : null;
    if (op.call.kind === "create" && id && id !== op.call.id) {
      frame.op = { ...op, call: { ...op.call, id }, publicArgs: { ...op.publicArgs, file: fileUri(id) } };
      frame.entry.args = frame.op.publicArgs;
    }
    const receipt = frame.call.receipt(execution);
    if (receipt.unknown) return this.finish(frame, WRITE_UNKNOWN_NOTE, writeUnknownMessage(PROVIDER));
    return this.finish(frame, "already_delivered", receipt.done ? WRITE_DONE_MESSAGE : null);
  }

  /**
   * Step 1 of a write (plan 3.6): in ONE transaction, read the approval, the rules and the account again, claim the execution,
   * append the write-intent entry and store the command. When any part fails, the transaction rolls back and Drive is not called.
   * The rule decision is made here, inside the transaction. No decision from before an await is used.
   */
  private begin(frame: Frame, viaApproval: boolean, target: DriveTarget): { decision: ResourceDecision } | { response: DriveResponse } {
    const op = frame.op!; const agent = frame.ctx.agent.id;
    return frame.call.intent((ledger) => {
      const request = this.request(frame);
      // Another call or another process started this command. Only a call that Drive provably did not make can start again.
      const earlier = ledger.started(op.item);
      if (earlier) return { response: this.receipt(frame, earlier) };
      const decision = this.deps.policy.decide({ agent, operation: op.op, target, purposeFit: op.purposeFit });
      if (decision.kind === "deny") {
        ledger.deny([op.item]);
        return { response: this.finish(frame, "denied") };
      }
      if (!viaApproval && decision.kind !== "allow") return { response: this.finish(frame, "rules_changed") };
      const row = this.deps.accounts.get(op.account.id);
      if (!row || !this.bound(row, op)) {
        return { response: this.finish(frame, "stale_drive_request", "The Google account changed. Submit a new request.") };
      }
      let claimed = false;
      if (viaApproval) {
        // Single use: a guarded update. The second caller changes no row.
        claimed = !!request && ledger.claim([op.item]).length > 0;
        if (!claimed) {
          const state = ledger.request()?.items[0]?.state ?? "expired";
          return { response: this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state) };
        }
      }
      const items: AuditItem[] = [{ resource: this.resourceOf(op), rule: decision.reason, rule_source: decision.ruleSource, decision: decision.kind, account: op.account.id, outcome: "intent" }];
      if (claimed) items.push({ resource: op.item, rule: "query approval", decision: "ask", outcome: "claimed" });
      // The lifecycle appends the intent entry and stores the command. With a request, the command id comes from the request and its item.
      ledger.begin({ item: request ? op.item : null, claimed: claimed ? [op.item] : [], items, resource: this.resourceOf(op), tool: op.tool });
      return { decision };
    });
  }

  /**
   * Step 3 of a write: the result transaction. When it fails, the agent never hears "written". The claim stays, the command
   * stays in the intent state, and a retry is refused as unknown.
   */
  private result(frame: Frame, record: () => DriveResponse): DriveResponse {
    return frame.call.result(record, () => ({ ...EMPTY(), message: WRITE_UNRECORDED_MESSAGE }));
  }

  /** The provider call of a write failed. Only proof that Drive made no change gives the approval back (plan decision 6). */
  private writeFailed(frame: Frame, error: unknown): DriveResponse {
    const unsent = frame.call.write!.outcome === "failed_before_send";
    let refusal: Refusal;
    try { refusal = this.sourceRefusal(error); } catch { refusal = new Refusal("not_available", "operation_failed", null); }
    return this.result(frame, () => unsent ? this.finish(frame, refusal.note, refusal.agentMessage) : this.finish(frame, WRITE_UNKNOWN_NOTE, writeUnknownMessage(PROVIDER)));
  }

  private resourceOf(op: DriveOperation): string {
    const call = op.call;
    return call.kind === "search" ? ALL_DRIVE : call.kind === "list" ? folderUri(call.folder) : call.kind === "create" ? fileUri(call.id) : fileUri(call.file);
  }

  /** Current rules, the bound account identity and the file's current folders decide again right before the Google call. */
  private async execute(frame: Frame, viaApproval: boolean): Promise<DriveResponse> {
    const op = frame.op!; const agent = frame.ctx.agent.id;
    const denied = () => {
      frame.call.deny([op.item]);
      return this.finish(frame, "denied");
    };
    const row = this.deps.accounts.get(op.account.id);
    const access = this.access().find((a) => a.account.id === op.account.id);
    if (!row || !this.bound(row, op)) {
      return this.finish(frame, "stale_drive_request", "The Google account changed. Submit a new request.");
    }
    if (!access || !this.usable(access, op.op)) {
      const r = this.refuseAccess(access ?? { account: row, read: false, write: false, missing: [], problem: "no_token" }, op.op);
      return this.finish(frame, r.note, r.agentMessage);
    }
    const api = this.deps.apiFor(row);
    // the place is read again from Drive now. A file that moved since the request is judged by where it is now.
    const ancestry = this.ancestry(row);
    let target: DriveTarget;
    let file: ApiFile | null = null;
    try {
      if (op.call.kind === "search") target = { levels: [], search: true };
      else if (op.call.kind === "list" || op.call.kind === "create") target = await this.folderTarget(ancestry, op.call.folder);
      else {
        file = await api.get(op.call.file);
        if (!file || file.trashed) return this.finish(frame, "unknown_file");
        // A file that moved since the request: a read follows the current folders; a write needs a new request.
        if ((op.call.kind === "update" || op.call.kind === "move") && !sameSet(parentsOf(file), op.call.parents)) {
          return this.finish(frame, "stale_drive_request", "The file moved to another folder since the request. Submit a new request.");
        }
        // Someone changed the file since the request. A retry of Warden's own lost change can add one version, no more.
        if (op.call.kind === "update" && op.call.version != null && file.version !== undefined &&
          ![op.call.version, String(Number(op.call.version) + 1)].includes(file.version)) {
          return this.finish(frame, "stale_drive_request", "The file changed since the request. Submit a new request.");
        }
        target = op.call.kind === "move" ? await this.moveTarget(ancestry, file, op.call.to) : await this.fileTarget(ancestry, file);
      }
    } catch (error) {
      const refusal = this.sourceRefusal(error);
      return this.finish(frame, refusal.note, refusal.agentMessage);
    }
    frame.target = target;
    const write = isWrite(op.op);
    let decision: ResourceDecision | undefined;
    if (write) {
      const begun = this.begin(frame, viaApproval, target);
      if ("response" in begun) return begun.response;
      decision = begun.decision;
    } else {
      // A read: this decision only saves a Drive call. The delivery transaction decides again (plan 2.7).
      const early = this.deps.policy.decide({ agent, operation: op.op, target, purposeFit: op.purposeFit });
      if (early.kind === "deny") return denied();
      if (!viaApproval && early.kind !== "allow") return this.finish(frame, "rules_changed");
    }
    let result: Result;
    if (write) {
      // Step 2 of the write: the lifecycle sets the outcome. Only proof that Drive made no change is "failed_before_send".
      const sent = await frame.call.send((sending) => this.call(frame, api, row, file, viaApproval, ancestry, sending), refusedByDrive, statusOfDrive);
      if ("error" in sent) return this.writeFailed(frame, sent.error);
      result = sent.value;
      // A file with the same key existed already. The command and the audit then name that file, not the ID of this call.
      const made = op.call.kind === "create" ? result.files[0]?.id : undefined;
      if (op.call.kind === "create" && made !== undefined && made !== op.call.id) {
        frame.op = { ...op, call: { ...op.call, id: made }, publicArgs: { ...op.publicArgs, file: fileUri(made) } };
        frame.call.write!.resource = fileUri(made);
      }
    } else {
      try {
        result = await this.call(frame, api, row, file, viaApproval, ancestry);
        // Hosted (review round 2, finding 6): the file and its place are read again after the download, right before
        // the delivery transaction. That transaction then judges the current place, not the one from before the read.
        if (this.deps.hosted) {
          const now = await this.placeNow(api, row, op, file);
          if (!now) return this.finish(frame, "file_changed", "The file changed during the read. Submit a new request.");
          frame.target = now;
        }
      } catch (error) {
        const refusal = this.sourceRefusal(error);
        // A source failure of a read leaves the approval unused, so check_request can retry it.
        return this.finish(frame, refusal.note, refusal.agentMessage);
      }
    }
    if (!frame.call.authorized) {
      // The write happened. The audit must say so, but no data goes to a caller that is gone or no longer authorized.
      if (result.written) this.result(frame, () => this.finish(frame, "returned", null, result, viaApproval, decision, "caller_gone"));
      throw new Error("The call is no longer authorized");
    }
    if (write) return this.result(frame, () => this.finish(frame, "returned", null, result, viaApproval, decision));
    return this.finish(frame, "returned", null, result, viaApproval);
  }

  /**
   * Hosted: the place of a read target now, after the read. A file must still be the same file: not gone, not in the
   * trash, the same version (both present) and the same parents. Its folders are walked again with no cached level.
   * A list walks its folder again. null: the evidence changed or is not available.
   */
  private async placeNow(api: DriveApi, account: EmailAccountRow, op: DriveOperation, before: ApiFile | null): Promise<DriveTarget | null> {
    const call = op.call;
    if (call.kind === "search") return { levels: [], search: true };
    if (call.kind === "list") return this.folderTarget(this.ancestry(account), call.folder);
    if (call.kind !== "get" && call.kind !== "read") return null;
    const now = await api.get(call.file);
    if (!before || !now || now.trashed || now.id !== before.id || before.version === undefined || now.version !== before.version ||
      !sameSet(parentsOf(now), parentsOf(before))) return null;
    return this.fileTarget(this.ancestry(account), now);
  }

  /** Hosted: the file read again is the same file as `before`: the same ID, not in the trash, the same version (both present), the same parents. */
  private async sameFileNow(api: DriveApi, before: ApiFile): Promise<boolean> {
    const now = await api.get(before.id);
    return !!now && !now.trashed && now.id === before.id && before.version !== undefined && now.version === before.version &&
      sameSet(parentsOf(now), parentsOf(before));
  }

  private async call(frame: Frame, api: DriveApi, account: EmailAccountRow, file: ApiFile | null, viaApproval: boolean, ancestry: Ancestry, markSent?: () => void): Promise<Result> {
    const op = frame.op!; const agent = frame.ctx.agent.id; const call = op.call;
    const empty: Result = { files: [], nextPageToken: null, content: null, written: false };
    // A list approval covers each file that no rule denies. Without an approval, only files that a rule allows go out.
    // every file is judged by the folders above it, also in a search result. A file outside the allowed folders never goes out.
    const places = new Map<string, DriveTarget>();
    // Hosted (review round 2, finding 6): the places of a list or search result are walked after the list read, with
    // no level cached from before it.
    let walk = ancestry;
    const decideFor = async (f: ApiFile, operation: DriveOperationName = "search") => {
      const place = await this.fileTarget(walk, f);
      places.set(f.id, place);
      return this.deps.policy.decide({ agent, operation, target: place, purposeFit: op.purposeFit });
    };
    const delivered = async (files: ApiFile[]): Promise<ApiFile[]> => {
      const kept: ApiFile[] = [];
      for (const f of files) {
        if (!DRIVE_ID.test(f.id)) continue;
        // Hosted (review round 3, finding 6): the direct parents of each result come from a read after the list read,
        // not from the list response. A file that is gone, in the trash, of another version or under other parents is
        // left out, also when Drive gives no version.
        if (this.deps.hosted && !(await this.sameFileNow(api, f))) continue;
        const d = await decideFor(f);
        if (d.kind !== "deny" && (viaApproval || d.kind === "allow")) kept.push(f);
      }
      return kept;
    };
    // From here an error does not prove that Drive made no change.
    const sending = () => markSent?.();
    const out = (f: ApiFile) => fileOut(f, account.id);
    switch (call.kind) {
      case "search": case "list": {
        const found = call.kind === "search"
          ? await api.list(["trashed = false", ...(call.query ? [`fullText contains ${literal(call.query)}`] : []), ...(call.type ? [KIND_QUERY[call.type as DriveKind]] : [])].join(" and "),
            { limit: call.limit, pageToken: call.pageToken, ...(call.query ? {} : { orderBy: "modifiedTime desc" }) })
          : await api.list(`${literal(call.folder)} in parents and trashed = false`, { limit: call.limit, pageToken: call.pageToken, orderBy: "folder,name" });
        if (this.deps.hosted) walk = this.ancestry(account);
        const kept = await delivered(found.files);
        // A page token after a filtered page would show that more matching files exist outside the allowed folders.
        const dropped = kept.length < found.files.length;
        // With Full Drive access, a deny rule can leave out files of a later page too, so the notice shows whenever one exists.
        const filtered = dropped || !this.deps.policy.fullDrive(agent, op.op) || this.deps.policy.hasDeny(agent);
        return { ...empty, files: kept.map(out), nextPageToken: dropped ? null : found.nextPageToken, filtered, places };
      }
      case "get": return { ...empty, files: [out(file!)] };
      case "read": return { ...empty, files: [out(file!)], content: await this.content(api, file!, call) };
      case "create": {
        // Only an approved or allowed request reaches this point. The fixed ID and the key make a repeat call find the first file.
        const media: NewMedia | null = call.media ? { mimeType: call.media.mimeType, data: Buffer.from(call.media.base64, "base64") } : null;
        // The approved call retries with its own ID. Only the rule path, which has no stored call, looks for the key.
        // A key match counts only in the same folder and when no rule denies the file.
        const keyed: ApiFile[] = [];
        if (!viaApproval) {
          const withKey = async (key: string) => (await api.list(`${literal(call.folder)} in parents and appProperties has { key='warden_key' and value=${literal(key)} } and trashed = false`, { limit: 5, pageToken: null })).files;
          let found = await withKey(call.key);
          // The old key has only the IDs of the agent and the account. A file that is not newer than both can be one of a removed agent or account with the same ID.
          if (!found.length && frame.oldKey) {
            const since = Math.max(Date.parse(frame.ctx.agent.created_at), Date.parse(account.created_at));
            found = (await withKey(frame.oldKey)).filter((f) => Date.parse(f.createdTime ?? "") > since);
          }
          // The earlier file is judged as this create call is: a create-only folder rule does not cover a search.
          for (const f of found) if (parentsOf(f).includes(call.folder) && (await decideFor(f, "create")).kind !== "deny") keyed.push(f);
        }
        const earlier = await api.get(call.id) ?? keyed[0];
        if (earlier) return { ...empty, files: [out(earlier)], written: true };
        sending();
        const created = await api.create({ id: call.id, name: call.name, parents: [call.folder], mimeType: call.mimeType, appProperties: { warden_key: call.key } }, media);
        const made = created === "exists" ? await api.get(call.id) : created;
        if (!made) throw new SourceUnavailableError("Google Drive did not return the new file.");
        return { ...empty, files: [out(made)], written: true };
      }
      case "update": {
        const media: NewMedia | null = call.media ? { mimeType: call.media.mimeType, data: Buffer.from(call.media.base64, "base64") } : null;
        const patch = { ...(call.name !== null ? { name: call.name } : {}), ...(call.description !== null ? { description: call.description } : {}) };
        sending();
        const changed = await api.update(call.file, patch, { media });
        if (!changed) throw new SourceUnavailableError("Google Drive did not return the changed file.");
        return { ...empty, files: [out(changed)], written: true };
      }
      case "move": {
        const current = parentsOf(file!);
        // A repeat of a move that already happened changes nothing.
        if (current.length === 1 && current[0] === call.to) return { ...empty, files: [out(file!)], written: true };
        sending();
        const moved = await api.update(call.file, {}, { addParents: current.includes(call.to) ? [] : [call.to], removeParents: current.filter((p) => p !== call.to) });
        if (!moved) throw new SourceUnavailableError("Google Drive did not return the moved file.");
        return { ...empty, files: [out(moved)], written: true };
      }
    }
  }

  /** The file content, capped. Text stays text; other types travel as base64. */
  private async content(api: DriveApi, file: ApiFile, call: Extract<DriveCall, { kind: "read" }>): Promise<ContentOut> {
    const max = this.deps.config.drive.max_read_bytes;
    const data = call.exportMime ? await api.export(file.id, call.exportMime, max) : await api.download(file.id, max);
    if (!Buffer.isBuffer(data)) throw new Refusal("not_available", "too_large", `The file is larger than the ${sizeWords(max)} limit.`);
    const mime = call.exportMime ?? file.mimeType ?? "application/octet-stream";
    if (isText(mime)) {
      const all = data.toString("utf8");
      const maxChars = this.deps.config.drive.max_text_chars;
      const text = all.length > maxChars ? all.slice(0, maxChars) : all;
      return { format: call.format, mime_type: mime, size: data.length, encoding: "text", text, data_base64: null, truncated: text.length < all.length, sha256: sha256(text) };
    }
    return { format: call.format, mime_type: mime, size: data.length, encoding: "base64", text: null, data_base64: data.toString("base64"), truncated: false, sha256: sha256(data) };
  }

  /* ---------- Delivery and audit ---------- */

  /**
   * One transaction: the delivery claim of a read, or the result of a write, with its audit entry.
   * `decision` is given only for a write: the decision of its intent transaction, under which Drive was called.
   * A read is judged again here by the current rules, so a deny that the owner added during the download stops the delivery.
   */
  private finish(frame: Frame, outcome: string, message: string | null = null, result?: Result, viaApproval = false, decision?: ResourceDecision, note?: string): DriveResponse {
    const op = frame.op;
    const step = frame.call.write?.outcome ? frame.call.write : undefined;
    // The lifecycle opens the transaction, gives a failed_before_send approval back, runs the decision, and appends the entry.
    return frame.call.commit(() => op && !decision ? this.deps.policy.decide({ agent: frame.ctx.agent.id, operation: op.op, target: frame.target ?? this.target(op), purposeFit: op.purposeFit }) : undefined,
    (ledger, fresh): DriveResponse => {
      if (result && op && fresh && !step) {
        if (fresh.kind === "deny") {
          ledger.deny([op.item]);
          result = undefined; outcome = "denied";
        } else if (this.deps.hosted && !this.connected(op)) {
          result = undefined; outcome = "stale_drive_request"; message = "The Google account changed. Submit a new request.";
        } else if (!viaApproval && fresh.kind !== "allow") {
          result = undefined; outcome = "rules_changed";
        } else if (result.places) {
          // Each file of a list is judged again by its own place.
          const places = result.places;
          const kept = result.files.filter((f) => {
            const place = places.get(f.id);
            const d = place ? this.deps.policy.decide({ agent: frame.ctx.agent.id, operation: "search", target: place, purposeFit: op.purposeFit }) : undefined;
            return !!d && d.kind !== "deny" && (viaApproval || d.kind === "allow");
          });
          if (kept.length < result.files.length) result = { ...result, files: kept, nextPageToken: null, filtered: true };
        }
      }
      let request = ledger.request();
      // One approval allows one delivery, also an empty one. A source failure of a read leaves the approval unused.
      // A write claimed its approval in the intent transaction, before the Drive call.
      const claimed = result && viaApproval && request && op ? (step ? step.claimed.length > 0 : ledger.claim([op.item]).length > 0) : false;
      // A write that Google made is reported and audited as written, also when the approval expired during the call.
      const delivered = !!result && (!viaApproval || claimed || result.written);
      request = ledger.request();
      const count = delivered ? result!.files.length : 0;
      const hash = delivered ? result!.content?.sha256 ?? (result!.written ? op?.publicArgs.content_sha256 as string | undefined : undefined) : undefined;
      if (op) {
        const current = decision ?? fresh!;
        const item: AuditItem = { resource: this.resourceOf(op), rule: current.reason, rule_source: current.ruleSource, decision: current.kind, account: op.account.id,
          outcome: delivered ? (result!.written ? "written" : "returned") : outcome === "already_delivered" ? outcome : outcome === "denied" ? "denied" : "not_returned",
          delivered_count: count, ...(hash ? { content_sha256: hash } : {}) };
        frame.entry.items.push(item);
      }
      if (request && op) {
        const state = request.items[0]!.state;
        const item: AuditItem = { resource: op.item, rule: "query approval", decision: "ask",
          outcome: claimed ? (result!.written ? "written" : "returned") : step?.claimed.length && step.outcome === "outcome_unknown" ? "outcome_unknown"
            : state === "delivered" ? "already_delivered" : state, delivered_count: count };
        if (frame.answer) { if (frame.answerChanged) item.approval = frame.answer; else item.ignored_answer = frame.answer; }
        frame.entry.items.push(item);
      }
      const pending = request && op ? this.pendingInfo(frame, request) : null;
      const status: Status = delivered || request?.items[0]?.state === "pending" ? "ok" : "not_available";
      if (!delivered && !["pending", "returned"].includes(outcome)) frame.entry.note = outcome;
      if (op && result?.written && delivered) frame.entry.args = { ...op.publicArgs, written: true };
      // Hosted (review round 2, finding 17): no measurement of the upstream content (byte length, truncation). The hash stays.
      if (op && delivered && result!.content) frame.entry.args = this.deps.hosted ? { ...op.publicArgs } : { ...op.publicArgs, size: result!.content.size, truncated: result!.content.truncated };
      if (note) frame.entry.note = note;
      frame.entry.status = status;
      return { status, source: "gdrive", untrusted: true, account: op?.account.id ?? null,
        files: delivered ? result!.files : [], next_page_token: delivered ? result!.nextPageToken : null, content: delivered ? result!.content : null,
        written: delivered && result!.written, pending, ...(delivered && result!.filtered ? { notice: FILTERED_NOTICE } : {}),
        message: message ?? (outcome === "already_delivered" ? "This request was already used. Submit a new request." : null) };
    });
  }

  private pendingInfo(frame: Frame, request: PendingRequest): PendingInfo | null {
    const state = request.items[0]?.state;
    if (state !== "pending" && !(state && approved(state))) return null;
    // An approved request that failed at the source waits only for a retry.
    const action = approved(state!) ? "Call check_request to retry this approved request." :
      this.path(frame) === "chat" ? chatApprovalText() : this.deps.lifecycle.ownerText("ownerRun", request);
    // The summary holds Drive metadata (file, owner and folder names). The agent gets it only when it must show the request itself.
    const relay = this.path(frame) === "chat";
    return { request_id: request.id, expires_at: request.expires_at, items: [this.itemOf(frame.op!).description],
      message: [approved(state!) ? "This Google Drive request has approval, but Warden did not finish it." : "Warden needs the owner's approval for this Google Drive request.", `Request: ${request.id}`,
        ...(relay ? [frame.op!.summary, `Purpose: ${oneLine(request.purpose, 2000)}`] : []), action].join("\n"), ...this.deps.lifecycle.pendingFields(request) };
  }

  /** An error of a tool call. A refusal gets its own entry. Every other error gets one failure entry and the empty answer. */
  private failed(frame: Frame, error: unknown): DriveResponse {
    if (error instanceof Refusal && frame.call.authorized) {
      try {
        const response = this.finish(frame, error.note, error.agentMessage);
        return { ...response, status: error.status === "clarify" ? "clarify" : response.status };
      } catch { /* fall through to the failure entry */ }
    }
    if (frame.call.audited) return EMPTY();
    frame.entry.status = "not_available"; frame.entry.note = "operation_failed"; frame.entry.items = [];
    return frame.call.fail(EMPTY());
  }
}

/* ---------- Prompt texts. `file` and `folder` are words: names (self-hosted, and the hosted approval page) or IDs (hosted storage). ---------- */

const listWords = (folder: string, limit: number) => `List the files in ${folder} (up to ${limit}). Names and details only. No file content.`;
const getWords = (file: string) => `See the details of the file ${file}. No file content.`;
const readWords = (file: string, format: string) => `Read the content of the file ${file}` + (format === "original" ? "." : `, as ${FORMAT_WORDS[format] ?? format}.`);
const moveWords = (file: string, folder: string) => `Move the file ${file} to ${folder}.`;
function updateWords(file: string, name: string | null, description: string | null, media: DriveMedia | null): string {
  return [`Change the file ${file}.`,
    name !== null ? `New name: ${quoted(name)}` : null,
    description !== null ? (description ? `New description: ${quoted(description)}` : "Remove the description.") : null,
    media ? `New content: ${sizeWords(media.size)} of ${typeWords(media.mimeType)}. It replaces the current content.` : null,
  ].filter((l): l is string => l !== null).join("\n");
}
/** gdrive_create_file and gdrive_upload_file. The name, type and content come from the agent. */
function newFileWords(tool: DriveTool, name: string, mimeType: string, media: DriveMedia | null, folder: string): string {
  if (tool === "gdrive_upload_file" && media) return `Upload a new ${typeWords(media.mimeType)} ${quoted(name)} (${sizeWords(media.size)}) to ${folder}.`;
  if (mimeType === FOLDER_MIME) return `Add a new folder ${quoted(name)} to ${folder}.`;
  return `Add a new ${typeWords(mimeType)} ${quoted(name)} to ${folder}.` +
    (media ? ` Content: ${sizeWords(media.size)} of ${typeWords(media.mimeType)} text.` : " It starts empty.");
}

/** Names and owners come from Drive and from third parties. They stay as given; the agent must treat them as untrusted. */
export function fileOut(f: ApiFile, account: string): FileOut {
  const owner = f.owners?.[0];
  const target = f.shortcutDetails?.targetId;
  return {
    // A folder has a folder URI, so the agent can pass it to gdrive_list_folder.
    uri: f.mimeType === FOLDER_MIME ? folderUri(f.id) : fileUri(f.id), id: f.id, name: f.name ?? "", type: typeWords(f.mimeType), mime_type: f.mimeType ?? null,
    size: f.size !== undefined && /^\d+$/.test(f.size) ? Number(f.size) : null, folders: parentsOf(f).map(folderUri),
    owner: owner ? (owner.me ? "me" : owner.emailAddress ?? owner.displayName ?? null) : null,
    modified_at: f.modifiedTime ?? null, created_at: f.createdTime ?? null, web_link: f.webViewLink ?? null,
    is_folder: f.mimeType === FOLDER_MIME, trashed: f.trashed === true, shortcut_to: target && DRIVE_ID.test(target) ? fileUri(target) : null,
    can_edit: f.capabilities?.canEdit ?? null, account,
  };
}
