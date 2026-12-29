import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { readOrigins } from "../src/gmail/origins.js";
import { MESSAGE_QUERY_ITEM } from "../src/messages/types.js";
import { FakeApprover } from "./helpers.js";
import { mail, parseRaw } from "./helpers/fake-gmail-write.js";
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
/** Saves a reply or a forward without a known result. `kept`: Gmail made the draft. It gives the command of the save. */
const lose = async (s: Setup, { kept = true, source = FORWARD as object } = {}) => {
  s.box.nextWrite = [kept ? "lost" : 503];
  expect(await s.gmail.createDraft(s.ctx(), { body: "My words", ...source, ...P })).toMatchObject({ written: false, draft_id: null });
  dated(s);
  return s.app.executions.unreconciled().at(-1)!.command_id;
};
/** Gmail gives each draft a time. */
const dated = (s: Setup) => { for (const draft of s.box.drafts.values()) draft.internalDate ??= String(NOW); };
const update = async (s: Setup, draftId: string, subject = "Fwd: Fictional budget") => {
  const r = await s.gmail.updateDraft(s.ctx(), { draftId, to: [NEW], subject, body: "New words", ...P });
  return r.pending ? await s.approve(r) : r;
};
/** An edit in Gmail: the draft keeps its ID and its thread, and gets another message ID and a newer time. */
const edit = (s: Setup, draftId: string, over: Partial<ReturnType<typeof mail>> = {}) => {
  const draft = { ...s.box.drafts.get(draftId)!, id: `edited-${draftId}`, internalDate: String(NOW + 60_000), ...over };
  s.box.drafts.set(draftId, draft);
};
const everything = (r: Awaited<ReturnType<Read>>) => r.chats.flatMap((c) => c.messages).map((m) => m.subject).sort();
const unresolved = (s: Setup) => s.app.db.prepare("SELECT id, account, thread_id, origins_json FROM gmail_unresolved_saves ORDER BY started_at, id").all();
const tracked = (s: Setup) => s.app.db.prepare("SELECT draft_id, created_by_warden, message_id, origins_json, state FROM gmail_drafts ORDER BY draft_id").all();

