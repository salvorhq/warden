import { describe, expect, it } from "vitest";
import { gmailPromptText } from "../src/approvals/elicitation.js";
import { GMAIL_MODIFY, GMAIL_READONLY } from "../src/google/oauth.js";
import { GMAIL_REQUEST_ITEM } from "../src/messages/types.js";
import type { GmailResponse } from "../src/gmail/flow.js";
import { type ApprovalPrompt } from "../src/types.js";
import { FakeApprover } from "./helpers.js";
import { mail, parseRaw, type StoredMail } from "./helpers/fake-gmail-write.js";
import { askDrafts, P, CALLS, question, savedByWarden, setup, type Setup, textPayload, TOOLS } from "./helpers/gmail-setup.js";

const HTML_DRAFT = "The owner can send it from Gmail.";
/** The owner must answer, also with an exact allow rule, and the approval says why. Then the change works. */
const asksPartial = async (s: Setup, r: GmailResponse, why: string) => {
  expect(r).toMatchObject({ status: "ok", written: false, pending: expect.anything() });
  expect(s.box.writes).toEqual([]);
  expect(question(s, r)).toMatch(new RegExp(`^Not complete: This does not show the whole .*${why}.*Look at it in Gmail`, "m"));
  expect(await s.approve(r)).toMatchObject({ written: true });
  expect(s.box.writes).toHaveLength(1);
};

describe("each tool asks, then does the approved change one time", () => {
  // A new draft sends nothing, so it is the exception (gmail-new-draft.test.ts).
  it.each(TOOLS.filter((tool) => tool !== "gmail_create_draft"))("%s asks by default and changes nothing before the approval", async (tool) => {
    const s = setup();
    const r = await CALLS[tool](s);
    expect(r).toMatchObject({ status: "ok", source: "gmail", account: "work", written: false, draft_id: null, message_id: null });
    expect(r.pending).not.toBeNull();
    expect(s.box.writes).toEqual([]);
    s.app.owner.decide(r.pending!.request_id, "deny");
    expect(await s.check(r.pending!.request_id)).toMatchObject({ status: "not_available", written: false });
    expect(s.box.writes).toEqual([]);
  });

  it("creates a draft from the stored content", async () => {
    const s = setup();
    askDrafts(s);
    const r = await s.gmail.createDraft(s.ctx(), { to: ["Kim <kim@partner.example>"], cc: ["cc@third.example"], bcc: ["bcc@third.example"], subject: "Olá", body: "One\nTwo", ...P });
    const done = await s.approve(r);
    expect(done).toMatchObject({ status: "ok", written: true, draft_id: expect.any(String), message_id: "new1" });
    expect(s.box.writes.map((c) => [c.method, c.path, c.token])).toEqual([["POST", "/drafts", "Bearer at-fictional"]]);
    const sent = parseRaw((s.box.writes[0]!.body!.message as { raw: string }).raw);
    expect(sent.headers).toMatchObject({ From: "alex@salvor.example", To: "kim@partner.example", Cc: "cc@third.example", Bcc: "bcc@third.example", Subject: "Olá" });
    expect(sent.body).toBe("One\nTwo");
    expect(s.box.sends).toEqual([]);
  });

  it("updates a draft and keeps its thread", async () => {
    const s = setup();
    expect(await s.approve(await CALLS.gmail_update_draft(s))).toMatchObject({ status: "ok", written: true, draft_id: "dr1", thread_id: "thr2" });
    expect(s.box.writes.map((c) => [c.method, c.path])).toEqual([["PUT", "/drafts/dr1"]]);
    expect((s.box.writes[0]!.body!.message as { threadId: string }).threadId).toBe("thr2");
  });

  it("deletes a draft, sends a draft, changes labels and moves a message to Trash", async () => {
    const s = setup();
    expect(await s.approve(await CALLS.gmail_modify_labels(s))).toMatchObject({ written: true, message_id: "msg1", label_ids: ["UNREAD"] });
    expect(await s.approve(await CALLS.gmail_trash_message(s))).toMatchObject({ written: true, message_id: "msg1", label_ids: ["TRASH"] });
    expect(await s.approve(await CALLS.gmail_send_draft(s))).toMatchObject({ written: true, message_id: "sent1", thread_id: "thr2", label_ids: ["SENT"] });
    expect(s.box.messages.has("dm1")).toBe(false);
    expect(s.box.messages.get("sent1")).toMatchObject({ threadId: "thr2", labelIds: ["SENT"] });
    s.box.drafts.set("dr2", mail("dm2", { To: "kim@partner.example", Subject: "Second" }, "x"));
    expect(await s.approve(await s.gmail.deleteDraft(s.ctx(), { draftId: "dr2", ...P }))).toMatchObject({ written: true, draft_id: "dr2" });
    expect(s.box.writes.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /messages/msg1/modify", "POST /messages/msg1/trash", "POST /drafts/send", "DELETE /drafts/dr2"]);
    // There is no request that deletes a message for good.
    expect(s.box.calls.some((c) => c.method === "DELETE" && c.path.startsWith("/messages"))).toBe(false);
  });

  it("the form of the client can approve, and the result comes in the first answer", async () => {
    const s = setup({ approvalMode: "client" });
    const yes = new FakeApprover("elicitation", (p: ApprovalPrompt) => ({ kind: "answered", answers: { [p.items[0]!.uri]: "allow_once" } }));
    expect(await CALLS.gmail_send_message(s, yes)).toMatchObject({ status: "ok", written: true, pending: null, message_id: "new1" });
    expect(s.box.sends).toHaveLength(1);
  });

  it("tells the agent nothing about the mailbox", async () => {
    const s = setup();
    const answers = [];
    for (const tool of ["gmail_send_draft", "gmail_trash_message"] as const) { const r = await CALLS[tool](s); answers.push(r, await s.approve(r)); }
    const text = JSON.stringify(answers);
    for (const secret of ["kim@", "sam@", "hidden@", "Draft subject", "Fictional budget", "Line one", "fictional numbers"]) expect(text).not.toContain(secret);
  });
});

describe("reply and forward", () => {
  const sentMail = (s: Setup) => ({ ...parseRaw(s.box.sends[0]!.body!.raw as string), threadId: s.box.sends[0]!.body!.threadId });

  it("a reply sets the recipient, the subject, the thread and the threading headers", async () => {
    const s = setup();
    await s.approve(await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "email://work/msg/msg1", body: "Here they are.", ...P }));
    const sent = sentMail(s);
    expect(sent.threadId).toBe("thr1");
    expect(sent.headers).toMatchObject({ To: "kim@partner.example", Subject: "Re: Fictional budget", "In-Reply-To": "<orig-1@partner.example>", References: "<root-1@partner.example> <orig-1@partner.example>" });
    expect(sent.headers.Cc).toBeUndefined();
    expect(sent.body).toBe("Here they are.");
  });

  it("a thread ID replies to the newest message that is not a draft", async () => {
    const s = setup();
    s.box.messages.set("msg2", mail("msg2", { From: "sam@partner.example", To: "alex@salvor.example", Subject: "Re: Fictional budget", "Message-ID": "<second@partner.example>" }, "Later", { threadId: "thr1" }));
    s.box.drafts.set("drX", mail("dmX", { To: "x@third.example" }, "unsent", { threadId: "thr1", labelIds: ["DRAFT"] }));
    await s.approve(await s.gmail.sendMessage(s.ctx(), { threadId: "thr1", body: "ok", ...P }));
    expect(sentMail(s).headers).toMatchObject({ To: "sam@partner.example", Subject: "Re: Fictional budget", "In-Reply-To": "<second@partner.example>" });
  });

  it("reply headers of the agent never reach an email, and never a draft", async () => {
    // The server drops an unknown field. The flow does not read it either.
    const headers = { inReplyTo: "<orig-1@partner.example>", references: ["<root-1@partner.example>", "<orig-1@partner.example>"] };
    for (const tool of ["sendMessage", "createDraft"] as const) {
      const s = setup();
      askDrafts(s);
      const r = await s.gmail[tool](s.ctx(), { to: ["sam@partner.example"], subject: "Fictional budget", body: "ok", ...headers, ...P });
      expect(question(s, r)).toContain(tool === "sendMessage" ? "Send a new email." : "Save a new draft.");
      expect(question(s, r)).not.toContain("Reply to message");
      await s.approve(r);
      const { body } = s.box.writes[0]!;
      const source = Buffer.from((tool === "sendMessage" ? body!.raw : (body!.message as { raw: string }).raw) as string, "base64url").toString();
      expect(source).not.toMatch(/In-Reply-To|References|partner\.example>/);
      // With the original message, Warden sets its own values.
      const reply = setup();
      await reply.approve(await reply.gmail[tool](reply.ctx(), { replyToMessageId: "msg1", body: "ok", inReplyTo: "<other@bad.example>", references: ["<other@bad.example>"], ...P } as Parameters<Setup["gmail"]["sendMessage"]>[1]));
      const sent = JSON.stringify(reply.box.writes[0]!.body).match(/"raw":"([^"]+)"/)![1]!;
      expect(parseRaw(sent).headers).toMatchObject({ "In-Reply-To": "<orig-1@partner.example>", References: "<root-1@partner.example> <orig-1@partner.example>" });
    }
  });

  it("refuses a reply or a forward whose original message or thread is unknown", async () => {
    for (const input of [{ replyToMessageId: "gone" }, { forwardMessageId: "gone" }, { threadId: "gone" }]) for (const tool of ["sendMessage", "createDraft"] as const) {
      const s = setup();
      s.rule("email:work:*", "allow", "create");
      expect(await s.gmail[tool](s.ctx(), { ...input, to: ["new@third.example"], body: "x", ...P })).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(s.box.writes).toEqual([]);
    }
  });

  it("a forward adds the original text and headers, and names the attachments that stay behind", async () => {
    const s = setup();
    const original = s.box.messages.get("msg1")!;
    const text = original.payload;
    original.payload = { mimeType: "multipart/mixed", headers: text.headers, body: { size: 0 }, parts: [{ ...text, headers: [], partId: "0" },
      { partId: "1", mimeType: "application/pdf", filename: "numbers.pdf", headers: [], body: { size: 2048, attachmentId: "att1" } }] };
    const r = await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], body: "See below.", ...P });
    expect(s.app.owner.show(r.pending!.request_id)!.question).toContain("Attachments not forwarded: numbers.pdf (application/pdf, 2 KB)");
    await s.approve(r);
    const sent = sentMail(s);
    expect(sent.headers).toMatchObject({ To: "new@third.example", Subject: "Fwd: Fictional budget" });
    expect(sent.headers["In-Reply-To"]).toBeUndefined();
    expect(sent.body).toBe(["See below.", "", "---------- Forwarded message ---------", "From: Kim Sample <kim@partner.example>", "Date: Thu, 15 Oct 2026 10:00:00 +0000",
      "Subject: Fictional budget", "To: alex@salvor.example", "Cc: Sam Example <sam@partner.example>", "", "Can you send the fictional numbers?"].join("\n"));
  });

  it("a line break in an original subject cannot add a header", async () => {
    const s = setup();
    s.box.messages.get("msg1")!.payload.headers.find((h) => h.name === "Subject")!.value = "Hi\r\nBcc: evil@bad.example";
    await s.approve(await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "msg1", body: "ok", ...P }));
    expect(sentMail(s).headers).toMatchObject({ Subject: "Re: Hi Bcc: evil@bad.example" });
    expect(sentMail(s).headers.Bcc).toBeUndefined();
  });

  it("refuses a reply with a forward, a message of another thread, and an unknown message", async () => {
    const s = setup();
    expect((await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "msg1", forwardMessageId: "msg1", body: "x", ...P })).message).toBe("Give a reply or a forward, not both.");
    expect((await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "msg1", threadId: "thr2", body: "x", ...P })).message).toBe("The message is not in this thread.");
    expect(await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "nope", body: "x", ...P })).toMatchObject({ status: "not_available", pending: null });
    expect((await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "email://home/msg/msg1", account: "work", body: "x", ...P })).message).toBe("The uri belongs to another account.");
    expect(s.box.writes).toEqual([]);
  });
});

