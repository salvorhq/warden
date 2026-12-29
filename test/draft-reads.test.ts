import { describe, expect, it } from "vitest";
import { mayHoldCopy } from "../src/gmail/lost-drafts.js";
import type { MailView } from "../src/gmail/api.js";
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

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-15T12:00:00Z");
/** The owner makes this draft in Gmail, in a thread of its own. */
const ownDraft = (s: Setup, id: string, at: number, text = "Lunch on Friday?", subject = "Lunch") =>
  s.box.drafts.set(id, mail(`m-${id}`, { From: "alex@salvor.example", To: NEW, Subject: subject }, text, { threadId: `t-${id}`, labelIds: ["DRAFT"], internalDate: String(at) }));
const subjects = (r: Awaited<ReturnType<Read>>) => shown(r).map((m) => m.subject).sort();
const found = (s: Setup) => s.audits().filter((entry) => entry.note === "lost_draft");
/** Saves a forward without a known result. `kept`: Gmail made the draft. `lookup`: Gmail answers right after the save. */
const lose = async (s: Setup, { kept = true, lookup = true } = {}) => {
  s.box.nextWrite = [kept ? "lost" : 503];
  let down = false;
  s.box.before = (call) => { if (call.method === "POST") down = true; else if (down && !lookup) s.box.nextRead = [Response.json({}, { status: 500 })]; };
  expect(await s.gmail.createDraft(s.ctx(), { body: "My words", ...FORWARD, ...P })).toMatchObject({ written: false, draft_id: null });
  s.box.before = undefined; s.box.nextRead = [];
  for (const draft of s.box.drafts.values()) draft.internalDate ??= String(NOW);
  return s.app.executions.unreconciled()[0]!.command_id;
};

