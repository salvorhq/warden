/**
 * The one gate of the Gmail write tools (GmailFlow.gate). Each case below runs for all seven tools, so no tool can have its own
 * partial check. Every change is in a thread, and all data is synthetic.
 */
import { describe, expect, it, vi } from "vitest";
import type { GmailResponse } from "../src/gmail/flow.js";
import type { GmailTool } from "../src/gmail/policy.js";
import type { RuleOperation } from "../src/messages/types.js";
import { FakeApprover } from "./helpers.js";
import { mail, rawOf } from "./helpers/fake-gmail-write.js";
import { askDrafts, P, savedByWarden, setup, type Setup, TOOLS } from "./helpers/gmail-setup.js";

const OWNER = "alex@salvor.example"; const ALIAS = "alias@salvor.example";
const SENDER = "first@origin.example"; const TARGET = "kim@partner.example"; const LATE = "late@bad.example";
const NEW = "new@third.example"; const BCC = "hidden@third.example";

/** A thread of two messages. The saved draft answers the last one. Each email of an agent goes to NEW, and in Bcc to BCC, the account and an alias. */
function thread() {
  const s = setup({ config: `email:\n  owner_aliases: [${ALIAS}]\n` });
  s.box.messages.clear(); s.box.drafts.clear();
  add(s, "m1", SENDER);
  add(s, "m2", TARGET);
  s.box.drafts.set("dr1", mail("dm1", { From: OWNER, To: NEW, Bcc: `${BCC}, ${OWNER}, ${ALIAS}`, Subject: "Re: Fictional budget", "In-Reply-To": "<m2@partner.example>", References: "<m2@partner.example>" }, "Draft", { threadId: "thr1", labelIds: ["DRAFT"] }));
  return s;
}
const add = (s: Setup, id: string, from: string) => s.box.messages.set(id, mail(id, { From: from, To: `${OWNER}, ${ALIAS}`, Cc: NEW, Bcc: BCC, Subject: "Fictional budget", "Message-ID": `<${id}@partner.example>` }, "Text", { threadId: "thr1" }));
const email = { to: [NEW], bcc: [BCC, OWNER, ALIAS], body: "ok", ...P };
const CALL: Record<GmailTool, (s: Setup) => Promise<GmailResponse>> = {
  gmail_create_draft: (s) => s.gmail.createDraft(s.ctx(), { ...email, replyToMessageId: "m2" }),
  gmail_send_message: (s) => s.gmail.sendMessage(s.ctx(), { ...email, replyToMessageId: "m2", threadId: "thr1" }),
  gmail_update_draft: (s) => s.gmail.updateDraft(s.ctx(), { ...email, draftId: "dr1", subject: "Re: Fictional budget" }),
  gmail_delete_draft: (s) => s.gmail.deleteDraft(s.ctx(), { draftId: "dr1", ...P }),
  gmail_send_draft: async (s) => { await savedByWarden(s); return s.gmail.sendDraft(s.ctx(), { draftId: "dr1", ...P }); },
  gmail_modify_labels: (s) => s.gmail.modifyLabels(s.ctx(), { messageId: "m2", removeLabels: ["INBOX"], ...P }),
  gmail_trash_message: (s) => s.gmail.trashMessage(s.ctx(), { messageId: "m2", ...P }),
};
/** Every allow rule that could come before a deny. */
const allowAccount = (s: Setup) => { for (const op of ["*", "read", "create", "update", "move", "delete"] as RuleOperation[]) s.rule("email:work:*", "allow", op); };
const approve = async (s: Setup, tool: GmailTool) => {
  const r = await CALL[tool](s);
  expect(r.pending, tool).not.toBeNull();
  s.app.owner.decide(r.pending!.request_id, "allow_once");
  return () => s.check(r.pending!.request_id);
};
const refused = (s: Setup, r: { written?: boolean; status: string }, writes = 0) => {
  expect(r).toMatchObject({ status: "not_available", written: false });
  expect(s.box.writes).toHaveLength(writes);
};
/** Runs `change` while Warden gets the token of the write. */
const duringToken = (s: Setup, change: () => void) => { vi.spyOn(s.app.googleTokens, "fresh").mockImplementationOnce(async () => { change(); return "at-next"; }); };
/** Gmail refuses the first try with HTTP 401. `change` runs while Warden gets the new token. */
const during401 = (s: Setup, change: () => void) => { s.box.nextWrite = [401]; vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => { change(); }); };

