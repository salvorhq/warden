import { normalizeUuid, type HitOut, type ListOut, type TaskOut } from "./types.js";

/** An answer of Superlist that Warden cannot read. These parsers fail closed on any other shape. */
export class SuperlistFormatError extends Error { constructor(m: string) { super(m); this.name = "SuperlistFormatError"; } }
/** Superlist answered that it did not create the task. This is proof that nothing changed. */
export class SuperlistRefusedError extends Error { constructor() { super("Superlist refused the task."); this.name = "SuperlistRefusedError"; } }

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
/** A missing flag counts as truncated: Warden must not say that an answer is complete without proof. */
const partial = (v: unknown): boolean => v !== false;

function rows<T>(value: unknown, what: string, read: (row: Obj) => T): T[] {
  if (!Array.isArray(value)) throw new SuperlistFormatError(`The answer has no ${what}.`);
  return value.map((row) => { if (!isObj(row)) throw new SuperlistFormatError(`An entry of ${what} is not readable.`); return read(row); });
}
function base(row: Obj): { uuid: string; title: string } {
  const uuid = typeof row.uuid === "string" ? normalizeUuid(row.uuid) : null;
  if (!uuid || typeof row.title !== "string") throw new SuperlistFormatError("An entry has no ID or title.");
  return { uuid, title: row.title };
}
const list = (row: Obj): ListOut => ({ ...base(row), created_at: text(row.created_at), updated_at: text(row.updated_at) });
const task = (row: Obj): TaskOut => ({ ...base(row), status: text(row.status), due_date: text(row.due_date), completed_at: text(row.completed_at),
  created_at: text(row.created_at), updated_at: text(row.updated_at) });

/** The ID of the signed-in account in a whoami answer. null: no clear ID, so nothing proves which account it is. */
export function parseAccount(raw: Obj): string | null {
  const user = isObj(raw.user) ? raw.user : raw;
  const id = text(user.uuid) ?? text(user.id) ?? text(user.user_uuid) ?? text(user.user_id);
  return id?.trim().toLowerCase() || null;
}

export function parseLists(raw: Obj): { lists: ListOut[]; total: number | null; truncated: boolean } {
  return { lists: rows(raw.lists, "lists", list), total: count(raw.total), truncated: partial(raw.truncated) };
}

export interface ListDetail {
  list: ListOut;
  /** The list above this one. null: this list is at the top. undefined: Superlist did not say. */
  parent: string | null | undefined;
  sublists: Array<{ uuid: string; title: string }>;
  tasks: TaskOut[];
  total: number | null;
  truncated: boolean;
}
export function parseList(raw: Obj, id: string): ListDetail {
  if (!isObj(raw.list)) throw new SuperlistFormatError("The answer has no list.");
  const found = list(raw.list);
  if (found.uuid !== id) throw new SuperlistFormatError("The answer is about another list.");
  const above = raw.parent_list_uuid;
  const parent = above === null ? null : typeof above === "string" ? normalizeUuid(above) ?? undefined : undefined;
  return { list: found, parent, sublists: rows(raw.sublists, "sublists", base), tasks: rows(raw.tasks, "tasks", task),
    total: count(raw.total_tasks), truncated: partial(raw.tasks_truncated) };
}

export function parseInbox(raw: Obj): { tasks: TaskOut[]; truncated: boolean } {
  if (raw.success === false) throw new SuperlistFormatError("Superlist could not read the inbox.");
  return { tasks: rows(raw.tasks, "tasks", task), truncated: partial(raw.truncated) };
}

export function parseTask(raw: Obj, id: string): TaskOut & { notes: string | null; notes_truncated: boolean } {
  const found = task(isObj(raw.task) ? raw.task : raw);
  if (found.uuid !== id) throw new SuperlistFormatError("The answer is about another task.");
  const notes = text(raw.contents_markdown);
  return { ...found, notes, notes_truncated: partial(raw.contents_truncated) };
}

export function parseSearch(raw: Obj): HitOut[] {
  return rows(raw.results, "results", (row) => {
    const match = typeof row.id === "string" ? /^(task|list):(.+)$/.exec(row.id) : null;
    const uuid = match ? normalizeUuid(match[2]!) : null;
    if (!uuid || typeof row.title !== "string") throw new SuperlistFormatError("A search result has no ID or title.");
    return { type: match![1] as "task" | "list", uuid, title: row.title };
  });
}

/**
 * The ID of the new task. It throws SuperlistRefusedError only when every field of the answer says that no task exists.
 * An answer that contradicts itself, or that Warden cannot read, is no proof: the result is then unknown.
 */
export function parseCreated(raw: Obj): string {
  const results = Array.isArray(raw.results) ? raw.results : [];
  const one = results.length === 1 && isObj(results[0]) ? results[0] : null;
  if (!one) throw new SuperlistFormatError("The answer does not name one task.");
  const named = text(one.task_uuid) ?? (isObj(one.task) ? text(one.task.uuid) : null);
  const uuid = named === null ? null : normalizeUuid(named);
  if (one.success === true && raw.success !== false && raw.succeeded === 1 && raw.failed === 0 && uuid) return uuid;
  const none = (one.task_uuid ?? null) === null && (one.task ?? null) === null && (raw.task ?? null) === null;
  if (one.success === false && raw.success !== true && raw.succeeded === 0 && raw.failed === 1 && none) throw new SuperlistRefusedError();
  throw new SuperlistFormatError("The answer does not say clearly if the task exists.");
}
