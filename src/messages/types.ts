import type { PendingInfo, Status } from "../types.js";
import type { AuditArgs } from "../audit.js";
import type { AttachmentOut } from "../attachments.js";
import { isEmailResource } from "./email/uri.js";

export type SourceName = "whatsapp" | "email";
/** a pending request can also come from Google Calendar or Google Drive. Neither is a message source. */
export type RequestSource = SourceName | "gcal" | "gdrive";
export const SOURCE_LABEL: Record<RequestSource, string> = { whatsapp: "WhatsApp", email: "Email", gcal: "Google Calendar", gdrive: "Google Drive" };
export type ChatKind = "person" | "group" | "email";
export type Category = "primary" | "promotions" | "social" | "updates" | "forums";
export const CATEGORIES: readonly Category[] = ["primary", "promotions", "social", "updates", "forums"];
export type Folder = "inbox" | "archived" | "sent" | "drafts" | "spam" | "trash";

export interface ChatRef {
  uri: string;          // Source resource URI
  name: string;         // Contact, group, or correspondent name
  kind: ChatKind;
  archived: boolean;
  lastMessageAt: string | null;
}

/** V2 keeps authorization scope private and independent of message matches. */
export interface QueryOperation {
  version: 2;
  source?: undefined;
  op: Operation;
  query: StoredQuery;
  publicArgs: AuditArgs;
  scope: string[];
  output: "messages" | "clarify";
  /** Hosted only: HOSTED_OPERATION_FORMAT. */
  format?: typeof HOSTED_OPERATION_FORMAT;
  /** Hosted only: the bridge device of the request. Another pair cannot use the approval. */
  bridge_device_id?: string;
}

/** Email spec §5. Times are absolute UTC. `chat` is the agent's selector text. */
export type EmailQuery =
  | { op: "search"; query: string; chat: string | null; from: string | null; since: string | null; until: string | null; limit: number;
      accounts: string[] | null; categories: Category[] | null }
  | { op: "read"; chat: string | null; around: string | null; since: string | null; until: string | null; limit: number;
      accounts: string[] | null; categories: Category[] | null }
  | { op: "digest"; since: string; include_archived: boolean; per_chat: number; accounts: string[] | null; categories: Category[] | null };

/** the scope is the set of account IDs that the approval covers. `selector` is an exact correspondent or domain URI, or null. */
export interface EmailOperation {
  version: 2;
  source: "email";
  op: Operation;
  query: EmailQuery;
  publicArgs: AuditArgs;
  scope: string[];
  selector: string | null;
  /** New approvals bind account IDs to a mailbox and its connection. Old unbound email requests cannot resume. */
  /**
   * Hosted: the address is "" and `generation` is the connection ID (GoogleTokenInfo.generation) when the port gives one.
   * Self-hosted: the address, as before.
   */
  accountIdentities?: Record<string, { address: string; created_at: string; generation?: string }>;
  output: "messages" | "clarify";
  /** Hosted only: HOSTED_OPERATION_FORMAT. Self-hosted operations have no such field, as before. */
  format?: typeof HOSTED_OPERATION_FORMAT;
  /** Warden Cloud only: the request warns the owner about these drafts, and its approval covers them. Absent: the approval releases no unverified draft. */
  drafts?: UnverifiedDraft[];
}
/**
 * A draft that can be a reply or a forward, and Warden cannot verify it (DraftCheck.unverified). `draft`: its message ID in Warden.
 * `proof`: a salted hash of the draft at the time of the question, so a changed draft needs a new approval. It has no content of the draft.
 */
export interface UnverifiedDraft { account: string; draft: string; proof: string }

/**
 * The format marker of a hosted operation (review round 2, finding 18). A hosted Calendar, Drive or email operation
 * that this core stores holds it: its question, summary and stored call hold IDs and the agent's arguments only. The
 * hosted flows read no stored operation without it, so a row of an older core is never shown, returned or copied.
 */
export const HOSTED_OPERATION_FORMAT = "hosted-ids-1";

/**
 * one Google Calendar tool call. Warden stores the exact call, so an approval covers this call only.
 * `summary` is the plain-language prompt text. `need` is the text that Jev sees. Neither holds data that Warden read from an event.
 */