describe("a save with no known result", () => {
  it.each([false, true])("holds back each newer draft that it can have made, at any later time (the owner confirmed the save: %s)", async (confirmed) => {
    const s = setup();
    const command = await lose(s);
    if (confirmed) expect(s.app.executions.reconcile(command, "applied")).toBe(true);
    s.clock.now = new Date(NOW + 30 * DAY);
    ownDraft(s, "later", NOW + 29 * DAY);
    ownDraft(s, "older", NOW - DAY, "Old words", "Older");
    expect(subjects(await read(s))).toEqual(["Fwd: Fictional budget", "Lunch", "Older"]);
    s.rule(PARTNER, "ask", "*");
    s.box.calls.length = 0;
    for (let i = 0; i < 2; i++) expect(subjects(await read(s))).toEqual(["Older"]);
    // A read never looks for the draft in Gmail, and never ends the protection.
    expect(s.box.calls.filter((call) => call.path.startsWith("/drafts"))).toEqual([]);
    expect(unresolved(s)).toEqual([{ id: command, account: "work", thread_id: null, origins_json: JSON.stringify(["msg1"]) }]);
    s.rule(PARTNER, "deny", "*");
    s.rule(`email://addr/${NEW}`, "ask", "*");
    expect(subjects(await read(s, yes()))).toEqual(["Older"]);
  });

  it("ends when the owner says that the change did not happen", async () => {
    const s = setup();
    const command = await lose(s, { kept: false });
    ownDraft(s, "own", NOW + 1000);
    s.rule(PARTNER, "ask", "*");
    expect(subjects(await read(s))).toEqual([]);
    expect(s.app.executions.reconcile(command, "not_applied")).toBe(true);
    expect(subjects(await read(s))).toEqual(["Lunch"]);
  });

  it("a refused save leaves nothing", async () => {
    const s = setup();
    s.box.nextWrite = [400];
    expect(await s.gmail.createDraft(s.ctx(), { body: "My words", ...FORWARD, ...P })).toMatchObject({ written: false });
    expect(unresolved(s)).toEqual([]);
    expect(tracked(s)).toEqual([]);
  });

  it("a save of a new email without an original message leaves nothing", async () => {
    const s = setup();
    await lose(s, { source: { to: [NEW], subject: "Fresh" } });
    expect(unresolved(s)).toEqual([]);
  });

  it("an identical draft of the owner never takes the place of the lost one", async () => {
    const s = setup();
    await lose(s);
    const [lostId, lost] = [...s.box.drafts][0]!;
    // The copy comes first or last in each list of Gmail.
    for (const id of ["a-copy", "z-copy"]) s.box.drafts.set(id, { ...lost, id: `m-${id}`, threadId: `t-${id}`, internalDate: String(NOW + 1000) });
    s.rule(PARTNER, "ask", "*");
    hidden(await read(s));
    s.box.drafts.delete("a-copy");
    edit(s, lostId);
    hidden(await read(s));
  });

  it("identical concurrent saves: a known result closes only its own save", async () => {
    const s = setup();
    // The second save gets its result while the first one still waits for Gmail, and the answer of the first one is then lost.
    let second: Awaited<ReturnType<typeof save>> | undefined;
    s.box.nextWrite = [];
    s.box.before = async (call) => {
      if (call.method !== "POST" || second) return;
      s.box.before = undefined;
      second = await save(s);
      s.box.nextWrite = ["lost"];
    };
    expect(await s.gmail.createDraft(s.ctx(), { body: "My words", ...FORWARD, ...P })).toMatchObject({ written: false });
    dated(s);
    expect(s.box.drafts.size).toBe(2);
    expect(unresolved(s)).toHaveLength(1);
    s.rule(PARTNER, "ask", "*");
    hidden(await read(s));
    // The draft of the lost save is alone now.
    s.box.drafts.delete(second!.draft_id!);
    expect(s.box.drafts.size).toBe(1);
    hidden(await read(s));
  });

  it("two lost saves stay two saves", async () => {
    const s = setup();
    await lose(s);
    await lose(s);
    expect(unresolved(s)).toHaveLength(2);
    s.rule(PARTNER, "ask", "*");
    hidden(await read(s));
  });

  it("a draft that Warden created with a known result is free", async () => {
    const s = setup();
    await lose(s, { kept: false });
    await save(s, { to: [NEW], subject: "Fresh" });
    dated(s);
    s.rule(PARTNER, "ask", "*");
    expect(subjects(await read(s))).toEqual(["Fresh"]);
  });

  it("a lost reply holds back only the drafts in its thread", async () => {
    const s = setup();
    await lose(s, { source: REPLY });
    ownDraft(s, "other", NOW + 1000);
    s.rule(PARTNER, "ask", "*");
    expect(subjects(await read(s))).toEqual(["Lunch"]);
  });

  it("a draft without a time is held back", async () => {
    const s = setup();
    await lose(s, { kept: false });
    ownDraft(s, "own", NOW - DAY);
    delete s.box.drafts.get("own")!.internalDate;
    s.rule(PARTNER, "ask", "*");
    expect(subjects(await read(s))).toEqual([]);
  });

  it("an update through Warden does not show who created the draft, so the rules of the original stay for reads and changes", async () => {
    for (const source of [FORWARD, REPLY]) {
      const s = setup();
      await lose(s, { source });
      const draftId = [...s.box.drafts.keys()][0]!;
      expect(await update(s, draftId, source === FORWARD ? "Fwd: Fictional budget" : "Re: Fictional budget")).toMatchObject({ written: true });
      dated(s);
      expect(tracked(s)).toMatchObject([{ draft_id: draftId, created_by_warden: 0, message_id: s.box.drafts.get(draftId)!.id }]);
      expect(unresolved(s)).toHaveLength(1);
      s.rule(PARTNER, "ask", "*");
      expect(shown(await read(s))).toEqual([]);
      // The rules for changes look at the original too: no update, no send and no deletion after a Deny rule for it.
      s.rule(PARTNER, "deny", "*");
      const writes = s.box.writes.length;
      const calls = [() => s.gmail.updateDraft(s.ctx(), { draftId, to: [NEW], subject: "x", body: "x", ...P }), () => s.gmail.sendDraft(s.ctx(), { draftId, ...P }), () => s.gmail.deleteDraft(s.ctx(), { draftId, ...P }),
        () => s.gmail.modifyLabels(s.ctx(), { messageId: s.box.drafts.get(draftId)!.id, addLabels: ["STARRED"], ...P })];
      for (const call of calls) expect(await call()).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(s.box.writes).toHaveLength(writes);
      expect(s.audits().at(-1)!.note).toBe("denied");
    }
  });

  it("a Deny rule for the original of a lost forward stops a change of a draft that it can be, and of no older draft", async () => {
    const s = setup();
    await lose(s);
    ownDraft(s, "older", NOW - DAY);
    s.rule(PARTNER, "deny", "*");
    const lostId = [...s.box.drafts.keys()][0]!;
    expect(await s.gmail.updateDraft(s.ctx(), { draftId: lostId, to: [NEW], subject: "x", body: "x", ...P })).toMatchObject({ status: "not_available", pending: null });
    expect((await s.gmail.updateDraft(s.ctx(), { draftId: "older", to: [NEW], subject: "x", body: "x", ...P })).pending).not.toBeNull();
  });
});

