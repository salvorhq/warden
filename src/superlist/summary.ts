import { neutralizeQuoteLookalikes, oneLine } from "../text.js";
import type { SuperlistCall } from "./types.js";

export const MAX_QUERY = 500;

const quoted = (value: string) => `“${oneLine(neutralizeQuoteLookalikes(value).replaceAll('"', "'"), MAX_QUERY)}”`;

/**
 * The words of a request, for the owner and for the agent. Warden stores them, so they hold identifiers and the agent's own
 * query only. A name of a list or a task is content of Superlist, and it never goes into a stored request.
 */
export function readWords(call: SuperlistCall): string {
  switch (call.tool) {
    case "superlist_list_lists": return "List your Superlist lists: names and dates only, no tasks";
    case "superlist_get_list": return `Read the Superlist list ${call.list}: its tasks, due dates and the names of the lists in it`;
    case "superlist_inbox": return "Read your Superlist inbox: its tasks and due dates";
    case "superlist_get_task": return `Read the Superlist task ${call.task} and its notes`;
    case "superlist_search": return `Search Superlist for ${quoted(call.query)}: names of tasks and lists only`;
  }
}