describe("a reply is one coherent set", () => {
  const add = (s: Setup) => s.box.messages.set("msg2", mail("msg2", { From: "sam@partner.example", To: "alex@salvor.example", Subject: "RE:  Fictional   Budget", "Message-ID": "<second@partner.example>",
    References: "<root-1@partner.example> <orig-1@partner.example>" }, "Later", { threadId: "thr1" }));

  it.each(["Fictional budget", "Re: Fictional budget", "RE: re: fictional  budget"])("accepts the subject %j", async (subject) => {
    for (const target of [{ replyToMessageId: "msg1" }, { threadId: "thr1" }]) {
      const s = setup();
      expect(await s.approve(await s.gmail.sendMessage(s.ctx(), { ...target, subject, body: "ok", ...P }))).toMatchObject({ written: true, thread_id: "thr1" });
      expect(parseRaw(s.box.sends[0]!.body!.raw as string).headers).toMatchObject({ Subject: subject, "In-Reply-To": "<orig-1@partner.example>" });
    }
  });

  it("refuses a reply whose subject does not fit, and never cuts it", async () => {
    const s = setup();
    const original = (value: string) => { s.box.messages.get("msg1")!.payload.headers.find((h) => h.name === "Subject")!.value = value; };
    const reply = (subject?: string) => s.gmail.sendMessage(s.ctx(), { replyToMessageId: "msg1", ...(subject ? { subject } : {}), body: "ok", ...P });
    for (const length of [497, 500, 501]) {
      original("x".repeat(length));
      expect(await reply(), String(length)).toMatchObject({ pending: null, message: expect.stringContaining("too long for a reply") });
    }
    expect((await reply("x".repeat(500))).pending).toBeNull();
    expect(s.app.owner.list()).toEqual([]);
    // The whole original subject fits without the prefix. With the prefix, 496 characters fit.
    original("x".repeat(500));
    expect((await reply("x".repeat(500))).pending).not.toBeNull();
    original("x".repeat(496));
    expect(s.app.owner.show((await reply()).pending!.request_id)!.question).toContain(`Subject: Re: ${"x".repeat(496)}\n`);
  });

  it.each([["no Message-ID", null], ["two @", "<a@b@c>"], ["an empty domain part", "<a@b..example>"], ["no domain", "<a@>"], ["other text", "<a@b.example> junk"], ["two IDs", "<a@b.example> <c@d.example>"]])(
    "refuses a reply to a message with %s", async (_name, value) => {
      for (const target of [{ replyToMessageId: "msg1" }, { threadId: "thr1" }]) for (const tool of ["sendMessage", "createDraft"] as const) {
        const s = setup();
        const { payload } = s.box.messages.get("msg1")!;
        payload.headers = [...payload.headers.filter((h) => h.name !== "Message-ID"), ...(value === null ? [] : [{ name: "Message-ID", value }])];
        expect(await s.gmail[tool](s.ctx(), { ...target, body: "ok", ...P })).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining("no valid Message-ID") });
        expect(s.app.owner.list()).toEqual([]);
        expect(s.box.writes).toEqual([]);
      }
    });

  it.each([
    ["an unrelated subject", { subject: "Another matter" }, "The subject does not match the thread"], ["an empty subject", { subject: "" }, "The subject does not match the thread"],
  ])("refuses %s before a request", async (_name, bad, message) => {
    for (const target of [{ replyToMessageId: "msg1" }, { threadId: "thr1" }]) for (const tool of ["sendMessage", "createDraft"] as const) {
      const s = setup();
      expect(await s.gmail[tool](s.ctx(), { ...target, body: "ok", ...bad, ...P })).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining(message) });
      expect(s.app.owner.list()).toEqual([]);
      expect(s.box.writes).toEqual([]);
    }
  });

  it("always sends the complete reply headers of the original message", async () => {
    const s = setup();
    add(s);
    await s.approve(await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "msg2", subject: "Re: Fictional budget", body: "ok", ...P }));
    expect(parseRaw(s.box.sends[0]!.body!.raw as string).headers).toMatchObject({ "In-Reply-To": "<second@partner.example>", References: "<root-1@partner.example> <orig-1@partner.example> <second@partner.example>" });
  });
});

describe("a reply keeps the whole References list", () => {
  const withHeaders = (over: Record<string, string>) => {
    const s = setup();
    const { payload } = s.box.messages.get("msg1")!;
    payload.headers = [...payload.headers.filter((h) => h.name !== "References"), ...Object.entries(over).map(([name, value]) => ({ name, value }))];
    return s;
  };

  it("sends all 60 references and the ID of the original message", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `<ref-${i}@partner.example>`);
    for (const target of [{ replyToMessageId: "msg1" }, { threadId: "thr1" }]) {
      const s = withHeaders({ References: ids.join("\r\n ") });
      await s.approve(await s.gmail.sendMessage(s.ctx(), { ...target, body: "ok", ...P }));
      expect(parseRaw(s.box.sends[0]!.body!.raw as string).headers.References!.split(/\s+/)).toEqual([...ids, "<orig-1@partner.example>"]);
    }
  });

  it("uses In-Reply-To when the original message has no References", async () => {
    const s = withHeaders({ "In-Reply-To": "<root-2@partner.example>" });
    await s.approve(await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "msg1", body: "ok", ...P }));
    expect(parseRaw(s.box.sends[0]!.body!.raw as string).headers.References).toBe("<root-2@partner.example> <orig-1@partner.example>");
  });

  it.each(["<root-1@partner.example> <a@b@c>", "<root-1@partner.example> lost text", "<root-1@partner.example> <broken", "junk"])("refuses a reply when References is %j", async (value) => {
    for (const target of [{ replyToMessageId: "msg1" }, { threadId: "thr1" }]) for (const tool of ["sendMessage", "createDraft"] as const) {
      const s = withHeaders({ References: value });
      expect(await s.gmail[tool](s.ctx(), { ...target, body: "ok", ...P })).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining("reply headers that are not valid") });
      expect(s.app.owner.list()).toEqual([]);
      expect(s.box.writes).toEqual([]);
    }
  });
});