describe("a draft that Gmail gives without its label", () => {
  it.each([["no labelIds", undefined], ["an empty list", []]] as const)("%s: an edited forward or reply keeps the rules of the original", async (_name, labels) => {
    const labelIds = labels && [...labels];
    for (const source of [FORWARD, REPLY]) for (const lost of [false, true]) {
      const s = setup();
      if (lost) await lose(s, { source }); else await save(s, source);
      edit(s, [...s.box.drafts.keys()][0]!, { labelIds });
      expect(JSON.stringify(await read(s))).toMatch(COPIED);
      s.rule(PARTNER, "ask", "*");
      for (const [name, run] of READS.filter(([each]) => each !== "digest")) expect(everything(await run(s)), name).toEqual([]);
      s.rule(PARTNER, "deny", "*");
      s.rule(`email://addr/${NEW}`, "ask", "*");
      expect(everything(await read(s, yes()))).toEqual([]);
      const messageId = [...s.box.drafts.values()][0]!.id;
      expect(await s.gmail.modifyLabels(s.ctx(), { messageId, addLabels: ["STARRED"], ...P })).toMatchObject({ status: "not_available", pending: null });
    }
  });

  it("a message without a label stays free in another thread, and before the save", async () => {
    const s = setup();
    await save(s);
    const plain = (id: string, at: number) => s.box.messages.set(id, mail(id, { From: NEW, To: "alex@salvor.example", Subject: id }, "Plain", { labelIds: undefined, internalDate: String(at) }));
    plain("later", NOW + DAY);
    s.rule(PARTNER, "ask", "*");
    expect(everything(await read(s))).toEqual(["later"]);
    await lose(s, { kept: false });
    plain("before", NOW - DAY);
    expect(everything(await read(s))).toEqual(["before"]);
  });
});

describe("another draft in the thread of a draft of Warden", () => {
  const other = (s: Setup, threadId: string) => { ownDraft(s, "own", NOW + 1000); s.box.drafts.get("own")!.threadId = threadId; };

  it("has the rules of the original while that draft is there, and is free after Warden deleted or sent it", async () => {
    for (const source of [FORWARD, REPLY]) for (const end of ["deleted", "sent"] as const) {
      const s = setup();
      const { draft_id, thread_id } = await save(s, source);
      dated(s);
      other(s, thread_id!);
      const run = end === "deleted" ? () => s.gmail.deleteDraft(s.ctx(), { draftId: draft_id!, ...P }) : () => s.gmail.sendDraft(s.ctx(), { draftId: draft_id!, ...P });
      const request = await run();
      s.rule(PARTNER, "ask", "*");
      expect(subjects(await read(s))).toEqual([]);
      expect(await s.approve(request)).toMatchObject({ written: true });
      expect(tracked(s)).toMatchObject([{ draft_id, state: end, origins_json: JSON.stringify(["msg1"]) }]);
      expect(subjects(await read(s)), end).toEqual(["Lunch"]);
      // The audit log keeps the whole history.
      expect(s.audits().some((entry) => entry.args?.written === true && entry.args.draft_id === draft_id && (entry.args.forward_message_id ?? entry.args.reply_to_message_id) === "msg1")).toBe(true);
    }
  });

  it("a deletion with a lost answer changes nothing", async () => {
    const s = setup();
    const { draft_id, thread_id } = await save(s);
    const request = await s.gmail.deleteDraft(s.ctx(), { draftId: draft_id!, ...P });
    s.box.nextWrite = ["lost"];
    expect(await s.approve(request)).toMatchObject({ written: false });
    other(s, thread_id!);
    s.rule(PARTNER, "ask", "*");
    expect(subjects(await read(s))).toEqual([]);
  });

  it("two drafts of Warden in one thread: the end of one keeps the rules of the other", async () => {
    const s = setup();
    const first = await save(s, REPLY);
    const second = await save(s, REPLY);
    dated(s);
    expect(second.thread_id).toBe(first.thread_id);
    expect(await s.approve(await s.gmail.deleteDraft(s.ctx(), { draftId: first.draft_id!, ...P }))).toMatchObject({ written: true });
    edit(s, second.draft_id!);
    other(s, first.thread_id!);
    s.rule(PARTNER, "ask", "*");
    expect(subjects(await read(s))).toEqual([]);
    expect(tracked(s)).toMatchObject([{ state: "deleted" }, { state: "active" }]);
  });

  it("a deletion while a read runs does not free the draft for that read", async () => {
    const s = setup();
    const { draft_id } = await save(s);
    edit(s, draft_id!);
    const text = s.box.drafts.get(draft_id!)!;
    let done = false;
    s.box.before = async (call) => {
      if (done || call.path !== `/messages/${text.id}`) return;
      done = true;
      // Gmail still answers this read with the text.
      s.app.db.prepare("UPDATE gmail_drafts SET state = 'deleted' WHERE draft_id = ?").run(draft_id);
      s.rule(PARTNER, "ask", "*");
    };
    hidden(await read(s));
    expect(done).toBe(true);
  });
});

