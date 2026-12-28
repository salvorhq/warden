/**
 * What Warden can show and change of an existing Drive file (version 1). `inspect` reads the raw answers of Google and refuses
 * each file outside the version 1 limits. The same function runs before the approval and again before each try of the write.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson, type AuditArgs } from "../audit.js";
import { normalizeAddress } from "../google/address.js";
import type { ClearRule } from "../pending.js";
import { sharedWithOwner } from "./api.js";
import type { DriveWrite, RawFile, RawItem, RawNode, RawState } from "./edit-api.js";
import { fileUri, FOLDER_MIME, folderUri, SHORTCUT_MIME } from "./uri.js";

export type DriveEditTool = "gdrive_trash_file" | "gdrive_restore_file" | "gdrive_copy_file" | "gdrive_share_file";

const permission = z.strictObject({
  id: z.string(), type: z.enum(["user", "group", "domain", "anyone"]), role: z.enum(["owner", "writer", "commenter", "reader"]),
  /** The address of a person or a group, or the domain. null for "anyone". */
  who: z.string().nullable(), name: z.string().nullable(),
  /** Search engines and search in the organization can find the file. */
  discoverable: z.boolean(), deleted: z.boolean(), pendingOwner: z.boolean(), expires: z.string().nullable(),
});
export type Permission = z.infer<typeof permission>;
const fileView = z.strictObject({
  id: z.string(), name: z.string(), mimeType: z.string(), trashed: z.boolean(),
  owner: z.strictObject({ email: z.string(), name: z.string().nullable(), me: z.boolean() }),
  /** The direct folders. `access` is null when this change does not need it. */
  folders: z.array(z.strictObject({ id: z.string(), name: z.string(), access: z.array(permission).nullable() })),
  access: z.array(permission),
});
export type FileView = z.infer<typeof fileView>;
const view = z.strictObject({ file: fileView, dest: fileView.nullable() });
/** The facts that the approval shows. The write runs only when a fresh read gives exactly the same view. */
export type EditView = z.infer<typeof view>;

const place = z.strictObject({
  id: z.string(), folder: z.boolean(), levels: z.array(z.array(z.string())), unresolved: z.boolean(),
  /** No folder that the owner can see. */
  orphan: z.boolean(),
  /** Another person owns the file or a folder above it. */
  foreign: z.boolean(),
  /** Somebody other than the owner of the account has access to it, or to a folder above it. True when Google does not say. */
  exposed: z.boolean(),
});
/** Where a file is, for the rules. */
export type Place = z.infer<typeof place>;
const places = z.strictObject({ file: place, dest: place.nullable() });
export type Places = z.infer<typeof places>;

const change = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("trash") }), z.strictObject({ kind: z.literal("restore") }),
  z.strictObject({ kind: z.literal("copy"), name: z.string().min(1) }),
  z.strictObject({ kind: z.literal("share"), email: z.string(), role: z.enum(["reader", "commenter", "writer"]), notify: z.boolean() }),
]);
export type DriveChange = z.infer<typeof change>;

/**
 * The items inside a folder that a deny rule covers, at each depth. The approval shows it, and only the owner reads it: no answer
 * and no form in the agent's app says that there is such an item. `trashed`: how many of them are in the trash. `shown` has the
 * first names. `sha256` is over the ID, the name and the trash state of every item.
 */
const folderCheck = z.strictObject({ blocked: z.number().int().min(0), trashed: z.number().int().min(0), shown: z.array(z.strictObject({ name: z.string(), folder: z.boolean() })), sha256: z.string() });
export type FolderCheck = z.infer<typeof folderCheck>;

const operation = z.strictObject({
  version: z.literal(1), source: z.literal("gdrive"), tool: z.enum(["gdrive_trash_file", "gdrive_restore_file", "gdrive_copy_file", "gdrive_share_file"]),
  /** The rule operation. */
  op: z.enum(["copy", "restore", "update", "delete"]),
  /** The approval binds to this account identity. */
  account: z.strictObject({ id: z.string(), address: z.string(), created_at: z.string() }),
  before: view, places, change,
  /** null: not a folder, or a copy. */
  contents: folderCheck.nullable(),
  publicArgs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])), purposeFit: z.number().min(0).max(1).nullable(),
});
/** One stored change. The card of the approval and the request to Google both come from `before` and `change`. */
export type DriveEditOperation = z.infer<typeof operation>;

