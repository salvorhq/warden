import type { SuperlistCall, SuperlistOp, SuperlistTool } from "./types.js";

/**
 * THE ONE TABLE. Each Warden tool, the upstream tool that it calls, and its rule operation.
 * Superlist offers more tools (edit, complete, delete, assign, share, messages). Warden never calls them.
 */
export const SUPERLIST_TOOLS: { readonly [T in SuperlistTool]: { upstream: string; op: SuperlistOp; write: boolean } } = {
  superlist_list_lists: { upstream: "get_lists", op: "search", write: false },
  superlist_get_list: { upstream: "get_list", op: "read", write: false },
  superlist_inbox: { upstream: "inbox", op: "read", write: false },
  superlist_get_task: { upstream: "get_task", op: "read", write: false },
  superlist_search: { upstream: "search", op: "search", write: false },
  superlist_create_task: { upstream: "add_task", op: "create", write: true },
};

/** Every upstream name that Warden may call. */
export const SUPERLIST_ALLOWLIST: readonly string[] = Object.values(SUPERLIST_TOOLS).map((row) => row.upstream);

/** The upstream arguments of a call. A create sends exactly one task, and only the fields that the owner saw. */
export function upstreamArgs(call: SuperlistCall): Record<string, unknown> {
  switch (call.tool) {
    case "superlist_list_lists": case "superlist_inbox": return {};
    case "superlist_get_list": return { list_uuid: call.list };
    case "superlist_get_task": return { task_uuid: call.task };
    case "superlist_search": return { query: call.query };
    case "superlist_create_task": return { tasks: [{
      title: call.title,
      ...(call.notes === null ? {} : { content: call.notes }),
      ...(call.list === null ? {} : { list_uuid: call.list }),
      ...(call.due === null ? {} : { due_date: call.due }),
      // Superlist adds a reminder to a due time on its own. The approval shows none, so Warden asks for none.
      ...(call.due !== null && call.due.length > 10 ? { reminder: null } : {}),
    }] };
  }
}