describe("after a restart with the same database", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  /** The first app works with a database file and stops. The next app opens the file again, with the same mailbox. */
  const restarted = async (work: (s: Setup) => Promise<unknown>, between: (db: ReturnType<typeof openDb>) => void = () => {}) => {
    const dir = mkdtempSync(join(tmpdir(), "warden-draft-restart-")); dirs.push(dir);
    const file = join(dir, "warden.db");
    const first = withAsk({ draftsAsk: false, db: openDb(file) });
    first.box.drafts.clear();
    first.rule(`email://addr/${NEW}`, "allow", "*");
    first.rule(PARTNER, "allow", "*");
    await work(first);
    dated(first);
    between(first.app.db as ReturnType<typeof openDb>);
    first.app.close();
    const next = withAsk({ draftsAsk: false, db: openDb(file), restart: true });
    next.box.drafts = first.box.drafts;
    next.box.messages = first.box.messages;
    return next;
  };
  /** The database as an earlier version left it: the audit log and the commands, without the tables of the drafts. */
  const earlier = (db: ReturnType<typeof openDb>) => { db.exec("DROP TABLE gmail_drafts; DROP TABLE gmail_unresolved_saves; UPDATE schema_version SET version = 6"); };

  for (const [version, between] of [["this version", undefined], ["an earlier version", earlier]] as const) {
    it.each(SOURCES)(`a known %s keeps the rules of the original (${version})`, async (_name, source) => {
      const s = await restarted((first) => save(first, source), between);
      s.rule(PARTNER, "ask", "*");
      hidden(await read(s));
      edit(s, [...s.box.drafts.keys()][0]!);
      hidden(await read(s));
      edit(s, [...s.box.drafts.keys()][0]!, { labelIds: undefined });
      expect(everything(await read(s))).toEqual([]);
      s.app.close();
    });

    it(`an unresolved save keeps its protection, also after an update and in a later draft (${version})`, async () => {
      const s = await restarted(async (first) => { await lose(first); await update(first, [...first.box.drafts.keys()][0]!); }, between);
      expect(unresolved(s)).toMatchObject([{ account: "work", thread_id: null, origins_json: JSON.stringify(["msg1"]) }]);
      ownDraft(s, "later", NOW + DAY);
      s.rule(PARTNER, "ask", "*");
      expect(subjects(await read(s))).toEqual([]);
      s.rule(PARTNER, "deny", "*");
      const draftId = [...s.box.drafts.keys()][0]!;
      expect(await s.gmail.sendDraft(s.ctx(), { draftId, ...P })).toMatchObject({ status: "not_available", pending: null });
      s.app.close();
    });

    it(`a deleted draft stays deleted (${version})`, async () => {
      let thread = "";
      const s = await restarted(async (first) => {
        const { draft_id, thread_id } = await save(first);
        thread = thread_id!;
        await first.approve(await first.gmail.deleteDraft(first.ctx(), { draftId: draft_id!, ...P }));
      }, between);
      ownDraft(s, "own", NOW + 1000);
      s.box.drafts.get("own")!.threadId = thread;
      s.rule(PARTNER, "ask", "*");
      expect(subjects(await read(s))).toEqual(["Lunch"]);
      s.app.close();
    });
  }

  it("a save that a crash cut off is unresolved", async () => {
    const s = await restarted(async (first) => {
      // The process stops after Gmail made the draft and before Warden records the result.
      first.box.before = (call) => call.method === "GET" && call.path.startsWith("/drafts/") ? new Promise(() => {}) : undefined;
      void first.gmail.createDraft(first.ctx(), { body: "My words", ...FORWARD, ...P });
      await vi.waitFor(() => expect(first.box.drafts.size).toBe(1));
    });
    expect(s.app.executions.unreconciled()).toMatchObject([{ tool: "gmail_create_draft", state: "intent" }]);
    s.rule(PARTNER, "ask", "*");
    hidden(await read(s));
    s.app.close();
  });
});