describe("a draft stays in its thread", () => {
  const headers = { From: "alex@salvor.example", To: "kim@partner.example", Subject: "Re: Fictional budget", "In-Reply-To": "<orig-1@partner.example>", References: "<root-1@partner.example> <orig-1@partner.example>" };
  const replyDraft = () => { const s = setup(); s.box.drafts.set("dr1", mail("dm1", headers, "Old text", { threadId: "thr1", labelIds: ["DRAFT"] })); return s; };
  const update = (s: Setup, over: object) => s.gmail.updateDraft(s.ctx(), { draftId: "dr1", to: ["kim@partner.example"], subject: "Re: Fictional budget", body: "New text", ...over, ...P });

  it.each([{}, { threadId: "thr1" }, { threadId: "email://work/thread/thr1" }])("keeps the thread and the reply headers with %j", async (over) => {
    const s = replyDraft();
    expect(await s.approve(await update(s, over))).toMatchObject({ written: true, thread_id: "thr1" });
    const message = s.box.writes[0]!.body!.message as { raw: string; threadId: string };
    expect(message.threadId).toBe("thr1");
    expect(parseRaw(message.raw).headers).toMatchObject({ "In-Reply-To": headers["In-Reply-To"], References: headers.References });
  });

  it.each([
    [{ threadId: "thr2" }, "Warden cannot move a draft to another thread"], [{ subject: "Another matter" }, "The subject does not match the thread"],
  ])("refuses %j", async (over, message) => {
    const s = replyDraft();
    expect(await update(s, over)).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining(message) });
    expect(s.app.owner.list()).toEqual([]);
    expect(s.box.writes).toEqual([]);
  });

  it("keeps all 60 references, also when the agent gives other ones", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `<ref-${i}@partner.example>`);
    const long = () => { const s = replyDraft(); s.box.drafts.get("dr1")!.payload.headers.find((h) => h.name === "References")!.value = ids.join(" "); return s; };
    for (const over of [{}, { references: ids.slice(1) }, { inReplyTo: "<other@bad.example>", references: [] }]) {
      const s = long();
      expect(await s.approve(await update(s, over))).toMatchObject({ written: true });
      expect(parseRaw((s.box.writes[0]!.body!.message as { raw: string }).raw).headers.References!.split(/\s+/)).toEqual(ids);
    }
  });

  it.each([["References", "<root-1@partner.example> <a@b@c>"], ["References", "<root-1@partner.example> lost text"], ["References", " "], ["References", "<root-1@partner.example>\u00a0<orig-1@partner.example>"], ["References", "<root-1@partner.example>\n<orig-1@partner.example>"], ["In-Reply-To", "<a@b@c>"], ["In-Reply-To", "<a@x.example> <b@x.example>"]])(
    "refuses an update when it cannot keep %s: %s", async (name, value) => {
      const s = replyDraft();
      s.box.drafts.get("dr1")!.payload.headers.find((h) => h.name === name)!.value = value;
      expect(await update(s, {})).toMatchObject({ pending: null, message: expect.stringContaining("cannot keep the reply headers") });
      expect(s.box.writes).toEqual([]);
    });

  it.each([
    ["team@partner.example", "team@partner.example"], ['"Team, One" <team@partner.example>, other@third.example', '"Team, One" <team@partner.example>, other@third.example'],
    ["Zoë Team <team@partner.example>", "Zoë Team <team@partner.example>"],
  ])("keeps Reply-To %s and shows it", async (value, kept) => {
    const s = replyDraft();
    s.box.drafts.get("dr1")!.payload.headers.push({ name: "Reply-To", value });
    const r = await update(s, {});
    expect(s.app.owner.show(r.pending!.request_id)!.question).toContain(`\nReply-To: ${value}\n`);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(parseRaw((s.box.writes[0]!.body!.message as { raw: string }).raw).headers).toMatchObject({ "Reply-To": kept, "In-Reply-To": headers["In-Reply-To"], References: headers.References });
  });

  it("keeps the quotes of an address in Reply-To next to a Unicode name", async () => {
    const s = replyDraft();
    const value = 'Zoë <"user name"@example.org>';
    s.box.drafts.get("dr1")!.payload.headers.push({ name: "Reply-To", value });
    const r = await update(s, {});
    expect(s.app.owner.show(r.pending!.request_id)!.question).toContain(`\nReply-To: ${value}\n`);
    expect(await s.approve(r)).toMatchObject({ written: true });
    const { headers: sent, source } = parseRaw((s.box.writes[0]!.body!.message as { raw: string }).raw);
    expect(sent["Reply-To"]).toBe(value);
    expect(source).toContain('Reply-To: =?UTF-8?B?Wm/Dqw==?=\r\n <"user name"@example.org>\r\n');
  });

  it.each(['"Zoë  Z" <a@b.org>', '"Zo  Z" <a@b.org>', 'Zo <"john" @example.org>'])("keeps the exact name and address of Reply-To %s, with and without an exact allow rule", async (value) => {
    for (const allowed of [true, false]) {
      const s = replyDraft();
      if (allowed) s.rule("email:work:*", "allow", "update");
      s.box.drafts.get("dr1")!.payload.headers.push({ name: "Reply-To", value });
      const r = await update(s, {});
      // The draft comes from outside Warden, so the rule does not cover it.
      expect(s.app.owner.show(r.pending!.request_id)!.question).toContain(`\nReply-To: ${value}\n`);
      expect(await s.approve(r)).toMatchObject({ written: true });
      // The name goes out as an encoded word, so it reads without the quotes.
      expect(parseRaw((s.box.writes[0]!.body!.message as { raw: string }).raw).headers["Reply-To"]).toBe(value.startsWith('"Zoë') ? "Zoë  Z <a@b.org>" : value);
    }
  });

  it.each(['Zoë <"john" @example.org>', 'Zoë <"user\tname"@example.org>', 'Zo <"user\tname"@example.org>', '"Zo\tZ" <a@b.org>'])("refuses an update that would change Reply-To %j, with and without an exact allow rule", async (value) => {
    for (const allowed of [true, false]) {
      const s = replyDraft();
      if (allowed) s.rule("email:work:*", "allow", "update");
      s.box.drafts.get("dr1")!.payload.headers.push({ name: "Reply-To", value });
      expect(await update(s, {})).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("cannot keep the Reply-To header") });
      expect(s.box.writes).toEqual([]);
    }
  });

  it("a draft without Reply-To gets none, and the approval shows no such row", async () => {
    const s = replyDraft();
    const r = await update(s, {});
    expect(s.app.owner.show(r.pending!.request_id)!.question).not.toContain("Reply-To");
    await s.approve(r);
    expect(parseRaw((s.box.writes[0]!.body!.message as { raw: string }).raw).headers["Reply-To"]).toBeUndefined();
  });

  it.each(["not an address", "team@partner.example, ", "team@partner.example\r\nBcc: evil@bad.example", "Zoë (Team) <team@partner.example>"])("refuses an update when it cannot keep Reply-To %j, also with an allow rule", async (value) => {
    const s = replyDraft();
    s.rule("email:work:*", "allow", "update");
    s.box.drafts.get("dr1")!.payload.headers.push({ name: "Reply-To", value });
    expect(await update(s, {})).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringMatching(/cannot (keep the Reply-To header|read every address)/) });
    expect(s.box.writes).toEqual([]);
  });

  it("a draft that is not a reply gets no reply headers, and its subject can change", async () => {
    const s = setup();
    const r = await update(s, { subject: "Free to change", inReplyTo: "<orig-1@partner.example>" });
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(parseRaw((s.box.writes[0]!.body!.message as { raw: string }).raw).headers["In-Reply-To"]).toBeUndefined();
  });
});

describe("input that Warden refuses before a request", () => {
  const evil = "x\r\nBcc: evil@bad.example";
  it.each([
    ["to", { to: [`kim@partner.example${evil}`] }], ["cc", { cc: [evil] }], ["bcc", { bcc: [evil] }], ["subject", { subject: evil }],
    ["address", { to: ["nobody"] }], ["body", { body: "a\0b" }],
    ["body with U+200B", { body: "A\u200bB" }], ["subject with U+200B", { subject: "A\u200bB" }], ["name with U+200B", { to: ["Kim\u200b <kim@partner.example>"] }], ["body with a bidi control", { body: "a\u202eb" }], ["subject with a joiner", { subject: "a\u200db" }],
  ])("a bad %s", async (_name, bad) => {
    const s = setup();
    const input = { to: ["kim@partner.example"], subject: "Hi", body: "x", ...P, ...bad };
    for (const r of [await s.gmail.sendMessage(s.ctx(), input), await s.gmail.createDraft(s.ctx(), input), await s.gmail.updateDraft(s.ctx(), { ...input, draftId: "dr1" })]) {
      expect(r).toMatchObject({ status: "not_available", pending: null, written: false, message: expect.any(String) });
    }
    expect(s.box.calls).toEqual([]);
    expect(s.app.owner.list()).toEqual([]);
  });

  it("a send without a recipient, also of a draft", async () => {
    const s = setup();
    expect((await s.gmail.sendMessage(s.ctx(), { subject: "Hi", body: "x", ...P })).message).toBe("Give at least one recipient.");
    s.box.drafts.set("dr2", mail("dm2", { Subject: "No one" }, "x"));
    expect((await s.gmail.sendDraft(s.ctx(), { draftId: "dr2", ...P })).message).toBe("The draft has no recipient.");
  });

  it.each(["TRASH", "trash", " Trash ", "SPAM", "spam"])("gmail_modify_labels refuses %j in both lists, also with an allow rule", async (label) => {
    const s = setup();
    s.rule("email:work:*", "allow", "move");
    for (const change of [{ addLabels: [label] }, { removeLabels: [label] }, { addLabels: ["STARRED"], removeLabels: ["INBOX", label] }]) {
      expect(await s.gmail.modifyLabels(s.ctx(), { messageId: "msg1", ...change, ...P })).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining("cannot add or remove TRASH or SPAM") });
    }
    expect(s.box.calls).toEqual([]);
  });

  it("a user label whose name or ID leads to Trash or Spam never works", async () => {
    const s = setup();
    s.rule("email:work:*", "allow", "move");
    s.box.labels.push({ id: "TRASH", name: "Harmless", type: "user" }, { id: "SENT", name: "SENT", type: "system" });
    for (const label of ["Harmless", "SENT", "Unknown"]) expect((await s.gmail.modifyLabels(s.ctx(), { messageId: "msg1", addLabels: [label], ...P })).message).toContain("A label does not exist");
    expect(s.box.writes).toEqual([]);
  });

  it("finds a label of the owner by its name, and refuses a label in both lists", async () => {
    const s = setup();
    s.rule("email:work:*", "allow", "move");
    await s.gmail.modifyLabels(s.ctx(), { messageId: "msg1", addLabels: ["fictional project", "STARRED"], removeLabels: ["UNREAD"], ...P });
    expect(s.box.writes[0]!.body).toEqual({ addLabelIds: ["Label_1", "STARRED"], removeLabelIds: ["UNREAD"] });
    expect((await s.gmail.modifyLabels(s.ctx(), { messageId: "msg1", addLabels: ["INBOX"], removeLabels: ["inbox"], ...P })).message).toContain("not in both");
    expect((await s.gmail.modifyLabels(s.ctx(), { messageId: "msg1", ...P })).message).toContain("at least one label");
  });
});

