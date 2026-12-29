/**
 * The approval text of a trash, a restore, a copy and a share. The web app, the CLI and the MCP form all show the same rows.
 * A change of a folder has no MCP form, because its text can hold the warning about blocked items.
 * A text that Warden writes (the new name, the address) shows exactly, with codes for the signs that have no clear form.
 * A name that is in Google Drive already is there to recognize the file, so its special spaces are usual spaces here, and a
 * quotation mark in it is '. The check before the write compares the name as Google gives it, not this text.
 */
import type { EditCard } from "../application/connector.js";
import { visible } from "../calendar/edit-card.js";
import { quotedName } from "../text.js";
import { isShared, type DriveEditOperation, type FileView, type FolderCheck, type Permission } from "./edit-file.js";
import { typeWords } from "./summary.js";
import { FOLDER_MIME } from "./uri.js";

const known = (name: string): string => quotedName(visible(name.replace(/\p{Zs}/gu, " ")));

const until = (value: string): string => {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? `until ${visible(value)}`
    : `until ${new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC" }).format(d).replace(/\s/g, " ")} UTC`;
};
const ROLE = { owner: "owner", writer: "writer, can edit", commenter: "commenter, can comment", reader: "reader, can view" } as const;
function entry(p: Permission, account: string): string {
  const who = p.type === "anyone" ? (p.discoverable ? "anyone on the internet" : "anyone with the link")
    : p.type === "domain" ? `everyone at ${visible(p.who!)}${p.discoverable ? "" : " with the link"}`
    : p.type === "user" && p.who === account.toLowerCase() ? `you, ${visible(p.who)}`
    : `${p.type === "group" ? "the group " : ""}${p.name ? `${known(p.name)} ` : ""}${visible(p.who!)}`;
  const details = [ROLE[p.role], p.pendingOwner ? "asked to become the owner" : "", p.deleted ? "deleted account" : "", p.expires ? until(p.expires) : ""].filter(Boolean);
  return `${who} (${details.join(", ")})`;
}
const RANK = { owner: 0, writer: 1, commenter: 2, reader: 3 } as const;
/** Everybody with access. The widest access comes first, so it is never at the end of a long row. */
function people(access: Permission[], account: string): string {
  const wide = (p: Permission) => (p.type === "anyone" ? 0 : p.type === "domain" ? 1 : p.type === "group" ? 2 : 3);
  const list = [...access].sort((a, b) => wide(a) - wide(b) || RANK[a.role] - RANK[b.role]).map((p) => entry(p, account)).join("; ");
  return isShared(access, account) ? list : `Only ${list}`;
}

const folders = (f: FileView): string => f.folders.length ? f.folders.map((p) => known(p.name)).join(", ") : "no folder that you can see";
const owner = (f: FileView): string => `${f.owner.me ? "you, " : f.owner.name ? `${known(f.owner.name)} ` : ""}${visible(f.owner.email)}`;
/** "Google Doc", or for a type without words of its own also the media type. */
const type = (f: FileView): string => { const words = typeWords(f.mimeType); return words === "file" ? `file (${visible(f.mimeType)})` : words; };

/** The warning about the items that a deny rule covers. No row when there are none. */
function warning(check: FolderCheck | null, effect: (check: FolderCheck) => string): EditCard["rows"] {
  if (!check?.blocked) return [];
  const more = check.blocked - check.shown.length;
  return [["Warning", `Deny rules cover ${check.blocked === 1 ? "1 item" : `${check.blocked} items`} in this folder: ${check.shown.map((i) => `${i.folder ? "the folder " : ""}${known(i.name)}`).join(", ")}${more ? ` and ${more} more` : ""}. ${effect(check)}`]];
}

/** What a trash does to the blocked items. One that is in the trash already does not move. */
function trashEffect({ blocked, trashed }: FolderCheck): string {
  if (!trashed) return "If you approve, they go to the trash too.";
  if (trashed === blocked) return `${blocked === 1 ? "It is" : "They are all"} in the trash already.`;
  return `${trashed} of them ${trashed === 1 ? "is" : "are"} in the trash already. If you approve, the others go to the trash too.`;
}
/** What a share does to the blocked items. An item in the trash can still get the access of its folder. */
function shareEffect({ blocked, trashed }: FolderCheck): string {
  const where = !trashed ? "" : trashed === blocked ? `${blocked === 1 ? "It is" : "They are all"} in the trash. ` : `${trashed} of them ${trashed === 1 ? "is" : "are"} in the trash. `;
  return `${where}If you approve, this person can get access to ${!trashed ? "them too" : blocked === 1 ? "it too" : "all of them"}.`;
}

export function driveEditCard(op: Pick<DriveEditOperation, "before" | "change" | "account" | "contents">): EditCard {
  const { before: { file, dest }, change: c, account } = op;
  const isFolder = file.mimeType === FOLDER_MIME;
  const what = isFolder ? "folder" : "file";
  const [label, contents] = [isFolder ? "Folder name" : "File name", (text: string): EditCard["rows"] => isFolder ? [["Contents", text]] : []];
  const about: EditCard["rows"] = [["Type", type(file)], [isFolder ? "Inside" : "Folder", folders(file)], ["Owner", owner(file)]];
  const last: EditCard["rows"] = [["Google account", `${visible(account.address)} (${account.id})`]];
  const access: EditCard["rows"] = [["Current access", people(file.access, account.address)]];
  const card = (headline: string, rows: EditCard["rows"]): EditCard => ({ headline, title: isFolder ? "Folder" : "File", rows: [...rows, ...last] });
  switch (c.kind) {
    case "trash":
      return card(`Move a ${what} to the trash of your Google Drive.`, [[label, known(file.name)],
        ...contents("Everything in this folder goes to the trash with it, also the folders inside it."), ...warning(op.contents, trashEffect), ...about, ...access,
        ["After the change", "Google deletes a file in the trash after 30 days. Until then, you can restore it."]]);
    case "restore":
      return card(`Restore a ${what} from the trash of your Google Drive.`, [[label, known(file.name)],
        ...contents("Everything in this folder comes back with it, also the folders inside it. People with access to a file in it can open that file again."),
        ...warning(op.contents, () => "If you approve, they can come back too."), ...about,
        ["Access after the restore", people(file.access, account.address)],
        ...file.folders.map((f): [string, string] => [`Access to the folder ${known(f.name)}`, people(f.access ?? [], account.address)])]);
    case "copy":
      return card("Copy a file in your Google Drive.", [[label, known(file.name)], ["Name of the copy", `“${visible(c.name)}”`],
        ["Destination folder", `${known(dest!.name)}, inside ${dest!.folders.length ? folders(dest!) : "no other folder"}`],
        ["Access to the destination folder", people(dest!.access, account.address)],
        ...(isShared(dest!.access, account.address) ? [["Who can open the copy", "Everybody with access to the destination folder"] as [string, string]] : []),
        ["Owner of the destination folder", owner(dest!)], ...about]);
    case "share":
      return card(`Share a ${what} of your Google Drive with one person.`, [[label, known(file.name)], ["Share with", c.email], ["New role", ROLE[c.role]],
        ...contents("This person gets access to this folder. Files and subfolders normally inherit that access. Some subfolders can restrict access."),
        ...warning(op.contents, shareEffect),
        ["Notification", c.notify ? "Warden asks Google to send an email to this person." : "Warden asks Google to send no email."], ...about, ...access]);
  }
}
