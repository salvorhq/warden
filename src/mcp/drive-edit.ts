import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CallContext } from "../core.js";
import type { DriveEditFlow } from "../drive/edit-flow.js";
import { ACCOUNT_ID } from "../messages/email/uri.js";
import { pendingObject } from "./pending.js";
import { toolReply } from "./reply.js";
import { shared } from "./tools.js";

const PENDING = "If the result has 'pending', follow its message, then call check_request. approve_request cannot approve this change. ";
const REFUSED = "Warden refuses shared drives, shortcuts, files with published or limited access, and files for which Google does not show everybody with access. ";
const RESULT = "If the file, its folder or the access changes before Warden writes, Warden makes no change, and you must submit a new request. " +
  "The answer holds no details of the file. If Warden does not know the result, do not submit the change again: tell the owner. ";
const LIMITS = REFUSED + RESULT;
/** Not for a copy: Google Drive cannot copy a folder, and Warden does not look inside the destination folder. */
const FOLDER_LIMITS = REFUSED + "Warden also refuses a folder when it cannot check every item in it. " + RESULT;

export const driveEditOutput = {
  status: z.enum(["ok", "not_available", "clarify", "resolver_unavailable"]),
  source: z.literal("gdrive"),
  account: z.string().nullable(),
  file_uri: z.string().nullable(),
  new_file_uri: z.string().nullable().describe("The uri of the copy, after gdrive_copy_file made it."),
  changed: z.boolean(),
  pending: pendingObject.nullable(),
  message: z.string().nullable(),
};

const common = {
  file: z.string().min(1).max(2000).describe("A uri from an earlier result (gdrive:file:<id> or gdrive:folder:<id>), or a Google Drive link."),
  account: z.string().regex(ACCOUNT_ID).optional().describe("The Google account name, such as work. Needed when several accounts are connected."),
  purpose: z.string().trim().min(1).max(2000).describe("The task you work on."),
  task_id: z.string().max(200).optional().describe("Your task id, if you have one."),
};
const annotations = { readOnlyHint: false, idempotentHint: false, openWorldHint: true };

/** The tools show together with the other Google Drive tools. */
export function registerDriveEditTools(server: McpServer, flow: DriveEditFlow, context: (extra: { signal: AbortSignal; requestId: string | number }) => CallContext | Promise<CallContext>): RegisteredTool[] {
  const outputSchema = () => shared("driveEditOutput", () => driveEditOutput);
  return [
    server.registerTool("gdrive_trash_file", {
      description: "Move one Google Drive file or folder to the trash. A folder takes everything in it to the trash. Warden never deletes a file for good. " +
        "The owner approves each move to the trash. No rule can allow it. " + FOLDER_LIMITS + PENDING,
      inputSchema: shared("gdrive_trash_file.in", () => common),
      outputSchema: outputSchema(), annotations: { ...annotations, destructiveHint: true },
    }, async (args, extra) => toolReply(await flow.trashFile(await context(extra), args))),
    server.registerTool("gdrive_restore_file", {
      description: "Restore one file or folder from the Google Drive trash. A folder brings back everything in it. " +
        "The owner approves each restore, unless nobody else has access to the file and the owner made a rule for restores in its folder. " + FOLDER_LIMITS + PENDING,
      inputSchema: shared("gdrive_restore_file.in", () => common),
      outputSchema: outputSchema(), annotations: { ...annotations, destructiveHint: false },
    }, async (args, extra) => toolReply(await flow.restoreFile(await context(extra), args))),
    server.registerTool("gdrive_copy_file", {
      description: "Copy one Google Drive file to a folder, with a new name. Google Drive cannot copy a folder. You need access to read the file. " +
        "The owner approves each copy, unless nobody else has access to the destination folder and the owner made a rule for copies into that folder. " + LIMITS + PENDING,
      inputSchema: shared("gdrive_copy_file.in", () => ({ ...common,
        folder: z.string().min(1).max(2000).describe("The destination folder uri (gdrive:folder:<id>), or a Drive folder link."),
        name: z.string().min(1).max(255).describe("The name of the copy, with no space at the start or at the end.") })),
      outputSchema: outputSchema(), annotations: { ...annotations, destructiveHint: false },
    }, async (args, extra) => toolReply(await flow.copyFile(await context(extra), args))),
    server.registerTool("gdrive_share_file", {
      description: "Share one Google Drive file or folder with one person, by email address. For a folder, the person gets access to this folder. Files and subfolders normally inherit that access. Some subfolders can restrict access. " +
        "Warden cannot share with a link, a group or a whole domain, and it cannot change the owner. You need access to read the file. " +
        "The owner approves each share. No rule can allow it. " + FOLDER_LIMITS + PENDING,
      inputSchema: shared("gdrive_share_file.in", () => ({ ...common,
        email: z.string().min(3).max(254).describe("The email address of one person."),
        role: z.enum(["reader", "commenter", "writer"]).describe("reader can view, commenter can comment, writer can edit."),
        send_notification_email: z.boolean().default(true).describe("Ask Google to send an email about it to this person. Default true, as in Google Drive. Give false to send no email.") })),
      outputSchema: outputSchema(), annotations: { ...annotations, destructiveHint: true },
    }, async (args, extra) => toolReply(await flow.shareFile(await context(extra), args))),
  ];
}
