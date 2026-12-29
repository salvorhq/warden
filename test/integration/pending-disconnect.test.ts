import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { openDb } from "../../src/db.js";
import { FakeApprover, makeApp } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";
import { FakeDriveApi } from "../helpers/fake-drive.js";
import { MemoryNotionSource, WIKI } from "../helpers/fake-notion.js";

/** HAR-125: a client that goes away after Warden stored a change, and which repeated change gets the waiting request. */
const EVENT = { title: "Fictional call", start: "2026-10-20T12:00:00Z", end: "2026-10-20T12:30:00Z", purpose: "A fictional change" };
const COMMENT = { tool: "notion_create_comment" as const, id: WIKI, text: "Fictional comment" };
const cleanup: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const end of cleanup.splice(0).reverse()) await end(); });

function setup() {
  const api = new FakeCalendarApi();
  const notion = new MemoryNotionSource();
  const clock = { now: new Date("2026-10-15T12:00:00Z") };
  const app = makeApp({}, () => clock.now, { calendarApiFor: () => api, driveApiFor: () => new FakeDriveApi(), notionSource: notion }, "sync_wait_seconds: 20");
  cleanup.push(() => app.close());
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-x", refresh_token: "rt-x", expires_at: Date.now() + 86_400_000 * 3650, scope: `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS} ${DRIVE_READONLY} ${DRIVE}` });
  app.agents.add("bot"); app.agents.add("other");
  const ctx = (o: { agent?: string; signal?: AbortSignal; isAuthorized?: () => boolean } = {}) =>
    ({ agent: app.agents.get(o.agent ?? "bot")!, approver: new FakeApprover("none"), changesWait: false, ...(o.signal ? { signal: o.signal } : {}), ...(o.isAuthorized ? { isAuthorized: o.isAuthorized } : {}) });
  /** The caller goes away in the moment after the request is stored. */
  const leaveAfterAsk = (left: () => void) => {
    const create = app.pending.create.bind(app.pending);
    vi.spyOn(app.pending, "create").mockImplementation((...args) => { const request = create(...args); left(); return request; });
  };
  const last = () => app.audit.tail(1)[0]!.entry;
  return { app, api, notion, clock, ctx, leaveAfterAsk, last };
}

describe("a caller that goes away while its change waits", () => {
  it.each(["gcal_create_event", "notion_create_comment"])("%s: the audit log says pending, and a repeated call finds the request", async (tool) => {
    const s = setup();
    const gone = new AbortController();
    s.leaveAfterAsk(() => gone.abort());
    const run = (ctx: ReturnType<typeof s.ctx>) => tool === "gcal_create_event" ? s.app.calendar.createEvent(ctx, EVENT) : s.app.notion.run(ctx, { purpose: EVENT.purpose }, COMMENT);
    const r = await run(s.ctx({ signal: gone.signal })).catch(() => null);
    expect(r?.pending ?? null).toBeNull();
    const [request] = s.app.owner.list();
    expect(s.last()).toMatchObject({ tool, status: "ok", note: "caller_gone", request_id: request!.id });
    expect(s.last().items).toMatchObject([{ decision: "ask", outcome: "pending" }]);
    expect((await run(s.ctx())).pending!.request_id).toBe(request!.id);
    expect(s.app.owner.list()).toHaveLength(1);
    expect([s.api.inserted.length, s.notion.writes.length]).toEqual([0, 0]);
  });

  it("a caller that lost its authority keeps the failure entry", async () => {
    const s = setup();
    const gone = new AbortController();
    let authorized = true;
    s.leaveAfterAsk(() => { authorized = false; gone.abort(); });
    expect(await s.app.calendar.createEvent(s.ctx({ signal: gone.signal, isAuthorized: () => authorized }), EVENT)).toMatchObject({ status: "not_available", pending: null });
    expect(s.last()).toMatchObject({ status: "not_available", note: "operation_failed", items: [] });
  });

  it("Notion: a caller that lost its authority keeps the failure entry", async () => {
    const s = setup();
    const gone = new AbortController();
    let authorized = true;
    s.leaveAfterAsk(() => { authorized = false; gone.abort(); });
    const ctx = s.ctx({ signal: gone.signal, isAuthorized: () => authorized });
    await expect(s.app.notion.run(ctx, { purpose: EVENT.purpose }, COMMENT)).rejects.toThrow();
    const [request] = s.app.owner.list();
    const failed = { status: "not_available", note: "operation_failed", items: [] };
    expect(s.app.audit.tail(10)).toHaveLength(1);
    expect(s.last()).toMatchObject({ tool: "notion_create_comment", request_id: request!.id, ...failed });
    await expect(s.app.notion.resume(ctx, request!.id)).rejects.toThrow();
    expect(s.app.audit.tail(10)).toHaveLength(2);
    expect(s.last()).toMatchObject({ tool: "check_request", ...failed });
    expect(s.notion.writes).toHaveLength(0);
  });
});