describe.each(TOOLS)("%s", (tool) => {
  it("works when no rule denies a person, also after HTTP 401", async () => {
    const s = thread();
    const run = await approve(s, tool);
    during401(s, () => {});
    expect(await run()).toMatchObject({ written: true });
    expect(s.box.writes).toHaveLength(2);
  });

  /** The name, the rule, its operation and its agent. */
  const DENIED: Array<[string, string, RuleOperation, string]> = [
    ["a recipient", `email://addr/${NEW}`, "*", "claude-code"], ["a Bcc recipient", `email://addr/${BCC}`, "*", "*"],
    ["the account address", `email://addr/${OWNER}`, "*", "claude-code"], ["an alias of the owner", `email://addr/${ALIAS}`, "*", "*"], ["the domain of the owner", "email://domain/salvor.example", "read", "*"],
    ["reads of the original sender, for all agents", `email://addr/${SENDER}`, "read", "*"], ["reads of the domain of the sender, for all agents", "email://domain/origin.example", "read", "*"],
    ["another person of the thread", `email://addr/${SENDER}`, "*", "*"], ["reads of a label", "label:origin", "read", "*"], ["reads of the account, for all agents", "email:work:*", "read", "*"], ["reads of all email, for all agents", "email:*", "read", "*"],
  ];
  it.each(DENIED)("a deny of %s wins over each allow rule, before the request and after the approval", async (_name, resource, op, who) => {
    const make = () => { const s = thread(); s.app.labels.add("email://domain/origin.example", "origin"); return s; };
    /** An allow for this agent on the account. The deny can be for all agents, so it is less close. */
    const before = make();
    if (!(resource === "email:work:*" && who === "claude-code")) allowAccount(before);
    before.rule(resource, "deny", op, who);
    const r = await CALL[tool](before);
    expect(r).toMatchObject({ pending: null, message: null });
    refused(before, r);
    // After the approval. An account rule for reads would allow a change without a question, so the allow rules come later.
    const after = make();
    const run = await approve(after, tool);
    allowAccount(after);
    after.rule(resource, "deny", op, who);
    refused(after, await run());
    // While Warden gets the token of the write, and during the retry.
    for (const [moment, writes] of [[duringToken, 0], [during401, 1]] as const) {
      const late = make();
      const go = await approve(late, tool);
      moment(late, () => { allowAccount(late); late.rule(resource, "deny", op, who); });
      const stopped = await go();
      refused(late, stopped, writes);
      expect(late.audits().at(-1)).toMatchObject({ note: "denied", write: { phase: "result", outcome: "failed_before_send" } });
    }
  });

  it("a denied person who is in the thread already, or who joins it after the approval, stops the change", async () => {
    for (const op of ["*", "read"] as const) {
      const already = thread();
      allowAccount(already);
      already.rule(`email://addr/${LATE}`, "deny", op, "*");
      add(already, "m0", LATE);
      refused(already, await CALL[tool](already));
      for (const [moment, writes] of [[(_s: Setup, change: () => void) => change(), 0], [duringToken, 0], [during401, 1]] as const) {
        const s = thread();
        s.rule(`email://addr/${LATE}`, "deny", op, "*");
        const run = await approve(s, tool);
        moment(s, () => { add(s, "m3", LATE); });
        refused(s, await run(), writes);
        expect(s.audits().at(-1)).toMatchObject({ note: "denied" });
      }
    }
  });

  const replace = (s: Setup, address: string) => {
    const token = s.app.googleTokens.load("work")!;
    s.app.emailAccounts.remove("work");
    s.app.emailAccounts.add("work", address, "api");
    s.app.emailAccounts.setStatus("work", "ok");
    s.app.googleTokens.save("work", token);
  };
  const ACCOUNT: Array<[string, (s: Setup) => void, string]> = [
    ["the path changes to MCP", (s) => { s.app.emailAccounts.setPath("work", "mcp"); s.app.emailAccounts.setStatus("work", "ok"); }, "gmail_mcp_path"],
    ["the account gets another address", (s) => replace(s, "sam@salvor.example"), "stale_gmail_request"],
    ["the account is gone", (s) => { s.app.emailAccounts.remove("work"); }, "stale_gmail_request"],
    ["the account is not available", (s) => { s.app.emailAccounts.setStatus("work", "unavailable", "check_required"); }, "account_unavailable"],
    ["the write scope is gone", (s) => { s.token("https://www.googleapis.com/auth/gmail.readonly"); }, "missing_gmail_scope"],
    ["an account deny comes", (s) => { s.rule("email:work:*", "deny"); }, "denied"],
  ];
  it.each(ACCOUNT)("no write when %s during the token request, during the retry after HTTP 401, or during the last read", async (_name, change, note) => {
    const lastRead = (s: Setup, act: () => void) => { let done = false; s.box.before = (call) => { if (!done && call.path === "/threads/thr1") { done = true; act(); } }; };
    for (const [moment, writes] of [[duringToken, 0], [during401, 1], [lastRead, 0]] as const) {
      const s = thread();
      const run = await approve(s, tool);
      moment(s, () => change(s));
      refused(s, await run(), writes);
      expect(s.audits().at(-1)).toMatchObject({ note, write: { phase: "result", outcome: "failed_before_send" } });
    }
  });

  it("the same account ID and address with another creation date is another account", async () => {
    const s = thread();
    const run = await approve(s, tool);
    duringToken(s, () => { s.app.db.prepare("UPDATE email_accounts SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = 'work'").run(); });
    refused(s, await run());
    expect(s.audits().at(-1)).toMatchObject({ note: "stale_gmail_request" });
  });

  const INCOMPLETE: Array<[string, (s: Setup) => object]> = [
    ["no messages", () => ({ id: "thr1" })], ["an empty list", () => ({ id: "thr1", messages: [] })],
    ["a message without headers", (s) => ({ id: "thr1", messages: [...[...s.box.messages.values(), ...s.box.drafts.values()], { id: "m9", threadId: "thr1" }] })],
    ...([["a message with an empty payload", {}], ["a message with an empty header list", { headers: [] }], ["a message without a person", { headers: [{ name: "Subject", value: "Fictional budget" }] }],
      ["a message with empty people", { headers: [{ name: "From", value: "" }, { name: "To", value: " " }] }]] as const).map(([name, payload]): [string, (s: Setup) => object] =>
      [name, (s) => ({ id: "thr1", messages: [...s.box.messages.values(), ...s.box.drafts.values(), { id: "m9", threadId: "thr1", payload }] })]),
    ["only another message", (s) => ({ id: "thr1", messages: [s.box.messages.get("m1")] })],
  ];
  it.each(INCOMPLETE)("a thread answer with %s permits no request and no write", async (_name, answer) => {
    const s = thread();
    const run = await approve(s, tool);
    s.box.before = (call) => { if (call.path === "/threads/thr1") s.box.nextRead = [Response.json(answer(s))]; };
    refused(s, await run());
    // The answer is complete before the first try, and not before the second one.
    const retry = thread();
    const again = await approve(retry, tool);
    during401(retry, () => { retry.box.before = (call) => { if (call.path === "/threads/thr1") retry.box.nextRead = [Response.json(answer(retry))]; }; });
    refused(retry, await again(), 1);
    const early = thread();
    early.box.before = (call) => { if (call.path === "/threads/thr1") early.box.nextRead = [Response.json(answer(early))]; };
    const r = await CALL[tool](early);
    expect(r.pending).toBeNull();
    refused(early, r);
  });

  it("no write when the thread is gone", async () => {
    const s = thread();
    const run = await approve(s, tool);
    s.box.before = (call) => { if (call.path === "/threads/thr1") s.box.nextRead = [Response.json({}, { status: 404 })]; };
    refused(s, await run());
  });
});

