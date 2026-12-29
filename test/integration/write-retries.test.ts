import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../../src/db.js";
import { REPEAT_WINDOW_MS } from "../../src/write-keys.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE, DRIVE_READONLY, GMAIL_MODIFY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { FakeApprover, makeApp } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";
import { FakeGoogle, uri } from "../helpers/fake-calendar-edit.js";
import { FakeDriveApi } from "../helpers/fake-drive.js";
import { FakeMailbox } from "../helpers/fake-gmail-write.js";

/** HAR-125: a retry of a change never makes a second request or a second write, for each way that permits the change. */
const START = new Date("2026-10-15T12:00:00Z");
const EVENT = { title: "Fictional call", start: "2026-10-20T12:00:00Z", end: "2026-10-20T12:30:00Z", purpose: "A fictional change" };
const DRAFT = { to: ["kim@partner.example"], subject: "Fictional", body: "Text", purpose: "A fictional change" };
const FILE = { name: "Plan", type: "document" as const, content: "# Plan", folder: "gdrive:folder:fldFinance", purpose: "A fictional change" };
const cleanup: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const end of cleanup.splice(0).reverse()) await end(); });

function world(db?: ReturnType<typeof openDb>, fakes = { mail: new FakeMailbox(), drive: new FakeDriveApi(), calendar: new FakeCalendarApi(), events: new FakeGoogle() }) {
  const clock = { now: START };
  const googleFetch: typeof fetch = (input, init) => (String(input).includes("/users/me") ? fakes.mail : fakes.events).fetch(input, init);
  const app = makeApp({}, () => clock.now, { calendarApiFor: () => fakes.calendar, driveApiFor: () => fakes.drive, googleFetch }, "", db);
  cleanup.push(() => app.close());
  if (!app.emailAccounts.get("work")) {
    app.emailAccounts.add("work", "alex@salvor.example", "api");
    app.emailAccounts.setStatus("work", "ok");
    app.googleTokens.save("work", { access_token: "at-x", refresh_token: "rt-x", expires_at: Date.now() + 86_400_000 * 3650,
      scope: [GMAIL_READONLY, GMAIL_MODIFY, CALENDAR_READONLY, CALENDAR_EVENTS, DRIVE_READONLY, DRIVE].join(" ") });
    app.agents.add("bot"); app.agents.add("other");
    app.rules.setOwnerRule("*", "gdrive:*", "ask", "*");
  }
  const ctx = (agent = "bot", signal?: AbortSignal) => ({ agent: app.agents.get(agent)!, approver: new FakeApprover("none"), changesWait: false, ...(signal ? { signal } : {}) });
  return { app, ...fakes, clock, ctx, wait: (ms: number) => { clock.now = new Date(clock.now.getTime() + ms); }, last: () => app.audit.tail(1)[0]!.entry,
    draft: (over: object = {}, who = "bot", signal?: AbortSignal) => app.gmail!.createDraft(ctx(who, signal), { ...DRAFT, ...over }),
    create: (over: object = {}, who = "bot") => app.calendar.createEvent(ctx(who), { ...EVENT, ...over }),
    check: (id: string) => app.warden.checkRequest(ctx(), id) };
}
const allowDrafts = (w: ReturnType<typeof world>) => w.app.rules.setOwnerRule("*", "email:work:*", "allow", "create");
const idOf = (r: { pending: { request_id: string } | null }) => r.pending!.request_id;

