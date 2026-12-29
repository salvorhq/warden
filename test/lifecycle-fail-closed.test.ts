import { describe, expect, it } from "vitest";
import { commandIdFor } from "../src/executions.js";
import type { RuleDecision } from "../src/types.js";
import { NOTES_ITEM, registerNotes } from "./fixtures/fake-connector.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { approvedRequest, openWorld } from "./golden/worlds.js";

/** The lifecycle fails closed when a connector handler misuses the Call, and when a stored row is not readable. */
function setup() {
  const app = makeApp();
  const decisions: Record<string, RuleDecision> = { notes_read: "ask", notes_add: "ask" };
  const notes = registerNotes(app.lifecycle, { list: async () => ["first note"], add: async (_t, sending) => { sending(); } }, { decide: (_a, tool) => decisions[tool]! });
  app.agents.add("owner-bot", { approvalMode: "owner" });
  const ctx = (agent = "owner-bot") => ({ agent: app.agents.get(agent)!, approver: new FakeApprover("none") });
  const entries = () => app.audit.tail(1000).map((row) => row.entry);
  return { app, notes, ctx, entries };
}
const P = { purpose: "Check the fictional notes" };
type Secret = { secret: string | null };
const NONE = { failure: (): Secret => ({ secret: null }), unavailable: (): Secret => ({ secret: null }) };
const CHECK = { tool: "check_request", purpose: null, taskId: null } as const;

describe("a rolled-back intent transaction leaves no mark on the call", () => {
  it("a nested commit() that rolls back does not count as an audit entry: no data leaves, and one failure entry is written", async () => {
    const s = setup();
    const id = (await s.notes.read(s.ctx(), P)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    const before = s.entries().length;
    const answer = await s.app.lifecycle.run<Secret>(s.ctx(), s.notes.connector, CHECK, {
      work: async (call) => {
        call.adopt(call.stored(id)!);
        let held: Secret | undefined;
        try {
          call.intent(() => {
            held = call.commit(() => undefined, (ledger) => { ledger.claim([NOTES_ITEM]); call.entry.status = "ok"; return { secret: "private data" }; });
            throw new Error("a later step of the intent fails");
          });
        } catch { /* the outer transaction rolled back: the claim and the entry are gone */ }
        expect(call.settled).toBe(false);
        return held ?? { secret: null };
      }, ...NONE });
    expect(answer).toEqual({ secret: null });
    const added = s.entries().slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ status: "not_available", note: "operation_failed", items: [], request_id: id });
    // The approval is not used.
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("approved_once");
    expect(s.app.audit.verify()).toEqual({ ok: true });
  });

  it("begin() that rolls back leaves no write step: send() refuses and the provider is not called", async () => {
    const s = setup();
    const id = (await s.notes.add(s.ctx(), { ...P, text: "x" })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    let provider = 0;
    let refusal = "";
    await s.app.lifecycle.run(s.ctx(), s.notes.connector, CHECK, {
      work: async (call) => {
        call.adopt(call.stored(id)!);
        try {
          call.intent((ledger) => {
            const claimed = ledger.claim([NOTES_ITEM]);
            ledger.begin({ item: NOTES_ITEM, claimed, resource: "notes:list", tool: "notes_add", items: [] });
            throw new Error("a later step of the intent fails");
          });
        } catch { /* rolled back */ }
        expect(call.write).toBeUndefined();
        try { await call.send(async (sending) => { sending(); provider++; }, () => false); }
        catch (error) { refusal = (error as Error).message; }
        return null;
      }, failure: () => null, unavailable: () => null });
    expect(provider).toBe(0);
    expect(refusal).toBe("A provider write needs a committed intent.");
    expect(s.app.executions.get(commandIdFor(id, NOTES_ITEM))).toBeUndefined();
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("approved_once");
  });

  it("a built-in calendar write: when the outer intent transaction fails after the nested closing commit, the call gets a failure entry", async () => {
    const world = await openWorld("calendar");
    const { ctx, requestId } = await approvedRequest(world, "write");
    // A deny arrives when the intent transaction starts, so the intent ends the call with a nested commit.
    const get = world.app.pending.get.bind(world.app.pending);
    let armed = true;
    world.app.pending.get = (rid) => { if (armed && world.app.db.inTransaction) { armed = false; world.ruleForRead("deny"); } return get(rid); };
    // The outermost transaction fails at its end, as a failed COMMIT does.
    const db = world.app.db;
    const transaction = db.transaction.bind(db);
    let fail = true; let depth = 0; let nested = false;
    (db as unknown as { transaction: unknown }).transaction = (fn: (...a: unknown[]) => unknown) => transaction((...a: unknown[]) => {
      const outer = db.inTransaction && depth === 0; depth++;
      try { const r = fn(...a); if (outer && fail && !armed && nested) { fail = false; throw new Error("commit failed"); } if (!outer) nested = true; return r; }
      finally { depth--; }
    });
    const before = world.app.audit.tail(1000).length;
    const reply = await world.app.warden.checkRequest(ctx, requestId) as unknown as { status: string };
    (db as unknown as { transaction: unknown }).transaction = transaction;
    expect(fail).toBe(false);
    expect(reply.status).toBe("not_available");
    const added = world.app.audit.tail(1000).slice(before).map((row) => row.entry);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ status: "not_available", note: "operation_failed" });
    expect(world.write!.providerWrites()).toBe(0);
  });
});