describe("a forward whose save has no known result", () => {
  for (const confirmed of [false, true]) for (const lookup of [true, false]) {
    it(`${confirmed ? "a confirmed" : "an unknown"} save does not affect a later draft in another thread, when Warden finds the draft ${lookup ? "at once" : "at the next read"}`, async () => {
      const s = setup();
      const command = await lose(s, { lookup });
      expect(found(s)).toHaveLength(lookup ? 1 : 0);
      s.clock.now = new Date(NOW + 10 * DAY);
      if (confirmed) expect(s.app.executions.reconcile(command, "applied")).toBe(true);
      ownDraft(s, "later", NOW + 10 * DAY);
      s.rule(PARTNER, "ask", "*");
      expect(subjects(await read(s))).toEqual(["Lunch"]);
      // The audit log has the draft now, one time.
      const [draftId, draft] = [...s.box.drafts].find(([id]) => id !== "later")!;
      await read(s);
      expect(found(s).map((entry) => entry.args)).toEqual([{ account: "work", forward_message_id: "msg1", draft_id: draftId, message_id: draft.id, thread_id: draft.threadId }]);
      expect(JSON.stringify(found(s))).not.toMatch(/fictional numbers|Fictional budget|@/);
      expect(s.app.audit.verify().ok).toBe(true);
      // An edit in Gmail gives the draft another message ID and other text. It keeps the rules of the original.
      s.box.drafts.set(draftId, { ...draft, id: "edited1", internalDate: String(NOW + 10 * DAY) });
      expect(subjects(await read(s))).toEqual(["Lunch"]);
      s.rule(PARTNER, "deny", "*");
      s.rule(`email://addr/${NEW}`, "ask", "*");
      const approved = await read(s, yes());
      expect(subjects(approved)).toEqual(["Lunch"]);
      expect(JSON.stringify(approved)).not.toMatch(COPIED);
    });
  }

  it("Gmail never made the draft: later drafts are free, and nothing is recorded while the save can still arrive", async () => {
    const s = setup();
    await lose(s, { kept: false });
    ownDraft(s, "soon", NOW + 60_000);
    s.rule(PARTNER, "ask", "*");
    s.clock.now = new Date(NOW + 2 * 60_000);
    expect(shown(await read(s))).toEqual([]);
    expect(found(s)).toEqual([]);
    s.clock.now = new Date(NOW + 10 * DAY);
    ownDraft(s, "later", NOW + 10 * DAY, "See you there", "Dinner");
    expect(subjects(await read(s))).toEqual(["Dinner", "Lunch"]);
    ownDraft(s, "last", NOW + 11 * DAY, "Fictional budget: Can you send the fictional numbers?", "My own copy");
    // The search ended, so a draft that comes after it is not the lost one.
    expect(subjects(await read(s))).toEqual(["Dinner", "Lunch", "My own copy"]);
  });

  it("an edit before Warden finds the draft keeps the rules of the original, and an unrelated draft is free", async () => {
    const s = setup();
    await lose(s, { lookup: false });
    const [draftId, draft] = [...s.box.drafts][0]!;
    s.box.drafts.set(draftId, mail("edited1", { From: "alex@salvor.example", To: NEW, Subject: "Numbers" }, "Hi,\nthey wrote: can you SEND\nthe fictional numbers", { threadId: draft.threadId, labelIds: ["DRAFT"], internalDate: String(NOW + 2 * DAY) }));
    s.clock.now = new Date(NOW + 10 * DAY);
    ownDraft(s, "later", NOW + 10 * DAY);
    s.rule(PARTNER, "ask", "*");
    expect(subjects(await read(s))).toEqual(["Lunch"]);
    expect(found(s)[0]!.args).toEqual({ account: "work", forward_message_id: "msg1", possible: JSON.stringify([draft.threadId, `d-${draftId}`]) });
    // Also after another edit that leaves nothing to compare.
    s.box.drafts.get(draftId)!.id = "edited2";
    expect(subjects(await read(s))).toEqual(["Lunch"]);
  });

  it("the drafts stay held back while Gmail cannot list them", async () => {
    const s = setup();
    await lose(s, { lookup: false });
    ownDraft(s, "later", NOW + 10 * DAY);
    s.clock.now = new Date(NOW + 10 * DAY);
    s.rule(PARTNER, "ask", "*");
    s.box.before = (call) => { if (call.path === "/drafts") s.box.nextRead = [Response.json({}, { status: 500 })]; };
    expect(shown(await read(s))).toEqual([]);
    expect(found(s)).toEqual([]);
    s.box.before = undefined;
    expect(subjects(await read(s))).toEqual(["Lunch"]);
  });

  it("two lost saves of the same forward each find their own draft", async () => {
    const s = setup();
    await lose(s);
    s.box.nextWrite = ["lost"];
    await s.gmail.createDraft(s.ctx(), { body: "My words", ...FORWARD, ...P });
    expect(new Set(found(s).map((entry) => entry.args!.draft_id))).toEqual(new Set(s.box.drafts.keys()));
    s.rule(PARTNER, "ask", "*");
    expect(shown(await read(s))).toEqual([]);
  });

  it("mayHoldCopy: each part of the original counts, and so does each doubt", () => {
    const view = (over: Partial<MailView>, text = "") => ({ subject: "", from: "", to: "", cc: "", complete: true, unreadable: false, body: { kind: "text", value: text }, ...over }) as MailView;
    const original = view({ subject: "Re: Fictional budget", from: "Kim <kim@partner.example>", to: "alex@salvor.example" }, "Please pay invoice 48213 before the end of the month");
    const holds = (draft: MailView | null, from: MailView | null = original) => mayHoldCopy(draft, from, "alex@salvor.example");
    expect(holds(view({ subject: "Lunch" }, "See you on Friday. alex@salvor.example"))).toBe(false);
    for (const text of ["the fictional\nBUDGET", "48213", "BEFORE the  end, really", "ask kim@partner.example", "- Forwarded message -"]) expect(holds(view({}, text)), text).toBe(true);
    expect(holds(view({ body: { kind: "alternatives", parts: [{ kind: "text", value: "x" }, { kind: "html", value: "<p>pay <b>invoice</b> 48213</p>" }] } }))).toBe(true);
    for (const doubt of [null, view({ complete: false }), view({ unreadable: true })]) { expect(holds(doubt)).toBe(true); expect(holds(view({}, "x"), doubt)).toBe(true); }
    expect(holds(view({}, "Yes"), view({}, "yes!"))).toBe(true);
    expect(holds(view({}, "我们明天见"), view({}, "请付款，我们明天再说"))).toBe(true);
  });
});

