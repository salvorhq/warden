import { canonicalJson } from "../audit.js";
import type { FolderInfo, MeetingMeta } from "./types.js";
import { GranolaFormatError } from "./xml.js";

/** The same text for the same facts, in any order of the list. */
const setKey = (values: readonly unknown[]): string => values.map((v) => canonicalJson(v)).sort().join();

/**
 * One row for each meeting ID. Granola can give a meeting more than once, in one response or on two pages.
 * Copies that agree become the first one. Copies that disagree give `conflict`, because Warden cannot tell which one is right: the flow denies it.
 * When only some copies have confirmed folders, the folders are unknown, and the reported IDs stay in `partialFolders`.
 */
export function mergeDuplicates<T extends MeetingMeta>(rows: readonly T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(row.id, [...(groups.get(row.id) ?? []), row]);
  return [...groups.values()].map((copies): T => {
    const first = copies[0]!;
    if (copies.length === 1) return first;
    const facts = new Set(copies.map(({ folders: _f, partialFolders: _p, attendees, ...rest }) => canonicalJson([rest, setKey(attendees)])));
    const folders = new Set(copies.flatMap((c) => (c.folders ? [setKey(c.folders.map((f) => f.id))] : [])));
    if (facts.size > 1 || folders.size > 1) return { ...first, folders: null, conflict: true };
    const partial = [...new Set(copies.flatMap((c) => [...(c.folders ?? []).map((f) => f.id), ...(c.partialFolders ?? [])]))];
    return copies.every((c) => c.folders) ? first : { ...first, folders: null, ...(partial.length ? { partialFolders: partial } : {}) };
  });
}

/** Each folder once. Copies that disagree are an error. */
export function mergeFolders(folders: readonly FolderInfo[]): FolderInfo[] {
  const byId = new Map<string, FolderInfo>();
  for (const f of folders) {
    const known = byId.get(f.id);
    if (known && (known.name !== f.name || known.count !== f.count)) throw new GranolaFormatError("Granola gave different copies of a folder.");
    byId.set(f.id, known ?? f);
  }
  return [...byId.values()];
}