describe("the original message of a forward", () => {
  const TOOL = ["gmail_create_draft", "gmail_send_message", "gmail_update_draft", "gmail_send_draft", "gmail_delete_draft"] as const;
  const forward = { forwardMessageId: "m1", to: [NEW], body: "See", ...P };
  /** The draft of a forward for the tools that need one, and the call. */
  const forwarding = async (tool: (typeof TOOL)[number]) => {
    const s = thread();
    const saved = tool === "gmail_create_draft" || tool === "gmail_send_message" ? null : (await s.approve(await s.gmail.createDraft(s.ctx(), forward))).draft_id!;
    const call = () => ({
      gmail_create_draft: () => s.gmail.createDraft(s.ctx(), forward), gmail_send_message: () => s.gmail.sendMessage(s.ctx(), forward),
      gmail_update_draft: () => s.gmail.updateDraft(s.ctx(), { draftId: saved!, to: [NEW], subject: "Fwd: Fictional budget", body: "x", ...P }),
      gmail_send_draft: () => s.gmail.sendDraft(s.ctx(), { draftId: saved!, ...P }), gmail_delete_draft: () => s.gmail.deleteDraft(s.ctx(), { draftId: saved!, ...P }),
    })[tool]();
    return { s, call, writes: s.box.writes.length };
  };
  it.each(TOOL)("%s: no write when it is gone after the approval, or when a rule then denies its sender", async (tool) => {
    for (const change of ["gone", "denied"] as const) {
      const { s, call, writes } = await forwarding(tool);
      const r = await call();
      s.app.owner.decide(r.pending!.request_id, "allow_once");
      duringToken(s, () => { if (change === "gone") s.box.messages.delete("m1"); else s.rule(`email://addr/${SENDER}`, "deny", "read", "*"); });
      refused(s, await s.check(r.pending!.request_id), writes);
      expect(s.audits().at(-1)).toMatchObject({ note: change === "gone" ? "stale_gmail_request" : "denied" });
    }
  });

  /** What Gmail gives for the original message, when the answer does not say who is in it. */
  const UNKNOWN: Array<[string, object | undefined]> = [
    ["no payload", undefined], ["no headers", { mimeType: "text/plain", body: { size: 0 } }], ["an empty header list", { mimeType: "text/plain", headers: [], body: { size: 0 } }],
    ["no person", { mimeType: "text/plain", headers: [{ name: "Subject", value: "Fictional budget" }], body: { size: 0 } }],
  ];
  describe.each(TOOL)("%s", (tool) => {
    it.each(UNKNOWN)("no request and no write when Gmail gives it with %s", async (_name, payload) => {
      const strip = (s: Setup) => { (s.box.messages.get("m1") as { payload?: unknown }).payload = payload; };
      const early = await forwarding(tool);
      strip(early.s);
      const r = await early.call();
      expect(r.pending).toBeNull();
      refused(early.s, r, early.writes);
      for (const [moment, tries] of [[duringToken, 0], [during401, 1]] as const) {
        const { s, call, writes } = await forwarding(tool);
        const request = await call();
        s.app.owner.decide(request.pending!.request_id, "allow_once");
        moment(s, () => strip(s));
        refused(s, await s.check(request.pending!.request_id), writes + tries);
        expect(s.audits().at(-1)).toMatchObject({ note: "stale_gmail_request", write: { phase: "result", outcome: "failed_before_send" } });
      }
    });
  });
});

describe("a draft without a person", () => {
  const alone = () => { const s = thread(); s.box.drafts.set("dr2", mail("dm2", { Subject: "Alone" }, "x", { threadId: "thr2", labelIds: ["DRAFT"] })); return s; };
  it("is complete: the owner can change it or delete it", async () => {
    const [update, remove] = [alone(), alone()];
    expect(await update.approve(await update.gmail.updateDraft(update.ctx(), { ...email, draftId: "dr2", subject: "Alone" }))).toMatchObject({ written: true });
    expect(await remove.approve(await remove.gmail.deleteDraft(remove.ctx(), { draftId: "dr2", ...P }))).toMatchObject({ written: true });
  });
  it("Trash accepts it as a draft, and refuses a received message without a person", async () => {
    for (const [labelIds, written] of [[["DRAFT"], true], [["INBOX"], false]] as const) {
      const s = thread();
      s.box.messages.set("m5", mail("m5", { Subject: "Alone" }, "x", { threadId: "thr5", labelIds: [...labelIds] }));
      const r = await s.gmail.trashMessage(s.ctx(), { messageId: "m5", ...P });
      if (written) expect(await s.approve(r)).toMatchObject({ written });
      else { expect(r.pending).toBeNull(); refused(s, r); }
    }
  });
});

/** Each moment of the last check: before the first try, and before the try after HTTP 401. The number counts the refused tries. */
const MOMENTS = [["after the approval", duringToken, 0], ["after HTTP 401", during401, 1]] as const;
const setHeader = (s: Setup, box: "messages" | "drafts", id: string, name: string, value: string) => {
  const { headers } = s.box[box].get(id)!.payload;
  s.box[box].get(id)!.payload.headers = [...headers.filter((h) => h.name !== name), { name, value }];
};

describe("a thread answer that names fewer people than the message itself (M41)", () => {
  /** The thread gives `id` with these headers only. The answer for the message or draft itself stays whole. */
  const cut = (s: Setup, id: string, keep: string[]) => {
    s.box.before = (call) => {
      if (call.path !== "/threads/thr1") return;
      const messages = [...s.box.messages.values(), ...s.box.drafts.values()].map((m) => m.id !== id ? m : { ...m, payload: { ...m.payload, headers: m.payload.headers.filter((h) => keep.includes(h.name)) } });
      s.box.nextRead = [Response.json({ id: "thr1", messages })];
    };
  };
  const CASES = (["gmail_send_draft", "gmail_update_draft", "gmail_delete_draft", "gmail_modify_labels", "gmail_trash_message"] as const)
    .flatMap((tool) => [["only the subject", ["Subject"]], ["only the sender", ["Subject", "From", "Message-ID"]]].map(([name, keep]) => [tool, name as string, keep as string[]] as const));
  it.each(CASES)("%s: no request and no write when it gives %s", async (tool, _name, keep) => {
    const id = tool === "gmail_modify_labels" || tool === "gmail_trash_message" ? "m2" : "dm1";
    const early = thread();
    cut(early, id, keep);
    const r = await CALL[tool](early);
    expect(r).toMatchObject({ pending: null, message: expect.stringContaining("cannot find the original message or the whole thread") });
    refused(early, r);
    for (const [name, moment, writes] of MOMENTS) {
      const s = thread();
      const run = await approve(s, tool);
      moment(s, () => cut(s, id, keep));
      refused(s, await run(), writes);
      expect(s.audits().at(-1), name).toMatchObject({ note: "stale_gmail_request" });
    }
  });
  it("a draft send never has the exception for a draft without a person", async () => {
    const s = thread();
    s.box.drafts.set("dr2", mail("dm2", { Subject: "Alone" }, "x", { threadId: "thr2", labelIds: ["DRAFT"] }));
    const r = await s.gmail.sendDraft(s.ctx(), { draftId: "dr2", ...P });
    expect(r).toMatchObject({ pending: null, message: "The draft has no recipient." });
    refused(s, r);
  });
});

