import { createHash } from "node:crypto";
import { oneLine } from "../text.js";
import { isNewName, type NotionCall, type NotionMeta } from "./types.js";

/**
 * plain words for the approval prompt. Text from the agent or from Notion is cut to one line by the shared
 * `oneLine` (src/text.ts), so it cannot fake a prompt line. `quoted` also turns every quote look-alike into an apostrophe.
 */
/** every opening or closing quote mark and its look-alikes become an apostrophe, so a name cannot close the quote early. */
export const quoted = (text: string, max = 120) => `“${oneLine(text.replace(/[\p{Pi}\p{Pf}"\u201e\u201f\u2033\u2036\u3003\u02dd\u02ba\u275d-\u2760\u276e\u276f\uff02]/gu, "'"), max) || "Untitled"}”`;

const noun = (m: Pick<NotionMeta, "kind">) => (m.kind === "database" ? "database" : "page");

/** “Roadmap”, or “Roadmap” (database). */
export const objectWords = (m: Pick<NotionMeta, "kind" | "title">) => `the ${noun(m)} ${quoted(m.title)}`;

/** Where the object is: in “Team wiki”, at the top of the workspace, or in pages that Warden cannot see. */
export function placeWords(m: Pick<NotionMeta, "ancestors">, workspace: string | null): string {
  const ws = workspace ? ` in the workspace ${quoted(workspace)}` : "";
  if (m.ancestors === null) return `in a place that Notion did not name${ws}`;
  const parent = m.ancestors[0];
  if (!parent) return `at the top level${ws}`;
  return `in ${objectWords(parent)}${ws}`;
}

