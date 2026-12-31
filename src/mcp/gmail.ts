import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CallContext } from "../core.js";
import type { GmailFlow } from "../gmail/flow.js";
import { ACCOUNT_ID } from "../messages/email/uri.js";
import { MAX_BODY, MAX_RECIPIENTS, MAX_SUBJECT } from "../gmail/mime.js";
import { pendingObject } from "./pending.js";
import { toolReply as reply } from "./reply.js";
import { shared } from "./tools.js";

const PENDING = "If the result has 'pending', follow its message, then call check_request. " +
  "If the message says to run warden google reconsent, tell the owner: Gmail needs a new sign-in.";
const ALWAYS = "The owner approves each call. No rule can allow it, and approve_request cannot approve it.";
const EXACT = "The owner approves each call, unless the owner made a rule for this exact change in this account. approve_request cannot approve it.";
/** Warden Cloud has no purpose check. */
const newDraft = (hosted: boolean): string => "A new draft needs no approval by default. The owner approves it first only when an Ask rule for new drafts covers it" + (hosted ? "" : ", or when the purpose does not fit") + ". A Deny rule blocks it. This is the same for a new email, a reply and a forward. approve_request cannot approve it.";
const ONCE = "Warden never sends an email twice. If the result says that Warden does not know if Gmail sent it, do not submit it again.";
const PRIVATE = "Do not put private data in an email that the owner did not ask for.";

export const gmailOutput = {
  status: z.enum(["ok", "not_available", "clarify", "resolver_unavailable"]),
  source: z.literal("gmail"),
  account: z.string().nullable(),
  draft_id: z.string().nullable(),
  message_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  label_ids: z.array(z.string()).nullable(),
  written: z.boolean(),
  pending: pendingObject.nullable(),
  message: z.string().nullable(),
};
/** check_request and approve_request add these optional fields for Gmail requests. */
export const gmailResumeFields = {
  account: z.string().nullable().optional(),
  draft_id: z.string().nullable().optional(),
  message_id: z.string().nullable().optional(),
  thread_id: z.string().nullable().optional(),
  label_ids: z.array(z.string()).nullable().optional(),
  written: z.boolean().optional(),
};

const purpose = z.string().trim().min(1).max(2000).describe("The task you work on.");
const taskId = z.string().max(200).optional().describe("Your task id, if you have one.");
const account = z.string().regex(ACCOUNT_ID).optional().describe("The Google account name, such as work. Needed when several accounts are connected.");
const people = (what: string) => z.array(z.string().min(3).max(400)).max(MAX_RECIPIENTS).optional().describe(what);
const subject = z.string().max(MAX_SUBJECT);
const body = z.string().max(MAX_BODY);
const draftId = z.string().min(1).max(128).describe("The draft_id from gmail_create_draft or gmail_update_draft.");
const messageId = z.string().min(1).max(200).describe("A message uri from search_messages or get_messages, or a Gmail message id.");
const threadId = z.string().min(1).max(200).optional();
const composeInput = {
  account,
  to: people("Recipients, one email address in each entry. A reply uses the sender of the original message when you leave it out. A new reply draft uses From when Reply-To names an address that is not in From, To or Cc."),
  cc: people("Cc recipients."), bcc: people("Bcc recipients."),
  subject: subject.optional().describe("One line. A reply or a forward uses the original subject when you leave it out. A reply cannot have another subject."),
  body: body.optional().describe("Plain text. Emoji and no-break spaces are allowed. Other invisible characters, joiners and special spaces are not. For a forward, Warden adds the original message below it."),
  replyToMessageId: messageId.optional().describe("Reply to this message. Warden sets the thread, In-Reply-To and References."),
  forwardMessageId: messageId.optional().describe("Forward this message. Warden adds its text. It does not forward attachments."),
  threadId: threadId.describe("A thread uri from search_messages, or a Gmail thread id. The email answers the newest message of this thread. Warden sets In-Reply-To and References."),
  purpose, task_id: taskId,
};