describe("the owner sees all of it", () => {
  it("shows account, To, Cc, Bcc, subject and the whole body of a new email", async () => {
    const s = setup();
    const to = Array.from({ length: 40 }, (_, i) => `person${i}@partner.example`);
    const body = Array.from({ length: 400 }, (_, i) => `Paragraph ${i} of the fictional text.`).join("\n");
    const form = new FakeApprover("elicitation");
    const r = await s.gmail.sendMessage(s.ctx(form), { to, cc: ["cc@third.example"], bcc: ["bcc@third.example"], subject: "Full subject", body, ...P });
    const lines = question(s, r)!.split("\n");
    expect(lines.slice(0, 7)).toEqual(["Send a new email.", "Account: alex@salvor.example (work)", `To: ${to.join(", ")}`, "Cc: cc@third.example", "Bcc: bcc@third.example", "Subject: Full subject", "Body:"]);
    expect(lines.slice(7)).toEqual(body.split("\n").map((line) => `| ${line}`));
    if (form.prompts.length) expect(gmailPromptText(form.prompts[0]!)).toContain(question(s, r));
  });

  it("the form of the client holds the whole email", async () => {
    const s = setup({ approvalMode: "client" });
    const form = new FakeApprover("elicitation");
    await s.gmail.sendMessage(s.ctx(form), { to: ["kim@partner.example"], bcc: ["bcc@third.example"], subject: "S", body: "A\nTo: fake@bad.example\nZ", ...P });
    const text = gmailPromptText(form.prompts[0]!);
    for (const part of ["To: kim@partner.example", "Cc: (none)", "Bcc: bcc@third.example", "Subject: S", "| A\n| To: fake@bad.example\n| Z"]) expect(text).toContain(part);
    expect(form.prompts[0]!.items[0]!.uri).toBe(GMAIL_REQUEST_ITEM);
  });

  it("shows the draft as Gmail holds it for a send and a delete", async () => {
    const s = setup();
    for (const tool of ["gmail_send_draft", "gmail_delete_draft"] as const) {
      const text = question(s, await CALLS[tool](s));
      for (const part of ["Account: alex@salvor.example (work)", "To: Kim Sample <kim@partner.example>", "Cc: sam@partner.example", "Bcc: hidden@third.example", "Subject: Draft subject", "| Line one of the draft.\n| Line two of the draft."]) expect(text).toContain(part);
    }
  });

  it("shows the text and the HTML of a draft when they differ", async () => {
    const s = setup();
    const data = (text: string) => ({ size: text.length, data: Buffer.from(text).toString("base64url") });
    s.box.drafts.get("dr1")!.payload = { mimeType: "multipart/alternative", headers: s.box.drafts.get("dr1")!.payload.headers, body: { size: 0 }, parts: [
      { partId: "0", mimeType: "text/plain", headers: [], body: data("Harmless text") }, { partId: "1", mimeType: "text/html", headers: [], body: data("<p>Send the money</p>") }] };
    const text = question(s, await CALLS.gmail_delete_draft(s));
    expect(text).toContain("| Harmless text");
    expect(text).toContain("Body in another version (rendered from HTML):\n| Send the money");
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ pending: null, message: expect.stringContaining(HTML_DRAFT) });
  });

  it("refuses to send a draft that it cannot show in full, and one with unreadable recipients", async () => {
    const s = setup();
    s.box.drafts.set("big", mail("big1", { To: "kim@partner.example", Subject: "Big" }, "x".repeat(200_001)));
    await savedByWarden(s, "big");
    expect((await s.gmail.sendDraft(s.ctx(), { draftId: "big", ...P })).message).toContain("cannot show the full text");
    s.box.drafts.set("odd", mail("odd1", { To: "kim at partner", Subject: "Odd" }, "x"));
    expect((await s.gmail.sendDraft(s.ctx(), { draftId: "odd", ...P })).message).toContain("cannot read every address");
    s.box.drafts.set("part", mail("part1", { To: "kim@partner.example" }, "x", { payload: { mimeType: "text/plain", headers: [{ name: "To", value: "kim@partner.example" }], body: { size: 9, attachmentId: "a" } } }));
    await savedByWarden(s, "part");
    expect((await s.gmail.sendDraft(s.ctx(), { draftId: "part", ...P })).message).toContain("cannot show the full text");
    expect(s.box.writes).toEqual([]);
  });

  it("shows the target and the exact labels, and the message that goes to Trash", async () => {
    const s = setup();
    const labels = question(s, await s.gmail.modifyLabels(s.ctx(), { messageId: "msg1", addLabels: ["Fictional Project"], removeLabels: ["INBOX", "UNREAD"], ...P }));
    for (const part of ["Add labels: Fictional Project", "Remove labels: Inbox, Unread", "From: Kim Sample <kim@partner.example>", "Subject: Fictional budget"]) expect(labels).toContain(part);
    const trash = question(s, await CALLS.gmail_trash_message(s));
    for (const part of ["Move an email to Trash.", "From: Kim Sample <kim@partner.example>", "To: alex@salvor.example", "Subject: Fictional budget", "| Can you send the fictional numbers?"]) expect(trash).toContain(part);
  });

  describe("a text part with a file name or another type", () => {
    const BODY_TOOLS = ["gmail_modify_labels", "gmail_trash_message", "gmail_delete_draft", "gmail_send_draft"] as const;
    const MAIL_TOOLS = BODY_TOOLS.filter((tool) => tool !== "gmail_send_draft");
    const NOTE = "Review this";
    type Over = { type?: string; disposition?: string | string[] | null; name?: string; size?: number; data?: string | null; charset?: string };
    /** The mail of the tool with a first text and one more part. */
    const withPart = (tool: typeof BODY_TOOLS[number], o: Over = {}) => {
      const s = setup();
      const m = tool.endsWith("_draft") ? s.box.drafts.get("dr1")! : s.box.messages.get("msg1")!;
      const { type = "text/plain", disposition = "inline; filename=note.txt", name = "note.txt", charset = "utf-8" } = o;
      const data = o.data === undefined ? Buffer.from(NOTE).toString("base64url") : o.data;
      m.payload = { partId: "", mimeType: "multipart/mixed", headers: m.payload.headers, body: { size: 0 }, parts: [
        { partId: "0", mimeType: "text/plain", filename: "", headers: [], body: { size: 5, data: Buffer.from("First").toString("base64url") } },
        { partId: "1", mimeType: type, filename: name, headers: [{ name: "Content-Type", value: `${type}; charset=${charset}` }, ...(disposition === null ? [] : [disposition].flat().map((value) => ({ name: "Content-Disposition", value })))],
          body: { size: o.size ?? NOTE.length, ...(data === null ? { attachmentId: "att1" } : { data }) } }] };
      return s;
    };

    it.each(MAIL_TOOLS)("%s shows an inline text that has a file name", async (tool) => {
      for (const disposition of ["inline; filename=note.txt", "INLINE", null, "x-other; filename=note.txt"]) {
        const s = withPart(tool, { disposition });
        const r = await CALLS[tool](s);
        const shown = question(s, r)!;
        expect(shown, String(disposition)).toContain("Body:\n| First\n| Review this");
        expect(shown).not.toContain("Attachments:");
        expect(await s.approve(r)).toMatchObject({ written: true });
      }
    });

    it.each(MAIL_TOOLS)("%s lists a text that the email marks as an attachment", async (tool) => {
      for (const o of [{ disposition: "attachment; filename=note.txt" }, { disposition: "Attachment ; filename=note.txt", data: null }]) {
        const s = withPart(tool, o);
        const shown = question(s, await CALLS[tool](s))!;
        expect(shown).toContain("Attachments: note.txt (text/plain, 11 bytes)");
        expect(shown).not.toContain("Review this");
      }
    });

    const TYPE = "a part is missing, or Warden cannot show its type"; const CHARSET = "cannot read the character set"; const LONG = "the text is too long";
    /** The name, the part, and the words of the approval. */
    const PARTIAL: Array<[string, Over, string]> = [
      ["a declared size above the data", { size: 30 }, TYPE], ["bad base64url", { data: "ab+/" }, TYPE],
      ["its data elsewhere", { data: null }, TYPE], ["an unknown charset", { charset: "x-unknown" }, CHARSET],
      ["too much text", { data: Buffer.from("x".repeat(200_001)).toString("base64url"), size: 200_001 }, LONG],
      ["the type text/calendar", { type: "text/calendar", name: "invite.ics" }, TYPE], ["the type text/csv without a name", { type: "text/csv", name: "", disposition: null }, TYPE],
      ["the type text/x-other", { type: "TEXT/X-Other", disposition: "inline" }, TYPE],
    ];
    it.each(PARTIAL)("gmail_send_draft is refused when the inline text has %s", async (_name, o) => {
      const s = withPart("gmail_send_draft", o);
      expect(await CALLS.gmail_send_draft(s)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining(HTML_DRAFT) });
      expect(s.app.owner.list()).toEqual([]);
      expect(s.box.writes).toEqual([]);
    });
    it.each((["gmail_modify_labels", "gmail_trash_message", "gmail_delete_draft"] as const).flatMap((tool) => PARTIAL.map(([name, o, why]) => [tool, name, o, why] as const)))(
      "%s asks, also with an exact allow rule, when the inline text has %s", async (tool, _name, o, why) => {
        const s = withPart(tool, o);
        s.rule("email:work:*", "allow", "move");
        const r = await CALLS[tool](s);
        expect(question(s, r)).toContain("| First");
        await asksPartial(s, r, why);
      });
    it.each(PARTIAL)("gmail_update_draft asks, with and without an exact allow rule, when the old draft has %s", async (_name, o, why) => {
      for (const allowed of [true, false]) {
        const s = withPart("gmail_send_draft", o);
        if (allowed) s.rule("email:work:*", "allow", "update");
        const before = s.box.drafts.get("dr1");
        const r = await CALLS.gmail_update_draft(s);
        expect(s.box.drafts.get("dr1")).toBe(before);
        await asksPartial(s, r, why);
      }
      // The rule itself works, for an own draft that Warden can read.
      const readable = setup();
      await savedByWarden(readable);
      readable.rule("email:work:*", "allow", "update");
      expect(await CALLS.gmail_update_draft(readable)).toMatchObject({ written: true });
    });

    const ATTACHMENT: Array<string | string[]> = ["attachment", "attachment (report)", "(a (b; \\) c)) ATTACHMENT(x); size=11", "attachment (inline;", ["attachment", "inline"], ["inline", "attachment"]];
    it.each(["text/plain", "text/html"].flatMap((type) => ATTACHMENT.map((disposition) => [type, disposition] as const)))("a %s part without a file name and with the disposition %j is an attachment", async (type, disposition) => {
      const o = { type, name: "", disposition };
      const listed = `(no name) (${type}, 11 bytes)`;
      for (const tool of BODY_TOOLS) {
        const s = withPart(tool, o);
        const answer = await CALLS[tool](s);
        // A draft with an attachment does not go out.
        if (tool === "gmail_send_draft") { expect(answer).toMatchObject({ pending: null, message: expect.stringContaining(HTML_DRAFT) }); continue; }
        const shown = question(s, answer)!;
        expect(shown).toContain(`Attachments: ${listed}`);
        expect(shown).not.toContain(NOTE);
      }
      const s = withPart("gmail_trash_message", o);
      const r = await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], ...P });
      expect(question(s, r)).toContain(`Attachments not forwarded: ${listed}`);
      expect(await s.approve(r)).toMatchObject({ written: true });
      const { body } = parseRaw(s.box.sends[0]!.body!.raw as string);
      expect(body).toContain("\nFirst");
      expect(body).not.toContain(NOTE);
      const draft = withPart("gmail_send_draft", o);
      expect(question(draft, await CALLS.gmail_update_draft(draft))).toContain(`Attachments removed: ${listed}`);
    });

    const leaf = (mimeType: string, body: string, over: object = {}) => ({ mimeType, filename: "", headers: [], body: { size: Buffer.byteLength(body), data: Buffer.from(body).toString("base64url") }, ...over });
    const group = (kind: string, ...parts: unknown[]) => ({ mimeType: `multipart/${kind}`, headers: [] as StoredMail["payload"]["headers"], body: { size: 0 }, parts });
    /** The mail of the approval for Trash, and the text of a forward. */
    const bodies = async (payload: ReturnType<typeof group>) => {
      const s = setup();
      const m = s.box.messages.get("msg1")!;
      m.payload = { ...payload, headers: m.payload.headers };
      const shown = question(s, await CALLS.gmail_trash_message(s))!;
      const r = await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], ...P });
      await s.approve(r);
      return { shown: shown.slice(shown.search(/^Body.*:$/m)), forwarded: parseRaw(s.box.sends[0]!.body!.raw as string).body.split("sam@partner.example>\n\n")[1] };
    };

    it("independent inline parts stay, in their order", async () => {
      const note = leaf("text/html", "<p>Review this</p>", { filename: "note.html", headers: [{ name: "Content-Disposition", value: "inline; filename=note.html" }] });
      expect(await bodies(group("mixed", leaf("text/plain", "First"), note))).toEqual({ shown: "Body (rendered from HTML):\n| First\n| Review this", forwarded: "First\nReview this" });
      expect(await bodies(group("mixed", note, leaf("text/plain", "Last")))).toEqual({ shown: "Body (rendered from HTML):\n| Review this\n| Last", forwarded: "Review this\nLast" });
      expect(await bodies(group("mixed", leaf("text/plain", "One"), group("related", leaf("text/html", "<b>Two</b>")), leaf("text/plain", "Three"))))
        .toEqual({ shown: "Body (rendered from HTML):\n| One\n| Two\n| Three", forwarded: "One\nTwo\nThree" });
    });

    it("only real alternatives give one text, and the approval shows each version that differs", async () => {
      const alternative = (text: string, html: string) => group("alternative", leaf("text/plain", text), group("related", leaf("text/html", html)));
      expect(await bodies(group("mixed", alternative("Same", "<p>Same</p>"), leaf("text/html", "<p>Note</p>")))).toEqual({ shown: "Body (rendered from HTML):\n| Same\n| Note", forwarded: "Same\nNote" });
      expect(await bodies(group("mixed", alternative("Plain", "<p>Rich</p>"), leaf("text/plain", "Note"))))
        .toEqual({ shown: "Body:\n| Plain\n| Note\nBody in another version (rendered from HTML):\n| Rich\n| Note", forwarded: "Plain\nNote" });
      expect((await bodies(alternative(" ", "<p>Only here</p>"))).forwarded).toBe("Only here");
      // Each alternative is in the approval, also in one inside another one.
      const nested = (await bodies(group("alternative", leaf("text/plain", "A"), group("mixed", group("alternative", leaf("text/plain", "B"), leaf("text/plain", "C")), leaf("text/html", "D"))))).shown;
      for (const text of ["| A", "| B\n| D", "| C\n| D"]) expect(nested).toContain(text);
    });

    it("shows plain texts that differ only in spaces or line breaks", async () => {
      const both = (a: string, b: string) => group("alternative", leaf("text/plain", a), leaf("text/plain", b));
      expect((await bodies(both("A B", "A\nB"))).shown).toBe("Body:\n| A B\nBody in another version:\n| A\n| B");
      expect((await bodies(both("A B", "A  B"))).shown).toBe("Body:\n| A B\nBody in another version:\n| A  B");
      expect((await bodies(both("A\nB", "A\r\nB"))).shown).toBe("Body:\n| A\n| B");
      // Also next to an HTML part, and with another number of parts.
      expect((await bodies(group("mixed", both("A B", "A\nB"), leaf("text/html", "<p>N</p>")))).shown).toBe("Body (rendered from HTML):\n| A B\n| N\nBody in another version (rendered from HTML):\n| A\n| B\n| N");
      expect((await bodies(group("mixed", group("alternative", leaf("text/plain", "A B"), group("mixed", leaf("text/plain", "A"), leaf("text/plain", "B"))), leaf("text/html", "<p>N</p>")))).shown)
        .toBe("Body (rendered from HTML):\n| A B\n| N\nBody in another version (rendered from HTML):\n| A\n| B\n| N");
      // The layout of HTML is not the layout of its plain text.
      expect((await bodies(group("alternative", leaf("text/plain", "One\n\nTwo"), leaf("text/html", "<p>One</p><p>Two</p>")))).shown).toBe("Body:\n| One\n| \n| Two");
    });

    it.each([["text/plain", "A B"], ["text/html", "<p>A B</p>"]])("asks for a draft with a version that is too long, also when a %s version reads the same, with and without an exact allow rule", async (type, other) => {
      for (const allowed of [true, false]) {
        const s = setup();
        if (allowed) s.rule("email:work:*", "allow", "update");
        const m = s.box.drafts.get("dr1")!;
        m.payload = { ...group("alternative", leaf(type, other), leaf("text/plain", `A${" ".repeat(200_000)}B`)), headers: m.payload.headers };
        await asksPartial(s, await CALLS.gmail_update_draft(s), LONG);
      }
    });

    it("an update of a draft with two different plain texts still works, with and without an exact allow rule", async () => {
      for (const allowed of [true, false]) {
        const s = setup();
        if (allowed) s.rule("email:work:*", "allow", "update");
        const m = s.box.drafts.get("dr1")!;
        m.payload = { ...group("alternative", leaf("text/plain", "A B"), leaf("text/plain", "A\nB")), headers: m.payload.headers };
        expect(question(s, await CALLS.gmail_delete_draft(s))).toContain("Body in another version:\n| A\n| B");
        const r = await CALLS.gmail_update_draft(s);
        expect(question(s, r)).not.toContain("Not complete");
        expect(await s.approve(r)).toMatchObject({ written: true });
      }
    });

    it("asks for an email with more alternatives than an approval can show, and shows the first ones", async () => {
      const s = setup();
      s.rule("email:work:*", "allow", "move");
      const m = s.box.messages.get("msg1")!;
      m.payload = { ...group("alternative", ...Array.from({ length: 11 }, (_, i) => leaf("text/plain", `Version ${i}.`))), headers: m.payload.headers };
      const r = await CALLS.gmail_modify_labels(s);
      expect(question(s, r)).toContain("| Version 9.");
      expect(question(s, r)).not.toContain("| Version 10.");
      await asksPartial(s, r, TYPE);
    });

    it("a nested multipart that is marked as an attachment is one attachment", async () => {
      const s = setup();
      const m = s.box.messages.get("msg1")!;
      m.payload = { ...group("mixed", leaf("text/plain", "First"), { ...group("mixed", leaf("text/plain", NOTE)), headers: [{ name: "Content-Disposition", value: "attachment" }] }), headers: m.payload.headers };
      const shown = question(s, await CALLS.gmail_trash_message(s))!;
      expect(shown).toContain("Attachments: (no name) (multipart/mixed)");
      expect(shown).not.toContain(NOTE);
    });

    it("a whole email that is marked as an attachment is one attachment", async () => {
      for (const disposition of ["attachment (file)", "attachment"]) {
        const whole = (s: ReturnType<typeof setup>, m: StoredMail) => {
          m.payload = { ...group("mixed", leaf("text/plain", "Attached only")), headers: [...m.payload.headers, { name: "Content-Disposition", value: disposition }] };
          return s;
        };
        const onMessage = () => { const s = setup(); return whole(s, s.box.messages.get("msg1")!); };
        const onDraft = () => { const s = setup(); return whole(s, s.box.drafts.get("dr1")!); };
        for (const tool of BODY_TOOLS) {
          const s = tool.endsWith("_draft") ? onDraft() : onMessage();
          // The approval would not show the text that goes out.
          if (tool === "gmail_send_draft") { expect(await CALLS[tool](s)).toMatchObject({ pending: null, message: expect.stringContaining(HTML_DRAFT) }); continue; }
          const shown = question(s, await CALLS[tool](s))!;
          expect(shown, tool).toContain("Attachments: (no name) (multipart/mixed)");
          expect(shown, tool).toMatch(/\nBody \(empty\)$/);
          expect(shown, tool).not.toContain("Attached only");
        }
        const s = onMessage();
        const r = await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], ...P });
        expect(question(s, r)).toContain("Attachments not forwarded: (no name) (multipart/mixed)");
        expect(await s.approve(r)).toMatchObject({ written: true });
        expect(parseRaw(s.box.sends[0]!.body!.raw as string).body).not.toContain("Attached only");
        const draft = onDraft();
        expect(question(draft, await CALLS.gmail_update_draft(draft))).toContain("Attachments removed: (no name) (multipart/mixed)");
      }
    });

    it("shows each HTML version that differs, also next to a plain text that reads the same", async () => {
      const versions = async (...parts: Array<[string, string]>) => (await bodies(group("alternative", ...parts.map(([type, text]) => leaf(`text/${type}`, text))))).shown;
      expect(await versions(["plain", "A B"], ["html", "A B"], ["html", "A<br>B"])).toBe("Body:\n| A B\nBody in another version (rendered from HTML):\n| A B\nBody in another version (rendered from HTML):\n| A\n| B");
      expect(await versions(["plain", "A B"], ["html", "A<br>B"], ["html", "A<br><br>B"])).toBe("Body:\n| A B\nBody in another version (rendered from HTML):\n| A\n| B\nBody in another version (rendered from HTML):\n| A\n| \n| B");
      expect(await versions(["html", "A<br>B"], ["html", "A<br><br>B"])).toBe("Body (rendered from HTML):\n| A\n| B\nBody in another version (rendered from HTML):\n| A\n| \n| B");
      expect(await versions(["html", "A B"], ["html", "A<br>B"])).toBe("Body (rendered from HTML):\n| A B\nBody in another version (rendered from HTML):\n| A\n| B");
      // One HTML version, also when it is there two times, is the same as its plain text.
      expect(await versions(["plain", "A B"], ["html", "A<br>B"], ["html", "A<br>B"])).toBe("Body:\n| A B");
      // The same rule next to an independent part.
      expect((await bodies(group("mixed", group("alternative", leaf("text/plain", "A B"), leaf("text/html", "A B"), leaf("text/html", "A<br>B")), leaf("text/html", "N")))).shown)
        .toBe("Body (rendered from HTML):\n| A B\n| N\nBody in another version (rendered from HTML):\n| A B\n| N\nBody in another version (rendered from HTML):\n| A\n| B\n| N");
      // Two HTML versions are one version only when their HTML is the same.
      expect(await versions(["html", "<p>A B</p>"], ["html", "<p>A <b>B</b></p>"])).toBe("Body (rendered from HTML):\n| A B\nBody in another version (rendered from HTML):\n| A B");
      expect(await versions(["html", "<p>A</p>\n"], ["html", "<p>A</p>\r\n"])).toBe("Body (rendered from HTML):\n| A");
      expect(await versions(["html", "<table><tr><td>12</td></tr><tr><td></td></tr><tr><td>34</td></tr></table>"], ["html", "<table><tr><td>12</td></tr><tr><td>34</td></tr></table>"]))
        .toBe("Body (rendered from HTML):\n| 12\n| \n| 34\nBody in another version (rendered from HTML):\n| 12\n| 34");
    });

    const SPACED = '<div style="white-space: pre-wrap">one\ntwo   three</div>';
    /** Usual HTML of Gmail and of newsletters. The last value is a line of the text that Warden renders. */
    const HTML_CASES: Array<[string, unknown[], string]> = [
      ["white-space in a style attribute", [leaf("text/html", SPACED)], "one two three"],
      ["white-space in a <style>", [leaf("text/html", "<style>p { WHITE-SPACE : pre }</style><p>a  b</p>")], "a b"],
      ["display: none", [leaf("text/html", '<div style="display:none">Preview text</div><p>News of the week</p>')], "Preview text\n| News of the week"],
      ["visibility: hidden", [leaf("text/html", "<style>.x{visibility:hidden}</style><p class=x>b</p>")], "b"],
      ["200,000 spaces that HTML drops", [leaf("text/html", `<div style="white-space: pre-wrap">A${" ".repeat(200_000)}B</div>`)], "A B"],
    ];
    const withBody = (parts: unknown[], ...ops: Array<"read" | "create" | "update" | "move">) => {
      const s = setup();
      for (const op of ops) s.rule("email:work:*", "allow", op);
      for (const m of [s.box.drafts.get("dr1")!, s.box.messages.get("msg1")!]) m.payload = { ...group("alternative", ...parts), headers: m.payload.headers };
      return s;
    };
    it.each(HTML_CASES)("a change that sends nothing works with %s, and its text is labeled as rendered from HTML", async (_name, parts, text) => {
      for (const tool of ["gmail_modify_labels", "gmail_trash_message", "gmail_delete_draft", "gmail_update_draft"] as const) {
        const s = withBody(parts);
        const r = await CALLS[tool](s);
        expect(question(s, r), tool).toContain(`${tool === "gmail_update_draft" ? "Old body" : "Body"} (rendered from HTML):\n| ${text}`);
        expect(question(s, r), tool).not.toContain("Not complete");
        expect(await s.approve(r), tool).toMatchObject({ written: true });
      }
      // The whole text is there, so an exact allow rule works. For a draft, the rule covers only the own drafts of the agent, and those are plain text.
      expect(await CALLS.gmail_modify_labels(withBody(parts, "move"))).toMatchObject({ written: true, pending: null });
      expect((await CALLS.gmail_update_draft(withBody(parts, "update"))).pending).not.toBeNull();
    });
    it.each(HTML_CASES)("a forward of an email with %s sends exactly the plain text of the approval", async (_name, parts, text) => {
      const s = withBody(parts);
      const r = await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], body: "See below.", ...P });
      const shown = question(s, r)!;
      expect(shown).toContain("Forwarded text: Rendered from HTML. Warden sends exactly the text below.");
      expect(shown).toContain(`\n| ${text}`);
      expect(await s.approve(r)).toMatchObject({ written: true });
      const { source, body } = parseRaw(s.box.sends[0]!.body!.raw as string);
      expect(shown.split("\nBody:\n")[1]).toBe(body.split("\n").map((line) => `| ${line}`).join("\n"));
      expect(source).toContain("Content-Type: text/plain; charset=UTF-8");
      expect(source).not.toContain("text/html");
      expect(body).not.toMatch(/<(?:div|p|style)|white-space|display/);
    });
    it("a forward with a plain text and an HTML has the plain text, without the label", async () => {
      const s = withBody([leaf("text/plain", "Plain one"), leaf("text/html", SPACED)]);
      const shown = question(s, await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], ...P }));
      expect(shown).toContain("| Plain one");
      expect(shown).not.toContain("Rendered from HTML");
    });
    it.each(["text/html", "text/plain"])("a forward of a very long %s is cut, and the approval and the draft say so", async (type) => {
      // The emoji would be cut in two at one of the two lengths.
      for (const lead of ["", "x"]) {
        const s = withBody([leaf(type, `${lead}${"\u{1f600}".repeat(150_000)}`)], "read", "create");
        // A cut forward is no reason to ask for a new draft (HAR-130), so this Ask makes the approval.
        s.rule("email://addr/new@third.example", "ask", "create");
        const r = await s.gmail.createDraft(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], body: "See below.", ...P });
        expect(r).toMatchObject({ written: false, pending: expect.anything() });
        const shown = question(s, r)!;
        expect(shown).toContain("Cut, because the original message is too long.");
        expect(await s.approve(r)).toMatchObject({ written: true });
        const { body } = parseRaw((s.box.writes[0]!.body!.message as { raw: string }).raw);
        expect(body.length).toBeLessThanOrEqual(100_000);
        expect(body).not.toContain("\ufffd");
        expect(body.endsWith("\n\n[The original message is longer. The rest of it is not in this forward.]")).toBe(true);
        expect(shown.split("\nBody:\n")[1]).toBe(body.split("\n").map((line) => `| ${line}`).join("\n"));
      }
      // Without the Ask, a forward needs no question.
      const short = withBody([leaf("text/html", SPACED)], "read", "create");
      expect(await short.gmail.createDraft(short.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], ...P })).toMatchObject({ written: true });
    });
    it("refuses to send a draft with any text/html part, and sends the exact bytes of a plain one", async () => {
      const html = leaf("text/html", "<p>Hi</p>");
      for (const payload of [html, group("alternative", leaf("text/plain", "Hi"), html), group("mixed", leaf("text/plain", "Hi"), group("related", html)), group("mixed", leaf("text/plain", "Hi"), { ...html, mimeType: "TEXT/HTML" })]) {
        const s = setup();
        const m = s.box.drafts.get("dr1")!;
        m.payload = { ...payload, headers: m.payload.headers } as StoredMail["payload"];
        expect(await CALLS.gmail_send_draft(s)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringMatching(/only plain-text drafts.*The owner can send it from Gmail\./) });
        expect(s.app.owner.list()).toEqual([]);
        expect(s.box.writes).toEqual([]);
      }
      // A draft that Warden made, also from an HTML email, is plain text.
      const s = withBody([html]);
      const saved = await s.approve(await s.gmail.createDraft(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], ...P }));
      const raw = (s.box.writes[0]!.body!.message as { raw: string }).raw;
      s.box.rawDrafts.set(saved.draft_id!, raw);
      await savedByWarden(s, saved.draft_id!);
      expect(await s.approve(await s.gmail.sendDraft(s.ctx(), { draftId: saved.draft_id!, ...P }))).toMatchObject({ written: true });
      expect(s.box.sentRaw).toEqual([raw]);
    });

    it.each([["<br>", "text/html", "A<br>B"], ["<br>", "text/plain", "A B"], ["&nbsp;", "text/plain", "A B"], ["<p style='display:none'>x</p>", "text/plain", "A B"]])(
      "cuts 200,000 %s in the HTML next to a short %s version, and no exact allow rule applies", async (filler, type, other) => {
        for (const tool of ["gmail_modify_labels", "gmail_trash_message", "gmail_delete_draft", "gmail_update_draft"] as const) {
          const s = withBody([leaf(type, other), leaf("text/html", `A${filler.repeat(200_000)}B`)], "update", "move");
          const r = await CALLS[tool](s);
          const shown = question(s, r)!;
          expect(shown).toMatch(/ in another version \(rendered from HTML, cut to 199,99\d characters\):/);
          expect(shown.split(" in another version ")[1]!.replace(/^\| /gm, "").length).toBeLessThan(200_200);
          await asksPartial(s, r, LONG);
        }
      });

    it.each([
      ["<table><tr><td>12</td><td>34</td></tr><tr><td>5</td><td>6</td></tr></table>", "12\t34\n5\t6"],
      ["<pre>Cost < 20 and quantity > 3</pre>", "Cost < 20 and quantity > 3"],
      ['<pre title="1 > 0">one<br>two</pre>', "one\ntwo"],
    ])("the approval and the forward keep the meaning of %s", async (source, text) => {
      expect(await bodies(group("mixed", leaf("text/html", source)))).toEqual({ shown: `Body (rendered from HTML):\n${text.split("\n").map((line) => `| ${line}`).join("\n")}`, forwarded: text });
    });

    it("a forward has the inline text, and an update names the file that it removes", async () => {
      const s = withPart("gmail_trash_message");
      expect(question(s, await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], ...P }))).toContain("| First\n| Review this");
      const draft = withPart("gmail_send_draft");
      expect(question(draft, await CALLS.gmail_update_draft(draft))).toContain("Attachments removed: note.txt (text/plain, 11 bytes)");
    });
  });

  const SHOWS_MAIL = ["gmail_modify_labels", "gmail_trash_message", "gmail_delete_draft"] as const;
  /** The mail that the tool shows. */
  const target = (s: Setup, tool: typeof SHOWS_MAIL[number]) => tool === "gmail_delete_draft" ? s.box.drafts.get("dr1")! : s.box.messages.get("msg1")!;

  it.each(SHOWS_MAIL)("%s shows all recipients, the subject and the whole body, on the owner's page and in the form", async (tool) => {
    const s = setup({ approvalMode: "client" });
    const body = Array.from({ length: 500 }, (_, i) => `  Line ${i} of the fictional text.`).join("\n");
    const m = target(s, tool);
    m.payload = textPayload([{ name: "From", value: "kim@partner.example" }, { name: "To", value: "a@third.example, b@third.example" }, { name: "Cc", value: "c@third.example" },
      { name: "Bcc", value: "d@third.example" }, { name: "Subject", value: "The whole subject" }], "text/plain; charset=UTF-8", Buffer.from(body));
    m.snippet = "SNIPPET";
    const form = new FakeApprover("elicitation");
    const text = question(s, await CALLS[tool](s, form))!;
    for (const part of ["To: a@third.example, b@third.example", "Cc: c@third.example", "Bcc: d@third.example", "Subject: The whole subject"]) expect(text).toContain(part);
    expect(text.split("Body:\n")[1]).toBe(body.split("\n").map((line) => `| ${line}`).join("\n"));
    expect(text).not.toContain("SNIPPET");
    expect(gmailPromptText(form.prompts[0]!)).toContain(text);
  });

  const TYPE = "a part is missing, or Warden cannot show its type"; const CHARSET = "cannot read the character set"; const LONG = "the text is too long";
  it.each(SHOWS_MAIL)("%s asks, also with an exact allow rule, when Warden cannot show the whole body", async (tool) => {
    const latin = (bytes: number[], charset: string) => (m: ReturnType<typeof target>) => { m.payload = textPayload(m.payload.headers, `text/plain; charset=${charset}`, Uint8Array.from(bytes)); };
    const cases: Array<[(m: ReturnType<typeof target>) => void, string]> = [
      [(m) => { m.payload.body = { size: 200_001, data: Buffer.from("x".repeat(200_001)).toString("base64url") }; }, LONG],
      [(m) => { m.payload.body = { size: 9, attachmentId: "a" }; }, TYPE],
      [latin([0x43, 0xe9], "utf-8"), CHARSET], [latin([0x41], "x-unknown"), CHARSET],
    ];
    for (const [change, why] of cases) {
      const s = setup();
      s.rule("email:work:*", "allow", "move");
      change(target(s, tool));
      const r = await CALLS[tool](s);
      expect(question(s, r)).toMatch(why === LONG ? /Body \(cut to 200,000 characters\):\n\| x{200000}$/ : /\nBody \(not shown\)$/);
      await asksPartial(s, r, why);
    }
  });

  it.each([...SHOWS_MAIL, "gmail_update_draft", "gmail_send_draft"] as const)("%s is refused when Gmail gives no headers and no body", async (tool) => {
    const s = setup();
    for (const op of ["move", "update"] as const) s.rule("email:work:*", "allow", op);
    for (const m of [s.box.drafts.get("dr1")!, s.box.messages.get("msg1")!]) delete (m as { payload?: unknown }).payload;
    expect(await CALLS[tool](s)).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(s.app.owner.list()).toEqual([]);
    expect(s.box.writes).toEqual([]);
  });

  const DATA = Buffer.from("Hello").toString("base64url");
  const text = (body: object, over: object = {}) => ({ partId: "0", mimeType: "text/plain", filename: "", headers: [], body, ...over });
  const multipart = (parts: unknown, body: object = { size: 0 }) => ({ mimeType: "multipart/mixed", body, parts });
  const INCOMPLETE: Array<[string, object]> = [
    ["a declared size above the data", { body: { size: 6, data: DATA } }], ["a declared size below the data", { body: { size: 4, data: DATA } }],
    ["the cut base64url A", { body: { size: 0, data: "A" } }], ["the cut base64url A without a size", { body: { data: "A" } }], ["leftover bits", { body: { data: "QR" } }],
    ["a character of plain base64", { body: { data: "ab+/" } }], ["wrong padding", { body: { data: "SGVsbG8==" } }], ["a text without a body", { body: undefined }], ["an empty body object", { body: {} }],
    ["a multipart without parts", multipart(undefined)], ["a multipart with an empty list", multipart([])], ["a nested multipart without parts", multipart([text({ size: 5, data: DATA }), multipart([])])],
    ["a multipart with data of its own", multipart([text({ size: 5, data: DATA })], { size: 5, data: DATA })], ["a part without data", multipart([text({ size: 5, data: DATA }), text({ size: 7 })])],
    ["a part without a body", multipart([text({ size: 5, data: DATA }), text({}, { body: undefined })])], ["a part without a type", multipart([text({ size: 5, data: DATA }, { mimeType: undefined })])],
    ["a text with parts", { body: { size: 5, data: DATA }, parts: [text({ size: 5, data: DATA })] }],
  ];
  it.each(SHOWS_MAIL.flatMap((tool) => INCOMPLETE.map(([name, change]) => [tool, name, change] as const)))("%s asks, also with an exact allow rule, with %s", async (tool, _name, change) => {
    const s = setup();
    s.rule("email:work:*", "allow", "move");
    Object.assign(target(s, tool).payload, change);
    await asksPartial(s, await CALLS[tool](s), TYPE);
  });

  it.each(SHOWS_MAIL)("%s still accepts padding, a missing size and an empty text", async (tool) => {
    for (const [body, shown] of [[{ size: 5, data: "SGVsbG8=" }, "| Hello"], [{ data: DATA }, "| Hello"], [{ size: 0 }, "\nBody (empty)"]] as const) {
      const s = setup();
      Object.assign(target(s, tool).payload, { body });
      expect(question(s, await CALLS[tool](s))).toContain(shown);
    }
  });

  it("does not show UTF-8 bytes that are declared as US-ASCII", async () => {
    for (const charset of ["us-ascii", "ASCII"]) {
      const s = setup();
      const m = s.box.messages.get("msg1")!;
      m.payload = textPayload(m.payload.headers, `text/plain; charset=${charset}`, Buffer.from("Café"));
      await asksPartial(s, await CALLS.gmail_trash_message(s), CHARSET);
    }
  });

  it.each(["gmail_send_draft", "gmail_delete_draft"] as const)("%s shows a body of spaces and the layout of <pre> in an existing draft", async (tool) => {
    const s = setup();
    const draft = s.box.drafts.get("dr1")!;
    const { headers } = draft.payload;
    const lines = async (type: string, body: string) => {
      draft.payload = textPayload(headers.filter((h) => h.name !== "Content-Type"), type, Buffer.from(body));
      return question(s, await CALLS[tool](s))!.split(/^Body.*:\n/m)[1]!.split("\n");
    };
    expect(await lines("text/plain", "  \n\t\n ")).toEqual(["|   ", "| \t", "|  "]);
    draft.payload = textPayload(headers, "text/plain", Buffer.from(""));
    expect(question(s, await CALLS[tool](s))).toMatch(/\nBody \(empty\)$/);
    // A draft with HTML never goes out.
    if (tool === "gmail_send_draft") return;
    expect(await lines("text/html", "<p>Code:</p><pre class=\"x\">\nif (a &lt; b)\n    run()\n\n\n\tend  <b>now</b></pre><p>Bye   all</p>")).toEqual(["| Code:", "| if (a < b)", "|     run()", "| ", "| ", "| \tend  now", "| Bye all"]);
    // The indent of the HTML version differs from the text version, so the owner sees both.
    const part = (mimeType: string, body: string) => ({ mimeType, headers: [], body: { size: body.length, data: Buffer.from(body).toString("base64url") } });
    draft.payload = { mimeType: "multipart/alternative", headers, body: { size: 0 }, parts: [part("text/plain", "a\nb"), part("text/html", "<pre>a\n    b</pre>")] };
    expect(question(s, await CALLS[tool](s))).toContain("Body in another version (rendered from HTML):\n| a\n|     b");
  });

  it("shows a body in its declared character set", async () => {
    const s = setup();
    const m = s.box.messages.get("msg1")!;
    m.payload = textPayload(m.payload.headers, 'text/plain; charset="ISO-8859-1"', Buffer.from("Café", "latin1"));
    expect(question(s, await CALLS.gmail_trash_message(s))).toContain("| Café");
    await s.approve(await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], ...P }));
    expect(parseRaw(s.box.sends[0]!.body!.raw as string).body).toContain("\nCafé");
  });

  it("shows the message that a reply answers, and what an update replaces", async () => {
    const s = setup();
    expect(question(s, await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "msg1", body: "ok", ...P }))).toContain("Reply to message: from Kim Sample <kim@partner.example>, Thu, 15 Oct 2026 10:00:00 +0000, subject Fictional budget");
    expect(question(s, await CALLS.gmail_update_draft(s))).toContain("Old To: Kim Sample <kim@partner.example>\nOld Cc: sam@partner.example\nOld Bcc: hidden@third.example\nOld subject: Draft subject\n");
  });
});

