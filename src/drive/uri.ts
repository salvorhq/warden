/**
 * Drive resources use the generic shape `<source>:<kind>:<id>` and `<source>:*` (the same shape as the Calendar branch).
 * A rule on `gdrive:folder:<id>` covers the files whose direct parent is that folder. A rule on `gdrive:file:<id>` covers one file.
 */
export const ALL_DRIVE = "gdrive:*";
/** Google Drive file, folder and shared drive IDs. */
export const DRIVE_ID = /^[A-Za-z0-9_-]{1,200}$/;
export const FOLDER_URI = /^gdrive:folder:([A-Za-z0-9_-]{1,200})$/;
export const FILE_URI = /^gdrive:file:([A-Za-z0-9_-]{1,200})$/;

export const folderUri = (id: string): string => `gdrive:folder:${id}`;
export const fileUri = (id: string): string => `gdrive:file:${id}`;

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

const LINK_HOSTS = new Set(["drive.google.com", "docs.google.com"]);

/**
 * A file or folder ID from an ID, a Warden URI or a Drive link.
 * Links: …/file/d/<id>/…, …/document/d/<id>/…, …/drive/folders/<id>, …/open?id=<id>. Anything else gives null.
 */
export function driveIdOf(value: string, kind: "file" | "folder" | "any" = "any"): string | null {
  const text = value.trim();
  if (DRIVE_ID.test(text)) return text;
  const file = FILE_URI.exec(text)?.[1];
  if (file && kind !== "folder") return file;
  const folder = FOLDER_URI.exec(text)?.[1];
  if (folder && kind !== "file") return folder;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== "https:" || !LINK_HOSTS.has(url.hostname) || url.username || url.password) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const folders = parts.indexOf("folders");
  if (folders >= 0 && kind !== "file") return DRIVE_ID.test(parts[folders + 1] ?? "") ? parts[folders + 1]! : null;
  // A /d/<id> link names a file. A folder field refuses it, so a file link cannot become a folder rule that matches nothing.
  const d = parts.indexOf("d");
  if (d >= 0 && kind === "folder") return null;
  if (d >= 0) return DRIVE_ID.test(parts[d + 1] ?? "") ? parts[d + 1]! : null;
  const id = url.searchParams.get("id");
  return id && DRIVE_ID.test(id) ? id : null;
}

/** A rule target for Drive: all of Drive, one folder, or one file. */
export function isDriveResource(resource: string): boolean {
  return resource === ALL_DRIVE || FOLDER_URI.test(resource) || FILE_URI.test(resource);
}
