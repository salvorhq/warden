import type Database from "better-sqlite3";
import { ChatApprover } from "../../src/approvals/chat.js";
import { GMAIL_MODIFY, GMAIL_READONLY } from "../../src/google/oauth.js";
import type { GmailResponse } from "../../src/gmail/flow.js";
import type { GmailTool } from "../../src/gmail/policy.js";
import type { RuleOperation } from "../../src/messages/types.js";
import { FakeApprover, makeApp } from "../helpers.js";
import { FakeMailbox, type StoredMail } from "./fake-gmail-write.js";

const NOW = new Date("2026-10-15T12:00:00Z");
export const P = { purpose: "Answer the fictional budget question" };
export const OWNER_ONLY = "needs the owner's own answer";

export function setup(opts: { scope?: string; chat?: boolean; approvalMode?: "owner" | "client"; path?: "api" | "mcp"; db?: Database.Database; /** The database has the account and the agent of an earlier app. */ restart?: boolean; config?: string;
  /** A new draft needs no approval by default (test/gmail-new-draft.test.ts). Most tests cover the approved path of each tool, so here the owner has an Ask rule for new drafts. false: no rule. */
  draftsAsk?: boolean } = {}) {
  const box = new FakeMailbox();
  const clock = { now: NOW };
  const app = makeApp({}, () => clock.now, { googleFetch: box.fetch }, opts.config ?? "", opts.db);
  if (!opts.restart) {
    app.emailAccounts.add("work", "alex@salvor.example", opts.path ?? "api");
    app.emailAccounts.setStatus("work", "ok");
  }
  const token = (scope: string) => app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000 * 3650, scope });
  token(opts.scope ?? `${GMAIL_READONLY} ${GMAIL_MODIFY}`);
  const agent = opts.restart ? app.agents.get("claude-code")! : app.agents.add("claude-code", { approvalMode: opts.approvalMode ?? (opts.chat ? "client" : "owner"), chatApproval: opts.chat }).agent;
  const ctx = (approver: FakeApprover | ChatApprover = new FakeApprover("elicitation")) => ({ agent: app.agents.get(agent.id)!, approver });
  const gmail = app.gmail!;
  const rule = (resource: string, decision: "allow" | "ask" | "deny", op: RuleOperation = "*", who = "claude-code") => app.rules.setOwnerRule(who, resource, decision, op);
  if (opts.draftsAsk !== false && !opts.restart) rule("email:work:*", "ask", "create", "*");
  const audits = () => app.audit.tail(200).map((row) => row.entry);
  const check = (id: string) => app.warden.checkRequest(ctx(), id);
  /** The owner approves in Warden, then the agent calls check_request. */
  const approve = async (r: GmailResponse) => { app.owner.decide(r.pending!.request_id, "allow_once"); return await check(r.pending!.request_id); };
  const state = (r: GmailResponse) => app.pending.get(r.pending!.request_id)!.items[0]!.state;
  return { app, box, clock, ctx, gmail, rule, audits, check, approve, state, token };
}
/** One text part with this Content-Type and these bytes, as Gmail gives it. */
export const textPayload = (headers: StoredMail["payload"]["headers"], contentType: string, bytes: Uint8Array): StoredMail["payload"] =>
  ({ partId: "", mimeType: contentType.split(";")[0]!, filename: "", headers: [...headers, { name: "Content-Type", value: contentType }],
    body: { size: bytes.length, data: Buffer.from(bytes).toString("base64url") } });
export type Setup = ReturnType<typeof setup>;
/**
 * Warden saves a draft with gmail_create_draft, after an approval when a rule asks for one, and Gmail stores the bytes of `draftId`. So the audit log has
 * the hash of these bytes, and gmail_send_draft accepts the draft. The requests of this save do not count in the mailbox. A rule
 * that denies the account stops the save, and then it stops the send too.
 */
export async function savedByWarden(s: Setup, draftId = "dr1"): Promise<void> {
  const { calls, nextRead, nextWrite, before } = s.box;
  if (!s.box.drafts.has(draftId)) return;
  Object.assign(s.box, { calls: [], nextRead: [], nextWrite: [], before: undefined, storeAs: draftId });
  try {
    const r = await s.gmail.createDraft(s.ctx(), { account: "work", to: ["saved@fourth.example"], subject: "Saved", body: "Saved", ...P });
    if (r.pending) await s.approve(r);
  } finally { Object.assign(s.box, { calls, nextRead, nextWrite, before, storeAs: undefined }); }
}
/** A new draft needs no approval by default. This Ask on the sender makes it ask. An exact allow rule on the account still comes first. */
export const askDrafts = (s: Setup) => s.rule("email://addr/alex@salvor.example", "ask", "create", "*");
/** The whole text that the owner sees for the request. */
export const question = (s: Setup, r: GmailResponse) => s.app.owner.show(r.pending!.request_id)!.question;

export const CALLS: Record<GmailTool, (s: Setup, approver?: FakeApprover | ChatApprover) => Promise<GmailResponse>> = {
  gmail_create_draft: (s, a) => s.gmail.createDraft(s.ctx(a), { to: ["kim@partner.example"], subject: "New", body: "Body", ...P }),
  gmail_update_draft: (s, a) => s.gmail.updateDraft(s.ctx(a), { draftId: "dr1", to: ["kim@partner.example"], subject: "Changed", body: "New body", ...P }),
  gmail_delete_draft: (s, a) => s.gmail.deleteDraft(s.ctx(a), { draftId: "dr1", ...P }),
  gmail_send_draft: async (s, a) => { await savedByWarden(s); return s.gmail.sendDraft(s.ctx(a), { draftId: "dr1", ...P }); },
  gmail_send_message: (s, a) => s.gmail.sendMessage(s.ctx(a), { to: ["kim@partner.example"], subject: "Hello", body: "Body", ...P }),
  gmail_modify_labels: (s, a) => s.gmail.modifyLabels(s.ctx(a), { messageId: "msg1", removeLabels: ["INBOX"], ...P }),
  gmail_trash_message: (s, a) => s.gmail.trashMessage(s.ctx(a), { messageId: "msg1", ...P }),
};
export const TOOLS = Object.keys(CALLS) as GmailTool[];
export const FLOOR: GmailTool[] = ["gmail_send_message", "gmail_send_draft", "gmail_trash_message", "gmail_delete_draft"];
export const OPTIONAL: Array<[GmailTool, RuleOperation]> = [["gmail_create_draft", "create"], ["gmail_update_draft", "update"], ["gmail_modify_labels", "move"]];
export const EVERY_OPERATION: RuleOperation[] = ["*", "search", "read", "create", "update", "move", "delete"];
