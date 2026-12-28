/**
 * What stays of a new file, an upload or a changed file after its request is finished. The stored request holds the whole content,
 * because the approval and the write need it. A finished request needs only the facts that the audit log holds too: IDs, sizes, types
 * and a hash. With them, check_request can still give the first result, and no write runs a second time.
 *
 * gdrive_trash_file, gdrive_restore_file, gdrive_copy_file and gdrive_share_file have their own rule (clearDriveEdit in ./edit-file.ts).
 */
import type { ClearRule } from "../pending.js";
import { isDriveOperation, type DriveCall, type DriveOperation, type StoredOperation } from "../messages/types.js";

const CLEARED = "Warden removed the content and the name, because this request is finished.";
const WORDS = Object.freeze({
  gdrive_create_file: "Create a file in Google Drive.", gdrive_upload_file: "Upload a file to Google Drive.", gdrive_update_file: "Change a file in Google Drive.",
});
type ContentTool = keyof typeof WORDS;

/** The stored call without what the agent wrote: no name, no description and no content. It has the shape of a stored call, and it can never run. */
export type FinishedDriveOperation = DriveOperation & { cleared: true };
export const isFinishedDriveOperation = (value: unknown): value is FinishedDriveOperation => (value as { cleared?: unknown } | null | undefined)?.cleared === true;

const toolOf = (payload: unknown): ContentTool | undefined => {
  const tool = (payload as { tool?: unknown } | null | undefined)?.tool;
  return typeof tool === "string" && Object.hasOwn(WORDS, tool) ? tool as ContentTool : undefined;
};
const wordsOf = (payload: unknown): string => {
  const tool = toolOf(payload);
  return `${tool ? WORDS[tool] : "Change Google Drive."} ${CLEARED}`;
};
function withoutContent(call: DriveCall): DriveCall | null {
  if (call.kind === "create") return { ...call, name: "", media: null };
  return call.kind === "update" ? { ...call, name: null, description: null, media: null } : null;
}
/** null: the value is damaged, so nothing of it stays. */
export function finishedDriveOperation(stored: unknown): FinishedDriveOperation | null {
  if (isFinishedDriveOperation(stored)) return stored;
  if (stored === null || typeof stored !== "object" || !isDriveOperation(stored as StoredOperation)) return null;
  const { version, source, op, tool, account, item, call, publicArgs, need, purposeFit, format } = stored as DriveOperation;
  const left = call && withoutContent(call);
  if (!left || !account) return null;
  return { cleared: true, version, source, op, tool, account: { ...account, address: "" }, item, call: left, publicArgs, summary: wordsOf(stored), need, purposeFit, ...(format === undefined ? {} : { format }) };
}
/** True when `stored` is what stays of exactly this call. The hash in the public arguments binds the content. */
export const isFinishedFormOf = (stored: unknown, op: DriveOperation): boolean =>
  isFinishedDriveOperation(stored) && JSON.stringify(stored) === JSON.stringify(finishedDriveOperation(op));

/** The rule of gdrive. A finished read or move holds no content of a file, so it stays as it is. */
export const clearDriveContent: ClearRule = {
  clear: (payload) => finishedDriveOperation(payload) ?? { cleared: true },
  covers: ({ connector, payload }) => (connector !== null || (payload as { source?: unknown } | null)?.source === "gdrive") && toolOf(payload) !== undefined,
  question: wordsOf,
  agentText: "keep",
};