describe("an address header that Warden cannot read (M41)", () => {
  const HEADERS = ["From", "To", "Cc", "Bcc", "Reply-To", "Sender", "Delivered-To"];
  it.each(TOOLS)("%s: no request and no write, for each header of another message of the thread", async (tool) => {
    for (const header of HEADERS) {
      const s = thread();
      setHeader(s, "messages", "m1", header, "kim at partner");
      const r = await CALL[tool](s);
      expect(r, header).toMatchObject({ pending: null, message: expect.stringContaining("cannot read every address") });
      refused(s, r);
    }
    for (const [name, moment, writes] of MOMENTS) {
      const s = thread();
      const run = await approve(s, tool);
      moment(s, () => setHeader(s, "messages", "m1", "Cc", "kim at partner"));
      refused(s, await run(), writes);
      expect(s.audits().at(-1), name).toMatchObject({ note: "stale_gmail_request" });
    }
  });
  it.each(["gmail_modify_labels", "gmail_trash_message"] as const)("%s: the same for the message itself, also with an allow rule", async (tool) => {
    for (const header of HEADERS) {
      const s = thread();
      allowAccount(s);
      setHeader(s, "messages", "m2", header, "kim at partner");
      const r = await CALL[tool](s);
      expect(r.pending, header).toBeNull();
      refused(s, r);
    }
  });
  it("two broken headers of one name do not become one that Warden can read", async () => {
    const s = thread();
    s.box.messages.get("m1")!.payload.headers.push({ name: "Delivered-To", value: '"Kim' }, { name: "Delivered-To", value: 'Sample" <kim@partner.example>' });
    const r = await CALL.gmail_modify_labels(s);
    expect(r.pending).toBeNull();
    refused(s, r);
  });
  it("an unusual but valid address is readable, and the rules of its domain count", async () => {
    const make = () => { const s = thread(); setHeader(s, "messages", "m1", "Cc", 'Zo <"user name"@Odd.example>'); return s; };
    const [control, denied] = [make(), make()];
    expect(await control.approve(await CALL.gmail_modify_labels(control))).toMatchObject({ written: true });
    denied.rule("email://domain/odd.example", "deny", "read", "*");
    const r = await CALL.gmail_modify_labels(denied);
    expect(r.pending).toBeNull();
    refused(denied, r);
  });
  it("a group without addresses is readable", async () => {
    const s = thread();
    setHeader(s, "messages", "m1", "To", "undisclosed-recipients:;");
    expect(await s.approve(await CALL.gmail_modify_labels(s))).toMatchObject({ written: true });
  });
});

describe("the deny rules read the same headers as the check for complete people (M44)", () => {
  const ONLY = "only@bad.example";
  const CASES = ["From", "To", "Cc", "Bcc", "Reply-To", "Sender", "Delivered-To"].flatMap((header) => (["gmail_trash_message", "gmail_modify_labels"] as const).map((tool) => [header, tool] as const));
  it.each(CASES)("a deny of the only person, in %s, stops %s", async (header, tool) => {
    const make = () => { const s = thread(); s.box.messages.set("m2", mail("m2", { [header]: ONLY, Subject: "Fictional budget" }, "Text", { threadId: "thr1" })); s.box.drafts.clear(); return s; };
    for (const [resource, op] of [[`email://addr/${ONLY}`, "read"], ["email://domain/bad.example", "*"]] as const) {
      const before = make();
      allowAccount(before);
      before.rule(resource, "deny", op, "*");
      const r = await CALL[tool](before);
      expect(r.pending).toBeNull();
      refused(before, r);
      expect(before.audits().at(-1)).toMatchObject({ note: "denied" });
      for (const [, moment, writes] of MOMENTS) {
        const s = make();
        const run = await approve(s, tool);
        moment(s, () => s.rule(resource, "deny", op, "*"));
        refused(s, await run(), writes);
        expect(s.audits().at(-1)).toMatchObject({ note: "denied" });
      }
    }
    const control = make();
    expect(await control.approve(await CALL[tool](control))).toMatchObject({ written: true });
  });
  it.each(["Reply-To", "Sender", "Delivered-To"])("a denied person in %s of another message of the thread stops each tool", async (header) => {
    for (const tool of TOOLS) {
      const s = thread();
      setHeader(s, "messages", "m1", header, ONLY);
      s.rule(`email://addr/${ONLY}`, "deny", "read", "*");
      const r = await CALL[tool](s);
      expect(r.pending, tool).toBeNull();
      refused(s, r);
      expect(s.audits().at(-1), tool).toMatchObject({ note: "denied" });
    }
  });
});

describe("a forwarded draft that a call names by its message ID (M45)", () => {
  /** The mailbox gives a draft also as a message, as Gmail does. */
  const asMessage = (s: Setup, draftId: string) => { const m = s.box.drafts.get(draftId)!; s.box.messages.set(m.id, m); s.box.drafts.delete(draftId); return m.id; };
  const forwarded = async () => {
    const s = thread();
    const made = await s.approve(await s.gmail.createDraft(s.ctx(), { forwardMessageId: "m1", to: [NEW], body: "See", ...P }));
    expect(made).toMatchObject({ written: true });
    return { s, draftId: made.draft_id! };
  };
  const CHANGES = {
    gmail_modify_labels: (s: Setup, messageId: string) => s.gmail.modifyLabels(s.ctx(), { messageId, addLabels: ["STARRED"], ...P }),
    gmail_trash_message: (s: Setup, messageId: string) => s.gmail.trashMessage(s.ctx(), { messageId, ...P }),
  };
  /** How the draft has its message ID: from the first save, from a change by Warden, or from an edit in Gmail that Warden did not see. */
  const VERSIONS: Array<[string, (s: Setup, draftId: string) => Promise<string>]> = [
    ["a new draft", async (s, draftId) => asMessage(s, draftId)],
    ["a draft that Warden changed", async (s, draftId) => {
      expect(await s.approve(await s.gmail.updateDraft(s.ctx(), { draftId, to: [NEW], subject: "Fwd: Fictional budget", body: "x", ...P }))).toMatchObject({ written: true });
      return asMessage(s, draftId);
    }],
    ["a draft that the owner changed in Gmail", async (s, draftId) => { s.box.drafts.set(draftId, { ...s.box.drafts.get(draftId)!, id: "edited1" }); return asMessage(s, draftId); }],
  ];
  const CASES = (Object.keys(CHANGES) as Array<keyof typeof CHANGES>).flatMap((tool) => VERSIONS.map(([name, version]) => [tool, name, version] as const));
  it.each(CASES)("%s on %s: the original message must exist, and its people count", async (tool, _name, version) => {
    const make = async () => { const { s, draftId } = await forwarded(); const id = await version(s, draftId); return { s, id, writes: s.box.writes.length }; };
    const control = await make();
    expect(await control.s.approve(await CHANGES[tool](control.s, control.id))).toMatchObject({ written: true });
    const CHANGE = { gone: (s: Setup) => { s.box.messages.delete("m1"); }, denied: (s: Setup) => { s.rule(`email://addr/${SENDER}`, "deny", "read", "*"); } };
    for (const [kind, change] of Object.entries(CHANGE)) {
      const early = await make();
      change(early.s);
      const r = await CHANGES[tool](early.s, early.id);
      expect(r.pending).toBeNull();
      refused(early.s, r, early.writes);
      for (const [, moment, tries] of MOMENTS) {
        const { s, id, writes } = await make();
        const request = await CHANGES[tool](s, id);
        s.app.owner.decide(request.pending!.request_id, "allow_once");
        moment(s, () => change(s));
        refused(s, await s.check(request.pending!.request_id), writes + tries);
        expect(s.audits().at(-1)).toMatchObject({ note: kind === "gone" ? "stale_gmail_request" : "denied" });
      }
    }
  });
  it("an email that went out needs its original message too (M54)", async () => {
    for (const tool of Object.keys(CHANGES) as Array<keyof typeof CHANGES>) {
      const { s, draftId } = await forwarded();
      const sent = await s.approve(await s.gmail.sendDraft(s.ctx(), { draftId, ...P }));
      const writes = s.box.writes.length;
      s.box.messages.delete("m1");
      const r = await CHANGES[tool](s, sent.message_id!);
      expect(r).toMatchObject({ pending: null, message: expect.stringContaining("cannot find the original message or the whole thread") });
      refused(s, r, writes);
    }
  });
  it("a reply draft of the owner needs the message that it answers, as for the draft tools", async () => {
    for (const tool of Object.keys(CHANGES) as Array<keyof typeof CHANGES>) {
      const s = thread();
      const id = asMessage(s, "dr1");
      s.box.messages.delete("m2");
      const r = await CHANGES[tool](s, id);
      expect(r.pending).toBeNull();
      refused(s, r);
    }
  });
});

