import type { FolderInfo, FolderRef, MeetingDetail, Person } from "./types.js";

/**
 * Granola does not publish a response schema. These readers accept JSON (structured or in text)
 * and the XML-like text that its MCP server returns. They live in one file, so a change in the
 * upstream format needs one fix. An unknown shape throws, and the flow reports "not available".
 */
export class GranolaFormatError extends Error { constructor(m = "Granola returned a response that Warden cannot read.") { super(m); this.name = "GranolaFormatError"; } }

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => typeof v === "string" && v.trim() ? v : typeof v === "number" ? String(v) : null;
const first = (o: Obj, keys: string[]): unknown => { for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&" };
const unescapeXml = (s: string) => s.replace(/&(?:lt|gt|quot|apos|amp);/g, (m) => ENTITIES[m]!);

export function isoDate(value: unknown): string | null {
  const text = str(value);
  if (!text) return null;
  const time = /(?:Z|[+-]\d\d:?\d\d|UTC|GMT)$/i.test(text) || /^\d{4}-\d\d-\d\d$/.test(text) ? Date.parse(text) : Date.parse(`${text} UTC`);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function people(value: unknown): Person[] {
  if (typeof value === "string") {
    return value.split(/,(?![^<]*>)/).map((part) => {
      const email = /<([^<>@\s]+@[^<>\s]+)>/.exec(part)?.[1] ?? null;
      const name = part.replace(/<[^>]*>/g, "").replace(/\((?:note creator|creator|you)\)/gi, "").replace(/\s+from\s+.*$/i, "").trim();
      return { name: name || email || "", email };
    }).filter((p) => p.name);
  }
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): Person[] => {
    if (typeof entry === "string") return people(entry);
    if (!isObj(entry)) return [];
    const email = str(first(entry, ["email", "address"]));
    const name = str(first(entry, ["name", "display_name", "full_name"])) ?? email;
    return name ? [{ name, email }] : [];
  });
}

function folderRefs(value: unknown): FolderRef[] | null {
  if (value === undefined || value === null) return null;
  const list = Array.isArray(value) ? value : [value];
  return list.flatMap((entry): FolderRef[] => {
    if (typeof entry === "string") return [{ id: entry, name: entry }];
    if (!isObj(entry)) return [];
    const id = str(first(entry, ["id", "folder_id"]));
    return id ? [{ id, name: str(first(entry, ["name", "title"])) ?? id }] : [];
  });
}

function fromJson(o: Obj): MeetingDetail | null {
  const id = str(first(o, ["id", "meeting_id", "uuid"]));
  if (!id) return null;
  const hasFolders = first(o, ["folders", "folder", "folder_ids", "folder_id"]);
  return {
    id, title: str(first(o, ["title", "name"])) ?? "Untitled meeting",
    at: isoDate(first(o, ["date", "start_time", "started_at", "start", "created_at"])),
    attendees: people(first(o, ["attendees", "participants", "known_participants"])),
    folders: folderRefs(hasFolders),
    notes: str(first(o, ["enhanced_notes", "summary", "ai_notes", "notes", "content"])),
    privateNotes: str(first(o, ["private_notes", "my_notes", "user_notes"])),
  };
}

function jsonRoot(result: Obj): unknown {
  if (typeof result.text === "string" && Object.keys(result).length === 1) {
    try { return JSON.parse(result.text); } catch { return undefined; }
  }
  return result;
}

function listOf(root: unknown, keys: string[]): unknown[] | null {
  if (Array.isArray(root)) return root;
  if (!isObj(root)) return null;
  for (const key of keys) if (Array.isArray(root[key])) return root[key] as unknown[];
  return null;
}