describe("a draft whose original cannot be read", () => {
  /** An older forward draft and a newer ordinary email of the same person. Gmail refuses the original of the draft. */
  const mixed = async (draftAt = NOW - DAY) => {
    const s = setup();
    s.rule("email:work:*", "allow", "*");
    await save(s);
    for (const draft of s.box.drafts.values()) draft.internalDate = String(draftAt);
    s.box.messages.get("msg1")!.internalDate = String(NOW - 5 * DAY);
    s.box.messages.set("plain", mail("plain", { From: NEW, To: "alex@salvor.example", Subject: "Plain" }, "Plain numbers", { internalDate: String(NOW) }));
    let tries = 0;
    const fail = () => {
      // The search lists each thread first, so only the read of the original by its ID fails.
      const real = s.box.messages.get("msg1")!;
      s.box.messages.delete("msg1");
      s.box.before = (call) => { if (call.path === "/messages/msg1") { tries++; s.box.nextRead = [Response.json({}, { status: 500 })]; } };
      return () => { s.box.before = undefined; s.box.messages.set("msg1", real); };
    };
    return { s, fail, tries: () => tries };
  };
  const all = (r: Awaited<ReturnType<Read>>) => r.chats.flatMap((c) => c.messages).map((m) => m.subject);

  it("a limit of one gives the newer email, and Warden never asks for the original of the older draft", async () => {
    const { s, fail, tries } = await mixed();
    fail();
    for (const r of [await s.app.emailMessages.read(s.ctx(), { chat: NEW, limit: 1, ...P }), await s.app.emailMessages.search(s.ctx(), { query: "numbers", chat: NEW, limit: 1, ...P })]) {
      expect(r.status).toBe("ok");
      expect(all(r)).toEqual(["Plain"]);
      hidden(r);
    }
    expect(tries()).toBe(0);
  });

  it("a digest without archived messages does not ask for the original of a draft that it leaves out", async () => {
    const { s, fail, tries } = await mixed();
    fail();
    const r = await s.app.emailMessages.digest(s.ctx(), { window: "7d", include_archived: false, ...P });
    expect(r.status).toBe("ok");
    expect(all(r)).toEqual(["Plain"]);
    expect(tries()).toBe(0);
  });

  it.each([["read", read], ["search", search], ["digest", digest]] as Array<[string, Read]>)("%s gives the other messages without the draft, and the draft again later", async (_name, run) => {
    const { s, fail } = await mixed();
    const repair = fail();
    const r = await run(s);
    expect(r.status).toBe("ok");
    expect(all(r)).toEqual(["Plain"]);
    hidden(r);
    expect(s.audits().at(-1)!.args!.failed_accounts).toContain("work");
    repair();
    expect(JSON.stringify(shown(await run(s)))).toMatch(COPIED);
  });

  it("a newer draft that fails gives its place to the next message", async () => {
    const { s, fail } = await mixed(NOW + 1000);
    fail();
    const r = await s.app.emailMessages.read(s.ctx(), { chat: NEW, limit: 1, ...P });
    expect(all(r)).toEqual(["Plain"]);
    hidden(r);
  });

  it("without another message the answer is not available, not empty", async () => {
    const { s, fail } = await mixed();
    s.box.messages.delete("plain");
    fail();
    const r = await read(s);
    expect(r.status).toBe("not_available");
    hidden(r);
  });

  it("an approved request keeps its approval when a draft of its answer fails, and a limit that leaves the draft out completes it", async () => {
    const { s, fail } = await mixed();
    s.rule(`email://addr/${NEW}`, "ask", "*");
    const repair = fail();
    const failed = await read(s, yes());
    expect(failed.status).toBe("not_available");
    expect(all(failed)).toEqual([]);
    const one = await s.app.emailMessages.read(s.ctx(yes()), { chat: NEW, limit: 1, ...P });
    expect(one.status).toBe("ok");
    expect(all(one)).toEqual(["Plain"]);
    repair();
    const retried = (await s.check(failed.pending!.request_id)) as typeof failed;
    expect(all(retried).sort()).toEqual(["Fwd: Fictional budget", "Plain"]);
  });

  it("a name still finds the person when another message names the same address", async () => {
    const { s, fail } = await mixed();
    fail();
    const byName = () => s.app.emailMessages.read(s.ctx(), { chat: "third", ...P });
    const r = await byName();
    expect(all(r)).toEqual(["Plain"]);
    hidden(r);
    // Only the draft names this person now, so an empty answer would be wrong.
    s.box.messages.delete("plain");
    expect((await byName()).status).toBe("not_available");
  });
});