describe("the sender of a new email is a person of the change (M48)", () => {
  /** The account address is in no recipient, no thread and no old version of the draft. Only the new From names it. */
  const make = () => {
    const s = setup();
    s.box.messages.clear(); s.box.drafts.clear();
    s.box.drafts.set("dr1", mail("dm1", { From: "other@salvor.example", To: TARGET, Subject: "Old" }, "Old", { threadId: "thr2", labelIds: ["DRAFT"] }));
    return s;
  };
  const COMPOSED = ["gmail_create_draft", "gmail_send_message", "gmail_update_draft"] as const;
  const given = { to: [TARGET], subject: "New", body: "Body", ...P };
  const call = (s: Setup, tool: (typeof COMPOSED)[number]) => ({
    gmail_create_draft: () => s.gmail.createDraft(s.ctx(), given), gmail_send_message: () => s.gmail.sendMessage(s.ctx(), given),
    gmail_update_draft: () => s.gmail.updateDraft(s.ctx(), { ...given, draftId: "dr1" }),
  })[tool]();
  /** A deny of reads stops each tool. A deny of a write names the operation of the tool, or all operations. */
  const CASES = COMPOSED.flatMap((tool) => (["read", "*", ...(tool === "gmail_create_draft" ? ["create"] as const : tool === "gmail_update_draft" ? ["update"] as const : [])] as RuleOperation[]).map((op) => [tool, op] as const));

  it.each(CASES)("%s: a deny of %s on the account address stops it at each moment, also with allow rules", async (tool, op) => {
    for (const allowed of [false, true]) {
      const early = make();
      if (allowed) allowAccount(early);
      early.rule(`email://addr/${OWNER}`, "deny", op);
      const r = await call(early, tool);
      expect(r).toMatchObject({ pending: null, message: null });
      refused(early, r);
      // The address of the account is known, so Warden needs no request to Gmail for this answer.
      expect(early.box.calls).toEqual([]);
      expect(early.audits().at(-1)).toMatchObject({ note: "denied" });
    }
    for (const [name, moment, writes] of [["before check_request", (_s: Setup, change: () => void) => change(), 0], ...MOMENTS] as const) {
      const s = make();
      if (tool === "gmail_create_draft") askDrafts(s);
      const r = await call(s, tool);
      s.app.owner.decide(r.pending!.request_id, "allow_once");
      moment(s, () => { allowAccount(s); s.rule(`email://addr/${OWNER}`, "deny", op); });
      refused(s, await s.check(r.pending!.request_id), writes);
      expect(s.audits().at(-1), name).toMatchObject({ note: "denied" });
    }
  });
  it.each([["gmail_create_draft", "create"], ["gmail_update_draft", "update"]] as const)("%s: a deny that comes during the write of an allowed change stops it", async (tool, op) => {
    for (const [, moment, writes] of MOMENTS) {
      const s = make();
      await savedByWarden(s);
      s.rule("email:work:*", "allow", op);
      moment(s, () => s.rule(`email://addr/${OWNER}`, "deny", "read"));
      const r = await call(s, tool);
      expect(r.pending).toBeNull();
      refused(s, r, writes);
      expect(s.audits().at(-1)).toMatchObject({ note: "denied" });
    }
  });
  it("an exact allow rule still works, and an ask rule on the account address does not count", async () => {
    for (const [tool, op] of [["gmail_create_draft", "create"], ["gmail_update_draft", "update"]] as const) {
      const s = make();
      await savedByWarden(s);
      s.rule("email:work:*", "allow", op);
      s.rule(`email://addr/${OWNER}`, "ask", "*");
      expect(await call(s, tool)).toMatchObject({ written: true, pending: null });
    }
  });
});

