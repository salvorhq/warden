import { neutralizeQuoteLookalikes, oneLine } from "../text.js";
import { listIdOf, normalizeUuid, type CreateCall } from "./types.js";

export const MAX_TITLE = 500;
export const MAX_NOTES = 10_000;
export const MAX_QUERY = 500;

const cleanName = (value: string) => oneLine(neutralizeQuoteLookalikes(value).replaceAll('"', "'"), 500);
const quoted = (value: string) => `“${cleanName(value) || "Untitled"}”`;
/** `shared`: another list can have this name, so the ID follows it. */
const listLabel = (name: string | null, id: string, shared = false) => {
  const clean = cleanName(name ?? "");
  return clean ? `“${clean}”${shared ? ` (${id})` : ""}` : id;
};
/** False: the approval shows only the ID of the list. */
export const hasName = (name: string): boolean => cleanName(name) !== "";
/** True when the owner cannot tell this list from another one by its name. A cut list of names is no proof that the name is unique. */
export function sharesName(id: string, name: string, all: { lists: Array<{ uuid: string; title: string }>; truncated: boolean }): boolean {
  // Two Unicode forms of one name look equal. The second NFC is for a lowercase letter that has a form of its own.
  const key = (value: string) => cleanName(value.normalize("NFC")).toLowerCase().normalize("NFC");
  return all.truncated || all.lists.some((list) => list.uuid !== id && key(list.title) === key(name));
}

/**
 * Text that a person cannot see or that changes the order of the words. The approval must show exactly what Warden creates,
 * so such text is refused, not removed. The two joiners stay: emoji and some scripts need them, and they hide nothing.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\u115f\u1160\u3164\uffa0\u034f]/u;
const visible = (text: string): boolean => text.isWellFormed() && !HIDDEN.test(text.replace(/[\u200c\u200d]/g, ""));

/** A real date, or a real date and time. The result is one of the two forms of Superlist. */
export function normalizeDue(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?)?$/.exec(value.trim());
  if (!match) return null;
  const [, y, m, d, hour, minute, second] = match;
  const day = `${y}-${m}-${d}`;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number(y) < 1970 || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) return null;
  return hour === undefined ? day : `${day} ${hour}:${minute}:${second ?? "00"}`;
}

