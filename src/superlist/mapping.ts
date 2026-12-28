import type { SuperlistCall, SuperlistOp, SuperlistTool } from "./types.js";

/**
 * THE ONE TABLE. Each Warden tool, the upstream tool that it calls, and its rule operation. All of them are reads.
 * Superlist offers more tools (add, edit, complete, delete, assign, share, messages). Warden never calls them here.
 */
export const SUPERLIST_TOOLS: { readonly [T in SuperlistTool]: { upstream: string; op: SuperlistOp } } = {
  superlist_list_lists: { upstream: "get_lists", op: "search" },
  superlist_get_list: { upstream: "get_list", op: "read" },
  superlist_inbox: { upstream: "inbox", op: "read" },
  superlist_get_task: { upstream: "get_task", op: "read" },
  superlist_search: { upstream: "search", op: "search" },
};

/** Every upstream name that Warden may call. The MCP client refuses each other name. */
export const SUPERLIST_ALLOWLIST: readonly string[] = Object.values(SUPERLIST_TOOLS).map((row) => row.upstream);

/** The upstream arguments of a call. */
export function upstreamArgs(call: SuperlistCall): Record<string, unknown> {
  switch (call.tool) {
    case "superlist_list_lists": case "superlist_inbox": return {};
    case "superlist_get_list": return { list_uuid: call.list };
    case "superlist_get_task": return { task_uuid: call.task };
    case "superlist_search": return { query: call.query };
  }
}
