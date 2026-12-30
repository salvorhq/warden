import { describe, expect, it } from "vitest";
import { mail, parseRaw } from "./helpers/fake-gmail-write.js";
import { P, setup as base, type Setup } from "./helpers/gmail-setup.js";

/** HAR-130. A forward draft names its original in References, in another thread. Warden can still change, delete and send it. */
const NEW = "new@third.example";
const PARTNER = "email://domain/partner.example";
const setup = () => { const s = base({ draftsAsk: false }); s.box.drafts.clear(); return s; };
const forward = async (s: Setup) => {
  const r = await s.gmail.createDraft(s.ctx(), { forwardMessageId: "msg1", to: [NEW], body: "My words", ...P });
  expect(r).toMatchObject({ written: true, pending: null });
  return r.draft_id!;
};
type Change = (s: Setup, draftId: string) => ReturnType<Setup["gmail"]["updateDraft"]>;
const update: Change = (s, draftId) => s.gmail.updateDraft(s.ctx(), { draftId, to: [NEW], subject: "Another subject", body: "New words", ...P });
const CHANGES: Array<[string, Change]> = [["update", update], ["delete", (s, draftId) => s.gmail.deleteDraft(s.ctx(), { draftId, ...P })], ["send", (s, draftId) => s.gmail.sendDraft(s.ctx(), { draftId, ...P })]];
/** Gmail starts a thread for the forward, so the original is in another one. */
const threads = (s: Setup, draftId: string) => [s.box.drafts.get(draftId)!.threadId, s.box.messages.get("msg1")!.threadId];

describe("a forward draft with its original in another thread", () => {
  it.each(CHANGES)("%s asks the owner, and then works", async (_name, change) => {
    const s = setup();
    const draftId = await forward(s);
    const [own, original] = threads(s, draftId);
    expect(own).not.toBe(original);
    const r = await change(s, draftId);
    expect(r.pending).not.toBeNull();
    expect(await s.approve(r)).toMatchObject({ written: true });
  });

  it.each(CHANGES)("%s ends when a rule denies the original, before and after the approval", async (_name, change) => {
    const s = setup();
    const draftId = await forward(s);
    const waiting = await change(s, draftId);
    s.rule(PARTNER, "deny", "*");
    const writes = s.box.writes.length;
    expect(await change(s, draftId)).toMatchObject({ status: "not_available", written: false, pending: null });
    s.app.rules.remove(s.app.rules.list().find((r) => r.resource === PARTNER)!.id);
    s.app.owner.decide(waiting.pending!.request_id, "allow_once");
    s.rule(PARTNER, "deny", "*");
    expect(await s.check(waiting.pending!.request_id)).toMatchObject({ written: false });
    expect(s.box.writes).toHaveLength(writes);
  });

  it.each(CHANGES)("%s is refused when Gmail does not have the original, gives another email, or gives too many", async (_name, change) => {
    const breaks: Array<(s: Setup) => void> = [
      (s) => { s.box.messages.delete("msg1"); },
      (s) => { s.box.before = (call) => { if (call.path === "/messages") s.box.nextRead = [Response.json({ messages: [{ id: "other", threadId: "t-other" }] })]; }; },
      (s) => { for (let i = 0; i < 5; i++) s.box.messages.set(`twin${i}`, { ...s.box.messages.get("msg1")!, id: `twin${i}` }); },
    ];
    for (const broken of breaks) {
      const s = setup();
      const draftId = await forward(s);
      s.box.messages.set("other", mail("other", { From: "lee@fourth.example", To: "alex@salvor.example", "Message-ID": "<other@fourth.example>" }, "x"));
      broken(s);
      expect(await change(s, draftId)).toMatchObject({ status: "not_available", written: false, pending: null });
    }
  });

  it.each(CHANGES)("%s is refused when the search gives an unrelated email that is in the thread already", async (_name, change) => {
    const thread = (s: Setup, draftId: string) => s.box.messages.set("near", mail("near", { From: "kim@partner.example", To: "alex@salvor.example", "Message-ID": "<near@partner.example>" }, "x", { threadId: s.box.drafts.get(draftId)!.threadId }));
    // Alone, and next to the real original.
    for (const ids of [["near"], ["near", "msg1"], ["msg1", "near"]]) {
      const s = setup();
      const draftId = await forward(s);
      thread(s, draftId);
      s.box.before = (call) => { if (call.path === "/messages") s.box.nextRead = [Response.json({ messages: ids.map((id) => ({ id, threadId: "t" })) })]; };
      expect(await change(s, draftId), ids.join()).toMatchObject({ status: "not_available", written: false, pending: null });
      // The correct result of the search still works.
      s.box.before = undefined;
      expect((await change(s, draftId)).pending).not.toBeNull();
    }
  });

  it("each email with the ID counts for a Deny", async () => {
    const s = setup();
    const draftId = await forward(s);
    s.box.messages.set("twin", mail("twin", { From: "lee@fourth.example", To: "alex@salvor.example", "Message-ID": "<orig-1@partner.example>" }, "x", { labelIds: ["TRASH"] }));
    s.rule("email://addr/lee@fourth.example", "deny", "*");
    for (const [, change] of CHANGES) expect(await change(s, draftId)).toMatchObject({ status: "not_available", written: false, pending: null });
  });

  it("an update keeps References, adds no In-Reply-To, and can give the forward another subject", async () => {
    const s = setup();
    const draftId = await forward(s);
    for (let i = 0; i < 2; i++) expect(await s.approve(await update(s, draftId))).toMatchObject({ written: true });
    const { headers } = parseRaw((s.box.writes.at(-1)!.body as { message: { raw: string } }).message.raw);
    expect(headers).toMatchObject({ References: "<orig-1@partner.example>", Subject: "Another subject" });
    expect(headers).not.toHaveProperty("In-Reply-To");
  });

  it("only the audit log makes a draft a forward: a reply, and a draft with References from Gmail, keep the subject", async () => {
    const s = setup();
    const reply = await s.gmail.createDraft(s.ctx(), { replyToMessageId: "msg1", to: [NEW], body: "x", ...P });
    s.box.drafts.set("own", mail("own1", { From: "alex@salvor.example", To: NEW, Subject: "Fwd: Fictional budget", References: "<orig-1@partner.example>" }, "x", { labelIds: ["DRAFT"] }));
    for (const draftId of [reply.draft_id!, "own"]) {
      expect(await update(s, draftId)).toMatchObject({ written: false, pending: null, message: expect.stringContaining("The subject does not match the thread.") });
      const same = await s.gmail.updateDraft(s.ctx(), { draftId, to: [NEW], subject: "Re: Fictional budget", body: "x", ...P });
      expect(same.pending).not.toBeNull();
    }
  });
});

describe("a new forward draft without a usable Message-ID of the original", () => {
  it.each([["none", undefined], ["not valid", "no id"], ["two", "<a@x.example> <b@x.example>"]])("%s: Warden refuses the draft, and a direct forward can still ask", async (_name, id) => {
    const s = setup();
    const message = s.box.messages.get("msg1")!;
    message.payload.headers = [...message.payload.headers.filter((h) => h.name !== "Message-ID"), ...(id === undefined ? [] : [{ name: "Message-ID", value: id }])];
    const input = { forwardMessageId: "msg1", to: [NEW], body: "x", ...P };
    expect(await s.gmail.createDraft(s.ctx(), input)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("no valid Message-ID") });
    expect(s.box.writes).toEqual([]);
    expect((await s.gmail.sendMessage(s.ctx(), input)).pending).not.toBeNull();
  });
});