const KIND = Object.freeze({ gdrive_trash_file: "trash", gdrive_restore_file: "restore", gdrive_copy_file: "copy", gdrive_share_file: "share" });
/** The rule operation of each tool. A copy and a restore have their own, so a rule for the other Drive tools never allows them. */
export const RULE_OP = Object.freeze({ gdrive_trash_file: "delete", gdrive_restore_file: "restore", gdrive_copy_file: "copy", gdrive_share_file: "update" } as const);
/** A stored operation counts only when it is complete and its hash fits its content. */
export function isStoredDriveEdit(value: unknown): value is DriveEditOperation {
  const parsed = operation.safeParse(value);
  if (!parsed.success) return false;
  const op = parsed.data;
  return op.change.kind === KIND[op.tool] && op.op === RULE_OP[op.tool] && (op.before.dest !== null) === (op.change.kind === "copy") && (op.places.dest !== null) === (op.change.kind === "copy") &&
    (op.contents !== null) === (op.places.file.folder && looksInside(op.change)) &&
    canonicalJson(op.publicArgs) === canonicalJson(argsOf(op));
}

/** What stays of a request after it is finished: the tool, the account and the ID of the file. The audit names the same three. */
const finished = z.strictObject({ cleared: z.literal(true), source: z.literal("gdrive"), tool: operation.shape.tool, account: z.string(), file: z.string() });
export type FinishedDriveEdit = z.infer<typeof finished>;
export const isFinished = (value: unknown): value is FinishedDriveEdit => finished.safeParse(value).success;
/** null: a payload that this Warden cannot read. */
export const finishedOf = (stored: unknown): FinishedDriveEdit | null => isFinished(stored) ? stored
  : isStoredDriveEdit(stored) ? { cleared: true, source: "gdrive", tool: stored.tool, account: stored.account.id, file: uriOf(stored.places.file) } : null;
/**
 * The rule of gdrive_edit: each of its requests is a write. The stored question is the first line of the card, which has no name, so
 * it stays. The purpose and the task ID stay too, as for Calendar. Nothing stays of a payload that this Warden cannot read.
 */
export const clearDriveEdit: ClearRule = { clear: (payload) => finishedOf(payload) ?? { cleared: true }, agentText: "keep" };

export const uriOf = (f: { id: string; folder: boolean }): string => f.folder ? folderUri(f.id) : fileUri(f.id);
/** The audit holds IDs, the role and a hash. It never holds a name or an address. */
export function argsOf(op: Pick<DriveEditOperation, "account" | "before" | "places" | "change" | "contents">): AuditArgs {
  const { change: c, before } = op;
  return { account: op.account.id, file: uriOf(op.places.file), ...(before.dest ? { folder: folderUri(before.dest.id) } : {}),
    ...(c.kind === "share" ? { role: c.role, notify: c.notify } : {}),
    content_sha256: createHash("sha256").update(canonicalJson({ before, change: c, ...(op.contents ? { contents: op.contents } : {}) })).digest("hex") };
}
export const sameView = (a: EditView, b: EditView): boolean => canonicalJson(a) === canonicalJson(b);
/** The request of the approved change. */
export function writeOf(v: EditView, c: DriveChange): DriveWrite {
  if (c.kind === "copy") return { kind: "copy", file: v.file.id, name: c.name, dest: v.dest!.id };
  if (c.kind === "share") return { kind: "share", file: v.file.id, email: c.email, role: c.role, notify: c.notify };
  return { kind: c.kind, file: v.file.id };
}

/* ---------- The file now ---------- */