export interface CalendarOperation {
  version: 2;
  source: "gcal";
  op: CalendarOperationName;
  tool: "gcal_list_calendars" | "gcal_list_events" | "gcal_get_event" | "gcal_create_event";
  /** the approval binds to the account identity. */
  /** Hosted: the address is "", and `generation` is the connection ID of the token port (required in hosted). */
  account: { id: string; address: string; created_at: string; generation?: string };
  /** The resolved calendar ID. null for the calendar list. */
  calendar: string | null;
  calendarName: string | null;
  call: CalendarCall;
  publicArgs: AuditArgs;
  summary: string;
  need: string;
  purposeFit: number | null;
  /** Hosted only: HOSTED_OPERATION_FORMAT. */
  format?: typeof HOSTED_OPERATION_FORMAT;
  /**
   * Only a new event of an agent that got another ID later: the agent ID that its event ID comes from (AgentStore.rename).
   * Absent after a rename of an older Warden. The audit entry of the first call then names that agent.
   */
  event_agent?: string;
}

/**
 * one Google Drive tool call. Warden stores the exact call, so an approval covers this call only.
 * `item` is the one approval item: the file URI for a call on one file, or the generic Drive item for a list, a search or a new file.
 * `summary` is the plain-language prompt text. `need` is the text that Jev sees.
 */
export interface DriveOperation {
  version: 2;
  source: "gdrive";
  op: DriveOperationName;
  tool: DriveTool;
  /** the approval binds to the account identity. */
  /** Hosted: the address is "", and `generation` is the connection ID of the token port (required in hosted). */
  account: { id: string; address: string; created_at: string; generation?: string };
  item: string;
  call: DriveCall;
  publicArgs: AuditArgs;
  summary: string;
  need: string;
  purposeFit: number | null;
  /** Hosted only: HOSTED_OPERATION_FORMAT. */
  format?: typeof HOSTED_OPERATION_FORMAT;
}

export type CalendarOperationName = "search" | "read" | "create";
export interface NewEvent {
  /** Warden picks the event ID before the approval, so a retry cannot create a second event. */
  id: string;
  title: string;
  description: string | null;
  location: string | null;
  start: { dateTime: string; timeZone?: string } | { date: string };
  end: { dateTime: string; timeZone?: string } | { date: string };
  attendees: string[];
  sendUpdates: boolean;
  attachments: Array<{ fileUrl: string; title: string; mimeType: string | null }>;
}
export type CalendarCall =
  | { kind: "calendars" }
  | { kind: "events"; timeMin: string; timeMax: string; query: string | null; limit: number }
  | { kind: "event"; eventId: string }
  | { kind: "create"; event: NewEvent };

export type DriveOperationName = "search" | "read" | "create" | "update" | "move";
export type DriveTool = "gdrive_search" | "gdrive_list_folder" | "gdrive_get_file" | "gdrive_read_file"
  | "gdrive_create_file" | "gdrive_update_file" | "gdrive_upload_file" | "gdrive_move_file";
/** New content for a file. `base64` holds the bytes; the audit holds only `sha256` and the size. */
export interface DriveMedia { mimeType: string; base64: string; size: number; sha256: string }
export type DriveCall =
  | { kind: "search"; query: string | null; type: string | null; limit: number; pageToken: string | null }
  | { kind: "list"; folder: string; limit: number; pageToken: string | null }
  | { kind: "get"; file: string; parents: string[] }
  | { kind: "read"; file: string; parents: string[]; format: string; exportMime: string | null }
  /** Warden asks Google for the file ID before the approval, so a retry finds the first file and never makes a second one. */
  | { kind: "create"; id: string; key: string; name: string; folder: string; mimeType: string; media: DriveMedia | null }
  /** `version` is Drive's file version at the request. A change by someone else in the meantime stops the update. */
  | { kind: "update"; file: string; parents: string[]; version: string | null; name: string | null; description: string | null; media: DriveMedia | null }
  | { kind: "move"; file: string; parents: string[]; to: string };