const attrs = (raw: string): Record<string, string> => Object.fromEntries([...raw.matchAll(/([\w:-]+)="([^"]*)"/g)].map((m) => [m[1]!, unescapeXml(m[2]!)]));
const inner = (body: string, tags: string[]): string | null => {
  for (const tag of tags) {
    const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(body);
    if (m) return unescapeXml(m[1]!).trim() || null;
  }
  return null;
};

/** the folders of a meeting as <folder id="..." title="..."/> tags. null when the body has no <folders> element. */
function folderTags(body: string): FolderRef[] | null {
  if (!/<folders\b/i.test(body)) return null;
  const refs: FolderRef[] = [];
  for (const f of body.matchAll(/<folder\b([^>]*?)\/?>/gi)) {
    const a = attrs(f[1]!);
    const id = a.id ?? a.folder_id;
    if (id) refs.push({ id, name: a.title ?? a.name ?? id });
  }
  return refs;
}

function xmlMeetings(text: string): MeetingDetail[] {
  const out: MeetingDetail[] = [];
  // search_meetings names each folder once, above the meetings, and gives each meeting a folder_ids attribute.
  const names = new Map<string, string>(folderTags(text.replace(/<meeting\b[\s\S]*$/i, ""))?.map((f) => [f.id, f.name]) ?? []);
  for (const m of text.matchAll(/<meeting\b([^>]*?)(?:\/>|>([\s\S]*?)<\/meeting>)/gi)) {
    const a = attrs(m[1]!);
    const body = m[2] ?? "";
    const id = a.id ?? a.meeting_id;
    if (!id) continue;
    // search_meetings repeats a meeting in a note about duplicate notes: <meeting id="..." other_ids="..." />. It is not a meeting.
    if (a.other_ids !== undefined && !m[2]) continue;
    const folderBlock = inner(body, ["folders", "folder"]);
    const listed = a.folder_ids ? a.folder_ids.split(",").map((f) => f.trim()).filter(Boolean).map((f) => ({ id: f, name: names.get(f) ?? f })) : null;
    const tagged = folderTags(body);
    out.push({
      id, title: a.title ?? inner(body, ["title"]) ?? "Untitled meeting", at: isoDate(a.date ?? a.meeting_at ?? inner(body, ["date"]) ?? a.created_at),
      attendees: people(inner(body, ["known_participants", "participants", "attendees"])),
      folders: a.folder_id ? [{ id: a.folder_id, name: a.folder ?? a.folder_id }]
        : listed ?? tagged
        ?? (folderBlock ? folderRefs(folderBlock.split(/,\s*/).map((name) => name.trim()).filter(Boolean)) : null),
      notes: inner(body, ["enhanced_notes", "summary", "ai_notes", "notes"]),
      privateNotes: inner(body, ["private_notes", "my_notes"]),
    });
  }
  return out;
}

/** search_meetings (was list_meetings) and get_meetings share one reader. A list has no notes. */
export function parseMeetings(result: Obj): MeetingDetail[] {
  const root = jsonRoot(result);
  const list = listOf(root, ["meetings", "results", "items", "data"]);
  if (list) return list.flatMap((entry) => (isObj(entry) ? [fromJson(entry)] : [])).filter((m): m is MeetingDetail => m !== null);
  if (isObj(root) && (root as Obj).id) { const one = fromJson(root as Obj); if (one) return [one]; }
  if (typeof result.text === "string") {
    const found = xmlMeetings(result.text);
    if (found.length || /<meetings_data\b[^>]*\/?>/i.test(result.text) || /no meetings/i.test(result.text)) return found;
  }
  throw new GranolaFormatError();
}

export function parseFolders(result: Obj): FolderInfo[] {
  const root = jsonRoot(result);
  const list = listOf(root, ["folders", "results", "items", "data"]);
  if (list) {
    return list.flatMap((entry): FolderInfo[] => {
      if (!isObj(entry)) return [];
      const id = str(first(entry, ["id", "folder_id"]));
      if (!id) return [];
      const count = first(entry, ["note_count", "count", "meeting_count"]);
      return [{ id, name: str(first(entry, ["title", "name"])) ?? id, count: typeof count === "number" ? count : null }];
    });
  }
  if (typeof result.text === "string") {
    const out: FolderInfo[] = [];
    for (const m of result.text.matchAll(/<folder\b([^>]*?)(?:\/>|>([\s\S]*?)<\/folder>)/gi)) {
      const a = attrs(m[1]!);
      const id = a.id ?? a.folder_id;
      if (!id) continue;
      const count = Number(a.note_count ?? a.count);
      out.push({ id, name: a.title ?? a.name ?? inner(m[2] ?? "", ["title", "name"]) ?? id, count: Number.isFinite(count) ? count : null });
    }
    if (out.length || /<folders\b/i.test(result.text) || /no folders/i.test(result.text)) return out;
  }
  throw new GranolaFormatError();
}

export function parseTranscript(result: Obj): string {
  const direct = result.transcript;
  if (typeof direct === "string") return direct;
  if (Array.isArray(direct)) {
    return direct.flatMap((line) => {
      if (typeof line === "string") return [line];
      if (!isObj(line)) return [];
      const text = str(first(line, ["text", "content"]));
      const who = str(first(line, ["speaker", "source"]));
      return text ? [who ? `${who}: ${text}` : text] : [];
    }).join("\n");
  }
  if (typeof result.text === "string") return inner(result.text, ["transcript"]) ?? result.text;
  throw new GranolaFormatError();
}

export function parseAnswer(result: Obj): string {
  const direct = str(first(result, ["answer", "response", "text", "result"]));
  if (direct) return direct;
  throw new GranolaFormatError();
}