describe("a call with no audit entry returns the connector's empty answer", () => {
  it("abandon(): the handler's own answer does not leave", async () => {
    const s = setup();
    const before = s.entries().length;
    const answer = await s.app.lifecycle.run<Secret>(s.ctx(), s.notes.connector, { tool: "notes_read", purpose: P.purpose, taskId: null },
      { work: async (call) => { call.abandon(); return { secret: "private data" }; }, ...NONE });
    expect(answer).toEqual({ secret: null });
    expect(s.entries().length).toBe(before);
  });

  it("fail() with a broken audit log: the data that the handler passed does not leave", async () => {
    const s = setup();
    const append = s.app.audit.append.bind(s.app.audit);
    s.app.audit.append = () => { throw new Error("The audit log is not available."); };
    let answer: unknown;
    try {
      answer = await s.app.lifecycle.run<Secret>(s.ctx(), s.notes.connector, { tool: "notes_read", purpose: P.purpose, taskId: null },
        { work: async (call) => call.fail({ secret: "private data" }), ...NONE });
    } finally { s.app.audit.append = append; }
    expect(answer).toEqual({ secret: null });
  });

  it("result() keeps its fixed answer when the result transaction fails", async () => {
    const s = setup();
    const answer = await s.app.lifecycle.run<Secret>(s.ctx(), s.notes.connector, { tool: "notes_read", purpose: P.purpose, taskId: null },
      { work: async (call) => call.result<Secret>(() => { throw new Error("no result entry"); }, () => ({ secret: "the fixed text" })), ...NONE });
    expect(answer).toEqual({ secret: "the fixed text" });
  });
});

describe("adopt() checks the request", () => {
  it("refuses a request of another agent, and a request of another connector", async () => {
    const s = setup();
    const id = (await s.notes.read(s.ctx(), P)).pending!.request_id;
    s.app.agents.add("other-bot", { approvalMode: "owner" });
    const before = s.entries().length;
    const steal = await s.app.lifecycle.run<Secret>(s.ctx("other-bot"), s.notes.connector, CHECK,
      { work: async (call) => { call.adopt(call.stored(id)!); return { secret: "private data" }; }, ...NONE });
    expect(steal).toEqual({ secret: null });
    const vault = s.app.lifecycle.connector("vault")!;
    const wrong = await s.app.lifecycle.run<Secret>(s.ctx(), vault, CHECK,
      { work: async (call) => { call.adopt(call.stored(id)!); return { secret: "private data" }; }, ...NONE });
    expect(wrong).toEqual({ secret: null });
    const added = s.entries().slice(before);
    expect(added.map((e) => [e.status, e.note, e.request_id])).toEqual([["not_available", "operation_failed", null], ["not_available", "operation_failed", null]]);
  });
});

