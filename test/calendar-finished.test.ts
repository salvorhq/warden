import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApprover } from "../src/approvals/chat.js";
import { renderApprovalDetail } from "../src/cli/detail-views.js";
import { renderApprovals } from "../src/cli/list-views.js";
import { createUi } from "../src/cli/ui.js";
import type { CalendarResponse } from "../src/calendar/flow.js";
import { openDb } from "../src/db.js";
import { isFinishedWrite } from "../src/calendar/finished.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { CALENDAR_REQUEST_ITEM, DRIVE_REQUEST_ITEM, SourceUnavailableError } from "../src/messages/types.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { HOSTED } from "../src/ports/profile.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { FakeApprover, makeApp, noGoogleFetch } from "./helpers.js";
import { setup as gmailSetup } from "./helpers/gmail-setup.js";
import { FakeCalendarApi } from "./helpers/fake-calendar.js";
import { CALLS, FAMILY, ME, setup, status, TOOLS, type Setup } from "./helpers/fake-calendar-edit.js";

type App = Setup["app"];
/** Each text, time, place, person and link of the fictional events and of the changes. The purpose of the request has none of them. */
const DETAILS = /Planning|New title|Board dinner|Dinner with|Bring|cake|Room 1|Sample Street|sam@|Sam Example|boss@|Bo Boss|kim@|Menu|meet\.example|drive\.google|2026-10-1[67](?!T12:)/;
/** The first detail in the text, so a failed check names it. The request itself starts and ends at 12:00, and no event does. */
const detailIn = (text: string): string | null => DETAILS.exec(text)?.[0] ?? null;
const say = (answer: "allow_once" | "deny") => new FakeApprover("elicitation", (p) => ({ kind: "answered", answers: { [p.items[0]!.uri]: answer } }));

const request = (app: App, id: string) => app.db.prepare("SELECT * FROM pending_requests WHERE id = ?").get(id) as { operation: string; question: string };
/** Each row of each table that a Calendar write uses. */
const everything = (app: App) => ["pending_requests", "pending_items", "write_executions", "audit"]
  .map((table) => `${table} ${JSON.stringify(app.db.prepare(`SELECT * FROM ${table}`).all())}`).join("\n");
function expectKept(app: App, id: string): void {
  expect(request(app, id).operation).toMatch(DETAILS);
}
function expectCleared(app: App, id: string): void {
  expect(detailIn(everything(app))).toBeNull();
  const { payload } = JSON.parse(request(app, id).operation) as { payload: unknown };
  expect(isFinishedWrite(payload)).toBe(true);
  expect(app.owner.show(id)).not.toHaveProperty("unreadable");
  expect(app.owner.show(id).question).toContain("Warden removed the event details");
  expect(app.audit.verify().ok).toBe(true);
}

