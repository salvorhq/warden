import { mergeFolders } from "./duplicates.js";
import { isGranolaId, type FolderInfo, type MeetingDetail, type Person, type ReadFolderRef, type ReadMeeting } from "./types.js";
import { GranolaFormatError, GranolaPageError, hasStructure, readXml, unescapeXml, type XmlNode } from "./xml.js";

export { GranolaFormatError, GranolaPageError };

/**
 * Granola does not publish a response schema. These readers accept only the shapes that Granola is known to send: JSON (structured or in text)
 * and the XML-like text of its MCP server. Every list of fields here is an allowlist. An unknown field, a malformed row or an unclear page throws,
 * nothing of the response is used, and the flow reports "not available". An XML element first becomes the JSON object that says the same, so
 * both formats pass the same checks.
 */
const FLAGS = ["has_more", "truncated", "complete", "folders_complete"] as const;
const COUNTS = ["count", "total_count", "next_offset", "total_chars"] as const;
const DATES = ["date", "meeting_at", "start_time", "started_at", "start", "created_at"];
const PEOPLE = ["known_participants", "participants", "attendees"];
const NOTES = ["enhanced_notes", "summary", "ai_notes", "notes"];
const PRIVATE_NOTES = ["private_notes", "my_notes", "user_notes"];
const MEETING_FIELDS = ["id", "title", ...DATES, ...PEOPLE, ...NOTES, ...PRIVATE_NOTES, "folders", "folder_ids", "folders_complete", "folder_count"];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isSet = (v: unknown): boolean => v !== undefined && v !== null;
const fail = (): never => { throw new GranolaFormatError(); };

/** The value as an object with no field outside `allowed`. */
function objectOf(value: unknown, allowed: readonly string[]): Obj {
  return isObj(value) && Object.keys(value).every((key) => allowed.includes(key)) ? value : fail();
}
/** The first of these fields that says something. Each one that is there must be text. */
function textOf(o: Obj, keys: readonly string[]): string | null {
  const texts = keys.map((key) => o[key]).filter(isSet);
  if (!texts.every((t): t is string => typeof t === "string")) return fail();
  return texts.find((t) => t.trim()) ?? null;
}

