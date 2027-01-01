export type Sensitivity = "low" | "medium" | "high";
export type RuleDecision = "allow" | "ask" | "deny";
/**
 * The tool names of connectors that this file does not list. It is empty here. A connector module adds its tool names
 * by declaration merging, so a new connector needs no edit in this file.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ConnectorToolNames {}
export type ToolName = keyof ConnectorToolNames
  | "ask" | "request_data" | "check_request" | "approve_request" | "owner_decision"
  | "search_messages" | "get_messages" | "message_digest" | "get_attachment" | "submit_feedback"
  | "granola_list_meetings" | "granola_get_meeting" | "granola_get_transcript" | "granola_list_folders" | "granola_ask"
  /** Notion tools. */
  | "notion_search" | "notion_fetch" | "notion_get_comments" | "notion_get_users" | "notion_get_teams"
  | "notion_create_pages" | "notion_update_page" | "notion_move_page" | "notion_duplicate_page" | "notion_create_comment"
  | "notion_create_database" | "notion_update_database" | "notion_delete_page"
  /** the owner changed a rule in the web app. */
  | "rule_change"
  /** the owner closed an external write whose result Warden did not know. */
  | "write_reconcile"
  /** Google Calendar tools. */
  | "gcal_list_calendars" | "gcal_list_events" | "gcal_get_event" | "gcal_create_event" | "gcal_update_event" | "gcal_delete_event" | "gcal_respond_event"
  /** Google Drive tools. */
  | "gdrive_search" | "gdrive_list_folder" | "gdrive_get_file" | "gdrive_read_file"
  | "gdrive_create_file" | "gdrive_update_file" | "gdrive_upload_file" | "gdrive_move_file"
  | "gdrive_trash_file" | "gdrive_restore_file" | "gdrive_copy_file" | "gdrive_share_file"
  /**
   * Historical GAIA audit entries only. Warden no longer writes them, but old audit logs hold them, and the
   * Activity page and the hash chain check must still read them. memory_capture, memory_forget, memory_correct and
   * memory_dedup had no agent call. memory_recall was an agent call to the removed memory_recall MCP tool.
   */
  | "memory_capture" | "memory_forget" | "memory_correct" | "memory_dedup" | "memory_recall"
  /** Warden accepted a tool change on a trusted upstream. No agent call. */
  | "tool_change"
  /** the owner granted or revoked trust for an upstream. No agent call. */
  | "trust"
  /** a pending request expired with no answer. Warden writes it when it applies the expiry. No agent call. */
  | "request_expired"
  /** One attempt to send a request outcome to the webhook of the agent. No agent call. */
  | "webhook_delivery";

export interface ResourceMeta {
  key: string;
  uri: string;
  description: string;
  sensitivity: Sensitivity;
}

/** Source: where private values live. VaultSource (SQLite). */
export interface Source {
  /** Only resources that have a value. */
  list(): ResourceMeta[];
  /** Async on purpose: later sources (email, Drive, bank) read over the network (D5). */
  read(uri: string): Promise<unknown | undefined>;
}

export interface ResourceScore {
  /** Resource URI. */
  resource: string;
  /** 0..1: does the request ask for this resource? null = Jev gave no answer. */
  relevance: number | null;
  /** 0..1: does the stated purpose need this resource? null = Jev gave no answer. */
  purposeFit: number | null;
  /** The model version that answered, for the audit log (spec §10). */
  model?: string;
}

export interface PurposeFit {
  fit: number | null;
  model?: string;
}

export interface Resolver {
  score(input: { question: string; purpose: string }, catalog: ResourceMeta[]): Promise<ResourceScore[]>;
  /** Only the need and purpose leave Warden for message classification. */
  checkPurpose(input: { need: string; purpose: string }): Promise<PurposeFit>;
  /**
   * true: this product has no purpose check, so checkPurpose always gives the fit null. Only a resolver that never checks can say
   * this. A resolver that checks never sets it: its null, and a ResolverUnavailableError, mean that the check is unavailable.
   * Only a new Gmail draft reads it, for the default and for an exact Allow rule (GmailWritePolicy). Every other decision asks for a null, whatever the reason.
   */
  readonly noPurposeCheck?: boolean;
}

