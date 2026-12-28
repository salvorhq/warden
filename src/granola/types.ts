import type { AuditArgs } from "../messages/types.js";

/** the five tools that agents see, and the upstream tool behind each. */
export const GRANOLA_TOOLS = {
  granola_list_meetings: "search_meetings",
  granola_get_meeting: "get_meetings",
  granola_get_transcript: "get_meeting_transcript",
  granola_list_folders: "list_meeting_folders",
  /** Granola removed this tool. granola_ask fails closed ("not available") until Granola offers an ask tool again. */
  granola_ask: "query_granola_meetings",
} as const;
export type GranolaTool = keyof typeof GRANOLA_TOOLS;
/** Warden calls these upstream tools and no others. switch_workspace and sign_out are never here. */
export const GRANOLA_ALLOWLIST: readonly string[] = Object.values(GRANOLA_TOOLS);

/** The operation of a Granola request. `transcript` is stricter than `read`. */
export type GranolaOp = "search" | "read" | "transcript" | "digest";
export const TOOL_OP: Record<GranolaTool, GranolaOp> = {
  granola_list_meetings: "search", granola_get_meeting: "read", granola_get_transcript: "transcript",
  granola_list_folders: "search", granola_ask: "digest",
};

export const ALL_GRANOLA = "granola:*";
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
export const isGranolaId = (id: string): boolean => ID.test(id);
export const folderUri = (id: string): string => `granola:folder:${id}`;
export const meetingUri = (id: string): string => `granola:meeting:${id}`;
export function isGranolaResource(resource: string): boolean {
  if (resource === ALL_GRANOLA) return true;
  const match = /^granola:(?:folder|meeting):(.+)$/.exec(resource);
  return !!match && ID.test(match[1]!);
}

export interface Person { name: string; email: string | null }
export interface FolderRef { id: string; name: string }
export interface MeetingMeta {
  id: string;
  title: string;
  /** ISO 8601 UTC, or null when Granola gave no usable date. */
  at: string | null;
  attendees: Person[];
  /** null means unknown: the upstream response did not name the folders, or did not confirm that it named them all. */
  folders: FolderRef[] | null;
  /** Folder IDs that Granola named while `folders` is null. They are for the rules only, and no output has them. */
  partialFolders?: string[];
  /** Granola gave copies of this meeting that disagree. The flow denies it. */
  conflict?: true;
}
export interface MeetingDetail extends MeetingMeta { notes: string | null; privateNotes: string | null }
export interface FolderInfo { id: string; name: string; count: number | null }
/** A folder as one response names it. The name is null when Granola gave no name. */
export interface ReadFolderRef { id: string; name: string | null }
/**
 * A meeting as one response gives it. mergeDuplicates() puts the ID in place of a missing folder name after it compared the copies. The folders of a list
 * that is not complete keep their names until then, because a name that differs is a conflict.
 */
export type ReadMeeting = Omit<MeetingDetail, "folders" | "partialFolders"> & { folders: ReadFolderRef[] | null; partialFolders?: ReadFolderRef[] };

/** The request that a pending row stores. It holds no meeting text. */
export interface GranolaOperation {
  version: 4;
  source: "granola";
  tool: GranolaTool;
  op: GranolaOp;
  /** Public arguments: dates, limits, folder IDs and hashes. Never free text. */
  args: AuditArgs;
  /** The agent's free-text query. Warden needs it to repeat the call after approval. */
  query: string | null;
  /** Meeting IDs of a read or transcript request. They can include meetings that the question does not name, because a rule allowed or denied them. */
  ids: string[];
  /**
   * The rows that the question covers, by resource, and no other row. For a list it is the scope of the approval, with the one addition of `listed`.
   * A meeting has its folder IDs at request time, so the owner queue can check the rules again. null: unknown. A folder has [].
   */
  folders: Record<string, string[] | null>;
  /** Every distinct folder set of a meeting for which the call saw more than one, the one in `folders` too. The strictest decision counts. */
  folderSets?: Record<string, Array<string[] | null>>;
  /**
   * For a list: every row of the first answer, also the ones that a rule allowed. Such a row stays in the list of a check while the rules still allow it,
   * also when hosted Warden holds it back until the approval. A request without this field covers the rows of `folders` only.
   */
  listed?: string[];
  /**
   * For a meeting list: every distinct folder set that the first answer gave for a meeting of `listed` that a rule allowed. It is no part of the approval
   * scope. The approval covers such a meeting only while the rules allow it by these sets and by the ones of now.
   */
  listedSets?: Record<string, Array<string[] | null>>;
}
export function isGranolaOperation(op: { op: string } | null | undefined): op is GranolaOperation {
  return !!op && (op as { source?: string }).source === "granola";
}

export interface GranolaMeetingOut {
  id: string; title: string; at: string | null;
  attendees: Person[]; folders: FolderRef[];
  notes?: string | null; private_notes?: string | null;
  transcript?: string | null;
}
export interface GranolaFolderOut { id: string; name: string; count: number | null }
export interface GranolaResponse {
  status: "ok" | "not_available" | "rate_limited" | "upstream_error";
  source: "granola";
  untrusted: true;
  meetings: GranolaMeetingOut[];
  folders: GranolaFolderOut[];
  answer: string | null;
  pending: { request_id: string; expires_at: string; items: string[]; message: string; approval_url?: string } | null;
  retry_after_s: number | null;
  message: string | null;
}