describe("a change that a rule allows (B1)", () => {
  it("one draft for a retry, also with another purpose, and a new draft after the window", async () => {
    const w = world(); allowDrafts(w);
    expect(await w.draft()).toMatchObject({ written: true });
    expect(await w.draft({ purpose: "Other words" })).toMatchObject({ written: false, pending: null, message: expect.stringContaining("already done") });
    expect(w.last()).toMatchObject({ note: "already_delivered", write: { phase: "receipt", outcome: "succeeded" } });
    expect(w.mail.writes).toHaveLength(1);
    w.wait(REPEAT_WINDOW_MS + 1);
    expect(await w.draft()).toMatchObject({ written: true });
    expect(w.mail.writes).toHaveLength(2);
  });

  it("copies at the same time make one draft, and each copy learns that it is done", async () => {
    const w = world(); allowDrafts(w);
    const answers = await Promise.all([w.draft(), w.draft(), w.draft()]);
    expect(w.mail.writes).toHaveLength(1);
    expect(answers.filter((r) => r.written)).toHaveLength(1);
    expect(answers.filter((r) => r.message?.includes("already done"))).toHaveLength(2);
  });

  it("the first caller goes away after Gmail made the draft", async () => {
    const w = world(); allowDrafts(w);
    const gone = new AbortController();
    w.mail.before = (call) => { if (call.method === "POST") gone.abort(); };
    await w.draft({}, "bot", gone.signal);
    expect(w.mail.writes).toHaveLength(1);
    expect(await w.draft()).toMatchObject({ written: false, message: expect.stringContaining("already done") });
    expect(w.mail.writes).toHaveLength(1);
  });

  it("an unknown result is not repeated, and a refused write can run again", async () => {
    const w = world(); allowDrafts(w);
    w.mail.nextWrite = ["lost"];
    await w.draft();
    expect(await w.draft()).toMatchObject({ written: false, message: expect.stringContaining("does not know") });
    expect(w.mail.writes).toHaveLength(1);
    w.mail.nextWrite = [429];
    expect(await w.draft({ subject: "Another" })).toMatchObject({ written: false });
    expect(await w.draft({ subject: "Another" })).toMatchObject({ written: true });
  });

  it("other content and another agent are other changes", async () => {
    const w = world(); allowDrafts(w);
    for (const r of [await w.draft(), await w.draft({ body: "Other text" }), await w.draft({}, "other")]) expect(r.written).toBe(true);
    // An agent that takes the name of a removed one starts with nothing.
    w.app.agents.remove("other"); w.app.db.prepare("INSERT INTO agents (id, token_hash, approval_mode, native_approval, chat_approval, prompt_wait_s, created_at, uid) VALUES ('other', 'x', 'client', 0, 1, NULL, '2026-10-15', 'agt_next')").run();
    expect(await w.draft({}, "other")).toMatchObject({ written: true });
    // A rename keeps the agent.
    w.app.agents.rename("bot", "renamed");
    expect(await w.draft({}, "renamed")).toMatchObject({ written: false, message: expect.stringContaining("already done") });
  });

  it("uses up the request that waited before the rule, so a later approval makes no second draft", async () => {
    const w = world();
    const id = idOf(await w.draft());
    allowDrafts(w);
    expect(await w.draft()).toMatchObject({ written: true, pending: null });
    expect(w.app.owner.list()).toEqual([]);
    expect(() => w.app.owner.decide(id, "allow_once")).toThrow();
    expect(await w.check(id)).toMatchObject({ written: false, message: expect.stringContaining("already done") });
    expect(w.mail.writes).toHaveLength(1);
  });

  it("without the self-hosted MCP flag, each call is its own change, as before", async () => {
    const w = world(); allowDrafts(w);
    const { changesWait: _flag, ...ctx } = w.ctx();
    for (let n = 0; n < 2; n++) expect(await w.app.gmail!.createDraft(ctx, DRAFT)).toMatchObject({ written: true });
    expect(w.app.db.prepare("SELECT * FROM write_keys").all()).toEqual([]);
  });
});

describe("a retry after the owner's answer (M1)", () => {
  it("before the write: it uses the approved request, one time", async () => {
    const w = world();
    const id = idOf(await w.create());
    w.app.owner.decide(id, "allow_once");
    const answers = await Promise.all([w.create(), w.create(), w.check(id)]);
    expect(answers.filter((r) => (r as { created?: boolean }).created)).toHaveLength(1);
    expect(w.calendar.inserted).toHaveLength(1);
    expect(w.app.owner.list()).toEqual([]);
  });

  it("after the write: no new request inside the window, and a new one after it", async () => {
    const w = world();
    const id = idOf(await w.create());
    w.app.owner.decide(id, "allow_once");
    await w.check(id);
    expect(await w.create()).toMatchObject({ created: false, pending: null, message: expect.stringContaining("already done") });
    expect(w.last()).toMatchObject({ request_id: id, write: { phase: "receipt" } });
    expect(w.app.owner.list()).toEqual([]);
    w.wait(REPEAT_WINDOW_MS + 1);
    expect(idOf(await w.create())).not.toBe(id);
  });

  it("a denied, withdrawn or expired request never counts", async () => {
    const w = world();
    const ids = [idOf(await w.create())];
    w.app.owner.decide(ids[0]!, "deny");
    ids.push(idOf(await w.create()));
    w.app.owner.decide(ids[1]!, "allow_once");
    w.app.lifecycle.ownerWithdraw(ids[1]!);
    ids.push(idOf(await w.create()));
    w.wait(25 * 3_600_000);
    ids.push(idOf(await w.create()));
    expect(new Set(ids).size).toBe(4);
    expect(w.calendar.inserted).toEqual([]);
  });

  it("a reply to a thread is sent one time, although the thread then ends with the sent reply", async () => {
    const w = world();
    const reply = () => w.app.gmail!.sendMessage(w.ctx(), { threadId: "thr1", body: "Fictional reply", purpose: "Reply" });
    const id = idOf(await reply());
    w.app.owner.decide(id, "allow_once");
    expect(await w.check(id)).toMatchObject({ written: true });
    expect(await reply()).toMatchObject({ pending: null, message: expect.stringContaining("already done") });
    expect(w.mail.sends).toHaveLength(1);
  });
});