export function isoDate(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const time = /(?:Z|[+-]\d\d:?\d\d|UTC|GMT)$/i.test(value) || /^\d{4}-\d\d-\d\d$/.test(value) ? Date.parse(value) : Date.parse(`${value} UTC`);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function people(value: unknown): Person[] {
  if (!isSet(value)) return [];
  if (typeof value === "string") {
    return value.split(/,(?![^<]*>)/).map((part) => {
      const email = /<([^<>@\s]+@[^<>\s]+)>/.exec(part)?.[1] ?? null;
      const name = part.replace(/<[^>]*>/g, "").replace(/\((?:note creator|creator|you)\)/gi, "").replace(/\s+from\s+.*$/i, "").trim();
      return { name: name || email || "", email };
    }).filter((p) => p.name);
  }
  if (!Array.isArray(value)) return fail();
  return value.flatMap((entry): Person[] => {
    if (typeof entry === "string") return people(entry);
    const person = objectOf(entry, ["name", "display_name", "full_name", "email", "address"]);
    const email = textOf(person, ["email", "address"]);
    const name = textOf(person, ["name", "display_name", "full_name"]) ?? email;
    return name ? [{ name, email }] : fail();
  });
}

// ---- pages ------------------------------------------------------------------------------------------

type Page = { [K in typeof FLAGS[number]]?: boolean } & { [K in typeof COUNTS[number]]?: number } & { next_cursor?: string };

/** What a response says about its pages, in the object itself and in its pagination objects. All places must agree. */
function pageOf(places: readonly unknown[]): Page {
  const page: Obj = {};
  for (const place of places) {
    if (!isObj(place)) throw new GranolaPageError();
    for (const [name, value] of Object.entries(place)) {
      const key = name === "nextCursor" ? "next_cursor" : name;
      const isFlag = (FLAGS as readonly string[]).includes(key), isNumber = (COUNTS as readonly string[]).includes(key);
      // The name counts also when the field has no value: Warden does not know what an unknown field says about the page.
      if (!isFlag && !isNumber && key !== "next_cursor") throw new GranolaPageError();
      if (!isSet(value) || (key === "next_cursor" && value === "")) continue;
      const isValid = isFlag ? typeof value === "boolean" : isNumber ? isCount(value) : typeof value === "string";
      if (!isValid || (Object.hasOwn(page, key) && page[key] !== value)) throw new GranolaPageError();
      page[key] = value;
    }
  }
  return page as Page;
}
/** The object without its pagination objects, and those. */
const placesOf = ({ pagination, meta, ...own }: Obj): unknown[] => [own, pagination, meta].filter(isSet);

/** The next page by this field, or null on the last page. Every flag must say the same. A list that is cut short is always an error. */
function nextOf<K extends "next_cursor" | "next_offset">(page: Page, by: K, isList = true): Page[K] | null {
  const next = page[by] ?? null, more = next !== null;
  if (page[by === "next_cursor" ? "next_offset" : "next_cursor"] !== undefined || (isList && page.truncated)) throw new GranolaPageError();
  if ((page.has_more ?? more) !== more || (page.complete ?? !more) !== !more || (!isList && (page.truncated ?? more) !== more)) throw new GranolaPageError();
  return next;
}
function checkCount(page: Page, rows: number): void {
  if ((page.count ?? rows) !== rows || (page.total_count ?? rows) < rows || page.total_chars !== undefined) throw new GranolaPageError();
}

// ---- XML as JSON ------------------------------------------------------------------------------------

const typed = (key: string, value: string): unknown =>
  (FLAGS as readonly string[]).includes(key) && /^(?:true|false)$/.test(value) ? value === "true"
    : [...COUNTS, "note_count", "folder_count"].includes(key) && /^\d+$/.test(value) ? Number(value) : value;

/** The attributes of an element and these child elements as one object. A field that is there two times is an error. */
function fieldsOf(node: XmlNode, children: XmlNode[] = node.children): Obj {
  const fields = [...Object.entries(node.attributes).map(([key, value]): [string, unknown] => [key, typed(key, value)]),
    ...children.map((c): [string, unknown] => (c.children.length || Object.keys(c.attributes).length ? fail() : [c.name, typed(c.name, unescapeXml(c.text).trim())]))];
  return new Set(fields.map(([key]) => key)).size === fields.length ? Object.fromEntries(fields) : fail();
}
const named = (nodes: XmlNode[], ...names: string[]): XmlNode[] => nodes.filter((n) => names.includes(n.name));
/** The one element with this name, or undefined. */
function one(nodes: XmlNode[], name: string): XmlNode | undefined {
  const found = named(nodes, name);
  return found.length > 1 ? fail() : found[0];
}

/** A `<folders>` element: its entries, and what it says about its pages. */
function folderBlock(node: XmlNode): { items: Obj[]; page: Page } {
  const items = named(node.children, "folder");
  return { items: items.map((f) => fieldsOf(f)), page: pageOf([fieldsOf(node, node.children.filter((c) => !items.includes(c)))]) };
}
/** True when a `<folders>` element does not say that some of its folders are missing. */
function isWhole({ items, page }: { items: Obj[]; page: Page }): boolean {
  if (page.truncated) throw new GranolaPageError();
  return page.complete !== false && page.folders_complete !== false && !page.has_more && page.next_cursor === undefined && page.next_offset === undefined
    && (page.count ?? items.length) === items.length && (page.total_count ?? items.length) === items.length;
}

// ---- folders and meetings ---------------------------------------------------------------------------

/** A folder as one entry gives it. The name is null when the entry gives none: a name that is the same as the ID is still a name. */
type ReadFolder = Omit<FolderInfo, "name"> & { name: string | null };
/** The ID in place of a missing name. Use it only after all copies and pages are joined. */
export const withName = <T extends { id: string; name: string | null }>(f: T): T & { name: string } => ({ ...f, name: f.name ?? f.id });

function folder(entry: unknown): ReadFolder {
  const o = objectOf(entry, ["id", "title", "name", "note_count"]);
  if (typeof o.id !== "string" || !isGranolaId(o.id) || (isSet(o.note_count) && !isCount(o.note_count))) return fail();
  return { id: o.id, name: textOf(o, ["title", "name"]), count: (o.note_count as number | null | undefined) ?? null };
}

/** `folder_ids`: a list, or text with commas. Text without an ID says nothing. */
function idList(value: unknown): unknown[] | null {
  if (!isSet(value) || value === "") return null;
  return Array.isArray(value) ? value : typeof value === "string" ? value.split(",").map((id) => id.trim()) : fail();
}

/** Folders that are only evidence. They keep their names until all copies are compared. */
const unconfirmed = (refs: ReadFolderRef[]): Pick<ReadMeeting, "folders" | "partialFolders"> => ({ folders: null, ...(refs.length ? { partialFolders: refs } : {}) });

/** The folders of a meeting. They are null when the response does not name them, or says that some are missing. Then the named ones are only evidence. */
function foldersOf(o: Obj, names: ReadonlyMap<string, string | null>): Pick<ReadMeeting, "folders" | "partialFolders"> {
  if (isSet(o.folders) && !Array.isArray(o.folders)) return fail();
  if ((isSet(o.folders_complete) && typeof o.folders_complete !== "boolean") || (isSet(o.folder_count) && !isCount(o.folder_count))) return fail();
  const lists = [o.folders as unknown[] | null | undefined, idList(o.folder_ids)?.map((id) => ({ id }))].filter((l) => Array.isArray(l)).map((list) => mergeFolders(list.map(folder)));
  const [list, other] = lists;
  if (!list) return { folders: null };
  if (other && (other.length !== list.length || !other.every((f) => list.some((g) => g.id === f.id)))) return fail();
  // The names are compared first: a list that is not complete can still name a folder in another way than the page.
  const refs = list.map(({ id, name }): ReadFolderRef => {
    const other = names.get(id) ?? null;
    return name !== null && other !== null && name !== other ? fail() : { id, name: name ?? other };
  });
  if (o.folders_complete === false || (o.folder_count ?? list.length) !== list.length) return unconfirmed(refs);
  return { folders: refs };
}

function meeting(entry: unknown, names: ReadonlyMap<string, string | null> = new Map()): ReadMeeting {
  const o = objectOf(entry, MEETING_FIELDS);
  if (typeof o.id !== "string" || !isGranolaId(o.id)) return fail();
  const attendees = PEOPLE.map((key) => people(o[key]));
  return {
    id: o.id, title: textOf(o, ["title"]) ?? "Untitled meeting", at: isoDate(textOf(o, DATES)), attendees: attendees.find((list) => list.length) ?? [],
    ...foldersOf(o, names), notes: textOf(o, NOTES), privateNotes: textOf(o, PRIVATE_NOTES),
  };
}

function xmlMeeting(node: XmlNode): Obj {
  const block = one(node.children, "folders");
  const fields = fieldsOf(node, node.children.filter((c) => c !== block));
  if (!block) return fields;
  if (Object.hasOwn(fields, "folders")) return fail();
  const list = folderBlock(block);
  return { ...fields, folders: list.items, ...(isWhole(list) ? {} : { folders_complete: false }) };
}

export interface MeetingPage {
  meetings: ReadMeeting[];
  /** The folders that an XML page names, above its meetings or in them. Another page can give only their IDs. Empty for JSON. */
  folderNames: ReadFolderRef[];
  /** The next page, or null on the last page. */
  cursor: string | null;
  /** The number of meetings on all pages, when the page says it. */
  total: number | null;
}

function meetingPage(rows: ReadMeeting[], places: unknown[], namesWhole = true): MeetingPage {
  const page = pageOf(places);
  checkCount(page, rows.length);
  // The folders of no meeting are confirmed when the page says that its folders are not complete.
  const known = namesWhole && page.folders_complete !== false;
  const meetings = known ? rows : rows.map((m) => (m.folders ? { ...m, ...unconfirmed(m.folders) } : m));
  return { meetings, folderNames: [], cursor: nextOf(page, "next_cursor") ?? null, total: page.total_count ?? null };
}

function xmlMeetings(text: string): MeetingPage {
  const nodes = readXml(text);
  const data = one(nodes, "meetings_data");
  const pages = named(nodes, "pagination", "meta");
  // Upcoming meetings have no notes, and a note names duplicates of listed meetings. readXml() refuses both when they hold a meeting.
  if (!data || nodes.length !== 1 + pages.length + named(nodes, "upcoming_meetings", "note").length) return fail();
  const rows = named(data.children, "meeting"), inner = named(data.children, "pagination", "meta");
  // search_meetings names each folder once, above the meetings, and gives each meeting a folder_ids attribute.
  const block = one(data.children, "folders"), list = block && folderBlock(block);
  const names = new Map(mergeFolders((list?.items ?? []).map(folder)).map((f) => [f.id, f.name]));
  const { from: _from, to: _to, ...own } = fieldsOf(data, data.children.filter((c) => c !== block && !rows.includes(c) && !inner.includes(c)));
  const page = meetingPage(rows.map((row) => meeting(xmlMeeting(row), names)), [own, ...[...pages, ...inner].map((p) => fieldsOf(p))], !list || isWhole(list));
  const refs = [...[...names].map(([id, name]) => ({ id, name })), ...page.meetings.flatMap((m) => [...(m.folders ?? []), ...(m.partialFolders ?? [])])];
  return { ...page, folderNames: refs.filter((f) => f.name !== null) };
}

/** The JSON of a result, also when it arrives as text. Undefined when the only text is not a JSON object. */
function jsonRoot(result: Obj): Obj | undefined {
  if (typeof result.text !== "string" || Object.keys(result).length !== 1) return result;
  try { const root: unknown = JSON.parse(result.text); return isObj(root) ? root : undefined; } catch { return undefined; }
}

/** One page of search_meetings (was list_meetings) or get_meetings. A list has no notes. The copies of a meeting are not joined yet. */
export function parseMeetingPage(result: Obj): MeetingPage {
  const root = jsonRoot(result);
  if (!root) {
    const text = (result.text as string).trim();
    return /^no meetings(?: found)?\.?$/i.test(text) ? { meetings: [], folderNames: [], cursor: null, total: null } : xmlMeetings(text);
  }
  const { meetings, ...fields } = root;
  return Array.isArray(meetings) ? meetingPage(meetings.map((m) => meeting(m)), placesOf(fields)) : fail();
}
export const parseMeetings = (result: Obj): MeetingDetail[] => parseMeetingPage(result).meetings.map(({ partialFolders, ...m }) => (
  { ...m, folders: m.folders?.map(withName) ?? null, ...(partialFolders ? { partialFolders: partialFolders.map((f) => f.id) } : {}) }));

/** One page of list_meeting_folders. `rows`: the entries of the page, with the copies. `offset`: the next page, or null on the last page. A name can be null, because another page can give it. */
export function parseFolderPage(result: Obj): { folders: ReadFolder[]; rows: number; offset: number | null; total: number | null } {
  const root = jsonRoot(result);
  let items: unknown, page: Page;
  if (root) { const { folders, ...fields } = root; items = folders; page = pageOf(placesOf(fields)); }
  else {
    const text = (result.text as string).trim();
    if (/^no folders(?: found)?\.?$/i.test(text)) return { folders: [], rows: 0, offset: null, total: null };
    const nodes = readXml(text), block = one(nodes, "folders");
    if (!block || nodes.length !== 1) return fail();
    ({ items, page } = folderBlock(block));
  }
  if (!Array.isArray(items)) return fail();
  checkCount(page, items.length);
  if (page.folders_complete === false) throw new GranolaPageError();
  return { folders: mergeFolders(items.map(folder)), rows: items.length, offset: nextOf(page, "next_offset") ?? null, total: page.total_count ?? null };
}
export const parseFolders = (result: Obj): FolderInfo[] => parseFolderPage(result).folders.map(withName);

// ---- transcripts and answers ------------------------------------------------------------------------

export interface TranscriptPage {
  text: string;
  /** True when the page is a list of lines. Then a line break goes between two pages. */
  lines: boolean;
  /** The next page, or null on the last page. */
  offset: number | null;
  /** The number of characters of the whole transcript, when the page says it. */
  total: number | null;
}

function transcriptLine(line: unknown): string[] {
  if (typeof line === "string") return [line];
  const o = objectOf(line, ["speaker", "source", "text", "content"]);
  const who = textOf(o, ["speaker", "source"]), text = textOf(o, ["text", "content"]);
  if (text === null) return isSet(o.text) || isSet(o.content) ? [] : fail();
  return [who ? `${who}: ${text}` : text];
}

/**
 * Two forms that people say and that are no tag or JSON field: `the label "my_notes": use blue` (a word before the name, and a word with no
 * quotes after it on the same line) and `count<my_notes && active` (no `>` closes it). Everything that is less clear is private notes.
 */
const ORDINARY_TEXT = String.raw`(?<=\p{L} )"(?:${PRIVATE_NOTES.join("|")})": \p{L}|(?<=\w)<(?:${PRIVATE_NOTES.join("|")}) (?:&&|\|\|) (?![^<]*>)`;
/** A private notes tag or JSON field in the text of a transcript, also when its `<` or its quote is escaped one or more times. */
const PRIVATE_NOTES_IN_TEXT = new RegExp(
  String.raw`(?!${ORDINARY_TEXT})(?:(?:<|&(?:amp;)*(?:lt|#0*60|#x0*3c);|\\u003c)\/?(?:${PRIVATE_NOTES.join("|")})(?=[\s/>&\\])`
  + String.raw`|(?:"|&(?:amp;)*(?:quot|#0*34|#x0*22);|\\u0022)(?:${PRIVATE_NOTES.join("|")})(?:\\*"|&(?:amp;)*(?:quot|#0*34|#x0*22);|\\+u0022)\s*:)`, "iu");
/** A transcript rule does not cover private notes, so a transcript that holds them is an error. The words alone are ordinary text. */
export function refusePrivateNotes(transcript: string): void {
  if (PRIVATE_NOTES_IN_TEXT.test(transcript)) fail();
}

/** The IDs in the JSON that a text starts with, also when that JSON is cut short. It does not look inside a JSON string: those are words. */
function idsInJson(text: string): string[] {
  if (!/^\s*[{[]/.test(text)) return [];
  const jsonToken = /\s*("[^"\\]*(?:\\[\s\S][^"\\]*)*"|[{}[\]:,]|(?:true|false|null|-?\d[\d.eE+-]*)(?!\w))/gy;
  const tokens = Array.from(text.matchAll(jsonToken), (m) => m[1]!);
  // A value that is not text, or that is cut short, is an empty ID here. It never equals the requested ID.
  return tokens.flatMap((token, n) => (/^"(?:meeting_)?id"$/i.test(token) && tokens[n + 1] === ":" && tokens[n + 2] !== "null" ? [/^"(.*)"$/s.exec(tokens[n + 2] ?? "")?.[1] ?? ""] : []));
}

/**
 * The IDs in the page data that raw text starts with: its leading elements, and the JSON in or after them.
 * The search ends at the first words. So JSON or XML that a person quotes is not page data. An `id` attribute counts only on a meeting or a transcript.
 */
function idsAtStart(text: string): string[] {
  const ids: string[] = [];
  const pattern = /\s*<([/?!]?)([\w:-]*)((?:"[^"]*"|'[^']*'|[^<>"'])*)>/y;
  let at = 0;
  for (let tag = pattern.exec(text); tag; pattern.lastIndex = at, tag = pattern.exec(text)) {
    const [, mark, name, attributes] = tag as unknown as [string, string, string, string];
    at = pattern.lastIndex;
    if (mark) continue;
    for (const [, key, value] of attributes.matchAll(/\s(meeting_id|id)\s*=\s*("[^"]*"|'[^']*'|[^\s"']+)/gi)) {
      if (key!.toLowerCase() === "meeting_id" || /meeting|transcript/i.test(name)) ids.push(value!.replace(/^(["'])(.*)\1$/s, "$2"));
    }
    const end = text.indexOf("<", at), value = text.slice(at, end < 0 ? undefined : end);
    if (/^(?:meeting_)?id$/i.test(name)) ids.push(value.trim());
    // An element that holds only text is one step. Page data can follow it.
    if (end >= 0 && text.startsWith(`</${name}>`, end)) { ids.push(...idsInJson(value)); at = end; }
  }
  return [...ids, ...idsInJson(text.slice(at))];
}

/** Refuses IDs that name another meeting. The error does not name that meeting. */
function checkIds(ids: unknown[], meetingId: string): void {
  if (ids.filter(isSet).some((id) => id !== meetingId)) throw new GranolaFormatError("Granola gave a transcript page of another meeting.");
}

/** One page of get_meeting_transcript. A page that names a meeting other than `meetingId` is an error. A page does not have to name its meeting. */
export function parseTranscriptPage(result: Obj, meetingId: string): TranscriptPage {
  const { transcript, text, id, meeting_id, title: _title, ...fields } = jsonRoot(result) ?? result;
  checkIds([id, meeting_id], meetingId);
  // `transcript` holds only words. `text` can hold a page in a format of its own.
  if (typeof text === "string") checkIds(idsAtStart(text), meetingId);
  const places = placesOf(fields);
  let words: string, lines = false;
  if (typeof transcript === "string" && !isSet(text)) words = transcript;
  else if (Array.isArray(transcript) && !isSet(text)) { words = transcript.flatMap(transcriptLine).join("\n"); lines = true; }
  else if (typeof text !== "string" || isSet(transcript)) return fail();
  else if (!hasStructure(text)) words = text;
  else {
    const nodes = readXml(text), body = one(nodes, "transcript"), pages = named(nodes, "pagination", "meta");
    if (!body || nodes.length !== 1 + pages.length) return fail();
    words = unescapeXml(body.text);
    const { id: bodyId, meeting_id: bodyMeetingId, ...own } = fieldsOf(body, []);
    checkIds([bodyId, bodyMeetingId], meetingId);
    places.push(own, ...pages.map((p) => fieldsOf(p)));
  }
  refusePrivateNotes(words);
  const page = pageOf(places);
  if (page.count !== undefined || page.total_count !== undefined || page.folders_complete !== undefined) throw new GranolaPageError();
  return { text: words, lines, offset: nextOf(page, "next_offset", false) ?? null, total: page.total_chars ?? null };
}
export const parseTranscript = (result: Obj, meetingId: string): string => parseTranscriptPage(result, meetingId).text;

export function parseAnswer(result: Obj): string {
  return textOf(objectOf(result, ["answer", "response", "text", "result"]), ["answer", "response", "text", "result"]) ?? fail();
}