export type StoredOperation = StoredQuery | QueryOperation | EmailOperation | CalendarOperation | DriveOperation;
export const MESSAGE_QUERY_ITEM = "warden://request/messages";
/** the one approval item of a calendar request. */
export const CALENDAR_REQUEST_ITEM = "warden://request/calendar";
/** the generic approval item of a Drive list, search or new file. A call on one file uses the file URI. */
export const DRIVE_REQUEST_ITEM = "warden://request/drive";
/** The approval item of a Gmail change. The Gmail connector (src/gmail/flow.ts) keeps its own stored payload. */
export const GMAIL_REQUEST_ITEM = "warden://request/gmail";
export function isV2Operation(op: StoredOperation): op is QueryOperation | EmailOperation | CalendarOperation | DriveOperation {
  return "version" in op && op.version === 2;
}
/** WhatsApp V2 only. Email operations use isEmailOperation. */
export function isQueryOperation(op: StoredOperation): op is QueryOperation {
  return isV2Operation(op) && op.source === undefined;
}
export function isEmailOperation(op: StoredOperation): op is EmailOperation {
  return isV2Operation(op) && op.source === "email";
}
export function isCalendarOperation(op: StoredOperation): op is CalendarOperation {
  return isV2Operation(op) && op.source === "gcal";
}
export function isDriveOperation(op: StoredOperation): op is DriveOperation {
  return isV2Operation(op) && op.source === "gdrive";
}
export function sourceOf(op: StoredOperation): RequestSource {
  return isCalendarOperation(op) ? "gcal" : isDriveOperation(op) ? "gdrive" : isEmailOperation(op) ? "email" : "whatsapp";
}
/** WhatsApp and email requests. Calendar and Drive requests resume in their own flows. */
export type MessageOperation = Exclude<StoredOperation, CalendarOperation | DriveOperation>;

// Gmail keeps the DRAFT label in Trash. A symbol survives object spreads but stays out of JSON.
export const IS_DRAFT = Symbol("Gmail draft");

export interface EmailFields {
  [IS_DRAFT]?: boolean;
  thread: string;
  account: string;
  folder: Folder;
  to: string[];
  cc: string[];
  subject: string;
  truncated: boolean;
  attachments: AttachmentOut[];
}
export type MessageOut = { uri: string; from: string; at: string; text: string } & Partial<EmailFields>;

export interface ChatResult {
  chat: string;
  name: string;
  kind: ChatKind;
  source?: SourceName;
  count: number;
  /** actual messages in this response; count keeps its existing match semantics. */
  delivered_count: number;
  first_at: string | null;
  last_at: string | null;
  more: boolean;
  /** Legacy approvals retain the count from the prompt. V2 query approvals and rule-authorized results use null. */
  approved_count: number | null;
  /** returned messages that are newer than the request. null for a chat that a rule allows. */
  new_since_request: number | null;
  messages: MessageOut[];
}

/** The most candidates in one answer, also when several sources share it. */
export const MAX_CANDIDATES = 10;
export interface ChatCandidate { chat: string; name: string; kind: ChatKind; source?: SourceName }

export interface MessageResponse {
  status: Status;
  source: string;
  untrusted: true;
  chats: ChatResult[];
  candidates?: ChatCandidate[];
  pending: PendingInfo | null;
  /** Mixed requests: pending requests of the other sources (router). */
  more_pending?: PendingInfo[];
  message: string | null;
}

export type Operation = "search" | "read" | "digest";
/** Granola rules add two operations. Only an exact rule can allow private_notes. an owner `*` rule also covers transcript. */
export type GranolaRuleOperation = "transcript" | "private_notes";
/**
 * Shared connector prep: the write operations of every connector. Notion uses all five, Google Calendar
 * uses create, and Google Drive uses create, update and move. Only an exact allow rule on one target skips the question.
 */
export type WriteRuleOperation = "create" | "update" | "move" | "comment" | "delete";
/** Self-hosted Google Drive only: the opt-in of the owner to a copy into one folder, or to a restore in one folder (DriveEditPolicy). */
export type DriveOptIn = "copy" | "restore";
export type RuleOperation = Operation | GranolaRuleOperation | WriteRuleOperation | DriveOptIn | "*";
export type MessageTool = "search_messages" | "get_messages" | "message_digest";

export const TOOL_OPERATION: Record<MessageTool, Operation> = {
  search_messages: "search",
  get_messages: "read",
  message_digest: "digest",
};

