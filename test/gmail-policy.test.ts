import { describe, expect, it } from "vitest";
import { ChatApprover } from "../src/approvals/chat.js";
import { type RuleOperation } from "../src/messages/types.js";
import { FakeApprover } from "./helpers.js";
import { mail } from "./helpers/fake-gmail-write.js";
import { askDrafts, P, CALLS, EVERY_OPERATION, FLOOR, OPTIONAL, OWNER_ONLY, savedByWarden, setup, type Setup, TOOLS } from "./helpers/gmail-setup.js";

describe("rules", () => {
  const SCOPES = ["email:work:*", "email:*", "email://addr/kim@partner.example", "email://domain/partner.example", "label:partners"];
  const allowEverywhere = (s: Setup, op: RuleOperation) => { for (const scope of SCOPES) for (const who of ["claude-code", "*"]) s.rule(scope, "allow", op, who); };

  it.each(FLOOR)("%s asks with every possible allow rule", async (tool) => {
    const s = setup();
    s.app.labels.add("email://domain/partner.example", "partners");
    for (const op of EVERY_OPERATION) allowEverywhere(s, op);
    const r = await CALLS[tool](s);
    expect(r.pending).not.toBeNull();
    expect(r.written).toBe(false);
    expect(s.box.writes).toEqual([]);
  });

  it.each(SCOPES)("a deny rule on %s stops each tool without a request", async (scope) => {
    for (const who of ["claude-code", "*"]) {
      const s = setup();
      s.app.labels.add("email://domain/partner.example", "partners");
      for (const op of ["create", "update", "move"] as const) allowEverywhere(s, op);
      s.rule(scope, "deny", "*", who);
      for (const tool of TOOLS) expect(await CALLS[tool](s), `${tool} ${who}`).toMatchObject({ status: "not_available", pending: null, written: false, message: null });
      expect(s.box.writes).toEqual([]);
    }
  });

  it.each(OPTIONAL)("%s: only the exact operation on the exact account allows", async (tool, op) => {
    const wide = setup();
    // A new draft needs no rule. Here an Ask covers it, and no wide allow takes that away.
    if (tool === "gmail_create_draft") askDrafts(wide);
    wide.app.labels.add("email://domain/partner.example", "partners");
    for (const other of EVERY_OPERATION.filter((o) => o !== op)) allowEverywhere(wide, other);
    for (const scope of SCOPES.slice(1)) for (const who of ["claude-code", "*"]) wide.rule(scope, "allow", op, who);
    expect((await CALLS[tool](wide)).pending).not.toBeNull();
    expect(wide.box.writes).toEqual([]);

    for (const who of ["claude-code", "*"]) {
      const exact = setup();
      // The Ask on all email needs the exact allow to pass. An Ask on a person or on an address of the owner stays (gmail-new-draft.test.ts).
      if (tool === "gmail_create_draft") exact.rule("email:*", "ask", "create", "*");
      // A rule covers only a draft that the same agent created.
      if (tool === "gmail_update_draft") await savedByWarden(exact);
      exact.rule("email:work:*", "allow", op, who);
      expect(await CALLS[tool](exact)).toMatchObject({ status: "ok", written: true, pending: null });
      expect(exact.box.writes).toHaveLength(1);
    }
  });

  it("an ask rule for drafts on a person asks, also with the exact allow; a low purpose fit asks", async () => {
    const s = setup();
    s.rule("email:work:*", "allow", "create");
    s.rule("email://domain/partner.example", "ask", "create");
    expect((await CALLS.gmail_create_draft(s)).pending).not.toBeNull();
    const low = setup();
    low.rule("email:work:*", "allow", "create");
    low.app.resolver.purposeFit = 0.1;
    expect((await CALLS.gmail_create_draft(low)).pending).not.toBeNull();
    low.app.resolver.purposeFit = null;
    expect((await CALLS.gmail_create_draft(low)).pending).not.toBeNull();
  });

  it("a deny on one hidden recipient stops the whole email", async () => {
    const s = setup();
    s.rule("email://addr/hidden@third.example", "deny");
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ status: "not_available", pending: null });
    expect(await s.gmail.sendMessage(s.ctx(), { to: ["kim@partner.example"], bcc: ["hidden@third.example"], body: "x", ...P })).toMatchObject({ status: "not_available", pending: null });
  });

  it("the agent cannot reply to or forward a message that it cannot read", async () => {
    const s = setup();
    s.rule("email://addr/sam@partner.example", "deny", "read");
    for (const input of [{ replyToMessageId: "msg1" }, { forwardMessageId: "msg1", to: ["new@third.example"] }]) {
      expect(await s.gmail.sendMessage(s.ctx(), { ...input, body: "x", ...P })).toMatchObject({ status: "not_available", pending: null, message: null });
    }
  });

  const ORIGINALS = [{ forwardMessageId: "msg1", to: ["new@third.example"] }, { replyToMessageId: "msg1", to: ["new@third.example"] }, { threadId: "thr1", to: ["new@third.example"] }];
  it.each(["claude-code", "*"].flatMap((who) => ORIGINALS.map((input) => [who, input] as const)))("a deny on the original sender for %s wins over an allow rule of the account, for %j", async (who, input) => {
    const allowed = () => { const s = setup(); s.rule("email:work:*", "allow", "read"); s.rule("email:work:*", "allow", "create"); return s; };
    const control = allowed();
    expect(await control.gmail.createDraft(control.ctx(), { ...input, body: "x", ...P })).toMatchObject({ written: true });
    // The sender, a Cc recipient, and the domain of both.
    for (const scope of ["email://addr/kim@partner.example", "email://addr/sam@partner.example", "email://domain/partner.example"]) {
      for (const [tool, op] of [["createDraft", "create"], ["createDraft", "*"], ["sendMessage", "*"]] as const) {
        const s = allowed();
        s.rule(scope, "deny", op, who);
        expect(await s.gmail[tool](s.ctx(), { ...input, body: "x", ...P }), `${tool} ${op} ${scope}`).toMatchObject({ status: "not_available", pending: null, written: false, message: null });
        expect(s.box.writes).toEqual([]);
        expect(s.app.owner.list()).toEqual([]);
      }
    }
  });

  it("a deny on the original sender that comes after the approval stops the draft", async () => {
    const s = setup();
    const r = await s.gmail.createDraft(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], body: "x", ...P });
    s.app.owner.decide(r.pending!.request_id, "allow_once");
    s.rule("email://addr/kim@partner.example", "deny", "create", "*");
    expect(await s.check(r.pending!.request_id)).toMatchObject({ status: "not_available", written: false });
    expect(s.box.writes).toEqual([]);
  });

  describe("each original participant counts", () => {
    const FIRST = "first@origin.example";
    /** The first message of the thread is from a person who is not in the last one. */
    const twoSenders = () => {
      const s = setup();
      s.box.messages.clear();
      const add = (id: string, from: string) => s.box.messages.set(id, mail(id, { From: from, To: "alex@salvor.example", Subject: "Fictional budget", "Message-ID": `<${id}@partner.example>` }, "Text", { threadId: "thr1" }));
      add("m1", FIRST); add("m2", "kim@partner.example");
      return s;
    };
    const denied = async (s: Setup, r: Awaited<ReturnType<Setup["check"]>> | Awaited<ReturnType<typeof CALLS.gmail_send_draft>>) => {
      expect(r).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(s.box.sends).toEqual([]);
    };
    /** The owner approves the request, and then denies the person. */
    const late = async (s: Setup, r: Awaited<ReturnType<typeof CALLS.gmail_send_draft>>, who = FIRST) => {
      s.app.owner.decide(r.pending!.request_id, "allow_once");
      s.rule(`email://addr/${who}`, "deny");
      return s.check(r.pending!.request_id);
    };

    it.each([{ threadId: "thr1" }, { replyToMessageId: "m2" }])("a reply with %j: the first sender of the thread, before the request and after the approval", async (target) => {
      const reply = (s: Setup) => s.gmail.sendMessage(s.ctx(), { ...target, body: "ok", ...P });
      const before = twoSenders();
      before.rule(`email://addr/${FIRST}`, "deny");
      await denied(before, await reply(before));
      const after = twoSenders();
      await denied(after, await late(after, await reply(after)));
      const control = twoSenders();
      expect(await control.approve(await reply(control))).toMatchObject({ written: true });
    });

    const SAVED = [["a reply", { threadId: "thr1", to: ["new@third.example"] }], ["a forward", { forwardMessageId: "m1", to: ["new@third.example"] }]] as const;
    it.each(SAVED)("a saved draft of %s: each change of it, before the request and after the approval", async (_name, input) => {
      for (const allowed of [true, false]) {
        const s = twoSenders();
        if (allowed) for (const op of ["read", "create"] as const) s.rule("email:work:*", "allow", op);
        const made = await s.gmail.createDraft(s.ctx(), { ...input, to: ["new@third.example"], body: "x", ...P });
        const saved = allowed ? made : await s.approve(made);
        expect(saved).toMatchObject({ written: true });
        const draftId = saved.draft_id!;
        const subject = "forwardMessageId" in input ? "Fwd: Fictional budget" : "Re: Fictional budget";
        const update = () => s.gmail.updateDraft(s.ctx(), { draftId, to: ["new@third.example"], subject, body: "New", ...P });
        // The draft keeps its original message after an update.
        expect(await s.approve(await update())).toMatchObject({ written: true });
        const calls = [() => s.gmail.sendDraft(s.ctx(), { draftId, ...P }), update, () => s.gmail.deleteDraft(s.ctx(), { draftId, ...P })];
        const writes = s.box.writes.length;
        for (const call of calls) {
          await denied(s, await late(s, await call()));
          // The deny is there now, so a new request stops at once.
          await denied(s, await call());
          for (const rule of s.app.rules.list()) if (rule.decision === "deny") s.app.rules.remove(rule.id);
        }
        expect(s.box.writes).toHaveLength(writes);
        expect(await s.approve(await calls[0]!())).toMatchObject({ written: true });
      }
    });

    it("a forward draft whose original message is gone is not sent or changed, and Warden does not delete it", async () => {
      const s = twoSenders();
      const { draft_id } = await s.approve(await s.gmail.createDraft(s.ctx(), { forwardMessageId: "m1", to: ["new@third.example"], ...P }));
      s.box.messages.delete("m1");
      const writes = s.box.writes.length;
      for (const change of [() => s.gmail.sendDraft(s.ctx(), { draftId: draft_id!, ...P }), () => s.gmail.updateDraft(s.ctx(), { draftId: draft_id!, subject: "Fwd: Fictional budget", body: "x", ...P }), () => s.gmail.deleteDraft(s.ctx(), { draftId: draft_id!, ...P })]) {
        expect(await change()).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("cannot find the original message") });
      }
      expect(s.box.writes).toHaveLength(writes);
    });

    const RECIPIENT = "new@third.example";
    /** A saved draft of a reply or a forward for another person. */
    const savedDraft = async (input: object) => {
      const s = twoSenders();
      const { draft_id } = await s.approve(await s.gmail.createDraft(s.ctx(), { ...input, to: [RECIPIENT], body: "x", ...P }));
      return { s, draftId: draft_id!, subject: "forwardMessageId" in input ? "Fwd: Fictional budget" : "Re: Fictional budget", writes: s.box.writes.length };
    };
    const stopped = async (s: Setup, r: Parameters<typeof denied>[1], writes: number) => {
      await denied(s, r);
      expect(s.box.writes).toHaveLength(writes);
    };
    const changes = ({ s, draftId, subject }: Awaited<ReturnType<typeof savedDraft>>, to = [RECIPIENT]) => ({
      send: () => s.gmail.sendDraft(s.ctx(), { draftId, ...P }), update: () => s.gmail.updateDraft(s.ctx(), { draftId, to, subject, body: "New", ...P }), remove: () => s.gmail.deleteDraft(s.ctx(), { draftId, ...P }) });

    describe.each(SAVED)("a saved draft of %s keeps its recipients next to the original people", (_name, input) => {
      it.each(["send", "update", "remove"] as const)("%s: a deny of the recipient, before the request and after the approval", async (change) => {
        const before = await savedDraft(input);
        before.s.rule(`email://addr/${RECIPIENT}`, "deny");
        await stopped(before.s, await changes(before)[change](), before.writes);
        const after = await savedDraft(input);
        await stopped(after.s, await late(after.s, await changes(after)[change](), RECIPIENT), after.writes);
      });
      it.each(["send", "update", "remove"] as const)("%s: a deny of reads of the original sender after the approval", async (change) => {
        const d = await savedDraft(input);
        const r = await changes(d)[change]();
        d.s.app.owner.decide(r.pending!.request_id, "allow_once");
        d.s.rule(`email://addr/${FIRST}`, "deny", "read");
        await stopped(d.s, await d.s.check(r.pending!.request_id), d.writes);
      });
      it("a deny of a new recipient stops an update, also with an allow rule of the account", async () => {
        const d = await savedDraft(input);
        d.s.rule("email:work:*", "allow", "update");
        d.s.rule("email://addr/blocked@bad.example", "deny");
        await stopped(d.s, await changes(d, ["blocked@bad.example"]).update(), d.writes);
        expect(await changes(d).update()).toMatchObject({ written: true });
      });
    });

    const LATE = "late@bad.example";
    /** Another person writes in the thread. */
    const arrives = (s: Setup) => { s.box.messages.set("m3", mail("m3", { From: LATE, To: "alex@salvor.example", Subject: "Re: Fictional budget", "Message-ID": "<m3@partner.example>" }, "Late", { threadId: "thr1" })); };
    const THREADED = ["send", "create"].flatMap((tool) => [{ threadId: "thr1" }, { replyToMessageId: "m2" }].map((target) => [tool, target] as const));
    const inThread = (s: Setup, tool: string, target: object) => (tool === "send" ? s.gmail.sendMessage(s.ctx(), { ...target, body: "ok", ...P }) : s.gmail.createDraft(s.ctx(), { ...target, body: "ok", ...P }));

    it.each(THREADED)("%s with %j: a denied person who writes in the thread after the approval stops it", async (tool, target) => {
      for (const op of ["*", "read"] as const) {
        const s = twoSenders();
        s.rule(`email://addr/${LATE}`, "deny", op);
        const r = await inThread(s, tool, target);
        s.app.owner.decide(r.pending!.request_id, "allow_once");
        arrives(s);
        await stopped(s, await s.check(r.pending!.request_id), 0);
        expect(s.audits().at(-1)).toMatchObject({ note: "denied", write: { phase: "result", outcome: "failed_before_send" } });
        // The approval ends with it.
        for (const rule of s.app.rules.list()) s.app.rules.remove(rule.id);
        expect(await s.check(r.pending!.request_id)).toMatchObject({ written: false });
        expect(s.box.writes).toEqual([]);
      }
      const control = twoSenders();
      const r = await inThread(control, tool, target);
      arrives(control);
      expect(await control.approve(r)).toMatchObject({ written: true });
    });

    it.each(["send", "update", "remove"] as const)("%s of a saved reply draft: a denied person who writes in the thread after the approval stops it", async (change) => {
      const d = await savedDraft({ threadId: "thr1" });
      d.s.rule(`email://addr/${LATE}`, "deny");
      const r = await changes(d)[change]();
      d.s.app.owner.decide(r.pending!.request_id, "allow_once");
      arrives(d.s);
      await stopped(d.s, await d.s.check(r.pending!.request_id), d.writes);
    });

    it("an allow rule does not cover a thread that got a person with an Ask for drafts. An Ask for reads only does not count", async () => {
      const readsOnly = twoSenders();
      for (const op of ["read", "create"] as const) readsOnly.rule("email:work:*", "allow", op);
      readsOnly.rule(`email://addr/${LATE}`, "ask", "read");
      arrives(readsOnly);
      expect(await readsOnly.gmail.createDraft(readsOnly.ctx(), { threadId: "thr1", body: "ok", ...P })).toMatchObject({ written: true, pending: null });
      const s = twoSenders();
      for (const op of ["read", "create"] as const) s.rule("email:work:*", "allow", op);
      s.rule(`email://addr/${LATE}`, "ask", "create");
      let reads = 0;
      s.box.before = (call) => { if (call.path === "/threads/thr1" && ++reads === 3) arrives(s); };
      expect(await s.gmail.createDraft(s.ctx(), { threadId: "thr1", body: "ok", ...P })).toMatchObject({ written: false });
      // Two checks before the decision, and one right before the write.
      expect(reads).toBe(3);
      expect(s.box.writes).toEqual([]);
      expect(s.audits().at(-1)).toMatchObject({ note: "rules_changed" });
    });

    it("no write when Warden cannot read the thread again, or when the original message is gone", async () => {
      for (const make of [(s: Setup) => s.gmail.sendMessage(s.ctx(), { threadId: "thr1", body: "ok", ...P }), (s: Setup) => s.gmail.createDraft(s.ctx(), { replyToMessageId: "m2", body: "ok", ...P })]) {
        const down = twoSenders();
        const r = await make(down);
        down.box.nextRead = [new Response(null, { status: 503 })];
        expect((await down.approve(r)).message).toContain("This is temporary");
        expect(down.box.writes).toEqual([]);
        // Only a try that reads the thread can write.
        expect(await down.check(r.pending!.request_id)).toMatchObject({ written: true });
        for (const gone of [["m2"], ["m1", "m2"]]) {
          const s = twoSenders();
          const q = await make(s);
          for (const id of gone) s.box.messages.delete(id);
          expect(await s.approve(q)).toMatchObject({ written: false, pending: null, message: expect.stringContaining("cannot find the original message") });
          expect(s.box.writes).toEqual([]);
        }
      }
      const d = await savedDraft({ threadId: "thr1" });
      const r = await changes(d).send();
      d.s.box.messages.delete("m2");
      expect(await d.s.approve(r)).toMatchObject({ written: false, message: expect.stringContaining("cannot find the original message") });
      expect(await changes(d).send()).toMatchObject({ pending: null, message: expect.stringContaining("cannot find the original message") });
      expect(d.s.box.sends).toEqual([]);
    });

    it("a draft with a reply header of a message that Gmail does not have is not sent, changed or deleted", async () => {
      for (const headers of <Array<Record<string, string>>>[{ "In-Reply-To": "<gone@partner.example>" }, { References: "<gone@partner.example>" }, { "In-Reply-To": "not an id" }]) {
        const s = twoSenders();
        s.rule("email:work:*", "allow", "update");
        s.box.drafts.set("dr1", mail("dm1", { From: "alex@salvor.example", To: RECIPIENT, Subject: "Changed", ...headers }, "x", { threadId: "thr9", labelIds: ["DRAFT"] }));
        for (const tool of ["gmail_send_draft", "gmail_update_draft", "gmail_delete_draft"] as const) expect(await CALLS[tool](s)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringMatching(/cannot (find the original message|keep the reply headers)/) });
        expect(s.box.writes).toEqual([]);
      }
    });
  });

  it("a deny that comes after the approval stops the change", async () => {
    const s = setup();
    const r = await CALLS.gmail_send_message(s);
    s.app.owner.decide(r.pending!.request_id, "allow_once");
    s.rule("email:work:*", "deny");
    expect(await s.check(r.pending!.request_id)).toMatchObject({ status: "not_available", written: false });
    expect(s.box.writes).toEqual([]);
    expect(s.app.executions.forRequest(r.pending!.request_id)).toEqual([]);
  });
});