describe("a draft or an earlier forward as the source of a new email (M49)", () => {
  const asMessage = (s: Setup, draftId: string) => { const m = s.box.drafts.get(draftId)!; s.box.messages.set(m.id, m); return m.id; };
  const COMPOSE = {
    gmail_create_draft: (s: Setup, input: object) => s.gmail.createDraft(s.ctx(), { to: [NEW], body: "See", ...P, ...input }),
    gmail_send_message: (s: Setup, input: object) => s.gmail.sendMessage(s.ctx(), { to: [NEW], body: "See", ...P, ...input }),
  };
  const TOOL = Object.keys(COMPOSE) as Array<keyof typeof COMPOSE>;
  const SAVED = { forward: { forwardMessageId: "m1" }, reply: { replyToMessageId: "m2" } };
  /** A saved draft of Warden, that the mailbox gives as a message too. */
  const saved = async (kind: keyof typeof SAVED) => {
    const s = thread();
    s.box.drafts.clear();
    const made = await s.approve(await COMPOSE.gmail_create_draft(s, SAVED[kind]));
    expect(made).toMatchObject({ written: true });
    return { s, draftId: made.draft_id!, id: asMessage(s, made.draft_id!), writes: s.box.writes.length };
  };
  const CASES = TOOL.flatMap((tool) => (["forward", "reply"] as const).flatMap((kind) => (["forwardMessageId", "replyToMessageId"] as const).map((field) => [tool, kind, field] as const)));
  it.each(CASES)("%s refuses a saved %s draft in %s", async (tool, kind, field) => {
    const plain = await saved(kind);
    const r = await COMPOSE[tool](plain.s, { [field]: plain.id });
    expect(r).toMatchObject({ pending: null, message: expect.stringContaining("cannot reply to or forward an unsent draft") });
    refused(plain.s, r, plain.writes);
    expect(plain.s.audits().at(-1)).toMatchObject({ note: "draft_source" });
    // With allow rules, and with a deny on the original sender. The answer then says nothing.
    const denied = await saved(kind);
    allowAccount(denied.s);
    denied.s.rule(`email://addr/${kind === "forward" ? SENDER : TARGET}`, "deny", "read", "*");
    const stopped = await COMPOSE[tool](denied.s, { [field]: denied.id });
    expect(stopped).toMatchObject({ pending: null, message: null });
    refused(denied.s, stopped, denied.writes);
    expect(denied.s.audits().at(-1)).toMatchObject({ note: "denied" });
  });
  it.each(TOOL)("%s refuses a reply draft that the call names with its thread, and a draft that the owner made", async (tool) => {
    const s = thread();
    asMessage(s, "dr1");
    s.box.drafts.clear();
    for (const input of [{ replyToMessageId: "dm1", threadId: "thr1" }, { forwardMessageId: "dm1" }]) {
      const r = await COMPOSE[tool](s, input);
      expect(r).toMatchObject({ pending: null, message: expect.stringContaining("cannot reply to or forward an unsent draft") });
      refused(s, r);
    }
  });

  /** One step of a chain: how the email goes out, and what it does with the email of the step before. */
  type Step = "draft" | "direct" | "direct reply";
  /** The last sent message of a chain that starts with a forward of m1. */
  const sentForward = async (steps: readonly Step[] = ["draft"]) => {
    const s = thread();
    s.box.drafts.clear();
    let id = "m1";
    for (const step of steps) {
      if (step === "draft") {
        const draft = await s.approve(await COMPOSE.gmail_create_draft(s, { forwardMessageId: id }));
        id = (await s.approve(await s.gmail.sendDraft(s.ctx(), { draftId: draft.draft_id!, ...P }))).message_id!;
        // Gmail gives each sent message a Message-ID.
        s.box.messages.get(id)!.payload.headers.push({ name: "Message-ID", value: `<${id}@mail.example>` });
      } else id = (await s.approve(await COMPOSE.gmail_send_message(s, step === "direct" ? { forwardMessageId: id } : { replyToMessageId: id }))).message_id!;
    }
    expect(s.box.messages.get(id)!.labelIds).toEqual(["SENT"]);
    return { s, id, writes: s.box.writes.length };
  };
  const CHAINS: Array<[string, readonly Step[]]> = [
    ["a sent forward", ["draft"]], ["a forward of a sent forward", ["draft", "draft"]],
    ["a direct forward (M51)", ["direct"]], ["a direct forward of a direct forward (M51)", ["direct", "direct"]], ["a direct reply to a direct forward (M51)", ["direct", "direct reply"]],
    ["a direct forward of a sent draft (M51)", ["draft", "direct"]], ["a sent draft that forwards a direct forward (M51)", ["direct", "draft"]],
    ["a chain of direct, draft and direct (M51)", ["direct", "draft", "direct"]], ["a chain of draft, direct and draft (M51)", ["draft", "direct", "draft"]],
  ];
  const SOURCES = TOOL.flatMap((tool) => CHAINS.flatMap(([name, steps]) => (["forward", "reply", "thread"] as const).map((how) => [tool, name, how, steps] as const)));
  it.each(SOURCES)("%s: the original sender of %s counts, by %s", async (tool, _name, how, steps) => {
    const input = (s: Setup, id: string) => how === "forward" ? { forwardMessageId: id } : how === "reply" ? { replyToMessageId: id } : { threadId: s.box.messages.get(id)!.threadId };
    const control = await sentForward(steps);
    expect(await control.s.approve(await COMPOSE[tool](control.s, input(control.s, control.id)))).toMatchObject({ written: true });
    const deny = (s: Setup) => { s.rule(`email://addr/${SENDER}`, "deny", "read", "*"); };
    const early = await sentForward(steps);
    allowAccount(early.s);
    deny(early.s);
    const r = await COMPOSE[tool](early.s, input(early.s, early.id));
    expect(r).toMatchObject({ pending: null, message: null });
    refused(early.s, r, early.writes);
    for (const [name, moment, tries] of MOMENTS) {
      const { s, id, writes } = await sentForward(steps);
      const request = await COMPOSE[tool](s, input(s, id));
      s.app.owner.decide(request.pending!.request_id, "allow_once");
      moment(s, () => deny(s));
      refused(s, await s.check(request.pending!.request_id), writes + tries);
      expect(s.audits().at(-1), name).toMatchObject({ note: "denied" });
    }
  });
  it.each(["gmail_modify_labels", "gmail_trash_message"] as const)("%s on a draft of the owner in the thread of a direct forward: the original sender counts (M51)", async (tool) => {
    const make = async () => {
      const { s, id, writes } = await sentForward(["direct"]);
      s.box.messages.set("own1", mail("own1", { From: OWNER, To: NEW, Subject: "Fwd: Fictional budget", "In-Reply-To": `<${id}@mail.example>` }, "More", { threadId: s.box.messages.get(id)!.threadId, labelIds: ["DRAFT"] }));
      const call = () => tool === "gmail_trash_message" ? s.gmail.trashMessage(s.ctx(), { messageId: "own1", ...P }) : s.gmail.modifyLabels(s.ctx(), { messageId: "own1", addLabels: ["STARRED"], ...P });
      return { s, call, writes };
    };
    const control = await make();
    expect(await control.s.approve(await control.call())).toMatchObject({ written: true });
    const { s, call, writes } = await make();
    s.rule(`email://addr/${SENDER}`, "deny", "read", "*");
    const r = await call();
    expect(r.pending).toBeNull();
    refused(s, r, writes);
    expect(s.audits().at(-1)).toMatchObject({ note: "denied" });
  });
  describe("a label change and Trash on an email that went out (M54)", () => {
    const CHANGES = {
      gmail_modify_labels: (s: Setup, messageId: string) => s.gmail.modifyLabels(s.ctx(), { messageId, addLabels: ["STARRED"], ...P }),
      gmail_trash_message: (s: Setup, messageId: string) => s.gmail.trashMessage(s.ctx(), { messageId, ...P }),
    };
    const TARGETS = CHAINS.filter(([name]) => ["a sent forward", "a direct forward (M51)", "a direct reply to a direct forward (M51)", "a chain of direct, draft and direct (M51)"].includes(name));
    /** What happens to the first original message, and the note of the audit entry after the approval. */
    const EVENTS: Array<[string, (s: Setup) => void, string]> = [
      ["a rule denies its original sender", (s) => { s.rule(`email://addr/${SENDER}`, "deny", "read", "*"); }, "denied"],
      ["its original message is gone", (s) => { s.box.messages.delete("m1"); }, "stale_gmail_request"],
    ];
    const CASES = (Object.keys(CHANGES) as Array<keyof typeof CHANGES>).flatMap((tool) => TARGETS.flatMap(([name, steps]) => EVENTS.map(([event, change, note]) => [tool, name, event, steps, change, note] as const)));
    it.each(CASES)("%s on %s stops at each moment when %s", async (tool, _name, _event, steps, change, note) => {
      const control = await sentForward(steps);
      expect(await control.s.approve(await CHANGES[tool](control.s, control.id))).toMatchObject({ written: true });
      const early = await sentForward(steps);
      change(early.s);
      const r = await CHANGES[tool](early.s, early.id);
      expect(r.pending).toBeNull();
      refused(early.s, r, early.writes);
      for (const [name, moment, tries] of MOMENTS) {
        const { s, id, writes } = await sentForward(steps);
        const request = await CHANGES[tool](s, id);
        s.app.owner.decide(request.pending!.request_id, "allow_once");
        moment(s, () => change(s));
        refused(s, await s.check(request.pending!.request_id), writes + tries);
        expect(s.audits().at(-1), name).toMatchObject({ note, write: { phase: "result", outcome: "failed_before_send" } });
      }
    });
    it.each(TARGETS.flatMap(([name, steps]) => EVENTS.map(([event, change, note]) => [name, event, steps, change, note] as const)))("an exact allow rule permits no label change on %s when %s", async (_name, _event, steps, change, note) => {
      const make = async () => { const made = await sentForward(steps); made.s.rule("email:work:*", "allow", "move"); return made; };
      /** Runs `change` in the token request with this number. The number of all requests comes back. */
      const atToken = (s: Setup, number: number, act: () => void) => {
        const fresh = s.app.googleTokens.fresh.bind(s.app.googleTokens);
        const count = { calls: 0 };
        vi.spyOn(s.app.googleTokens, "fresh").mockImplementation(async (id) => { if (++count.calls === number) act(); return fresh(id); });
        return count;
      };
      const control = await make();
      const tokens = atToken(control.s, 0, () => {});
      expect(await CHANGES.gmail_modify_labels(control.s, control.id)).toMatchObject({ written: true, pending: null });
      // Without an approval, the reads before the write are in the same call. The last token request is the one of the write.
      const duringWriteToken = (s: Setup, act: () => void) => { atToken(s, tokens.calls, act); };
      const early = await make();
      change(early.s);
      const r = await CHANGES.gmail_modify_labels(early.s, early.id);
      expect(r.pending).toBeNull();
      refused(early.s, r, early.writes);
      for (const [name, moment, tries] of [["during the token request of the write", duringWriteToken, 0], ["after HTTP 401", during401, 1]] as const) {
        const { s, id, writes } = await make();
        moment(s, () => change(s));
        const late = await CHANGES.gmail_modify_labels(s, id);
        expect(late.pending, name).toBeNull();
        refused(s, late, writes + tries);
        expect(s.audits().at(-1), name).toMatchObject({ note, write: { phase: "result", outcome: "failed_before_send" } });
      }
    });
  });
  it.each([["sent", "draft"], ["direct", "direct"]] as const)("a draft that forwards a %s forward has the first original message too", async (_name, step) => {
    const { s, id } = await sentForward([step]);
    const draft = await s.approve(await COMPOSE.gmail_create_draft(s, { forwardMessageId: id }));
    const writes = s.box.writes.length;
    s.rule(`email://addr/${SENDER}`, "deny", "read", "*");
    const r = await s.gmail.sendDraft(s.ctx(), { draftId: draft.draft_id!, ...P });
    expect(r.pending).toBeNull();
    refused(s, r, writes);
    expect(s.audits().at(-1)).toMatchObject({ note: "denied" });
  });
});