it("an agent can set a value, set another one, and set the first one again", async () => {
  const w = world();
  const label = (addLabels: string[], removeLabels: string[]) => w.app.gmail!.modifyLabels(w.ctx(), { messageId: "msg1", addLabels, removeLabels, purpose: "Sort" });
  const run = async (add: string[], remove: string[]) => { const id = idOf(await label(add, remove)); w.app.owner.decide(id, "allow_once"); return w.check(id); };
  await run(["STARRED"], []);
  expect(await label(["STARRED"], [])).toMatchObject({ pending: null, message: expect.stringContaining("already done") });
  await run([], ["STARRED"]);
  expect(await run(["STARRED"], [])).toMatchObject({ written: true });
  expect(w.mail.writes).toHaveLength(3);
});

it("a retry of an edit finds the first one, although the event has the new title already", async () => {
  const w = world();
  const edit = () => w.app.calendarEdit!.flow.updateEvent(w.ctx(), { event: uri("team"), title: "New title", purpose: "Rename" });
  const id = idOf(await edit());
  expect(idOf(await edit())).toBe(id);
  w.app.owner.decide(id, "allow_once");
  expect(await w.check(id)).toMatchObject({ changed: true });
  expect(await edit()).toMatchObject({ pending: null, message: expect.stringContaining("already done") });
  expect(w.events.writes).toHaveLength(1);
});

describe("Google Drive", () => {
  const create = (w: ReturnType<typeof world>) => w.app.drive.createFile(w.ctx(), FILE);
  it("keeps the request after a rename of the folder (m1), and the audit log names the file of the first call (m2)", async () => {
    const w = world();
    const id = idOf(await create(w));
    const file = w.last().args!.file;
    w.drive.store.get("fldFinance")!.name = "Renamed folder";
    expect(idOf(await create(w))).toBe(id);
    expect(w.last()).toMatchObject({ request_id: id, args: { file } });
    w.app.owner.decide(id, "allow_once");
    expect(await w.check(id)).toMatchObject({ written: true });
    expect(await create(w)).toMatchObject({ pending: null, message: expect.stringContaining("already done") });
    expect(w.last()).toMatchObject({ args: { file }, items: [{ resource: file, outcome: "already_delivered" }] });
    expect(w.drive.created).toHaveLength(1);
  });
});

it("two processes on one database: the lookup and the insert hold the write lock together (M2)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "warden-retries-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "warden.db");
  const [one, two] = [openDb(path), openDb(path)];
  const a = world(one); const b = world(two, a);
  two.pragma("busy_timeout = 0");
  const blocked: unknown[] = [];
  const insert = a.app.pending.create.bind(a.app.pending);
  vi.spyOn(a.app.pending, "create").mockImplementation((...args) => {
    // The first process found no request, and it did not insert its own yet.
    try { two.transaction(() => undefined).immediate(); } catch (error) { blocked.push((error as { code?: string }).code); }
    return insert(...args);
  });
  const id = idOf(await a.create());
  expect(blocked).toEqual(["SQLITE_BUSY"]);
  expect(idOf(await b.create())).toBe(id);
  a.app.owner.decide(id, "allow_once");
  await Promise.all([a.create(), b.create()]);
  expect(a.calendar.inserted).toHaveLength(1);
  expect(one.prepare("SELECT COUNT(*) AS n FROM pending_requests").get()).toEqual({ n: 1 });
});
