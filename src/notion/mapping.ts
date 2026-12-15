import { dashed, type CallOf, type NotionCall, type NotionOp, type NotionTool, type ParentRef } from "./types.js";

/**
 * THE ONE TABLE. Each Warden tool, the upstream tool names it may call (first one that Notion offers wins),
 * its rule operation, and how Warden builds the upstream arguments.
 *
 * Notion publishes the tool names and schemas of https://mcp.notion.com/mcp only in its tool list. The names and the
 * argument shapes below are Warden's best reading of that list. After the first live run, `warden notion check` shows
 * the real names. Change this table, and the parsers in parse.ts, if they differ. Nothing else needs to change.
 */
export interface ToolRow<T extends NotionTool = NotionTool> {
  upstream: readonly string[];
  op: NotionOp;
  write: boolean;
  args: (call: CallOf<T>, upstreamName: string) => Record<string, unknown>;
}

const parent = (p: ParentRef | null) => (p === null ? undefined : p.kind === "page" ? { page_id: dashed(p.id) } : { database_id: dashed(p.id) });
const text = (content: string) => [{ type: "text", text: { content } }];
const defined = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null));

export const NOTION_TOOLS: { [T in NotionTool]: ToolRow<T> } = {
  notion_search: { upstream: ["notion-search"], op: "search", write: false, args: (c) => ({ query: c.query, query_type: "internal" }) },
  notion_fetch: { upstream: ["notion-fetch"], op: "read", write: false, args: (c) => ({ id: dashed(c.id) }) },
  notion_get_comments: { upstream: ["notion-get-comments"], op: "read", write: false, args: (c) => ({ page_id: dashed(c.id) }) },
  notion_get_users: { upstream: ["notion-get-users"], op: "search", write: false, args: (c) => defined({ query: c.query }) },
  notion_get_teams: { upstream: ["notion-get-teams"], op: "search", write: false, args: (c) => defined({ query: c.query }) },
  notion_create_pages: {
    upstream: ["notion-create-pages"], op: "create", write: true,
    args: (c) => defined({
      parent: parent(c.parent),
      pages: c.pages.map((p) => defined({ properties: { ...(p.properties ?? {}), title: p.title }, content: p.content ?? undefined })),
    }),
  },
  notion_update_page: {
    upstream: ["notion-update-page"], op: "update", write: true,
    args: (c) => ({ data: defined({ page_id: dashed(c.id), command: c.command, properties: c.properties, new_str: c.new_str, selection_with_ellipsis: c.selection }) }),
  },
  notion_move_page: {
    upstream: ["notion-move-pages"], op: "move", write: true,
    args: (c) => ({ page_or_database_ids: [dashed(c.id)], new_parent: parent(c.to) ?? { type: "workspace" } }),
  },
  notion_duplicate_page: { upstream: ["notion-duplicate-page"], op: "create", write: true, args: (c) => ({ page_id: dashed(c.id) }) },
  notion_create_comment: {
    upstream: ["notion-create-comment"], op: "comment", write: true,
    args: (c) => ({ parent: { page_id: dashed(c.id) }, rich_text: text(c.text) }),
  },
  notion_create_database: {
    upstream: ["notion-create-database"], op: "create", write: true,
    args: (c) => defined({ parent: parent(c.parent), title: text(c.title), properties: c.properties }),
  },
  notion_update_database: {
    // Notion renamed databases to data sources in 2025. Either name is fine; the ID argument follows the name.
    upstream: ["notion-update-data-source", "notion-update-database"], op: "update", write: true,
    args: (c, name) => defined({ [name === "notion-update-data-source" ? "data_source_id" : "database_id"]: dashed(c.id), title: c.title === null ? undefined : text(c.title), properties: c.properties }),
  },
  // Only if Notion offers one. Without it, the agent tool does not exist.
  notion_delete_page: { upstream: ["notion-delete-page", "notion-delete-pages"], op: "delete", write: true, args: (c) => ({ page_id: dashed(c.id) }) },
};

/** Every upstream name that Warden may call. Anything else that Notion offers stays hidden until the owner reviews it. */
export const NOTION_ALLOWLIST: readonly string[] = [...new Set(Object.values(NOTION_TOOLS).flatMap((row) => row.upstream))];

/**
 * account, session, agent and skill tools are never called, even if a later edit of the table names one.
 * A test checks the table against this list.
 */
export const NEVER_CALL = /self|session|spawn|skill|agent|token|auth|login|logout|sign[-_ ]?(in|out)|switch|workspace|integration|bot|admin|billing|setting|invite|member/i;

/** The upstream name that a Warden tool uses now: the first name of its row that the pinned tool list holds. */
export function upstreamFor(tool: NotionTool, offered: ReadonlySet<string>): string | null {
  return NOTION_TOOLS[tool].upstream.find((name) => offered.has(name)) ?? null;
}

export function upstreamArgs(call: NotionCall, upstreamName: string): Record<string, unknown> {
  const row = NOTION_TOOLS[call.tool] as ToolRow;
  return row.args(call as never, upstreamName);
}
