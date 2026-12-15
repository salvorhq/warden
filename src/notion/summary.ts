import { oneLine } from "../text.js";
import type { NotionCall, NotionMeta } from "./types.js";

/**
 * plain words for the approval prompt. Text from the agent or from Notion is cut to one line by the shared
 * `oneLine` (src/text.ts), so it cannot fake a prompt line. `quoted` also turns every quote look-alike into an apostrophe.
 */
/** every opening or closing quote mark and its look-alikes become an apostrophe, so a name cannot close the quote early. */
export const quoted = (text: string) => `“${oneLine(text.replace(/[\p{Pi}\p{Pf}"\u201e\u201f\u2033\u2036\u3003\u02dd\u02ba\u275d-\u2760\u276e\u276f\uff02]/gu, "'"), 120) || "Untitled"}”`;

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
  const shown = names.slice(0, 5).map(quoted).join(", ");
  return `${count(names.length, "property", "properties")}: ${shown}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;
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
      const parts = [call.title !== null ? `the name to ${quoted(call.title)}` : null, propertyWords(call.properties)].filter(Boolean);
      return `Change ${parts.join(" and ") || "the settings"} of ${objectWords(m(call.id))}, ${placeWords(m(call.id), workspace)}`;
    }
    case "notion_delete_page": return `Delete ${objectWords(m(call.id))}, ${placeWords(m(call.id), workspace)}`;
  }
  return "Change your Notion workspace";
}