export class ResolverUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ResolverUnavailableError";
  }
}

export type RuleSource =
  | "owner-agent" | "grant" | "owner-agent-label" | "owner-agent-source"
  | "owner-all" | "owner-all-label" | "owner-all-source" | "default"
  | "owner-agent-domain" | "owner-agent-account" | "owner-all-domain" | "owner-all-account";

export interface Decision {
  kind: RuleDecision;
  reason: string;
  ruleSource: RuleSource;
}

export interface PolicyCandidate {
  resource: ResourceMeta;
  purposeFit: number | null;
}

export interface PolicyInput {
  agent: string;
  question: string | null;
  purpose: string;
  taskId: string | null;
  resources: PolicyCandidate[];
}

export interface ResourceDecision extends Decision {
  resource: string;
}

export interface Policy {
  decide(input: PolicyInput): ResourceDecision[];
}

/** Agent approvals offer only these two answers. Permanent rules come from the web app. */
export type ItemAnswer = "allow_once" | "deny";

export interface ApprovalItem {
  /** The count shown to the owner; message text is never stored. */
  count?: number;
  uri: string;
  description: string;
  reason: string;
}

export interface ApprovalPrompt {
  requestId: string;
  agent: string;
  question: string | null;
  purpose: string;
  items: ApprovalItem[];
  messages?: { operation: string; fieldLimit: number; query?: true; label?: string };
  /** a Notion request. Item descriptions hold the plain-language summary. */
  notion?: { write: boolean };
  /** a Google Calendar request. `question` holds the plain-language summary. */
  calendar?: { create: boolean; edit?: true };
  /** a Google Drive request. `question` holds the plain-language summary. */
  drive?: { write: boolean; edit?: true };
  /** a Superlist request. `question` holds the whole request; for a new task, one line for each field and each line of the notes. */
  superlist?: { write: boolean };
  /** a Gmail change. `question` holds the full text of the change, on several lines. */
  gmail?: true;
  /** a Beeper request. `question` holds the plain-language summary, and for a write also the exact text with its line breaks. */
  beeper?: { write: boolean };
}

/** True for a request to change something. Chat approval never covers it. */
export const changes = (prompt: Pick<ApprovalPrompt, "notion" | "calendar" | "drive" | "superlist" | "gmail" | "beeper">): boolean =>
  Boolean(prompt.notion?.write || prompt.calendar?.create || prompt.calendar?.edit || prompt.drive?.write || prompt.superlist?.write || prompt.gmail || prompt.beeper?.write);

export type ApprovalResult =
  | { kind: "answered"; answers: Record<string, ItemAnswer> }
  | { kind: "pending" };

export interface Approver {
  readonly path: "elicitation" | "chat" | "owner" | "none";
  /**
   * `signal` aborts when another surface answered the request. The approver then closes what it shows.
   * `timeoutMs`: the time that the call has left. The approver closes what it shows at the end of it, or earlier.
   */
  request(prompt: ApprovalPrompt, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<ApprovalResult>;
}

export interface Item {
  resource: string;
  description: string;
  value: unknown;
}

export interface PendingInfo {
  request_id: string;
  expires_at: string;
  items: string[];
  message: string;
  /** Optional and new. A link to the approval page of the request in the owner web app. Present only when the owner must answer there. Absolute when Warden knows its public address, else the path /approvals/<request-id>. */
  approval_url?: string;
}

export type Status = "ok" | "not_available" | "clarify" | "resolver_unavailable";

export interface WardenResponse {
  status: Status;
  items: Item[];
  pending: PendingInfo | null;
  message: string | null;
}