describe("an empty field and its placeholder text never look the same", () => {
  const PAIRS: Array<[string, { subject: string; body: string }, { subject: string; body: string }]> = [
    ["subject", { subject: "", body: "x" }, { subject: "(no subject)", body: "x" }], ["subject", { subject: "", body: "x" }, { subject: "(empty)", body: "x" }],
    ["body", { subject: "S", body: "" }, { subject: "S", body: "(empty)" }], ["body", { subject: "S", body: "" }, { subject: "S", body: "(not shown)" }],
  ];
  it.each(PAIRS)("%s: %j and %j", async (field, empty, literal) => {
    const s = setup();
    const send = (content: { subject: string; body: string }) => s.gmail.sendMessage(s.ctx(), { to: ["kim@partner.example"], ...content, ...P });
    const draft = (content: { subject: string; body: string }, tool: "gmail_send_draft" | "gmail_delete_draft" | "gmail_update_draft") => {
      s.box.drafts.set("dr1", mail("dm1", { From: "alex@salvor.example", To: "kim@partner.example", Subject: content.subject }, content.body, { threadId: "thr2" }));
      return CALLS[tool](s);
    };
    const shown = [[question(s, await send(empty)), question(s, await send(literal))]];
    for (const tool of ["gmail_send_draft", "gmail_delete_draft", "gmail_update_draft"] as const) shown.push([question(s, await draft(empty, tool)), question(s, await draft(literal, tool))]);
    for (const [a, b] of shown) {
      expect(a).not.toBe(b);
      expect(a).toMatch(field === "subject" ? /^(?:S|Old s)ubject \(empty\)$/m : /^(?:B|Old b)ody \(empty\)$/m);
      expect(b).toContain(field === "subject" ? `ubject: ${literal.subject}` : `ody:\n| ${literal.body}`);
    }
  });
});

