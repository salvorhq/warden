import { neutralizeQuoteLookalikes, oneLine } from "../../text.js";
import { readWords as sharedWords } from "../summary.js";
import { INBOX, LISTS_ITEM, listIdOf, SEARCH_ITEM } from "../types.js";
import type { SuperlistOperation } from "./types.js";

export const MAX_QUERY = 500;

const quoted = (value: string) => `“${oneLine(neutralizeQuoteLookalikes(value).replaceAll('"', "'"), MAX_QUERY)}”`;

/** The words of an approval item. Warden keeps them after the request is finished, so they hold identifiers only. */
export function itemWords(item: string): string {
  switch (item) {
    case LISTS_ITEM: return "List your Superlist lists: names and dates only, no tasks";
    case INBOX: return "Read your Superlist inbox: its tasks and due dates";
    case SEARCH_ITEM: return "Search Superlist: names of tasks and lists only";
  }
  const list = listIdOf(item);
  return list ? `Read the Superlist list ${list}: its tasks, due dates and the names of the lists in it`
    : `Read the Superlist task ${item.slice(item.lastIndexOf(":") + 1)} and its notes`;
}

/**
 * The words of a request, for the owner and for the agent. They come from the stored request each time, so the query of the
 * agent goes with the request (SuperlistOperation.call). A name of a list or a task is content of Superlist, and it is never here.
 */
export function readWords({ item, call }: Pick<SuperlistOperation, "item" | "call">): string {
  if (call?.tool === "superlist_search") return `Search Superlist for ${quoted(call.query)}: names of tasks and lists only`;
  return !call && item === SEARCH_ITEM ? `${itemWords(item)} (Warden removed the search text when the request finished)` : itemWords(item);
}

/** Only the owner view uses the temporary name, always with the full ID: two lists can have the same name. Stored items and agent responses use only the ID. */
export function ownerWords(op: SuperlistOperation): string {
  return op.call?.tool === "superlist_get_list" && typeof op.listName === "string" ? sharedWords.list(op.listName, op.call.list) : readWords(op);
}