describe("an owner request that no connector can read", () => {
  function unreadable(s: ReturnType<typeof setup>, good: string) {
    // A row of a payload version that this build cannot read, as after a version change of a connector.
    const row = s.app.db.prepare("SELECT * FROM pending_requests WHERE id = ?").get(good) as Record<string, unknown>;
    s.app.db.prepare("INSERT INTO pending_requests (id, agent, approval_mode, native_approval, question, purpose, task_id, created_at, expires_at, operation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("req_unreadable", row.agent, row.approval_mode, row.native_approval, row.question, row.purpose, row.task_id, row.created_at, row.expires_at,
        JSON.stringify({ warden_payload: 1, connector: "granola", version: 99, payload: { source: "granola", op: "read" } }));
    s.app.db.prepare("UPDATE pending_requests SET agent_uid = ? WHERE id = 'req_unreadable'").run(row.agent_uid);
    const item = s.app.db.prepare("INSERT INTO pending_items (request_id, resource, description, reason, state, count) VALUES (?, ?, ?, ?, 'pending', NULL)");
    item.run("req_unreadable", "granola:meeting:x", "d", "r");
    item.run("req_unreadable", "granola:meeting:y", "d", "r");
  }

  it("stays in the owner list with a mark, and does not hide the other requests", async () => {
    const s = setup();
    const good = (await s.notes.read(s.ctx(), P)).pending!.request_id;
    unreadable(s, good);
    const list = s.app.owner.list();
    expect(list.map((r) => r.id).sort()).toEqual([good, "req_unreadable"].sort());
    const bad = list.find((r) => r.id === "req_unreadable")!;
    expect(bad).toMatchObject({ operation: null, unreadable: true });
    expect(list.find((r) => r.id === good)).not.toHaveProperty("unreadable");
    expect(s.app.owner.show("req_unreadable")).toMatchObject({ id: "req_unreadable", unreadable: true });
  });

  it("cannot be approved, delivers nothing, and can be denied with one audit entry", async () => {
    const s = setup();
    const good = (await s.notes.read(s.ctx(), P)).pending!.request_id;
    unreadable(s, good);
    const before = s.entries().length;
    expect(() => s.app.owner.decide("req_unreadable", "allow_once")).toThrow("The owner can only deny it.");
    expect(s.entries().length).toBe(before);
    expect(s.app.pending.get("req_unreadable")!.items.map((i) => i.state)).toEqual(["pending", "pending"]);
    const reply = await s.app.warden.checkRequest(s.ctx(), "req_unreadable");
    expect(reply).toMatchObject({ status: "not_available", pending: null });

    const mark = s.entries().length;
    expect(s.app.owner.decide("req_unreadable", "deny")).toEqual({ changed: 2, denied: 2 });
    const added = s.entries().slice(mark);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ tool: "owner_decision", status: "decision_recorded", approval_path: "owner", request_id: "req_unreadable" });
    expect(added[0]!.items.map((i) => [i.resource, i.decision, i.approval, i.outcome])).toEqual([
      ["granola:meeting:x", "deny", "deny", "denied"], ["granola:meeting:y", "deny", "deny", "denied"]]);
    expect(s.app.pending.get("req_unreadable")!.items.map((i) => i.state)).toEqual(["denied", "denied"]);
    expect(s.app.owner.list().map((r) => r.id)).toEqual([good]);
    expect(s.app.audit.verify()).toEqual({ ok: true });
  });
});