export const chars = (n: number) => `${n.toLocaleString("en-GB")} ${n === 1 ? "character" : "characters"} of text`;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** The text size of property values: every string in them. */
function propsLength(props: Record<string, unknown> | null): number {
  let n = 0;
  const visit = (v: unknown): void => {
    if (typeof v === "string") n += v.length;
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => { if (k !== "title") visit(x); });
  };
  for (const [k, v] of Object.entries(props ?? {})) if (k !== "title") visit(v);
  return n;
}
/** At most five property names. Names come from the agent, so each is quoted. */
function propertyWords(props: Record<string, unknown> | null): string | null {
  const names = Object.keys(props ?? {}).filter((k) => k !== "title");
  if (!names.length) return null;
  const shown = names.slice(0, 5).map((name) => quoted(name)).join(", ");
  return `${count(names.length, "property", "properties")}: ${shown}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;
}

/** A column name of the input has at most 200 characters, so each one is complete. A new name has no limit there, so a longer one is cut. */
const MAX_COLUMN_NAME = 1000;
/**
 * The words for the column names of one change. A name is complete. One that is cut gets its length and a code of the exact name. Two
 * names that are the same text on one line (a zero-width character, another quote mark) get their codes too, so they never look the same.
 */
function columnNames(all: readonly string[]): (name: string) => string {
  const shown = new Map<string, Set<string>>();
  for (const name of all) shown.set(quoted(name, MAX_COLUMN_NAME), (shown.get(quoted(name, MAX_COLUMN_NAME)) ?? new Set()).add(name));
  return (name) => {
    const text = quoted(name, MAX_COLUMN_NAME);
    const cut = text !== quoted(name, Number.MAX_SAFE_INTEGER);
    if (!cut && shown.get(text)?.size === 1) return text;
    return `${text} (${cut ? `${name.length} characters, ` : ""}name code ${createHash("sha256").update(name).digest("hex").slice(0, 20)})`;
  };
}

/**
 * What a change of the columns of a database does, the part that removes the most first. A column that goes, one that can lose
 * values and one with a new name each get their own words, and each name is there: the owner must see every column that can lose
 * values. A type or a set of options can also be of a new column. Warden does not read the columns of now, so it cannot tell.
 * One change can give a column a new name and another type: the new name is then beside the old one.
 */
function columnWords(columns: Record<string, unknown> | null): string[] {
  const all = Object.entries(columns ?? {});
  const newName = (column: unknown): string | undefined => {
    const name = (column as { name?: unknown } | null)?.name;
    return typeof name === "string" ? name : undefined;
  };
  const words = columnNames(all.flatMap(([name, column]) => [name, newName(column) ?? name]));
  const names = (some: typeof all) => some.map(([name, column]) => {
    const next = newName(column);
    return next === undefined || next === name ? words(name) : `${words(name)} with the new name ${words(next)}`;
  }).join(", ");
  const gone = all.filter(([, column]) => column === null);
  const renamed = all.filter(([, column]) => isNewName(column));
  const set = all.filter(([, column]) => column !== null && !isNewName(column));
  return [
    gone.length ? `delete ${count(gone.length, "property and its values", "properties and their values")}: ${names(gone)}` : "",
    set.length ? `set the type or the options of ${count(set.length, "property", "properties")}, which can remove values: ${names(set)}` : "",
    renamed.length ? `rename ${count(renamed.length, "property", "properties")}: ${renamed.map(([name, column]) => `${words(name)} to ${words(newName(column)!)}`).join(", ")}` : "",
  ].filter(Boolean);
}

/** The read item. */
export function readWords(call: NotionCall, m: NotionMeta, workspace: string | null): string {
  const where = placeWords(m, workspace);
  if (call.tool === "notion_get_comments") return `Read the comments on ${objectWords(m)}, ${where}`;
  return `Read ${objectWords(m)} and its files, ${where}`;
}

/**
 * The write item: what changes, where, and how much. Never the new text itself, and never an ID.
 * `metas` holds the facts for every ID of the call.
 */
export function writeWords(call: NotionCall, metas: ReadonlyMap<string, NotionMeta>, workspace: string | null): string {
  const m = (id: string) => metas.get(id)!;
  const parentWords = (parent: { id: string } | null) => (parent === null ? `at the top level${workspace ? ` of the workspace ${quoted(workspace)}` : ""}`
    : `in ${objectWords(m(parent.id))} (${placeWords(m(parent.id), workspace)})`);
  switch (call.tool) {
    case "notion_create_pages": {
      const titles = call.pages.slice(0, 3).map((p) => quoted(p.title)).join(", ") + (call.pages.length > 3 ? ` and ${call.pages.length - 3} more` : "");
      // Text in property values counts too, so a long property cannot hide in a small size.
      const size = call.pages.reduce((n, p) => n + (p.content?.length ?? 0) + propsLength(p.properties), 0);
      const props = propertyWords(Object.assign({}, ...call.pages.map((p) => p.properties ?? {})));
      return `Add ${count(call.pages.length, "new page")} (${titles}) ${parentWords(call.parent)}, with ${chars(size)}${props ? ` and ${props}` : ""}`;
    }
    case "notion_update_page": {
      const page = `${objectWords(m(call.id))}, ${placeWords(m(call.id), workspace)}`;
      const size = chars(call.new_str?.length ?? 0);
      switch (call.command) {
        case "update_properties": return `Change ${propertyWords(call.properties) ?? "the properties"} of ${page}, with ${chars(propsLength(call.properties))}`;
        case "replace_content": return `Replace all the text of ${page} with ${size}`;
        case "replace_content_range": return `Replace a part of the text of ${page} with ${size}`;
        case "insert_content_after": return `Add ${size} to ${page}`;
      }
      break;
    }
    case "notion_move_page": return `Move ${objectWords(m(call.id))}, now ${placeWords(m(call.id), workspace)}, to a new place: ${parentWords(call.to)}`;
    case "notion_duplicate_page": return `Make a copy of ${objectWords(m(call.id))}, ${placeWords(m(call.id), workspace)}, in the same place`;
    case "notion_create_comment": return `Add a comment of ${chars(call.text.length)} to ${objectWords(m(call.id))}, ${placeWords(m(call.id), workspace)}`;
    case "notion_create_database": {
      const props = propertyWords(call.properties);
      return `Add a new database ${quoted(call.title)} ${parentWords(call.parent)}${props ? `, with ${props}` : ""}`;
    }
    case "notion_update_database": {
      const database = `${objectWords(m(call.id))}, ${placeWords(m(call.id), workspace)}`;
      const name = call.title !== null ? `change the name to ${quoted(call.title)}` : "";
      const columns = columnWords(call.properties);
      if (!columns.length) return `${name ? capital(name) : "Change the settings"} of ${database}`;
      return `${capital([...columns, name].filter(Boolean).join("; "))}, in ${database}`;
    }
    case "notion_delete_page": return `Delete ${objectWords(m(call.id))}, ${placeWords(m(call.id), workspace)}`;
  }
  return "Change your Notion workspace";
}
