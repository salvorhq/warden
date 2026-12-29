import type { AuditArgs } from "../audit.js";

/**
 * Superlist IDs are UUIDs. Superlist's search writes them as `list:<uuid>` and `task:<uuid>`.
 * Warden keeps one form: lower case with dashes. A rule on one form then always matches the others.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function normalizeUuid(value: string, kind?: "list" | "task"): string | null {
  let text = value.trim().toLowerCase();
  if (kind && text.startsWith(`${kind}:`)) text = text.slice(kind.length + 1);
  return UUID.test(text) ? text : null;
}

export const ALL_SUPERLIST = "superlist:*";
export const INBOX = "superlist:inbox";
export const listUri = (id: string) => `superlist:list:${id}`;
/** Pending items that are not a rule target: a list of names, a search, and one task. */
export const LISTS_ITEM = "superlist:lists";
export const SEARCH_ITEM = "superlist:search";
export const taskUri = (id: string) => `superlist:task:${id}`;
export const listIdOf = (resource: string): string | null => {
  const id = /^superlist:list:(.+)$/.exec(resource)?.[1];
  return id !== undefined && UUID.test(id) ? id : null;
};
/** A resource that a rule can name: all of Superlist, the inbox, or one list. */
export const isSuperlistRuleTarget = (resource: string): boolean =>
  resource === ALL_SUPERLIST || resource === INBOX || listIdOf(resource) !== null;

export type SuperlistOp = "search" | "read" | "create";

/** One agent call, as Warden stores it until the owner answers. A create call holds the full task text. */
export type SuperlistCall =
  | { tool: "superlist_list_lists" }
  | { tool: "superlist_get_list"; list: string }
  | { tool: "superlist_inbox" }
  | { tool: "superlist_get_task"; task: string }
  | { tool: "superlist_search"; query: string }
  | CreateCall;
export interface CreateCall {
  tool: "superlist_create_task";
  title: string;
  notes: string | null;
  /** null: the inbox. */
  list: string | null;
  /** `YYYY-MM-DD`, or `YYYY-MM-DD HH:mm:ss` in the time zone of the owner's Superlist account. */
  due: string | null;
}
export type SuperlistTool = SuperlistCall["tool"];

/** Where a thing is, for the rules. */
export interface Place {
  /** The list, "inbox", or null: Superlist did not say (every task that is read by its ID or by a search). */
  own: string | null;
  /** The lists above it, nearest first. null: not known. */
  above: string[] | null;
}
export const INBOX_PLACE: Place = { own: "inbox", above: [] };
export const UNKNOWN_PLACE: Place = { own: null, above: null };

/** The request that a pending row stores. */
export interface SuperlistOperation {
  source: "superlist";
  tool: SuperlistTool;
  op: SuperlistOp;
  write: boolean;
  /** The one approval item. */
  item: string;
  /** Public arguments: counts and hashes. Never text. */
  args: AuditArgs;
  /** The connection of the request. An answer for one account never applies to another one. */
  connection: string | null;
  /** Where the request reads or writes, for the owner's deny rules. */
  places: Place[];
  /** The exact call and the words of the approval. null: the request is finished and Warden removed them. */
  content: {
    call: SuperlistCall;
    /** What the owner sees. For a create: the list, the full title, the due date and the full notes. */
    words: string;
    /** A create in a list, or a read of one: its name in the approval. An older request to read a list has null. */
    list: string | null;
    /**
     * Only for the words. false: the name was unique when Warden stored the request. true: another list could have the same name,
     * so the words have the ID too. Absent, as in an older request: no proof, so the ID shows.
     */
    shared?: boolean;
  } | null;
}

export interface TaskOut {
  uuid: string; title: string; status: string | null; due_date: string | null;
  completed_at: string | null; created_at: string | null; updated_at: string | null;
}
export interface ListOut { uuid: string; title: string; created_at: string | null; updated_at: string | null }
export interface HitOut { type: "task" | "list"; uuid: string; title: string }

/** The data of one answer. Only the fields of the tool that ran are set. */
export interface SuperlistData {
  lists?: ListOut[];
  list?: ListOut;
  sublists?: Array<Pick<ListOut, "uuid" | "title">>;
  tasks?: TaskOut[];
  task?: TaskOut & { notes: string | null; notes_truncated: boolean };
  results?: HitOut[];
  /** The number of lists or tasks in Superlist, when Superlist says it and Warden holds nothing back. */
  total?: number | null;
  /** true: Superlist returned only a part. A thing that is absent here can still exist. */
  truncated?: boolean;
  /** true: a rule of the owner holds something back. */
  withheld?: boolean;
  created?: { task_uuid: string };
}

export interface SuperlistResponse {
  status: "ok" | "not_available" | "rate_limited" | "upstream_error";
  source: "superlist";
  untrusted: true;
  superlist: SuperlistData | null;
  pending: { request_id: string; expires_at: string; items: string[]; message: string; approval_url?: string } | null;
  retry_after_s: number | null;
  message: string | null;
}

declare module "../types.js" {
  interface ConnectorToolNames {
    superlist_list_lists: true;
    superlist_get_list: true;
    superlist_inbox: true;
    superlist_get_task: true;
    superlist_search: true;
    superlist_create_task: true;
  }
}
declare module "../application/connector.js" {
  interface CheckFields { superlist: SuperlistData | null }
}