describe("a person that only the exact bytes of a draft name (M41)", () => {
  it.each(["Sender", "Delivered-To"])("the thread must name the address in %s too, at each moment", async (header) => {
    const only = "only@raw.example";
    const make = () => {
      const s = thread();
      const draft = s.box.drafts.get("dr1")!;
      s.box.rawDrafts.set("dr1", rawOf({ ...draft, payload: { ...draft.payload, headers: [...draft.payload.headers, { name: header, value: only }] } }));
      return s;
    };
    /** The thread names the address, and the full answer for the draft does not. */
    const complete = (s: Setup) => {
      s.box.before = (call) => {
        if (call.path !== "/threads/thr1") return;
        const draft = s.box.drafts.get("dr1")!;
        s.box.nextRead = [Response.json({ id: "thr1", messages: [...s.box.messages.values(), { ...draft, payload: { ...draft.payload, headers: [...draft.payload.headers, { name: header, value: only }] } }] })];
      };
    };
    const early = make();
    const r = await CALL.gmail_send_draft(early);
    expect(r).toMatchObject({ pending: null, message: expect.stringContaining("cannot find the original message or the whole thread") });
    refused(early, r);
    const control = make();
    complete(control);
    expect(await control.approve(await CALL.gmail_send_draft(control))).toMatchObject({ written: true });
    for (const [name, moment, writes] of MOMENTS) {
      const s = make();
      complete(s);
      const run = await approve(s, "gmail_send_draft");
      moment(s, () => { s.box.before = undefined; });
      refused(s, await run(), writes);
      expect(s.audits().at(-1), name).toMatchObject({ note: "stale_gmail_request" });
    }
  });
});

