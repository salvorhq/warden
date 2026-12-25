import { DATA_SOURCE, normalizeNotionId, type Ancestor, type NotionKind, type NotionMeta, type Person, type SearchHit } from "./types.js";

/**
 * Notion publishes no response schema for its MCP tools. These parsers read the JSON and the
 * XML-like text that Notion's tools return, and fail closed on any other shape. The first live run
 * can show that a parser needs a change. Fix it here and nowhere else.
 */
export class NotionFormatError extends Error { constructor(m: string) { super(m); this.name = "NotionFormatError"; } }

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max = 2000): string | null => (typeof v === "string" && v.length <= max ? v : null);
/** Unescape the five XML entities, and nothing else. */
const unxml = (v: string) => v.replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? unxml(m[1]!) : null;
};

function isDataSource(value: unknown): boolean {
  return typeof value === "string" && /^(data[-_ ]?source|collection)$/i.test(value);
}

function linkInfo(raw: Obj, id: string, ...types: unknown[]) {
  const sourceId = str(raw.data_source_id, 400);
  const collection = str(raw.url, 400)?.startsWith("collection://");
  return types.some(isDataSource) || collection || (sourceId && normalizeNotionId(sourceId) === id)
    ? { [DATA_SOURCE]: true } : {};
}

function kindOf(value: unknown): NotionKind | null {
  if (typeof value !== "string") return null;
  const v = value.toLowerCase();
  if (v === "page") return "page";
  // A data source is the table inside a database. Warden treats both as one database.
  if (v === "database" || isDataSource(v)) return "database";
  return null;
}

const idOf = (o: Obj): string | null => {
  for (const key of ["id", "page_id", "database_id", "data_source_id", "url"]) {
    const value = str(o[key], 400);
    const id = value ? normalizeNotionId(value) : null;
    if (id) return id;
  }
  return null;
};

/** `<ancestor-path>` lists the parents nearest first. Its presence means the chain is known, even when it is empty. */
function ancestorsFromText(text: string): Ancestor[] | null {
  const block = /<ancestor-path>([\s\S]*?)<\/ancestor-path>|<ancestor-path\s*\/>/.exec(text);
  if (!block) return /<parent-workspace\b/.test(text) ? [] : null;
  const out: Ancestor[] = [];
  for (const m of (block[1] ?? "").matchAll(/<parent-(page|database|data-source)\b[^>]*>/g)) {
    const id = normalizeNotionId(attr(m[0], "url") ?? attr(m[0], "id") ?? "");
    if (!id) throw new NotionFormatError("An ancestor has no ID.");
    out.push({ id, kind: m[1] === "page" ? "page" : "database", title: attr(m[0], "title") ?? "Untitled" });
  }
  return out;
}

function ancestorsFromJson(o: Obj): Ancestor[] | null | undefined {
  if (Array.isArray(o.ancestors)) {
    return o.ancestors.map((a) => {
      const id = isObj(a) ? idOf(a) : null;
      const kind = isObj(a) ? kindOf(a.type) : null;
      if (!id || !kind) throw new NotionFormatError("An ancestor is invalid.");
      return { id, kind, title: str((a as Obj).title, 500) ?? "Untitled" };
    });
  }
  if (isObj(o.parent)) {
    if (o.parent.type === "workspace" || o.parent.workspace === true) return [];
    // One parent without its own parents is not a full chain.
    return null;
  }
  return undefined;
}

/** The text of a fetch result. Notion sends either JSON with a `text` field or the text itself. */
function textOf(raw: Obj): string | null {
  return str(raw.text, 5_000_000) ?? str(raw.content, 5_000_000) ?? str(raw.markdown, 5_000_000);
}