describe("the lookup for a read", () => {
  it("uses the two indexed tables only, for one account", async () => {
    const s = setup();
    await save(s);
    await lose(s);
    const db = s.app.db;
    const sql: string[] = [];
    const spied = new Proxy(db, { get: (target, name) => name === "prepare" ? (text: string) => { sql.push(text); return target.prepare(text); } : Reflect.get(target, name) });
    const at = new Date(NOW + 1000).toISOString();
    const meta = (id: string) => ({ id, threadId: `t-${id}`, labelIds: ["DRAFT"], at });
    expect(readOrigins(spied, "work", [meta("x")]).get("x")).toEqual(["msg1"]);
    expect(readOrigins(spied, "home", [meta("x")]).size).toBe(0);
    expect(sql.length).toBeGreaterThan(2);
    for (const text of sql) {
      expect(text).not.toMatch(/audit/);
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...Array(text.split("?").length - 1).fill("x")) as Array<{ detail: string }>;
      for (const { detail } of plan) expect(detail, text).toMatch(/^SEARCH .* USING (COVERING )?INDEX/);
    }
  });
});

describe("a Reply-To that a read of the original does not show", () => {
  const HIDDEN = "hidden@fourth.example";
  const start = (headers: Record<string, string>) => {
    const s = setup();
    s.box.messages.set("re", mail("re", { From: "Kim Sample <kim@partner.example>", To: "alex@salvor.example", Subject: "Plan", "Message-ID": "<re@partner.example>", ...headers }, "Text", { threadId: "thr-re" }));
    return s;
  };
  const to = (s: Setup) => parseRaw((s.box.writes.at(-1)!.body as { message: { raw: string } }).message.raw).headers.To;

  it("is not in a reply draft, and no later read gives it", async () => {
    for (const replyTo of [HIDDEN, `kim@partner.example, ${HIDDEN}`]) for (const source of [{ replyToMessageId: "re" }, { threadId: "thr-re" }]) {
      const s = start({ "Reply-To": replyTo });
      const r = await save(s, source);
      expect(to(s)).toBe("kim@partner.example");
      const back = await s.app.emailMessages.read(s.ctx(), { chat: "kim@partner.example", ...P });
      expect(shown(back)).toHaveLength(1);
      expect(JSON.stringify([r, back])).not.toContain(HIDDEN);
    }
  });

  it("still counts when From, To or Cc shows it, and the agent can always name the recipient", async () => {
    const shownInCc = start({ "Reply-To": "Team <TEAM@partner.example>", Cc: "team@partner.example" });
    await save(shownInCc, { replyToMessageId: "re" });
    expect(to(shownInCc)).toBe("team@partner.example");
    const named = start({ "Reply-To": HIDDEN });
    await save(named, { replyToMessageId: "re", to: [NEW] });
    expect(to(named)).toBe(NEW);
  });

  it("in a message of the owner, the reply draft goes to the people of that message", async () => {
    const s = start({ From: "alex@salvor.example", To: "sam@partner.example", "Reply-To": HIDDEN });
    await save(s, { replyToMessageId: "re" });
    expect(to(s)).toBe("sam@partner.example");
  });

  it("is the recipient of a reply that goes out, because the owner sees it before the approval", async () => {
    const s = start({ "Reply-To": HIDDEN });
    const r = await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "re", body: "x", ...P });
    expect(s.box.sends).toEqual([]);
    expect(s.app.owner.show(r.pending!.request_id)!.question).toContain(`To: ${HIDDEN}`);
  });

  it("a Deny rule on it still blocks the draft", async () => {
    const s = start({ "Reply-To": HIDDEN });
    s.rule(`email://addr/${HIDDEN}`, "deny", "create");
    expect(await s.gmail.createDraft(s.ctx(), { replyToMessageId: "re", body: "x", ...P })).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(s.box.writes).toEqual([]);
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