describe("only the owner approves", () => {
  it.each(TOOLS)("%s: approve_request is refused, and the request stays open for the owner", async (tool) => {
    for (const chat of [true, false]) {
      const s = setup({ chat, approvalMode: "client" });
      if (tool === "gmail_create_draft") askDrafts(s);
      const r = await CALLS[tool](s, new ChatApprover());
      expect(r.pending!.message).not.toContain("approve_request");
      const id = r.pending!.request_id;
      const refused = await s.app.warden.approveRequest(s.ctx(new ChatApprover()), id, "allow_once");
      expect(refused).toMatchObject({ written: false, message: expect.stringContaining(OWNER_ONLY) });
      expect(s.state(r)).toBe("pending");
      expect(s.box.writes).toEqual([]);
      expect(s.audits().at(-1)).toMatchObject({ tool: "approve_request", note: "chat_approval_not_for_writes" });
      expect(await s.approve(r)).toMatchObject({ written: true });
    }
  });

  it("another agent cannot use the request", async () => {
    const s = setup();
    const r = await CALLS.gmail_send_message(s);
    s.app.owner.decide(r.pending!.request_id, "allow_once");
    const other = s.app.agents.add("other-bot").agent;
    expect((await s.app.warden.checkRequest({ agent: other, approver: new FakeApprover("elicitation") }, r.pending!.request_id)).written).toBeFalsy();
    expect(s.box.writes).toEqual([]);
  });
});
