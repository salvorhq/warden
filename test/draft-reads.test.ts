import { describe, expect, it } from "vitest";
import { MESSAGE_QUERY_ITEM } from "../src/messages/types.js";
import { FakeApprover } from "./helpers.js";
import { mail } from "./helpers/fake-gmail-write.js";
import { P, setup as withAsk, type Setup } from "./helpers/gmail-setup.js";

/**
 * HAR-130. A reply or a forward draft holds content of its original message, and Warden saves it without a question. So each later
 * read of the draft also applies the rules of that moment to the people of the original message.
 */
const NEW = "new@third.example";
const PARTNER = "email://domain/partner.example";
const COPIED = /fictional numbers|Fictional budget/;
const FORWARD = { forwardMessageId: "msg1", to: [NEW] };
const REPLY = { replyToMessageId: "msg1", to: [NEW] };
const SOURCES: Array<[string, object]> = [["forward", FORWARD], ["reply", REPLY]];

/** The agent can read the recipient of the draft and the people of the original message without a question. */
const setup = () => {
  const s = withAsk({ draftsAsk: false });
  s.box.drafts.clear();
  s.rule(`email://addr/${NEW}`, "allow", "*");
  s.rule(PARTNER, "allow", "*");
  return s;
};
const save = async (s: Setup, source: object = FORWARD) => {
  const r = await s.gmail.createDraft(s.ctx(), { body: "My words", ...source, ...P });
  expect(r).toMatchObject({ written: true, pending: null });
  return r;
};
const yes = () => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
type Read = (s: Setup, approver?: FakeApprover) => ReturnType<Setup["app"]["emailMessages"]["read"]>;
const read: Read = (s, a) => s.app.emailMessages.read(s.ctx(a), { chat: NEW, ...P });
const search: Read = (s, a) => s.app.emailMessages.search(s.ctx(a), { query: "numbers", chat: NEW, ...P });
const digest: Read = (s, a) => s.app.emailMessages.digest(s.ctx(a), { window: "7d", ...P });
const around: Read = (s, a) => s.app.emailMessages.read(s.ctx(a), { chat: NEW, around: `email://work/msg/${[...s.box.drafts.values()].at(-1)!.id}`, ...P });
const READS: Array<[string, Read]> = [["read", read], ["read around", around], ["search", search], ["digest", digest]];
const shown = (r: Awaited<ReturnType<Read>>) => r.chats.flatMap((c) => c.messages).filter((m) => m.folder === "drafts");
const hidden = (r: Awaited<ReturnType<Read>>) => { expect(shown(r)).toEqual([]); expect(JSON.stringify(r)).not.toMatch(COPIED); };