export interface CreateInput { title: string; notes?: string | null; list_uuid?: string | null; due_date?: string | null }
/** The one form of a new task that Warden stores, shows and sends. A string says what the agent must change. */
export function normalizeCreate(input: CreateInput): CreateCall | string {
  const title = input.title.trim();
  if (!title || title.length > MAX_TITLE) return `The title needs 1 to ${MAX_TITLE} characters.`;
  if (!visible(title)) return "The title must be one line with no hidden characters.";
  const notes = input.notes == null ? null : input.notes.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd() || null;
  if (notes !== null && notes.length > MAX_NOTES) return `The notes can have ${MAX_NOTES} characters or less.`;
  if (notes !== null && !visible(notes.replace(/[\n\t]/g, ""))) return "The notes must have no hidden characters.";
  const list = input.list_uuid == null ? null : normalizeUuid(input.list_uuid, "list");
  if (input.list_uuid != null && list === null) return "The list ID is not valid. Use an ID from superlist_list_lists.";
  const due = input.due_date == null ? null : normalizeDue(input.due_date);
  if (input.due_date != null && due === null) return "The due date is not valid. Use YYYY-MM-DD, or YYYY-MM-DD HH:mm.";
  return { tool: "superlist_create_task", title, notes, list, due };
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "Monday, January 4, 2027 at 3:00 PM, Superlist time zone, no reminder". The seconds show only when there are some. */
export function dueWords(due: string): string {
  const date = new Date(`${due.slice(0, 10)}T00:00:00Z`);
  const day = `${DAYS[date.getUTCDay()]}, ${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
  if (due.length <= 10) return day;
  const hour = Number(due.slice(11, 13));
  const seconds = due.slice(17) === "00" ? "" : `:${due.slice(17)}`;
  return `${day} at ${hour % 12 || 12}:${due.slice(14, 16)}${seconds} ${hour < 12 ? "AM" : "PM"} (your Superlist time zone, no reminder)`;
}

/** A tab as spaces up to the next column of four, as Markdown reads it. The "| " before a line would move a real tab. */
function untab(line: string): string {
  let out = "";
  for (const char of line) out += char === "\t" ? " ".repeat(4 - (out.length % 4)) : char;
  return out;
}

export const CREATE_HEADLINE = "Create a Superlist task";
const CREATE_LIST = `${CREATE_HEADLINE}\nList: `;
const READ_LIST = "Read the Superlist list ";

/**
 * The whole task, for the owner. Each field starts on its own line. Each line of the notes starts with "| ", so a note
 * cannot look like another field. Nothing is cut,
 * and every space stays, because spaces decide the structure of Markdown. Each surface must show them all.
 */
export function createWords(call: CreateCall, listName: string | null, shared = false): string {
  const checks = (call.notes?.match(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]/gm) ?? []).length;
  return [
    `${CREATE_LIST}${call.list === null ? "Inbox" : listLabel(listName, call.list, shared)}`,
    `Title: ${call.title}`,
    `Due: ${call.due === null ? "none" : dueWords(call.due)}`,
    ...(call.notes === null ? ["Notes: none"]
      : [`Notes${checks ? ` (${checks} checklist ${checks === 1 ? "line becomes a subtask" : "lines become subtasks"})` : ""}:`, ...call.notes.split("\n").map((line) => `| ${untab(line)}`)]),
  ].join("\n");
}

export const readWords = {
  lists: "List your Superlist lists: names and dates only, no tasks",
  list: (name: string, id: string, shared = false) => `${READ_LIST}${listLabel(name, id, shared)}: its tasks, due dates and the names of the lists in it`,
  inbox: "Read your Superlist inbox: its tasks and due dates",
  task: (name: string) => `Read the Superlist task ${quoted(name)} and its notes`,
  search: (query: string) => `Search Superlist for ${quoted(query)}: names of tasks and lists only`,
};

/**
 * The words of a request to read a list. Without proof that the name is unique (`unique`), the ID follows the name.
 * Older requests stored no name apart from the words, and "Untitled" for a list with no name. The ID replaces that word.
 */
export function approvalReadWords(words: string, id: string, name: string | null, unique: boolean): string {
  if (unique || !words.startsWith(READ_LIST)) return words;
  const label = words.slice(READ_LIST.length).match(/^“[^”\n]+”(?=:)/u)?.[0];
  if (!label) return words;
  return `${READ_LIST}${name === null && label === quoted("") ? id : `${label} (${id})`}${words.slice(READ_LIST.length + label.length)}`;
}

/** Older requests have the ID on the list line, and it stays. For a list with no name they also have "Untitled", which goes. */
export function approvalWords(words: string, call: CreateCall, name: string | null): string {
  const unnamed = `${CREATE_LIST}${quoted("")} (${call.list})\n`;
  return call.list !== null && !hasName(name ?? "") && words.startsWith(unnamed) ? `${CREATE_LIST}${call.list}\n${words.slice(unnamed.length)}` : words;
}

/** The stored question already has the quoted, single-line name. Only read the list field, never the task text. */
export function approvalResource(resource: string, question: string | null): string {
  const id = listIdOf(resource);
  if (!id) return resource;
  for (const prefix of [CREATE_LIST, READ_LIST]) {
    if (!question?.startsWith(prefix)) continue;
    const field = question.slice(prefix.length);
    const name = field.match(/^“[^”\n]+”/u)?.[0];
    if (!name) return id;
    const suffix = ` (${id})`;
    return field.startsWith(suffix, name.length) ? name + suffix : name;
  }
  return id;
}