describe("a repeated change", () => {
  const id = async (r: Promise<{ pending: { request_id: string } | null }>) => (await r).pending!.request_id;

  it("gets the waiting request when only the purpose or its score differs", async () => {
    const s = setup();
    s.app.resolver.purposeFit = 0.9;
    const first = await id(s.app.calendar.createEvent(s.ctx(), EVENT));
    s.app.resolver.purposeFit = 0.1;
    expect(await id(s.app.calendar.createEvent(s.ctx(), { ...EVENT, purpose: "Other words", task_id: "t2" }))).toBe(first);
    s.app.owner.decide(first, "allow_once");
    expect(await s.app.warden.checkRequest(s.ctx(), first)).toMatchObject({ created: true });
    expect(s.api.inserted).toHaveLength(1);
  });

  it("gets a new request for another change, for another agent, and after an answer or the expiry", async () => {
    const s = setup();
    const first = await id(s.app.calendar.createEvent(s.ctx(), EVENT));
    const ids = [first, await id(s.app.calendar.createEvent(s.ctx(), { ...EVENT, title: "Another call" })), await id(s.app.calendar.createEvent(s.ctx({ agent: "other" }), EVENT))];
    s.app.owner.decide(first, "deny");
    ids.push(await id(s.app.calendar.createEvent(s.ctx(), EVENT)));
    s.clock.now = new Date(s.clock.now.getTime() + 25 * 3_600_000);
    ids.push(await id(s.app.calendar.createEvent(s.ctx(), EVENT)));
    expect(new Set(ids).size).toBe(5);
  });

  it("a new agent with the ID of a removed agent does not get the request of that agent", async () => {
    const s = setup();
    const first = await id(s.app.calendar.createEvent(s.ctx(), EVENT));
    s.app.agents.remove("bot");
    s.clock.now = new Date(s.clock.now.getTime() + 60_000);
    s.app.agents.add("bot");
    const second = await id(s.app.calendar.createEvent(s.ctx(), EVENT));
    expect(second).not.toBe(first);
    expect(await id(s.app.calendar.createEvent(s.ctx(), EVENT))).toBe(second);
  });

  it.each([["stands still", 0], ["goes back", -3_600_000]])("a replacement agent gets its own waiting request when the clock %s", async (_how, ms) => {
    const s = setup();
    const first = await id(s.app.calendar.createEvent(s.ctx(), EVENT));
    s.app.agents.remove("bot");
    s.app.agents.add("bot");
    s.clock.now = new Date(s.clock.now.getTime() + ms);
    const second = await id(s.app.calendar.createEvent(s.ctx(), EVENT));
    expect(second).not.toBe(first);
    expect(await id(s.app.calendar.createEvent(s.ctx(), EVENT))).toBe(second);
    const stored = s.app.pending.get(second)!;
    expect(stored.created_at >= s.app.agents.get("bot")!.created_at).toBe(true);
    // The owner still has the whole time to answer, by the clock, and the audit log names the owner's answer.
    expect(Date.parse(stored.expires_at) - s.clock.now.getTime()).toBe(24 * 3_600_000);
    s.app.owner.decide(second, "allow_once");
    expect(await s.app.warden.checkRequest(s.ctx(), second)).toMatchObject({ created: true });
    expect(s.last()).toMatchObject({ tool: "check_request", approval_path: "owner", weak: false });
  });

  it("two processes that share the database store one request for the same change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-two-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "warden.db");
    const [db, other] = [openDb(file), openDb(file)];
    cleanup.push(() => { db.close(); other.close(); });
    other.pragma("busy_timeout = 0");
    const app = makeApp({}, undefined, { notionSource: new MemoryNotionSource() }, "", db);
    const { agent } = app.agents.add("bot");
    const ctx = { agent, approver: new FakeApprover("none"), changesWait: false };
    // Between the lookup and the creation, the other process cannot write.
    const list = app.pending.listWaiting.bind(app.pending);
    let blocked: unknown;
    vi.spyOn(app.pending, "listWaiting").mockImplementationOnce((...args) => {
      const found = list(...args);
      try { other.exec("BEGIN IMMEDIATE"); other.exec("ROLLBACK"); } catch (error) { blocked = error; }
      return found;
    });
    const first = await id(app.notion.run(ctx, { purpose: EVENT.purpose }, COMMENT));
    expect(blocked).toMatchObject({ code: "SQLITE_BUSY" });
    expect(await id(app.notion.run(ctx, { purpose: EVENT.purpose }, COMMENT))).toBe(first);
  });

  it("a repeated new Drive file names the file of the waiting request in the audit log", async () => {
    const s = setup();
    s.app.rules.setOwnerRule("*", "gdrive:*", "ask", "*");
    const create = () => id(s.app.drive.createFile(s.ctx(), { name: "Plan", type: "document", content: "# Plan", purpose: EVENT.purpose }));
    const first = await create();
    const { args } = s.last();
    expect(args!.file).toMatch(/^gdrive:file:/);
    expect(await create()).toBe(first);
    expect(s.last()).toMatchObject({ tool: "gdrive_create_file", request_id: first, args });
  });

  it("limits: a repeat after the approval makes a new request, and a repeat under an allow rule makes the change again", async () => {
    const s = setup();
    const comment = () => s.app.notion.run(s.ctx(), { purpose: EVENT.purpose }, COMMENT);
    const first = await id(comment());
    s.app.owner.decide(first, "allow_once");
    expect(await id(comment())).not.toBe(first);
    s.app.rules.setOwnerRule("bot", `notion:page:${WIKI}`, "allow", "comment");
    await comment(); await comment();
    expect(s.notion.writes).toHaveLength(2);
  });

  it("two reads get two requests", async () => {
    const s = setup();
    const read = () => id(s.app.calendar.listCalendars(s.ctx(), { purpose: "A fictional read" }));
    expect(await read()).not.toBe(await read());
  });
});

it("a pending Notion change is checked without a read of Notion", async () => {
  const s = setup();
  const { pending } = await s.app.notion.run(s.ctx(), { purpose: EVENT.purpose }, COMMENT);
  s.notion.calls.length = 0;
  expect(await s.app.warden.checkRequest(s.ctx(), pending!.request_id)).toMatchObject({ status: "ok", pending });
  expect(s.notion.calls).toEqual([]);
  expect(s.last()).toMatchObject({ tool: "check_request", status: "ok", request_id: pending!.request_id, items: [{ outcome: "pending" }] });
});