describe("a later read of a reply or forward draft", () => {
  it.each(READS)("%s gives the draft while the agent can read the original", async (_name, run) => {
    for (const [, source] of SOURCES) {
      const s = setup();
      s.rule("email:work:*", "allow", "*");
      await save(s, source);
      const r = await run(s);
      expect(r.pending).toBeNull();
      expect(JSON.stringify(shown(r))).toMatch(COPIED);
    }
  });

  it.each(READS)("%s holds the draft back after a new Ask rule for the original, and gives it after the owner approves the read", async (_name, run) => {
    for (const [name, source] of SOURCES) {
      const s = setup();
      s.rule("email:work:*", "allow", "*");
      await save(s, source);
      s.rule(PARTNER, "ask", "*");
      hidden(await run(s));
      // A query for one open person asks for nothing, and leaves out each message with a person who is not open. Now it asks.
      s.rule(`email://addr/${NEW}`, "ask", "*");
      expect(JSON.stringify(shown(await run(s, yes()))), name).toMatch(COPIED);
    }
  });

  it("the default counts too: without a rule for the original, a read of the draft gives nothing", async () => {
    for (const run of [read, search, around]) {
      const s = setup();
      await save(s);
      s.app.rules.remove(s.app.rules.list().find((r) => r.resource === PARTNER)!.id);
      hidden(await run(s));
    }
  });

  it.each(READS)("%s never gives the draft after a new Deny rule for the original, also when the owner approves the read", async (_name, run) => {
    for (const [, source] of SOURCES) for (const target of [PARTNER, "email://addr/sam@partner.example", "label:private"]) {
      const s = setup();
      s.rule("email:work:*", "allow", "*");
      s.rule("label:private", "deny", "*");
      await save(s, source);
      // The rule of a label can start to cover a person without a change of any rule.
      if (target === "label:private") { s.app.rules.remove(s.app.rules.list().find((r) => r.resource === PARTNER)!.id); s.app.labels.add("email://addr/kim@partner.example", "private"); }
      else s.rule(target, "deny", "*");
      hidden(await run(s));
      s.rule(`email://addr/${NEW}`, "ask", "*");
      const approved = await run(s, yes());
      hidden(approved);
      expect(s.audits().at(-1)!.items.some((i) => i.decision === "deny"), target).toBe(true);
    }
  });

  it("a rule for one kind of read counts for that kind only", async () => {
    const s = setup();
    await save(s);
    s.rule(PARTNER, "ask", "search");
    hidden(await search(s));
    expect(JSON.stringify(shown(await read(s)))).toMatch(COPIED);
  });

  it("a rule that comes while the call reads the text counts", async () => {
    for (const decision of ["ask", "deny"] as const) {
      const s = setup();
      const { message_id } = await save(s);
      let reads = 0;
      s.box.before = (call) => { if (call.path === `/messages/${message_id}` && ++reads === 1) s.rule(PARTNER, decision, "*"); };
      hidden(await read(s));
      expect(reads).toBe(1);
    }
  });

  it("the name of a person finds nobody through a draft that is held back", async () => {
    const s = setup();
    s.rule("email:work:*", "allow", "*");
    await save(s);
    s.rule(PARTNER, "deny", "*");
    const r = await s.app.emailMessages.read(s.ctx(), { chat: "third", ...P });
    expect(r.candidates ?? []).toEqual([]);
    hidden(r);
  });

  it("an edit in Gmail or an update through Warden does not lose the original", async () => {
    for (const [, source] of SOURCES) {
      const edited = setup();
      const { draft_id } = await save(edited, source);
      const draft = edited.box.drafts.get(draft_id!)!;
      // Gmail gives an edited draft another message ID. It stays in its thread.
      edited.box.drafts.set(draft_id!, { ...draft, id: "edited1" });
      edited.rule(PARTNER, "ask", "*");
      hidden(await read(edited));

      const updated = setup();
      const saved = await save(updated, source);
      const r = await updated.gmail.updateDraft(updated.ctx(), { draftId: saved.draft_id!, to: [NEW], subject: source === FORWARD ? "Fwd: Fictional budget" : "Re: Fictional budget", body: "New words", ...P });
      expect(await updated.approve(r)).toMatchObject({ written: true });
      updated.rule(PARTNER, "ask", "*");
      hidden(await read(updated));
    }
  });

  it("a draft whose save has no known result counts as a copy", async () => {
    for (const [, source] of SOURCES) {
      const s = setup();
      s.box.nextWrite = ["lost"];
      expect(await s.gmail.createDraft(s.ctx(), { body: "My words", ...source, ...P })).toMatchObject({ written: false });
      expect(s.box.drafts.size).toBe(1);
      expect(shown(await read(s))).toHaveLength(1);
      s.rule(PARTNER, "ask", "*");
      hidden(await read(s));
      // An older draft of the owner in another thread is not the lost one.
      s.box.drafts.set("own", mail("own1", { From: "alex@salvor.example", To: NEW, Subject: "Own" }, "Own words", { threadId: "thr-own", labelIds: ["DRAFT"], internalDate: String(Date.parse("2026-10-01T00:00:00Z")) }));
      expect(shown(await read(s)).map((m) => m.subject)).toEqual(["Own"]);
    }
  });

  it("a read that runs before the save is recorded holds the draft back too", async () => {
    for (const [, source] of SOURCES) {
      const s = setup();
      s.rule(PARTNER, "ask", "*");
      s.rule("email:work:*", "ask", "create");
      const request = await s.gmail.createDraft(s.ctx(), { body: "My words", ...source, ...P });
      let during: Awaited<ReturnType<Read>> | undefined;
      // Gmail has the draft, and Warden reads it back before it records the result.
      s.box.before = async (call) => {
        if (call.method !== "GET" || !call.path.startsWith("/drafts/")) return;
        s.box.before = undefined;
        during = await read(s);
      };
      expect(await s.approve(request)).toMatchObject({ written: true });
      expect(during).toBeDefined();
      hidden(during!);
    }
  });

  it("an original that is gone cannot be checked: a read asks, and a Deny on any person blocks", async () => {
    const s = setup();
    s.rule(`email://addr/${NEW}`, "ask", "search");
    await save(s);
    s.box.messages.delete("msg1");
    hidden(await read(s));
    expect(JSON.stringify(shown(await search(s, yes())))).toMatch(COPIED);
    s.rule("email://addr/else@fourth.example", "deny", "*");
    hidden(await search(s, yes()));
  });

  it("a failed read of the original gives nothing and keeps the approval", async () => {
    const s = setup();
    s.rule(`email://addr/${NEW}`, "ask", "search");
    await save(s);
    // The search itself lists each thread first, so only the read of the original by its ID fails.
    s.box.before = (call) => { if (call.path === "/messages/msg1") s.box.nextRead = [Response.json({}, { status: 500 })]; };
    s.box.messages.get("msg1")!.threadId = "thr-moved";
    const real = s.box.messages.get("msg1")!;
    s.box.messages.delete("msg1");
    const failed = await search(s, yes());
    expect(failed.status).toBe("not_available");
    hidden(failed);
    s.box.before = undefined;
    s.box.messages.set("msg1", real);
    expect(JSON.stringify(shown((await s.check(failed.pending!.request_id)) as typeof failed))).toMatch(COPIED);
  });

  it("the original of an original counts", async () => {
    const s = setup();
    s.box.messages.set("deep", mail("deep", { From: "lee@deep.example", To: "alex@salvor.example", Subject: "Deep", "Message-ID": "<deep@deep.example>" }, "Deep words"));
    s.rule("email://addr/lee@deep.example", "allow", "*");
    const sent = await s.approve(await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "deep", to: ["kim@partner.example"], body: "x", ...P }));
    await save(s, { forwardMessageId: sent.message_id!, to: [NEW] });
    expect(JSON.stringify(shown(await read(s)))).toContain("Deep words");
    s.rule("email://addr/lee@deep.example", "ask", "*");
    expect(JSON.stringify(shown(await read(s)))).not.toContain("Deep words");
  });

  it("other mail keeps its rules: a draft of the owner, a new email draft and a sent forward", async () => {
    const s = setup();
    s.box.drafts.set("own", mail("own1", { From: "alex@salvor.example", To: NEW, Subject: "Own" }, "Own words", { threadId: "thr-own", labelIds: ["DRAFT"] }));
    await save(s, { to: [NEW], subject: "Fresh" });
    await s.approve(await s.gmail.sendMessage(s.ctx(), { ...FORWARD, body: "Sent words", ...P }));
    s.rule(PARTNER, "ask", "*");
    const r = await read(s);
    expect(shown(r).map((m) => m.subject).sort()).toEqual(["Fresh", "Own"]);
    // The owner approved the send with the whole text, so it stays as before.
    expect(JSON.stringify(r)).toContain("Sent words");
  });
});
