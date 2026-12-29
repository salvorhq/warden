import { neutralizeQuoteLookalikes, oneLine } from "../text.js";
import { listIdOf, normalizeUuid, type CreateCall } from "./types.js";

export const MAX_TITLE = 500;
export const MAX_NOTES = 10_000;
export const MAX_QUERY = 500;

const cleanName = (value: string) => oneLine(neutralizeQuoteLookalikes(value).replaceAll('"', "'"), 500);
const quoted = (value: string) => `“${cleanName(value) || "Untitled"}”`;
/** The name and the ID of a list. A list with no name shows only the ID. */
const listLabel = (name: string | null, id: string) => hasName(name) ? `${quoted(name!)} (${id})` : id;
const hasName = (name: string | null): boolean => cleanName(name ?? "") !== "";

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
const LIST_SCOPE = "its tasks, due dates and the names of the lists in it";

/**
 * The whole task, for the owner. Each field starts on its own line. Each line of the notes starts with "| ", so a note
 * cannot look like another field. Nothing is cut,
 * and every space stays, because spaces decide the structure of Markdown. Each surface must show them all.
 * `listName` undefined: hosted Warden, which stores no name from Superlist. The list then has its ID only.
 */
export function createWords(call: CreateCall, listName: string | null | undefined): string {
  const checks = (call.notes?.match(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]/gm) ?? []).length;
  return [
    `${CREATE_LIST}${call.list === null ? "Inbox" : listLabel(listName ?? null, call.list)}`,
    `Title: ${call.title}`,
    `Due: ${call.due === null ? "none" : dueWords(call.due)}`,
    ...(call.notes === null ? ["Notes: none"]
      : [`Notes${checks ? ` (${checks} checklist ${checks === 1 ? "line becomes a subtask" : "lines become subtasks"})` : ""}:`, ...call.notes.split("\n").map((line) => `| ${untab(line)}`)]),
  ].join("\n");
}

export const readWords = {
  lists: "List your Superlist lists: names and dates only, no tasks",
  list: (name: string, id: string) => `${READ_LIST}${listLabel(name, id)}: ${LIST_SCOPE}`,
  inbox: "Read your Superlist inbox: its tasks and due dates",
  task: (name: string) => `Read the Superlist task ${quoted(name)} and its notes`,
  search: (query: string) => `Search Superlist for ${quoted(query)}: names of tasks and lists only`,
};

/** The quoted list name in the words of a request. It only reads the list field, never the text of the task. */
function listField(words: string): { prefix: string; label: string; rest: string } | null {
  const prefix = [CREATE_LIST, READ_LIST].find((start) => words.startsWith(start));
  const label = prefix && words.slice(prefix.length).match(/^“[^”\n]+”/u)?.[0];
  return prefix && label ? { prefix, label, rest: words.slice(prefix.length + label.length) } : null;
}

/**
 * The words of a stored request, always with the ID of the list. An older request can have the name without the ID. For a list
 * with no name it has "Untitled", and the ID replaces that word. `name`: the stored name, or null when the request has none.
 */
export function withListId(words: string, id: string, name: string | null): string {
  const field = listField(words);
  if (!field) return words;
  const suffix = ` (${id})`;
  const rest = field.rest.startsWith(suffix) ? field.rest.slice(suffix.length) : field.rest;
  return `${field.prefix}${!hasName(name) && field.label === quoted("") ? id : field.label + suffix}${rest}`;
}

/** Only the list field supplies a name. The resource always supplies the ID. */
export function approvalList(resource: string | undefined, question: string | null) {
  const id = resource && listIdOf(resource);
  if (!id) return null;
  const name = listField(question ?? "")?.label;
  return { id, name, label: name ? `${name} (${id})` : id };
}

/** What a read of a list covers, from the end of its question. Null when the question does not say it. */
export function listReadScope(question: string | null): string | null {
  return question?.startsWith(READ_LIST) && question.endsWith(`: ${LIST_SCOPE}`) ? LIST_SCOPE : null;
}

export function approvalResource(resource: string, question: string | null): string {
  return approvalList(resource, question)?.label ?? resource;
}

/** The question for a short preview. A long list name is cut here, so the preview does not cut the ID after it. */
export function previewQuestion(resource: string | undefined, question: string | null): string | null {
  const field = resource && listIdOf(resource) ? listField(question ?? "") : null;
  return field ? `${field.prefix}“${oneLine(field.label.slice(1, -1), 30)}”${field.rest}` : question;
}
