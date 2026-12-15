import type { ApiFile } from "./api.js";
import { oneLine } from "../text.js";
import { FOLDER_MIME, SHORTCUT_MIME } from "./uri.js";

/** Quote marks, direction marks and zero-width characters in a name could move or hide the end of the quote. They go. */
export const quoted = (text: string) => `“${oneLine(text.replace(/[“”„‟"«»\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "'"), 200)}”`;

export const GOOGLE_DOC = "application/vnd.google-apps.document";
export const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
export const GOOGLE_SLIDES = "application/vnd.google-apps.presentation";
export const GOOGLE_DRAWING = "application/vnd.google-apps.drawing";

const TYPE_WORDS: Record<string, string> = {
  [GOOGLE_DOC]: "Google Doc",
  [GOOGLE_SHEET]: "Google Sheet",
  [GOOGLE_SLIDES]: "Google Slides",
  [GOOGLE_DRAWING]: "Google Drawing",
  "application/vnd.google-apps.form": "Google Form",
  [FOLDER_MIME]: "folder",
  [SHORTCUT_MIME]: "shortcut",
  "application/pdf": "PDF",
  "application/msword": "Word document",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "Word document",
  "application/vnd.ms-excel": "Excel workbook",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "Excel workbook",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "PowerPoint file",
  "text/plain": "text file",
  "text/markdown": "Markdown file",
  "text/csv": "CSV file",
  "text/html": "web page",
  "application/json": "JSON file",
  "application/zip": "ZIP archive",
};

/** "Google Doc", "PDF", "image", or "file". */
export function typeWords(mime: string | undefined): string {
  if (!mime) return "file";
  if (TYPE_WORDS[mime]) return TYPE_WORDS[mime]!;
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio file";
  if (mime.startsWith("text/")) return "text file";
  return "file";
}

/** "812 bytes", "24 KB", "1.2 MB". */
export function sizeWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The owner of a file in words. A file in a shared drive has no single owner. */
export function ownerWords(file: ApiFile): string {
  if (file.driveId) return "in a shared drive";
  const owner = file.owners?.[0];
  if (!owner) return "owner unknown";
  if (owner.me) return "owned by you";
  const name = owner.displayName ? quoted(owner.displayName).slice(1, -1) : null;
  const mail = owner.emailAddress ? oneLine(owner.emailAddress, 120) : null;
  return `owned by ${name && mail ? `${name} (${mail})` : name ?? mail}`;
}

/** “Budget” (Google Sheet, 24 KB, owned by you). */
export function fileWords(file: ApiFile): string {
  const size = file.size !== undefined && /^\d+$/.test(file.size) ? `, ${sizeWords(Number(file.size))}` : "";
  return `${quoted(file.name ?? "Untitled")} (${typeWords(file.mimeType)}${size}, ${ownerWords(file)})`;
}

/** The folders of a file in words: the folder “Finance”, the folders “A” and “B”, or no folder that you can see. */
export function foldersWords(names: string[]): string {
  if (!names.length) return "no folder that you can see";
  if (names.length === 1) return `the folder ${quoted(names[0]!)}`;
  return `the folders ${names.slice(0, -1).map(quoted).join(", ")} and ${quoted(names[names.length - 1]!)}`;
}
