import { canonicalJson } from "../audit.js";
import type { FolderInfo, FolderRef, MeetingDetail, ReadFolderRef, ReadMeeting } from "./types.js";
import { GranolaFormatError } from "./xml.js";

/** The same text for the same facts, in any order of the list. */
const setKey = (values: readonly unknown[]): string => values.map((v) => canonicalJson(v)).sort().join();

/**
 * One row for each meeting ID. Granola can give a meeting more than once, in one response or on two pages.
 * Copies that agree become the first one, with each folder name that a copy gives. A null name means that the copy gave no name, and a folder that no copy names gets its name from `names`, or its ID. Copies that disagree give `conflict`, because Warden cannot tell which one is right: the flow denies it.
 * When only some copies have confirmed folders, the folders are unknown, and the reported IDs stay in `partialFolders`.
 * `names`: the folder names of all pages of the operation (`addFolderNames`).
 */
export function mergeDuplicates(rows: readonly ReadMeeting[], names: ReadonlyMap<string, string> = new Map()): MeetingDetail[] {
  const groups = new Map<string, ReadMeeting[]>();
  for (const row of rows) groups.set(row.id, [...(groups.get(row.id) ?? []), row]);
  return [...groups.values()].map((copies): MeetingDetail => {
    const { partialFolders: evidence, ...first } = copies[0]!;
    const facts = new Set(copies.map(({ folders: _f, partialFolders: _p, attendees, ...rest }) => canonicalJson([rest, setKey(attendees)])));
    const folders = new Set(copies.flatMap((c) => (c.folders ? [setKey(c.folders.map((f) => f.id))] : [])));
    const refs = copies.flatMap((c) => [...(c.folders ?? []), ...(c.partialFolders ?? [])]);
    const named = refs.filter((f) => f.name !== null);
    const own = new Map(named.map((f) => [f.id, f.name]));
    if (facts.size > 1 || folders.size > 1 || named.some((f) => own.get(f.id) !== f.name)) return { ...first, folders: null, ...(evidence ? { partialFolders: evidence.map((f) => f.id) } : {}), conflict: true };
    const partial = [...new Set(refs.map((f) => f.id))];
    return copies.every((c) => c.folders) ? { ...first, folders: first.folders!.map((f) => ({ ...f, name: own.get(f.id) ?? names.get(f.id) ?? f.id })) } : { ...first, folders: null, ...(partial.length ? { partialFolders: partial } : {}) };
  });
}

/** Add the folder names of one page to the names of the earlier pages. A name that is not the one of an earlier page is an error. */
export function addFolderNames(names: Map<string, string>, page: readonly ReadFolderRef[]): void {
  const named = page.filter((f): f is FolderRef => f.name !== null);
  if (named.some((f) => (names.get(f.id) ?? f.name) !== f.name)) throw new GranolaFormatError("Granola gave two names for one folder.");
  for (const f of named) if (!names.has(f.id)) names.set(f.id, f.name);
}

/** Each folder once. Copies that disagree are an error. A null name agrees with every name, and it stays null when no copy gives a name. */
export function mergeFolders<T extends Omit<FolderInfo, "name"> & { name: string | null }>(folders: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const f of folders) {
    const known = byId.get(f.id);
    if (known && ((known.name !== null && f.name !== null && known.name !== f.name) || known.count !== f.count)) throw new GranolaFormatError("Granola gave different copies of a folder.");
    byId.set(f.id, known && known.name !== null ? known : f);
  }
  return [...byId.values()];
}