const ACCESS_ENTRY = z.looseObject({
  id: z.string().min(1), type: z.enum(["user", "group", "domain", "anyone"]), role: z.enum(["owner", "writer", "commenter", "reader"]), emailAddress: z.string().optional(), domain: z.string().optional(),
  displayName: z.string().optional(), allowFileDiscovery: z.boolean().optional(), deleted: z.boolean().optional(), pendingOwner: z.boolean().optional(), expirationTime: z.string().optional(), view: z.string().optional(),
});
/** The access list, in a fixed order. null: an entry has no type, role or identity that Warden can show, or the list does not have exactly one owner. */
export function accessOf(raw: unknown[] | null | undefined): Permission[] | null {
  if (!raw) return null;
  const list: Permission[] = [];
  for (const entry of raw) {
    const parsed = ACCESS_ENTRY.safeParse(entry);
    if (!parsed.success) return null;
    const p = parsed.data;
    if (p.view !== undefined) return null;
    const who = p.type === "anyone" ? null : (p.type === "domain" ? p.domain : p.emailAddress)?.trim().toLowerCase();
    if (who === undefined || who === "") return null;
    list.push({ id: p.id, type: p.type, role: p.role, who, name: p.displayName || null, discoverable: p.allowFileDiscovery === true, deleted: p.deleted === true, pendingOwner: p.pendingOwner === true, expires: p.expirationTime ?? null });
  }
  const owners = list.filter((p) => p.role === "owner");
  if (owners.length !== 1 || owners[0]!.type !== "user") return null;
  return list.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
/** The addresses of the owners that Google shows. */
export const ownersOf = (files: RawFile[]): string[] =>
  [...new Set(files.flatMap((f) => f.owners ?? []).map((o) => o.emailAddress === undefined ? null : normalizeAddress(o.emailAddress)).filter((o) => o !== null))];
/** True when somebody other than this account has access. */
export const isShared = (access: Permission[], account: string): boolean =>
  access.some((p) => !(p.type === "user" && p.role === "owner" && p.who === account.trim().toLowerCase()));

const ownerOf = (file: RawFile): FileView["owner"] | null => {
  const owner = file.owners?.length === 1 ? file.owners[0]! : undefined;
  const email = owner?.emailAddress === undefined ? null : normalizeAddress(owner.emailAddress);
  return owner && email ? { email, name: owner.displayName || null, me: owner.me === true } : null;
};
/**
 * Why Warden cannot show who has access. null: it can. An entry with a view gives access to a part only: "published" to the
 * published version, "metadata" to the details of a folder without its contents. Warden refuses each view, so no approval can
 * show such access as usual access.
 */
function accessProblem(file: RawFile | undefined, raw: unknown[] | null | undefined): string | null {
  const views = (raw ?? []).map((entry) => (entry as { view?: unknown } | null)?.view).filter((v) => v !== undefined);
  if (views.includes("published")) return "it has published access, and Warden cannot show who can open the published version";
  if (views.includes("metadata")) return "it has limited access: some people can see its details, but Warden cannot tell who can open its contents";
  if (views.length) return "it has a kind of access that Warden does not know";
  const access = accessOf(raw);
  if (!access) return "Warden cannot read the whole list of people with access to it";
  const owner = file && ownerOf(file);
  if (!owner) return "Warden cannot read its owner";
  return normalizeAddress(access.find((p) => p.role === "owner")!.who!) === owner.email ? null : "Google gives two different owners for it";
}
/** Google says "shared" for each file outside a shared drive. Without that word, Warden takes the file as shared. */
const openToOthers = (file: RawFile): boolean => file.shared !== false || sharedWithOwner(file);
function placeOf(node: RawNode, account: string): Place {
  const { file, levels, above } = node;
  const chain = levels.flat().map((id) => above.get(id));
  const lists = [node.access, ...node.folderAccess.values()].map(accessOf);
  return { id: file.id, folder: file.mimeType === FOLDER_MIME, levels, unresolved: node.unresolved, orphan: !file.parents?.length,
    foreign: chain.some((f) => !f || sharedWithOwner(f)),
    exposed: openToOthers(file) || chain.some((f) => !f || openToOthers(f)) || lists.some((list) => !list || isShared(list, account)) };
}
/** My Drive has no folder above it. The name of My Drive depends on the language, so it does not count. */
const isTop = (file: RawFile): boolean => file.mimeType === FOLDER_MIME && !file.parents?.length && !sharedWithOwner(file);

/** The limits that are the same for the file and for the destination folder. The reason in words. */
function limitOf(node: RawNode): string | null {
  const { file, above } = node;
  if (file.driveId !== undefined || [...above.values()].some((f) => f.driveId !== undefined)) return "it is in a shared drive";
  if (file.mimeType === SHORTCUT_MIME) return "it is a shortcut";
  if (file.name === undefined || !file.mimeType || file.trashed === undefined) return "Warden cannot read all of its details";
  if (!ownerOf(file)) return "Warden cannot read its owner";
  return accessProblem(file, node.access);
}
function viewOf(node: RawNode, folderAccess: boolean): FileView {
  const { file, above } = node;
  return { id: file.id, name: file.name!, mimeType: file.mimeType!, trashed: file.trashed!, owner: ownerOf(file)!, access: accessOf(node.access)!,
    folders: [...new Set(file.parents ?? [])].sort().map((id) => ({ id, name: above.get(id)?.name ?? "", access: folderAccess ? accessOf(node.folderAccess.get(id)) ?? [] : null })) };
}

export interface Inspection {
  places: Places;
  /** The owner of the file and of the destination folder, for the deny rules. Also when Warden refuses the file for another reason. */
  owners: string[];
  /** Why Warden cannot make this change. null: it can. */
  problem: string | null;
  view: EditView | null;
}

/** The reason in words, after "Warden cannot make this change: ". */
function problemOf(node: RawNode, dest: RawNode | null, c: DriveChange): string | null {
  const { file } = node;
  const can = file.capabilities ?? {};
  const folder = file.mimeType === FOLDER_MIME;
  const limit = limitOf(node);
  if (limit) return limit;
  if (isTop(file)) return "it is My Drive itself, or a folder that is in no folder";
  if (node.file.parents?.some((id) => node.above.get(id)?.name === undefined)) return "Warden cannot read the name of its folder";
  const inTrash = "it is in the trash";
  switch (c.kind) {
    case "trash":
      if (file.trashed) return "it is in the trash already";
      return can.canTrash === true ? null : "the owner's Google account cannot move it to the trash";
    case "restore":
      if (!file.trashed) return "it is not in the trash";
      // Google then puts the file in another place, and the approval could not show that place.
      if (file.explicitlyTrashed !== true || node.levels.flat().some((id) => id !== file.id && node.above.get(id)?.trashed !== false)) return "a folder above it is in the trash. Restore that folder first";
      for (const [id, list] of node.folderAccess) {
        const problem = accessProblem(node.above.get(id), list);
        if (problem) return `${problem} (the folder that holds it)`;
      }
      return can.canUntrash === true ? null : "the owner's Google account cannot restore it";
    case "copy": {
      if (folder) return "Google Drive cannot copy a folder";
      if (file.trashed) return inTrash;
      if (can.canCopy !== true) return "the owner's Google account cannot copy it";
      if (dest!.file.mimeType !== FOLDER_MIME && dest!.file.mimeType !== SHORTCUT_MIME) return "the destination is not a folder";
      const other = limitOf(dest!);
      if (other) return `${other} (the destination folder)`;
      if (dest!.file.trashed) return `${inTrash} (the destination folder)`;
      if (dest!.file.parents?.some((id) => dest!.above.get(id)?.name === undefined)) return "Warden cannot read the name of a folder above the destination folder";
      return dest!.file.capabilities?.canAddChildren === true ? null : "the owner's Google account cannot add files to the destination folder";
    }
    case "share":
      if (file.trashed) return inTrash;
      if (can.canShare !== true) return "the owner's Google account cannot share it";
      // What Google does with a second entry for the same person depends on the two roles.
      if (accessOf(node.access)!.some((p) => p.type !== "domain" && p.who === c.email)) return "this person has access already. The owner can change the role in Google Drive";
      return null;
  }
}

/** `state` has a file, and a destination folder for a copy. */
export function inspect(state: { file: RawNode; dest: RawNode | null }, c: DriveChange, account: string): Inspection {
  const { file, dest } = state;
  const found = { places: { file: placeOf(file, account), dest: dest ? placeOf(dest, account) : null }, owners: ownersOf([file.file, ...(dest ? [dest.file] : [])]) };
  const problem = problemOf(file, dest, c);
  return problem ? { ...found, problem, view: null } : { ...found, problem: null, view: { file: viewOf(file, c.kind === "restore"), dest: dest ? viewOf(dest, false) : null } };
}
/** A copy needs both. */
export const isWhole = (state: RawState, c: DriveChange): state is RawState & { file: RawNode } => state.file !== null && (c.kind !== "copy" || state.dest !== null);
/** The rules cannot know who has access to the files inside a folder, so a restore of a folder counts as exposed. */
export const isExposed = (p: Places, c: DriveChange): boolean => c.kind === "copy" ? p.dest!.exposed : c.kind === "restore" ? p.file.exposed || p.file.folder || p.file.orphan : true;

/* ---------- The items inside a folder ---------- */

/** A trash, a restore and a share of a folder touch every item inside it, also the ones in the trash. Google Drive cannot copy a folder. */
export const looksInside = (c: DriveChange): boolean => c.kind !== "copy";
/** The items inside the folder. null: Warden did not read all of them, or not all the facts that a deny rule can name. */
export const itemsOf = (node: RawNode): RawItem[] | null =>
  node.items?.every(({ file }) => file.name !== undefined && file.mimeType && file.trashed !== undefined && ownerOf(file)) ? node.items : null;
const SHOWN = 10;
/** The order does not depend on the order of Google's answer. The folders come first. */
export function checkOf(blocked: RawItem[]): FolderCheck {
  const list = [...new Map(blocked.map(({ file }) => [file.id, { id: file.id, name: file.name!, folder: file.mimeType === FOLDER_MIME, trashed: file.trashed! }])).values()]
    .sort((a, b) => Number(b.folder) - Number(a.folder) || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  return { blocked: list.length, trashed: list.filter((i) => i.trashed).length, shown: list.slice(0, SHOWN).map(({ name, folder }) => ({ name, folder })), sha256: createHash("sha256").update(canonicalJson(list)).digest("hex") };
}
export const sameCheck = (a: FolderCheck | null, b: FolderCheck | null): boolean => canonicalJson(a) === canonicalJson(b);