export function isMessageTool(tool: string): tool is MessageTool {
  return Object.hasOwn(TOOL_OPERATION, tool);
}

export interface Message {
  uri: string;          // whatsapp://chat/<chat-id>/msg/<message-id>
  chat: string;         // chat URI
  from: string;         // "me", the sender's name, or the sender's phone number
  at: string;           // ISO 8601 UTC
  text: string;
  /** Supported files on the message. `item` is the reader's media item ID. Warden replaces it with a handle. */
  attachments?: Array<{ item: number; name: string; type: string; size: number | null }>;
}

export interface SearchFilter { terms: string[]; chats?: string[]; from?: string; since?: string; until?: string; limit: number }
export interface ReadRange { around?: string; since?: string; until?: string; limit: number }
/** Spec §4.3 plus firstAt and lastAt, which the digest response needs (§5.3). */
export interface DigestEntry { chat: ChatRef; count: number; firstAt: string; lastAt: string; messages: Message[] }

export type CheckResult =
  | { ok: true; chats: number; textMessages: number; lastMessageAt: string | null }
  | { ok: false; cause: "missing" | "permission" | "unreadable" | "schema" | "reader_unavailable"; detail: string };

/**
 * Spec §4.3. Separate from Source, so Source stays unchanged (D5).
 * Every method is async: the Warden server asks the reader program over a socket.
 */
export interface MessageSource {
  readonly name: string;
  available(): Promise<boolean>;
  listChats(opts?: { includeArchived?: boolean }): Promise<ChatRef[]>;
  resolveChat(nameOrUri: string): Promise<ChatRef[]>;
  search(f: SearchFilter): Promise<Message[]>;
  /** Matches for each chat, with no limit. */
  countMatches(f: Omit<SearchFilter, "limit">): Promise<Array<{ chat: string; count: number }>>;
  read(chat: string, range: ReadRange): Promise<Message[]>;
  /** The reader answers only for a visible chat and a media item of the named message. */
  attachment?(message: string, item: number, maxBytes: number): Promise<{ name: string; type: string; size: number; data: Buffer } | { tooLarge: number } | null>;
  since(time: string, opts: { includeArchived: boolean; perChat: number; chats?: string[] }): Promise<DigestEntry[]>;
}

export class SourceUnavailableError extends Error {
  /** The HTTP status of the provider's answer, when the failure is an answer. Absent for a time-out or a lost connection. */
  readonly status?: number;
  constructor(message: string, options?: { cause?: unknown; status?: number }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "SourceUnavailableError";
    if (options?.status !== undefined) this.status = options.status;
  }
}

/** Stored on the pending request (spec §9.1). Times are absolute. Chats are URIs. Never message text. */
export type StoredQuery =
  | { op: "search"; query: string; chat: string | null; from: string | null; since: string | null; until: string | null; limit: number }
  | { op: "read"; chat: string; around: string | null; since: string | null; until: string | null; limit: number }
  | { op: "digest"; since: string; include_archived: boolean; per_chat: number };

export type { AuditArgs } from "../audit.js";

export const CHAT_URI = /^whatsapp:\/\/chat\/([A-Za-z0-9._-]{1,100}@[a-z.]{1,40})$/;
export const MESSAGE_URI = /^whatsapp:\/\/chat\/([A-Za-z0-9._-]{1,100}@[a-z.]{1,40})\/msg\/([A-Za-z0-9_.-]{1,128})$/;
export const ALL_CHATS = "whatsapp:*";
export const LABEL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function jidOf(uri: string): string | null {
  return CHAT_URI.exec(uri)?.[1] ?? null;
}

export function chatOfMessage(uri: string): string | null {
  const match = MESSAGE_URI.exec(uri);
  return match ? `whatsapp://chat/${match[1]}` : null;
}

export function isWhatsAppResource(resource: string): boolean {
  if (resource === ALL_CHATS) return true;
  if (resource.startsWith("label:")) return LABEL_NAME.test(resource.slice(6));
  return CHAT_URI.test(resource);
}

export function isMessageResource(resource: string): boolean {
  return isWhatsAppResource(resource) || isEmailResource(resource);
}