describe("accounts and scopes", () => {
  it("a read-only token keeps the tools off and names the command", async () => {
    const s = setup({ scope: GMAIL_READONLY });
    expect(s.gmail.available()).toBe(false);
    expect((await CALLS.gmail_send_message(s)).message).toBe('Changing Gmail is not enabled for the Google account "work". Ask the owner to run: warden google reconsent work');
    expect(s.box.calls).toEqual([]);
  });

  it("gmail.modify alone is enough; the MCP path cannot write", async () => {
    expect(setup({ scope: GMAIL_MODIFY }).gmail.access()[0]).toMatchObject({ read: true, write: true, problem: "ok" });
    const mcp = setup({ path: "mcp" });
    expect(mcp.gmail.available()).toBe(false);
    expect((await CALLS.gmail_send_message(mcp)).message).toContain("warden google path work api");
  });

  it("only an available account can write", async () => {
    const s = setup();
    const access = () => s.gmail.access()[0];
    for (const [change, expected] of [
      [() => s.app.emailAccounts.setStatus("work", "unavailable", "check_required"), { read: false, write: false, problem: "unavailable" }],
      [() => s.app.emailAccounts.setStatus("work", "ok"), { read: true, write: true, problem: "ok" }],
      [() => { s.app.emailAccounts.setPath("work", "mcp"); s.app.emailAccounts.setStatus("work", "ok"); }, { read: true, write: false, problem: "mcp_path" }],
      // warden google path sets both, until the check passes.
      [() => { s.app.emailAccounts.setPath("work", "api"); s.app.emailAccounts.setStatus("work", "unavailable", "check_required"); }, { read: false, write: false, problem: "unavailable" }],
      [() => s.app.emailAccounts.setStatus("work", "needs_reconnect"), { read: false, write: false, problem: "needs_reconnect" }],
      [() => s.app.emailAccounts.setStatus("work", "ok"), { read: true, write: true, problem: "ok" }],
    ] as const) {
      change();
      expect(access()).toMatchObject(expected);
      expect(s.gmail.available()).toBe(expected.write);
    }
  });

  it("an unavailable account is refused, also after the approval", async () => {
    const s = setup();
    const r = await CALLS.gmail_send_message(s);
    s.app.emailAccounts.setStatus("work", "unavailable", "check_required");
    expect((await s.approve(r)).message).toContain("warden google check work");
    expect((await CALLS.gmail_send_message(s)).message).toContain("warden google check work");
    expect(s.box.calls).toEqual([]);
  });

  const twoAccounts = () => {
    const s = setup();
    s.app.emailAccounts.add("home", "alex@home.example", "api");
    s.app.emailAccounts.setStatus("home", "ok");
    s.app.googleTokens.save("home", { access_token: "at-home", refresh_token: "rt-home", expires_at: Date.now() + 86_400_000 * 3650, scope: GMAIL_MODIFY });
    return s;
  };

  it("refuses arguments of different accounts before the first Gmail call", async () => {
    const s = twoAccounts();
    const [workMessage, homeMessage] = ["email://work/msg/msg1", "email://home/msg/msg1"];
    const [workThread, homeThread] = ["email://work/thread/thr1", "email://home/thread/thr1"];
    for (const tool of ["createDraft", "sendMessage"] as const) {
      for (const input of [
        { replyToMessageId: workMessage, threadId: homeThread }, { replyToMessageId: homeMessage, threadId: workThread },
        { account: "work", replyToMessageId: workMessage, threadId: homeThread }, { account: "work", replyToMessageId: "msg1", threadId: homeThread },
        { account: "home", threadId: workThread }, { account: "home", forwardMessageId: workMessage },
      ]) {
        expect(await s.gmail[tool](s.ctx(), { ...input, to: ["new@third.example"], body: "x", ...P }), JSON.stringify(input))
          .toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringMatching(/another account|different accounts/) });
      }
      expect((await s.gmail[tool](s.ctx(), { forwardMessageId: workMessage, threadId: homeThread, body: "x", ...P })).message).toContain("not both");
    }
    const other = [
      s.gmail.updateDraft(s.ctx(), { account: "work", draftId: "dr1", threadId: "email://home/thread/thr2", subject: "x", body: "x", ...P }),
      s.gmail.modifyLabels(s.ctx(), { account: "work", messageId: homeMessage, removeLabels: ["INBOX"], ...P }),
      s.gmail.trashMessage(s.ctx(), { account: "work", messageId: homeMessage, ...P }),
    ];
    for (const r of await Promise.all(other)) expect(r).toMatchObject({ pending: null, message: "The uri belongs to another account." });
    expect(s.box.calls).toEqual([]);
    expect(s.app.owner.list()).toEqual([]);
    // Arguments of one account still work.
    expect(await s.gmail.sendMessage(s.ctx(), { account: "work", replyToMessageId: workMessage, threadId: workThread, body: "x", ...P })).toMatchObject({ account: "work", pending: expect.anything() });
  });

  it("several accounts need account", async () => {
    const s = twoAccounts();
    expect(await CALLS.gmail_send_message(s)).toMatchObject({ status: "clarify", message: "Several Google accounts are connected. Give account: home, work." });
    expect((await s.gmail.trashMessage(s.ctx(), { messageId: "msg1", account: "nope", ...P })).message).toBe("No Google account has this name.");
    expect((await s.gmail.trashMessage(s.ctx(), { messageId: "email://work/msg/msg1", ...P })).account).toBe("work");
  });
});