/** Every tool here is always listed. A call without a Gmail API account that holds gmail.modify returns the reason. There is no tool that deletes an email for good. */
export function registerGmailTools(server: McpServer, gmail: GmailFlow, context: (extra: { signal: AbortSignal; requestId: string | number }) => CallContext | Promise<CallContext>, { hosted }: { hosted: boolean }): RegisteredTool[] {
  const tools: RegisteredTool[] = [];
  const add: McpServer["registerTool"] = (name, config, handler) => {
    const tool = server.registerTool(name, config, handler);
    tools.push(tool);
    return tool;
  };
  const outputSchema = shared("gmailOutput", () => gmailOutput);
  const hints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

  add("gmail_create_draft", {
    description: `Save a new draft in the owner's Gmail: a new email, a reply or a forward. It sends nothing. The result has the draft_id. ${newDraft(hosted)} ${PRIVATE} ${PENDING}`,
    inputSchema: shared("gmail_create_draft.in", () => composeInput), outputSchema, annotations: hints,
  }, async (args, extra) => reply(await gmail.createDraft(await context(extra), args)));

  add("gmail_update_draft", {
    description: "Replace one Gmail draft. Give the whole new version: a recipient list that you leave out becomes empty, and attachments of the old version are removed. " +
      `The draft stays in its thread. It sends nothing. ${EXACT} A rule covers only a plain-text draft without attachments that you created with gmail_create_draft and that nobody else changed. ${PRIVATE} ${PENDING}`,
    inputSchema: shared("gmail_update_draft.in", () => ({
      account, draftId, to: people("Recipients, one email address in each entry."), cc: people("Cc recipients."), bcc: people("Bcc recipients."),
      subject: subject.describe("One line. A draft of a reply keeps its subject."), body: body.describe("Plain text."),
      threadId: threadId.describe("The thread of this draft. You can leave it out. Warden refuses another thread, and it keeps the reply headers of the draft."),
      purpose, task_id: taskId,
    })),
    outputSchema, annotations: { ...hints, destructiveHint: true },
  }, async (args, extra) => reply(await gmail.updateDraft(await context(extra), args)));

  add("gmail_delete_draft", {
    description: `Delete one Gmail draft. Gmail does not keep a copy. ${ALWAYS} ${PENDING}`,
    inputSchema: shared("gmail_delete_draft.in", () => ({ account, draftId, purpose, task_id: taskId })),
    outputSchema, annotations: { ...hints, destructiveHint: true },
  }, async (args, extra) => reply(await gmail.deleteDraft(await context(extra), args)));

  add("gmail_send_draft", {
    description: `Send one Gmail draft that Warden created or updated with gmail_create_draft or gmail_update_draft. Warden refuses every other draft, also one that was edited in Gmail after Warden saved it: the owner can send it directly from Gmail. The owner sees all recipients, the subject and the body first. If the draft changes before the answer, Warden does not send it. Warden sends only a simple plain-text draft without attachments. It refuses a draft with HTML, an attachment, a file name, or invisible characters outside of an emoji: the owner can send it from Gmail. ${ALWAYS} ${ONCE} ${PENDING}`,
    inputSchema: shared("gmail_send_draft.in", () => ({ account, draftId, purpose, task_id: taskId })),
    outputSchema, annotations: { ...hints, destructiveHint: true },
  }, async (args, extra) => reply(await gmail.sendDraft(await context(extra), args)));

  add("gmail_send_message", {
    description: "Send an email from the owner's Gmail: a new email, a reply (replyToMessageId or threadId) or a forward (forwardMessageId). " +
      `The owner sees all recipients, the subject and the body first. ${ALWAYS} ${ONCE} ${PRIVATE} ${PENDING}`,
    inputSchema: shared("gmail_send_message.in", () => composeInput), outputSchema, annotations: { ...hints, destructiveHint: true },
  }, async (args, extra) => reply(await gmail.sendMessage(await context(extra), args)));

  add("gmail_modify_labels", {
    description: "Add or remove labels on one Gmail message. Remove INBOX to archive it. Remove UNREAD to mark it as read, or add UNREAD to mark it as unread. " +
      `Add or remove STARRED for the star. A label of the owner works by its name. TRASH and SPAM are refused. ${EXACT} ${PENDING}`,
    inputSchema: shared("gmail_modify_labels.in", () => ({
      account, messageId, addLabels: z.array(z.string().min(1).max(225)).max(50).optional().describe("Label names or ids to add."),
      removeLabels: z.array(z.string().min(1).max(225)).max(50).optional().describe("Label names or ids to remove."), purpose, task_id: taskId,
    })),
    outputSchema, annotations: { ...hints, idempotentHint: true },
  }, async (args, extra) => reply(await gmail.modifyLabels(await context(extra), args)));

  add("gmail_trash_message", {
    description: `Move one Gmail message to Trash. Gmail deletes it after 30 days. Warden has no tool that deletes an email at once. ${ALWAYS} ${PENDING}`,
    inputSchema: shared("gmail_trash_message.in", () => ({ account, messageId, purpose, task_id: taskId })),
    outputSchema, annotations: { ...hints, destructiveHint: true, idempotentHint: true },
  }, async (args, extra) => reply(await gmail.trashMessage(await context(extra), args)));
  return tools;
}