describe("an original message that Warden records during another change (M65)", () => {
  /**
   * The first agent forwards m1 directly. Gmail has the sent message, but its answer to Warden waits until `record`. The second agent
   * works with that message, or with another message of its thread. A rule denies the sender of m1 to the second agent only.
   */
  const concurrent = async (denied: boolean) => {
    const s = thread();
    const second = { agent: s.app.agents.add("codex", { approvalMode: "owner" }).agent, approver: new FakeApprover("elicitation") };
    if (denied) s.rule(`email://addr/${SENDER}`, "deny", "*", "codex");
    const first = await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "m1", to: [NEW], body: "See", ...P });
    s.app.owner.decide(first.pending!.request_id, "allow_once");
    let release!: () => void; let arrived!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const sent = new Promise<void>((resolve) => { arrived = resolve; });
    s.box.before = async (call) => {
      if (call.path !== "/messages/send") return;
      s.box.before = undefined;
      const header = (id: string) => ({ From: OWNER, To: NEW, Subject: "Fwd: Fictional budget", "Message-ID": `<${id}@mail.example>` });
      s.box.messages.set("sent1", mail("sent1", header("sent1"), "Forwarded", { threadId: "fwd1", labelIds: ["SENT"] }));
      s.box.messages.set("answer1", mail("answer1", { ...header("answer1"), From: NEW, To: OWNER }, "Thanks", { threadId: "fwd1" }));
      arrived();
      await held;
      s.box.nextWrite.unshift(Response.json({ id: "sent1", threadId: "fwd1", labelIds: ["SENT"] }));
    };
    const running = s.check(first.pending!.request_id);
    await sent;
    let recorded = false;
    const record = async () => {
      if (recorded) return;
      recorded = true;
      release();
      expect(await running).toMatchObject({ written: true, message_id: "sent1" });
    };
    return { s, second, record, writes: s.box.writes.length, check: (r: GmailResponse) => s.app.warden.checkRequest(second, r.pending!.request_id) };
  };
  type Concurrent = Awaited<ReturnType<typeof concurrent>>;
  const SECOND: Array<[string, RuleOperation | null, (c: Concurrent) => Promise<GmailResponse>]> = [
    ...([["a forward", { forwardMessageId: "sent1" }], ["a reply", { replyToMessageId: "sent1" }], ["a reply to another message of the thread", { replyToMessageId: "answer1" }]] as const).flatMap(([name, source]): typeof SECOND => [
      [`gmail_send_message, ${name}`, null, ({ s, second }) => s.gmail.sendMessage(second, { to: [NEW], body: "See", ...source, ...P })],
      [`gmail_create_draft, ${name}`, "create", ({ s, second }) => s.gmail.createDraft(second, { to: [NEW], body: "See", ...source, ...P })],
    ]),
    ...(["sent1", "answer1"] as const).flatMap((messageId): typeof SECOND => [
      [`gmail_modify_labels on ${messageId}`, "move", ({ s, second }) => s.gmail.modifyLabels(second, { messageId, addLabels: ["STARRED"], ...P })],
      [`gmail_trash_message on ${messageId}`, null, ({ s, second }) => s.gmail.trashMessage(second, { messageId, ...P })],
    ]),
  ];
  const duringPurpose = ({ s, record }: Concurrent) => {
    vi.spyOn(s.app.resolver, "checkPurpose").mockImplementationOnce(async () => { await record(); return { fit: 0.9, model: "stub-model" }; });
  };
  const refresh401 = ({ s, record }: Concurrent) => {
    s.box.nextWrite = [401];
    vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => { await record(); });
  };
  /** The own writes of the second call come after the send of the first one. */
  const stopped = (c: Concurrent, r: { written?: boolean; status: string }, tries = 0) => {
    refused(c.s, r, c.writes + tries);
    expect(c.s.audits().at(-1)).toMatchObject({ note: "denied" });
  };

  it.each(SECOND)("%s: works without a deny rule", async (_name, _op, call) => {
    const c = await concurrent(false);
    const r = await call(c);
    await c.record();
    c.s.app.owner.decide(r.pending!.request_id, "allow_once");
    expect(await c.check(r)).toMatchObject({ written: true });
  });
  it.each(SECOND)("%s: a record during the purpose check gives no request", async (_name, _op, call) => {
    const c = await concurrent(true);
    duringPurpose(c);
    const r = await call(c);
    expect(r).toMatchObject({ pending: null, message: null });
    stopped(c, r);
    expect(c.second.approver.prompts).toEqual([]);
  });
  it.each(SECOND)("%s: a record before the approval, or during the last reads, stops the change", async (_name, _op, call) => {
    for (const moment of ["before the approval", "during the last reads"]) {
      const c = await concurrent(true);
      const r = await call(c);
      expect(r.pending).not.toBeNull();
      if (moment === "before the approval") await c.record();
      else c.s.box.before = async (request) => { if (request.method === "GET") await c.record(); };
      c.s.app.owner.decide(r.pending!.request_id, "allow_once");
      stopped(c, await c.check(r));
      expect(c.s.state(r), moment).toBe("denied");
    }
  });
  it.each(SECOND)("%s: a record before the form comes again closes the request", async (_name, _op, call) => {
    const c = await concurrent(true);
    const r = await call(c);
    await c.record();
    const forms = c.second.approver.prompts.length;
    stopped(c, await c.check(r));
    expect(c.second.approver.prompts).toHaveLength(forms);
    expect(c.s.state(r)).toBe("denied");
  });
  it.each(SECOND)("%s: a record during the token refresh after HTTP 401 stops the second try", async (_name, _op, call) => {
    const c = await concurrent(true);
    const r = await call(c);
    c.s.app.owner.decide(r.pending!.request_id, "allow_once");
    refresh401(c);
    stopped(c, await c.check(r), 1);
    expect(c.s.state(r)).toBe("denied");
  });
  it.each(SECOND.filter(([, op]) => op !== null))("%s: the same with an exact allow rule for the account", async (_name, op, call) => {
    // The text of an original message is in the new email, so a rule must allow the read of it too.
    const allow = ({ s }: Concurrent) => { for (const operation of ["read", op!] as const) s.rule("email:work:*", "allow", operation, "codex"); };
    const control = await concurrent(false);
    allow(control);
    expect(await call(control)).toMatchObject({ written: true, pending: null });
    await control.record();
    for (const [moment, tries] of [[duringPurpose, 0], [refresh401, 1]] as const) {
      const c = await concurrent(true);
      allow(c);
      moment(c);
      const r = await call(c);
      expect(r.pending).toBeNull();
      stopped(c, r, tries);
    }
  });
  it("a draft that the first agent saves during the change of the second one counts by its draft ID and its thread", async () => {
    const audit = (s: Setup, args: Record<string, unknown>) => s.app.audit.append({ ...s.audits().at(-1)!, args: { account: "work", written: true, forward_message_id: "m1", ...args } });
    for (const args of [{ draft_id: "dr1" }, { thread_id: "own1" }]) {
      const s = thread();
      s.box.drafts.set("dr1", mail("dm1", { From: OWNER, To: NEW, Subject: "Fwd: Fictional budget" }, "Draft", { threadId: "own1", labelIds: ["DRAFT"] }));
      const r = await s.gmail.deleteDraft(s.ctx(), { draftId: "dr1", ...P });
      s.rule(`email://addr/${SENDER}`, "deny", "*");
      s.app.owner.decide(r.pending!.request_id, "allow_once");
      audit(s, args);
      refused(s, await s.check(r.pending!.request_id));
      expect(s.audits().at(-1)).toMatchObject({ note: "denied" });
    }
  });
});