/** gcal_create_event with the same handles as the setup of the three edit tools. */
function createSetup(o: { chat?: boolean } = {}) {
  const api = new FakeCalendarApi();
  const clock = { now: new Date("2026-10-15T12:00:00Z") };
  const app = makeApp({}, () => clock.now, { calendarApiFor: () => api });
  app.emailAccounts.add("work", ME, "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000 * 3650, scope: `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}` });
  app.agents.add("claude-code", { approvalMode: o.chat ? "client" : "owner", chatApproval: o.chat });
  const ctx = (approver: FakeApprover | ChatApprover = new FakeApprover("elicitation")) => ({ agent: app.agents.get("claude-code")!, approver });
  const run = (approver?: FakeApprover | ChatApprover) => app.calendar.createEvent(ctx(approver), { calendar: FAMILY, title: "Dinner with Sam", start: "2026-10-17T19:00:00+01:00", end: "2026-10-17T21:00:00+01:00",
    location: "1 Sample Street", attendees: ["sam@partner.example", "kim@partner.example"], description: "Bring the plan.", attachments: [{ url: "https://drive.google.com/file/d/fictional9/view", title: "Menu" }], purpose: "Plan the week" });
  return { app, api, clock, ctx, run };
}

interface Case {
  app: App; clock: { now: Date }; ctx: Setup["ctx"];
  run: (approver?: FakeApprover | ChatApprover) => Promise<{ pending: { request_id: string } | null }>;
  /** How Google answers the next write. */
  google: (answer: "limited" | "lost" | "final") => void;
  writes: () => number;
}
const KINDS = [...TOOLS, "gcal_create_event"] as const;
function open(kind: (typeof KINDS)[number], o: { chat?: boolean } = {}): Case {
  if (kind === "gcal_create_event") {
    const s = createSetup(o);
    const insert = s.api.insert.bind(s.api);
    let writes = 0;
    s.api.insert = async (...a) => { writes++; return insert(...a); };
    return { ...s, writes: () => writes, google: (answer) => {
      const usual = s.api.insert;
      s.api.insert = async (...a) => {
        s.api.insert = usual;
        writes++;
        if (answer === "limited") throw new SourceUnavailableError("fictional limit", { status: 429 });
        if (answer === "lost") throw new SourceUnavailableError("fictional outage", { status: 503 });
        // The ID is taken by an event that the owner deleted.
        s.api.event = async () => ({ id: a[1].id, status: "cancelled" });
        return "exists";
      };
    } };
  }
  const s = setup(o);
  return { ...s, run: (approver) => CALLS[kind].run(s, approver), writes: () => s.google.writes.length,
    google: (answer) => { s.google.nextWrite.push(status(answer === "limited" ? 429 : answer === "lost" ? 503 : 412)); } };
}
const start = async (s: Case, approver?: FakeApprover | ChatApprover) => (await s.run(approver)).pending!.request_id;
const check = (s: Case, id: string) => s.app.warden.checkRequest(s.ctx(), id) as unknown as Promise<{ status: string; message: string | null; pending: unknown }>;
const execution = (s: Case) => (s.app.db.prepare("SELECT state FROM write_executions").all() as Array<{ state: string }>).map((r) => r.state);
const DAY = 86_400_000;
const expire = (s: Case) => { s.clock.now = new Date(s.clock.now.getTime() + 2 * DAY); };

afterEach(() => { vi.restoreAllMocks(); });

describe.each(KINDS)("%s: a finished request keeps no event details", (kind) => {
  it("denied by the owner", async () => {
    const s = open(kind);
    const id = await start(s);
    expectKept(s.app, id);
    s.app.owner.decide(id, "deny");
    expectCleared(s.app, id);
    expect(await check(s, id)).toMatchObject({ status: "not_available", pending: null });
    expect(() => s.app.owner.decide(id, "allow_once")).toThrow("No item awaits a decision");
    expectCleared(s.app, id);
    expect(s.writes()).toBe(0);
  });
  it("denied in the form", async () => {
    const s = open(kind);
    expect(await s.run(say("deny"))).toMatchObject({ status: "not_available", pending: null });
    const { id } = s.app.db.prepare("SELECT id FROM pending_requests").get() as { id: string };
    expectCleared(s.app, id);
    expect(s.app.audit.tail(1)[0]!.entry).toMatchObject({ request_id: id, note: "denied" });
  });
  it("denied in the chat", async () => {
    const s = open(kind, { chat: true });
    const id = await start(s, new ChatApprover());
    await s.app.warden.approveRequest(s.ctx(new ChatApprover()), id, "deny");
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expectCleared(s.app, id);
  });
  it("withdrawn after the approval", async () => {
    const s = open(kind);
    const id = await start(s);
    s.app.owner.decide(id, "allow_once");
    expectKept(s.app, id);
    s.app.owner.withdraw(id);
    expectCleared(s.app, id);
  });
  it.each(["check_request", "the owner list", "the owner page", "the cleanup of the service"])("expired, and found by %s", async (reader) => {
    for (const approved of [false, true]) {
      const s = open(kind);
      const id = await start(s);
      if (approved) s.app.owner.decide(id, "allow_once");
      s.app.pending.sweepFinished();
      expectKept(s.app, id);
      expire(s);
      if (reader === "check_request") expect(await check(s, id)).toMatchObject({ status: "not_available", pending: null });
      else if (reader === "the owner list") { s.app.owner.list(); s.app.owner.approved(); }
      else if (reader === "the owner page") s.app.owner.show(id);
      else s.app.pending.sweepFinished();
      expectCleared(s.app, id);
      expect(s.app.pending.get(id)!.items[0]!.state).toBe("expired");
      expect(s.app.audit.tail(50).filter(({ entry }) => entry.tool === "request_expired")).toHaveLength(1);
      expect(s.writes()).toBe(0);
    }
  });
  it("succeeded, and a retry still gives the first result", async () => {
    const s = open(kind);
    const id = await start(s);
    s.app.owner.decide(id, "allow_once");
    expectKept(s.app, id);
    expect(await check(s, id)).toMatchObject({ status: "ok" });
    expect(execution(s)).toEqual(["succeeded"]);
    expectCleared(s.app, id);
    expect(await check(s, id)).toMatchObject({ status: "not_available", message: expect.stringContaining("already done") });
    expect(s.app.audit.tail(1)[0]!.entry).toMatchObject({ write: { phase: "receipt", outcome: "succeeded" }, args: { event: expect.stringContaining("gcal:event:") } });
    expect(JSON.stringify(s.app.audit.tail(1)[0]!.entry.items)).not.toContain("purpose check unavailable");
    expect(s.writes()).toBe(1);
    expectCleared(s.app, id);
  });
  it("an unknown result, and a retry does not write again", async () => {
    const s = open(kind);
    const id = await start(s);
    s.app.owner.decide(id, "allow_once");
    s.google("lost");
    await check(s, id);
    expect(execution(s)).toEqual(["outcome_unknown"]);
    expectCleared(s.app, id);
    expect(await check(s, id)).toMatchObject({ message: expect.stringContaining("does not know") });
    expect(s.writes()).toBe(1);
  });
  it("a final refusal of Google", async () => {
    const s = open(kind);
    const id = await start(s);
    s.app.owner.decide(id, "allow_once");
    s.google("final");
    await check(s, id);
    expect(execution(s)).toEqual(["failed_before_send"]);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expectCleared(s.app, id);
  });
  it("a refusal that gives the approval back keeps the details for the retry", async () => {
    const s = open(kind);
    const id = await start(s);
    s.app.owner.decide(id, "allow_once");
    s.google("limited");
    await check(s, id);
    expect(execution(s)).toEqual(["failed_before_send"]);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("approved_once");
    expectKept(s.app, id);
    expect(await check(s, id)).toMatchObject({ status: "ok" });
    expect(execution(s)).toEqual(["succeeded"]);
    expectCleared(s.app, id);
  });
  it("a write that a crash cut off keeps the details for 10 minutes or until the owner's answer", async () => {
    for (const end of ["10 minutes", "expiry", "reconcile"]) {
      const s = open(kind);
      const id = await start(s);
      s.app.owner.decide(id, "allow_once");
      const finish = vi.spyOn(s.app.executions, "finish").mockImplementation(() => { throw new Error("The process stopped."); });
      await check(s, id);
      finish.mockRestore();
      expect(execution(s)).toEqual(["intent"]);
      expectKept(s.app, id);
      s.clock.now = new Date(s.clock.now.getTime() + 9 * 60_000);
      s.app.pending.sweepFinished();
      expectKept(s.app, id);
      if (end === "expiry") { expire(s); s.app.pending.sweepFinished(); }
      else if (end === "10 minutes") {
        s.clock.now = new Date(s.clock.now.getTime() + 2 * 60_000);
        expect(s.app.pending.sweepFinished()).toBe(1);
        // A give-back that comes too late cannot open the cleared request again.
        const { resource } = s.app.pending.peek(id)!.items[0]!;
        expect(s.app.pending.cancelIfUnsent(id, [resource])).toEqual([]);
        expect(s.app.pending.peek(id)!.items[0]!.state).toBe("delivered");
      }
      else {
        expect(s.app.executions.reconcile(s.app.executions.unreconciled()[0]!.command_id, "applied", { intentOlderThanMs: 0 })).toBe(true);
      }
      expectCleared(s.app, id);
      await check(s, id);
      expect(s.writes()).toBe(1);
    }
  });
  it("a damaged request that the owner denies", async () => {
    const s = open(kind);
    const id = await start(s);
    const row = JSON.parse(request(s.app, id).operation) as { payload: Record<string, unknown> };
    row.payload.publicArgs = { title: "Dinner with Sam" };
    s.app.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(row), id);
    s.app.owner.decide(id, "deny");
    expect(detailIn(everything(s.app))).toBeNull();
  });
  describe("a request whose stored JSON is not valid", () => {
    /** Free text in each other column too, as an older version or another connector can store it. */
    const damage = (s: Case, id: string) => {
      s.app.db.prepare("UPDATE pending_requests SET question = 'Add Dinner with Sam', operation = substr(operation, 1, length(operation) - 1) WHERE id = ?").run(id);
      s.app.db.prepare("UPDATE pending_items SET description = 'Dinner with Sam', reason = 'Bring the cake' WHERE request_id = ?").run(id);
      expectKept(s.app, id);
    };
    const expectNothing = (s: Case, id: string, state: string) => {
      expect(detailIn(everything(s.app))).toBeNull();
      expect(s.app.pending.peek(id)).toMatchObject({ question: null, purpose: "", task_id: null, payload: { connector: "unreadable", payload: null }, items: [{ state, description: "", reason: "" }] });
      expect(s.app.audit.verify().ok).toBe(true);
      expect(s.writes()).toBe(0);
    };
    const END = {
      deny: (s: Case, id: string) => { s.app.owner.decide(id, "deny"); },
      withdraw: (s: Case, id: string) => { s.app.owner.withdraw(id); },
      "expiry by a read": (s: Case, id: string) => { expire(s); s.app.pending.get(id); },
      "expiry by the sweep": (s: Case, id: string) => { expire(s); s.app.pending.sweep(); },
      disconnect: (s: Case) => { expect(s.app.pending.closeAll("warden:", "gcal")).toBe(1); },
    };
    it.each(Object.keys(END) as Array<keyof typeof END>)("%s", async (end) => {
      const s = open(kind);
      const id = await start(s);
      if (end === "withdraw") s.app.owner.decide(id, "allow_once");
      damage(s, id);
      END[end](s, id);
      expectNothing(s, id, end.startsWith("expiry") ? "expired" : "denied");
      const { entry } = s.app.audit.tail(1)[0]!;
      expect(entry).toMatchObject({ request_id: id, question: null, purpose: null, task_id: null,
        status: end === "withdraw" ? "approval_withdrawn" : end.startsWith("expiry") ? "expired" : "decision_recorded" });
    });
    it("a delivery, and a request that an earlier version closed", async () => {
      for (const how of ["delivery", "sweep"]) {
        const s = open(kind);
        const id = await start(s);
        s.app.owner.decide(id, "allow_once");
        s.app.pending.claimDelivery(id, [CALENDAR_REQUEST_ITEM]);
        damage(s, id);
        if (how === "delivery") expect(s.app.pending.clearFinished(id)).toBe(true); else s.app.pending.sweep();
        expectNothing(s, id, "delivered");
      }
    });
    it("a failed cleanup of the question or of an item takes the denial back", async () => {
      for (const [table, column] of [["pending_requests", "question"], ["pending_items", "description"]]) {
        const s = open(kind);
        const id = await start(s);
        damage(s, id);
        const before = everything(s.app);
        s.app.db.exec(`CREATE TRIGGER text_stays BEFORE UPDATE OF ${column} ON ${table} BEGIN SELECT RAISE(IGNORE); END`);
        expect(() => s.app.owner.decide(id, "deny")).toThrow("could not remove the content");
        expect(everything(s.app)).toBe(before);
      }
    });
    it("a denial of one item copies no question while another item is open", async () => {
      const s = open(kind);
      const id = await start(s);
      damage(s, id);
      s.app.db.prepare("INSERT INTO pending_items (request_id, resource, description, reason, state) VALUES (?, 'gcal:other', 'd', 'r', 'pending')").run(id);
      s.app.owner.decide(id, "deny", "gcal:other");
      expect(s.app.pending.peek(id)!.items.map((item) => item.state)).toEqual(["pending", "denied"]);
      expect(detailIn(JSON.stringify(s.app.audit.tail(50)))).toBeNull();
    });
  });
  it("the pages, the CLI and the logs show it with no details and no JSON", async () => {
    const logs = (["log", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    const s = open(kind);
    const ids: string[] = [];
    for (const end of ["deny", "write"]) {
      const id = await start(s);
      s.app.owner.decide(id, end === "deny" ? "deny" : "allow_once");
      if (end === "write") await check(s, id);
      ids.push(id);
    }
    const { admin, close } = localAdmin(s.app, { settings: {} as never, webTokenPath: "/nonexistent/web-token" });
    const handler = createWebFetchHandler(s.app, { tenant: LOCAL_TENANT, admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set(["owner.warden.example"])), hosted: { enabled: false },
      ownerAuth: { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: "c".repeat(43) }) } });
    const ui = createUi({ stream: { isTTY: true, write() {} }, columns: 96, env: { NO_COLOR: "1" } });
    try {
      for (const path of ["/", "/audit", "/approvals", ...ids.map((id) => `/approvals/${id}`)]) {
        const answer = await handler(new Request(`https://owner.warden.example${path}`, { headers: { host: "owner.warden.example" } }));
        expect(answer.status, path).toBe(200);
        const page = await answer.text();
        expect(detailIn(page), path).toBeNull();
        if (path.startsWith("/approvals/")) {
          expect(page).toContain("Warden removed the event details");
          expect(page).not.toMatch(/cannot read|&quot;calendar&quot;|&#34;calendar&#34;|>null</);
        }
      }
      for (const id of ids) {
        const shown = s.app.owner.show(id);
        for (const text of [renderApprovalDetail(ui, shown).join("\n"), renderApprovals(ui, [shown]).join("\n")]) {
          // The view can break the sentence over two lines.
          expect(text.replace(/[\s│|]+/g, " ")).toContain("Warden removed the event details");
          expect(text).not.toMatch(/Cannot read|\{"|null/);
        }
        expect(detailIn(JSON.stringify(shown))).toBeNull();
      }
    } finally { close(); }
    for (const log of logs) expect(detailIn(JSON.stringify(log.mock.calls))).toBeNull();
  });
});

describe("what the cleanup does not touch", () => {
  it("a finished read of the calendar", async () => {
    const s = createSetup();
    const r = await s.app.calendar.listEvents(s.ctx(), { calendar: FAMILY, query: "Menu", purpose: "Plan the week" });
    const id = r.pending!.request_id;
    const before = request(s.app, id).operation;
    s.app.owner.decide(id, "deny");
    expect(request(s.app, id).operation).toBe(before);
  });
  it("a hosted context clears a finished new event too", async () => {
    const app = makeApp({}, undefined, { googleFetch: noGoogleFetch, ports: { profile: HOSTED } });
    const payload = { connector: "gcal", version: 2, payload: { source: "gcal", tool: "gcal_create_event", op: "create" } };
    const { id } = app.pending.create({ agent: "bot", question: "Add an event", purpose: "Plan the week", taskId: null, items: [{ uri: CALENDAR_REQUEST_ITEM, description: "d", reason: "r" }], payload }, 1);
    const before = request(app, id);
    app.pending.deny(id, [CALENDAR_REQUEST_ITEM]);
    expect(request(app, id).operation).not.toBe(before);
    expect(JSON.parse(request(app, id).operation!).payload).toMatchObject({ cleared: true });
  });
  it("a new event from before the envelope loses its details too", async () => {
    const s = createSetup();
    const id = ((await s.run()) as CalendarResponse).pending!.request_id;
    const { payload } = JSON.parse(request(s.app, id).operation) as { payload: unknown };
    s.app.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(payload), id);
    s.app.owner.decide(id, "deny");
    expectCleared(s.app, id);
  });
});

describe.each(KINDS)("%s: the cleanup of the service, for a request from before this rule", (kind) => {
  /** An older version finished the request, so its row still holds the question and the whole event. */
  const asBefore = (s: Case, id: string, old: { question: string; operation: string }) =>
    s.app.db.prepare("UPDATE pending_requests SET question = ?, operation = ? WHERE id = ?").run(old.question, old.operation, id);
  const auditRows = (s: Case) => s.app.db.prepare("SELECT * FROM audit").all();

  it.each(["denied", "expired", "succeeded", "outcome_unknown", "reconciled"])("%s", async (end) => {
    const s = open(kind);
    const id = await start(s);
    const old = request(s.app, id);
    if (end === "denied") s.app.owner.decide(id, "deny");
    else if (end === "expired") { expire(s); s.app.pending.get(id); }
    else {
      s.app.owner.decide(id, "allow_once");
      if (end !== "succeeded") s.google("lost");
      await check(s, id);
      if (end === "reconciled") s.app.executions.reconcile(s.app.executions.unreconciled()[0]!.command_id, "applied");
      expect(execution(s)).toEqual([end]);
    }
    asBefore(s, id, old);
    expectKept(s.app, id);
    const audit = auditRows(s);
    const items = s.app.pending.peek(id)!.items;
    const writes = s.writes();
    s.app.pending.sweepFinished();
    expectCleared(s.app, id);
    expect(auditRows(s)).toEqual(audit);
    expect(s.app.pending.peek(id)!.items).toEqual(items);
    const cleared = request(s.app, id);
    s.app.pending.sweepFinished();
    expect(request(s.app, id)).toEqual(cleared);
    // A retry gets the first result, and nothing goes to Google again.
    const message = end === "succeeded" || end === "reconciled" ? "already done" : end === "outcome_unknown" ? "does not know" : null;
    expect(await check(s, id)).toMatchObject({ status: "not_available", pending: null, ...(message ? { message: expect.stringContaining(message) } : {}) });
    expect(s.writes()).toBe(writes);
  });
  it("keeps a request that waits, one with an approval that did not run, and one that can run again", async () => {
    const s = open(kind);
    const id = await start(s);
    const before = request(s.app, id);
    const sweep = () => { s.app.pending.sweepFinished(); expect(request(s.app, id)).toEqual(before); };
    sweep();
    s.app.owner.decide(id, "allow_once");
    sweep();
    s.google("limited");
    await check(s, id);
    expect(execution(s)).toEqual(["failed_before_send"]);
    sweep();
    expect(await check(s, id)).toMatchObject({ status: "ok" });
    expectCleared(s.app, id);
  });
  it("keeps a write that is in progress, and the write still gets its result", async () => {
    const s = open(kind);
    const id = await start(s);
    const before = request(s.app, id);
    s.app.owner.decide(id, "allow_once");
    const finish = s.app.executions.finish.bind(s.app.executions);
    let swept = 0;
    vi.spyOn(s.app.executions, "finish").mockImplementation((...a) => {
      expect(execution(s)).toEqual(["intent"]);
      s.app.pending.sweepFinished();
      swept++;
      expect(request(s.app, id)).toEqual(before);
      return finish(...a);
    });
    expect(await check(s, id)).toMatchObject({ status: "ok" });
    expect(swept).toBe(1);
    expect(s.writes()).toBe(1);
    expectCleared(s.app, id);
  });
  it("keeps a claimed write with no record of its result until the expiry", async () => {
    const s = open(kind);
    const id = await start(s);
    const old = request(s.app, id);
    s.app.owner.decide(id, "allow_once");
    await check(s, id);
    asBefore(s, id, old);
    s.app.db.prepare("DELETE FROM write_executions").run();
    s.app.pending.sweepFinished();
    expect(request(s.app, id)).toEqual(old);
    expire(s);
    s.app.pending.sweepFinished();
    expectCleared(s.app, id);
    await check(s, id);
    expect(s.writes()).toBe(1);
  });
  it("changes nothing when the audit entry of the expiry fails", async () => {
    const s = open(kind);
    const id = await start(s);
    const before = request(s.app, id);
    expire(s);
    const append = vi.spyOn(s.app.audit, "append").mockImplementation(() => { throw new Error("The disk is full."); });
    expect(() => s.app.pending.sweepFinished()).toThrow("The disk is full.");
    append.mockRestore();
    expect(request(s.app, id)).toEqual(before);
    expect(s.app.pending.peek(id)!.items[0]!.state).toBe("pending");
    s.app.pending.sweepFinished();
    expectCleared(s.app, id);
  });
});

it("the cleanup of the service leaves a finished request of another connector and a finished calendar read as they are", async () => {
  const s = createSetup();
  const read = (await s.app.calendar.listEvents(s.ctx(), { calendar: FAMILY, query: "Menu", purpose: "Plan the week" })).pending!.request_id;
  const other = s.app.pending.create({ agent: "claude-code", question: "Q", purpose: "P", taskId: null, items: [{ uri: "x:1", description: "d", reason: "r" }], payload: { connector: "gdrive", version: 1, payload: { kept: true } } }, 24).id;
  s.app.owner.decide(read, "deny");
  s.app.pending.answer(other, { "x:1": "deny" });
  const before = [request(s.app, read), request(s.app, other)];
  s.app.pending.sweepFinished();
  expect([request(s.app, read), request(s.app, other)]).toEqual(before);
});

/** Calendar, Gmail and Drive use one cleanup (PendingStore.clearFinished). Each connector gives only its own rule for what stays. test/drive-edit-finished.test.ts has the rule of Drive. */
describe("one cleanup for Calendar, Gmail and Drive", () => {
  const purpose = "Plan the week";
  it("one sweep clears all of them, and each keeps what its own rule says", async () => {
    const s = gmailSetup();
    const event = s.app.pending.create({ agent: "claude-code", question: "Add Board dinner", purpose, taskId: "week-1", items: [{ uri: CALENDAR_REQUEST_ITEM, description: "d", reason: "r" }],
      payload: { connector: "gcal", version: 2, payload: { source: "gcal", tool: "gcal_create_event", op: "create", title: "Board dinner" } } }, 24).id;
    const mail = (await s.gmail.sendMessage(s.ctx(), { to: ["kim@partner.example"], subject: "Board dinner", body: "Menu", purpose, task_id: "week-1" })).pending!.request_id;
    const file = s.app.pending.create({ agent: "claude-code", question: "Move a file to the trash of your Google Drive.", purpose, taskId: "week-1", items: [{ uri: DRIVE_REQUEST_ITEM, description: "d", reason: "r" }],
      payload: { connector: "gdrive_edit", version: 1, payload: { source: "gdrive", tool: "gdrive_trash_file", before: { file: { name: "Menu" } } } } }, 24).id;
    s.clock.now = new Date(s.clock.now.getTime() + 2 * DAY);
    expect(s.app.pending.sweepFinished()).toBe(3);
    expect(s.app.pending.sweepFinished()).toBe(0);
    expect(detailIn(JSON.stringify([request(s.app, event), request(s.app, mail), request(s.app, file)]))).toBeNull();
    expect(s.app.pending.peek(file)).toMatchObject({ purpose, task_id: "week-1", payload: { payload: { cleared: true } } });
    expect(s.app.pending.peek(event)).toMatchObject({ purpose, task_id: "week-1" });
    expect(s.app.pending.peek(mail)).toMatchObject({ purpose: "", task_id: null });
  });
  it("the database file has no copy of the event in its free pages", () => {
    const folder = mkdtempSync(join(tmpdir(), "warden-calendar-clear-"));
    try {
      const file = join(folder, "warden.db");
      const s = gmailSetup({ db: openDb(file) });
      const text = "Board dinner menu ".repeat(5_000);
      const { id } = s.app.pending.create({ agent: "claude-code", question: `Change ${text}`, purpose, taskId: null, items: [{ uri: CALENDAR_REQUEST_ITEM, description: "d", reason: "r" }],
        payload: { connector: "gcal_edit", version: 1, payload: { source: "gcal", tool: "gcal_update_event", op: "update", description: text } } }, 24);
      const bytes = () => { (s.app.db as unknown as Database.Database).pragma("wal_checkpoint(TRUNCATE)"); return readFileSync(file).toString("latin1"); };
      expect(bytes()).toContain("Board dinner menu");
      s.app.pending.deny(id, [CALENDAR_REQUEST_ITEM]);
      expect(bytes()).not.toContain("Board dinner menu");
      s.app.close();
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});
