import type { AuditArgs } from "../../audit.js";
import type { Place } from "../types.js";

// The reads of hosted Warden. A new task has the flow of self-hosted Warden (../flow.ts, `createOnly`). The stored request is not the one of self-hosted Warden (../types.ts): it has no write,
// and it always names its connection. The IDs, the places and the answers are the same.

/** Warden only reads Superlist in this flow. There is no operation that changes it. */
export type SuperlistOp = "search" | "read";
/** What a rule on Superlist can name: any request, or one of the operations that exist. A rule on another one has no effect. */
export const SUPERLIST_RULE_OPERATIONS: readonly string[] = Object.freeze(["*", "search", "read", "create"] satisfies Array<"*" | SuperlistOp | "create">);

/** One agent call, as Warden stores it until the owner answers: identifiers and the words of the agent, never a name or text of Superlist. */
export type SuperlistCall =
  | { tool: "superlist_list_lists" }
  | { tool: "superlist_get_list"; list: string }
  | { tool: "superlist_inbox" }
  | { tool: "superlist_get_task"; task: string }
  | { tool: "superlist_search"; query: string };
export type SuperlistTool = SuperlistCall["tool"];

/** The request that a pending row stores. Only the requested list name can come from Superlist (docs/hosted-handlers.md). */
export interface SuperlistOperation {
  source: "superlist";
  tool: SuperlistTool;
  op: SuperlistOp;
  /** The one approval item. */
  item: string;
  /** Public arguments: hashes only. */
  args: AuditArgs;
  /** The connection of the request. An answer for one account never applies to another one. */
  connection: string;
  /** For the owner only, until the request closes. Older requests have no name. */
  listName?: string;
  /** Where the request reads, for the owner's deny rules: list IDs only. */
  places: Place[];
  /** null: the request is finished, and Warden removed what the agent asked for. Such a request can never run. */
  call: SuperlistCall | null;
}
/** The request while it can still run. */
export type OpenSuperlistOperation = SuperlistOperation & { call: SuperlistCall };
