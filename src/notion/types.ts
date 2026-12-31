import type { AuditArgs } from "../messages/types.js";

/**
 * Notion object IDs. Notion writes them as UUIDs with or without dashes, or inside a page URL.
 * Warden keeps one form: 32 lowercase hex digits. A rule on one form then always matches the others.
 */
const HEX32 = /^[0-9a-f]{32}$/;
export function normalizeNotionId(value: string): string | null {
  const text = value.trim().toLowerCase();
  if (text.length > 400) return null;
  const plain = text.replace(/-/g, "");
  if (HEX32.test(plain)) return plain;
  // A URL: notion.so/<slug>-<id>, notion.so/<id>?v=..., or collection://<uuid>. The last 32 hex digits of the path are the ID.
  let path = text;
  try { const url = new URL(text); path = `${url.hostname}${url.pathname}`; } catch { return null; }
  const match = /([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})$/.exec(path.replace(/\/$/, ""));
  return match ? match[1]!.replace(/-/g, "") : null;
}
/** The dashed UUID form that Notion's tools accept. */
export const dashed = (id: string) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

export const ALL_NOTION = "notion:*";
export const pageUri = (id: string) => `notion:page:${id}`;
export const databaseUri = (id: string) => `notion:database:${id}`;
/** Pending items that cover a whole list, not one page. */
export const SEARCH_ITEM = "notion:search";
export const PEOPLE_ITEM = "notion:people";
/** A new page or database at the top of the workspace has no parent to name. */
export const WORKSPACE_ITEM = "notion:workspace";
export function isNotionResource(resource: string): boolean {
  if (resource === ALL_NOTION) return true;
  const match = /^notion:(?:page|database):(.+)$/.exec(resource);
  return !!match && HEX32.test(match[1]!);
}
export const notionIdOf = (resource: string): string | null => /^notion:(?:page|database):([0-9a-f]{32})$/.exec(resource)?.[1] ?? null;

export type NotionKind = "page" | "database";
// Only for link selection. Policy and audit still use the database kind.
export const DATA_SOURCE = Symbol("Notion data source");
interface NotionLinkInfo { [DATA_SOURCE]?: boolean }
export interface Ancestor { id: string; kind: NotionKind; title: string }
/** The facts that Warden needs for a rule and a prompt. Never the content. */
export interface NotionMeta extends NotionLinkInfo {
  id: string;
  kind: NotionKind;
  title: string;
  /** Nearest parent first. null: Notion did not say, so no parent rule can apply. [] is the top of the workspace. */
  ancestors: Ancestor[] | null;
}
export interface SearchHit extends NotionMeta {
  edited: string | null;
  /** Only with unknown ancestors: the parents that the hit itself named. A looked-up chain without one of them is not the full chain. */
  named?: string[];
}
export interface Person { id: string; name: string; email: string | null; kind: "person" | "bot" | "team" }

/** The operation of a Notion request. Every write is one of the last five. */
export type NotionOp = "search" | "read" | "create" | "update" | "move" | "comment" | "delete";
export const WRITE_OPS: ReadonlySet<NotionOp> = new Set(["create", "update", "move", "comment", "delete"]);

/** What a parent can be. `null` in a call means the top of the workspace. */
export interface ParentRef { kind: NotionKind; id: string }
export type UpdateCommand = "update_properties" | "replace_content" | "replace_content_range" | "insert_content_after";

/** One agent call, as Warden stores it until the owner answers. Write calls hold the new text. */
export type NotionCall =
  | { tool: "notion_search"; query: string; limit: number }
  | { tool: "notion_fetch"; id: string }
  | { tool: "notion_get_comments"; id: string }
  | { tool: "notion_get_users"; query: string | null }
  | { tool: "notion_get_teams"; query: string | null }
  | { tool: "notion_create_pages"; parent: ParentRef | null; pages: Array<{ title: string; properties: Record<string, unknown> | null; content: string | null }> }
  | { tool: "notion_update_page"; id: string; command: UpdateCommand; properties: Record<string, unknown> | null; new_str: string | null; selection: string | null }
  | { tool: "notion_move_page"; id: string; to: ParentRef | null }
  | { tool: "notion_duplicate_page"; id: string }
  | { tool: "notion_create_comment"; id: string; text: string }
  | { tool: "notion_create_database"; parent: ParentRef | null; title: string; properties: Record<string, unknown> }
  | { tool: "notion_update_database"; id: string; title: string | null; properties: Record<string, unknown> | null }
  | { tool: "notion_delete_page"; id: string };
export type NotionTool = NotionCall["tool"];

/**
 * True for a change that can remove what is in Notion now, beside a deletion (op "delete"). No rule allows one: the owner answers each one.
 * - A replacement of the text, or of a part of it: the old text goes, and an empty new text leaves nothing.
 * - A change of the columns of a database. A column that goes, or that gets another type, takes its values with it, and Warden does not
 *   read the columns of now, so it cannot tell these from a new column. A new name for a column removes nothing.
 */
export function isDestructive(call: NotionCall): boolean {
  if (call.tool === "notion_update_page") return call.command === "replace_content" || call.command === "replace_content_range";
  return call.tool === "notion_update_database" && Object.values(call.properties ?? {}).some((column) => !isNewName(column));
}
/** True for a column that gets a new name and nothing else. */
export const isNewName = (column: unknown): boolean =>
  column !== null && typeof column === "object" && Object.keys(column).join() === "name" && typeof (column as { name: unknown }).name === "string";
export type CallOf<T extends NotionTool> = Extract<NotionCall, { tool: T }>;

/** The rule chains of one pending item, so the owner queue can check deny rules again. */
export interface Chain { id: string; ancestors: string[] | null }

/** The request that a pending row stores. */
export interface NotionOperation {
  version: 2;
  source: "notion";
  tool: NotionTool;
  op: NotionOp;
  write: boolean;
  /** Public arguments: counts and hashes. Never text. */
  args: AuditArgs;
  /** The exact call. One approval delivers this call once and nothing else. */
  call: NotionCall;
  /** Deny chains for each pending item. */
  chains: Record<string, Chain[]>;
  /** the search hits that the owner was asked about. A resume never delivers a hit outside this list. */
  shown?: string[];
}
export function isNotionOperation(op: { op: string } | null | undefined): op is NotionOperation {
  return !!op && (op as { source?: string }).source === "notion";
}

export interface NotionResultOut extends NotionLinkInfo { id: string; type: NotionKind; title: string; parent: string | null; edited: string | null }
export interface NotionPageOut extends NotionLinkInfo { id: string; type: NotionKind; title: string; parent: string | null; content?: string; comments?: string }
export interface NotionWriteOut { done: true; ids: string[] }
export interface NotionResponse {
  status: "ok" | "not_available" | "rate_limited" | "upstream_error";
  source: "notion";
  untrusted: true;
  results: NotionResultOut[];
  page: NotionPageOut | null;
  people: Person[];
  write: NotionWriteOut | null;
  pending: { request_id: string; expires_at: string; items: string[]; message: string; approval_url?: string } | null;
  retry_after_s: number | null;
  message: string | null;
}