/** One fetched page or database: its meta and its full text. `expected` is the ID that Warden asked for. */
export function parseFetch(raw: Obj, expected: string): { meta: NotionMeta; content: string } {
  const text = textOf(raw);
  if (text === null) throw new NotionFormatError("The fetch result has no text.");
  // Only the part before <content> is Warden's to read. The body is page text that anyone with edit access can write,
  // so a fake <ancestor-path> or <parent-workspace> in it must not count.
  // Without a <content> tag, Warden cannot tell the header from the body, so it reads no chain from the text.
  const header = /<content\b/.test(text) ? text.split(/<content\b/)[0]! : "";
  const top = /<(page|database|data-source)\b[^>]*>/.exec(header);
  const id = idOf(raw) ?? (top ? normalizeNotionId(attr(top[0], "url") ?? attr(top[0], "id") ?? "") : null);
  // Another object than the one asked for would skip its rules. A result without an ID is the one Warden asked for.
  if (id !== null && id !== expected) throw new NotionFormatError("The fetch result is for another object.");
  const metadataType = isObj(raw.metadata) ? raw.metadata.type : undefined;
  const kind = kindOf(metadataType) ?? kindOf(raw.type) ?? kindOf(top?.[1]) ?? null;
  if (!kind) throw new NotionFormatError("The fetch result has no type.");
  const fromJson = ancestorsFromJson(raw);
  // A JSON parent without its chain is final: unknown. Only a missing JSON field lets the header decide.
  const ancestors = fromJson !== undefined ? fromJson : ancestorsFromText(header);
  const title = str(raw.title, 500) ?? (top ? attr(top[0], "title") : null) ?? "Untitled";
  return { meta: { id: expected, kind, title, ancestors, ...linkInfo(raw, expected, metadataType, raw.type, top?.[1]) }, content: text };
}

/** Search results: ID, type, title and date only. Highlights, URLs and results from other apps are dropped. */
export function parseSearch(raw: Obj): SearchHit[] {
  const list = Array.isArray(raw.results) ? raw.results : Array.isArray(raw.pages) ? raw.pages : null;
  if (!list) throw new NotionFormatError("The search result has no list.");
  const out: SearchHit[] = [];
  for (const item of list) {
    if (!isObj(item)) throw new NotionFormatError("A search result is not an object.");
    const kind = kindOf(item.type ?? item.object);
    // Notion AI search can return hits from connected apps (Slack, Google Drive). They are not Notion pages.
    if (!kind) continue;
    const id = idOf(item);
    if (!id) throw new NotionFormatError("A search result has no ID.");
    const edited = str(item.timestamp, 40) ?? str(item.last_edited_time, 40);
    const fromJson = ancestorsFromJson(item);
    out.push({ id, kind, ...linkInfo(item, id, item.type, item.object), title: str(item.title, 500) ?? "Untitled", edited: edited && !Number.isNaN(Date.parse(edited)) ? edited : null, ancestors: fromJson ?? null });
  }
  return out;
}

/** Users or teams: ID, name and, for people, the email address. Avatars are dropped. */
export function parsePeople(raw: Obj, teams: boolean): Person[] {
  const list = [raw.results, raw.users, raw.teams, raw.members].find(Array.isArray) as unknown[] | undefined;
  if (!list) throw new NotionFormatError("The people result has no list.");
  return list.map((item) => {
    if (!isObj(item)) throw new NotionFormatError("A person is not an object.");
    const id = str(item.id, 100);
    if (!id || !/^[A-Za-z0-9-]{1,100}$/.test(id)) throw new NotionFormatError("A person has no ID.");
    const email = isObj(item.person) ? str(item.person.email, 320) : str(item.email, 320);
    const kind = teams ? "team" : item.type === "bot" ? "bot" : "person";
    return { id, name: str(item.name, 300) ?? "Unnamed", email: kind === "person" ? email : null, kind };
  });
}

/** Comments are page content. They leave Warden only under the page's approval. */
export function parseComments(raw: Obj): string {
  const text = textOf(raw);
  if (text !== null) return text;
  const list = [raw.comments, raw.results, raw.discussions].find(Array.isArray);
  if (!list) throw new NotionFormatError("The comments result has no list.");
  return JSON.stringify(list);
}

/** The IDs that a write made or changed. Anything else in the answer stays in Warden. */
export function parseWrite(raw: Obj): string[] {
  const ids = new Set<string>();
  const visit = (o: Obj) => { const id = idOf(o); if (id) ids.add(id); };
  visit(raw);
  for (const key of ["pages", "results", "page_or_database_ids"]) {
    const list = raw[key];
    if (Array.isArray(list)) for (const item of list) if (isObj(item)) visit(item); else if (typeof item === "string") { const id = normalizeNotionId(item); if (id) ids.add(id); }
  }
  const text = textOf(raw);
  if (text) for (const m of text.matchAll(/notion\.so\/[^\s"'<>)]*?([0-9a-f]{32})/g)) ids.add(m[1]!);
  return [...ids].slice(0, 50);
}
