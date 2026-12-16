import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../../src/audit.js";
import type { CallContext } from "../../src/application/context.js";
import { tightenOnly } from "../../src/policy.js";
import { ROADMAP } from "../helpers/fake-notion.js";
import { FakeApprover } from "../helpers.js";
import { approvedRequest, contextFor, itemStates, openWorld, PURPOSE, type World } from "./worlds.js";

/**
 * The recheck at delivery for Notion and Granola reads (Phase 4b, Jay's decision 2). The delivery transaction reads the
 * rules again. A stricter result stops the row: a deny, or a question that has no approval. A looser result changes nothing.
 * Neither connector has a purpose check (plan decision 9).
 */
type Response = Record<string, unknown> & { status?: string; message?: string | null; pending?: { request_id: string } | null };
const CONNECTORS = ["notion", "granola"] as const;
type Id = typeof CONNECTORS[number];

const lastEntry = (world: World): AuditEntry => world.app.audit.tail(1000).at(-1)!.entry;
const check = (world: World, ctx: CallContext, requestId: string) => world.app.warden.checkRequest(ctx, requestId) as unknown as Promise<Response>;
const sourceOf = (world: World): Record<string, unknown> =>
  ((world.id === "notion" ? world.app.notion : world.app.granola) as unknown as { d: { source: Record<string, unknown> } }).d.source;

/** Runs `act` when one provider call returns: the call was slow, and the owner changed a rule while it ran. */
function during(world: World, method: string, act: () => void): void {
  const source = sourceOf(world);
  const real = (source[method] as (...args: unknown[]) => Promise<unknown>).bind(source);
  let armed = true;
  source[method] = async (...args: unknown[]) => { const value = await real(...args); if (armed) { armed = false; act(); } return value; };
}

/** Runs `act` at the start of the first transaction after the provider call `method`: later than every decision of the call. */
function atDelivery(world: World, method: string, act: () => void): () => boolean {
  const db = world.app.db as unknown as { transaction: (work: unknown) => unknown };
  const transaction = db.transaction.bind(world.app.db);
  let state: "wait" | "armed" | "done" = "wait";
  during(world, method, () => { state = "armed"; });
  db.transaction = (work) => {
    if (state === "armed") { state = "done"; act(); }
    return transaction(work);
  };
  return () => state === "done";
}

/**
 * A read with a provider call between the decision and the delivery. Notion: the comments of a page. Granola: the notes of a meeting.
 * `decided` is the provider call that gives the facts for the decision. `slow` is the call that comes after the decision.
 */
const READS: Record<Id, { read(world: World, ctx: CallContext): Promise<Response>; decided: string; slow: string; secret: string; hasData(r: Response): boolean }> = {
  notion: {
    read: (world, ctx) => world.app.notion.run(ctx, { purpose: PURPOSE }, { tool: "notion_get_comments", id: ROADMAP }) as unknown as Promise<Response>,
    decided: "fetch", slow: "comments", secret: "comments",
    hasData: (r) => r.page !== null && r.page !== undefined,
  },
  granola: {
    read: (world, ctx) => world.read(ctx) as Promise<Response>,
    decided: "listMeetings", slow: "getMeetings", secret: "notes",
    hasData: (r) => Array.isArray(r.meetings) && r.meetings.length > 0,
  },
};

describe.each(CONNECTORS)("%s read: the recheck at delivery can only tighten", (id) => {
  const spec = READS[id];

  it("the read returns data when no rule changes (the recheck alone stops nothing)", async () => {
    const world = await openWorld(id);
    world.ruleForRead("allow");
    const reply = await spec.read(world, contextFor(world));
    expect(spec.hasData(reply)).toBe(true);
    expect(lastEntry(world)).toMatchObject({ status: "ok" });
    expect(lastEntry(world).items.at(-1)).toMatchObject({ decision: "allow", outcome: "returned" });
    expect(lastEntry(world)).not.toHaveProperty("note");
  });

  it("an owner deny during a delayed read sends no data (rule path)", async () => {
    const world = await openWorld(id);
    world.ruleForRead("allow");
    let denied = false;
    during(world, spec.slow, () => { denied = true; world.ruleForRead("deny"); });
    const reply = await spec.read(world, contextFor(world));
    expect(denied).toBe(true);
    expect(spec.hasData(reply)).toBe(false);
    expect(reply).toMatchObject({ status: "not_available", pending: null });
    expect(JSON.stringify(reply)).not.toContain(`"${spec.secret}"`);
    const entry = lastEntry(world);
    expect(entry).toMatchObject({ status: "not_available" });
    expect(entry.items).toHaveLength(1);
    expect(entry.items[0]).toMatchObject({ decision: "deny", outcome: "denied" });
    expect(entry.items[0]).not.toHaveProperty("content_sha256");
    expect(world.app.audit.verify().ok).toBe(true);
  });

  it("an owner deny during the read of an approved request sends no data, and the approval is denied", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world);
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
    // The deny arrives when the delivery transaction starts: after every decision that the call made before.
    const ran = atDelivery(world, id === "notion" ? "fetch" : spec.slow, () => { world.ruleForRead("deny"); });
    const reply = await check(world, ctx, requestId);
    expect(ran()).toBe(true);
    expect(world.hasData(reply)).toBe(false);
    expect(reply).toMatchObject({ status: "not_available", pending: null });
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    const entry = lastEntry(world);
    expect(entry).toMatchObject({ status: "not_available", request_id: requestId });
    expect(entry.items.at(-1)).toMatchObject({ decision: "deny", outcome: "denied" });
    expect(entry.items.some((item) => item.outcome === "returned" || item.content_sha256 !== undefined)).toBe(false);
    // The deny is final: a later call gets nothing.
    expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
  });

  it("an allow rule that the owner removes during the read sends no data: the item is not_returned, the note is rules_changed", async () => {
    const world = await openWorld(id);
    world.ruleForRead("allow");
    // The agent has no approval path in this call, so the new question has no answer.
    during(world, spec.slow, () => { world.ruleForRead("ask"); });
    const reply = await spec.read(world, contextFor(world, new FakeApprover("none")));
    expect(spec.hasData(reply)).toBe(false);
    expect(reply).toMatchObject({ status: "not_available", pending: null });
    const entry = lastEntry(world);
    expect(entry).toMatchObject({ status: "not_available", note: "rules_changed" });
    expect(entry.items).toHaveLength(1);
    expect(entry.items[0]).toMatchObject({ decision: "ask", outcome: "not_returned" });
    expect(entry.items[0]).not.toHaveProperty("content_sha256");
  });

  it("an allow added during the read does not open an earlier deny", async () => {
    const world = await openWorld(id);
    world.ruleForRead("deny");
    const ran = atDelivery(world, spec.decided, () => { world.ruleForRead("allow"); });
    const reply = await spec.read(world, contextFor(world));
    expect(ran()).toBe(true);
    expect(spec.hasData(reply)).toBe(false);
    expect(reply).toMatchObject({ status: "not_available", pending: null });
    const entry = lastEntry(world);
    expect(entry.items).toHaveLength(1);
    expect(entry.items[0]).toMatchObject({ decision: "deny", outcome: "denied" });
    expect(entry).not.toHaveProperty("note");
  });

  it("an allow added during the read does not deliver an earlier pending question", async () => {
    const world = await openWorld(id);
    // The owner path: the request waits for the owner. No answer exists in this call.
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const ran = atDelivery(world, spec.decided, () => { world.ruleForRead("allow"); });
    const reply = await spec.read(world, ctx);
    expect(ran()).toBe(true);
    expect(spec.hasData(reply)).toBe(false);
    const requestId = reply.pending!.request_id;
    expect(itemStates(world, requestId)).toEqual(["pending"]);
    const entry = lastEntry(world);
    expect(entry.items).toHaveLength(1);
    expect(entry.items[0]).toMatchObject({ decision: "ask", outcome: "pending" });
    expect(entry.items[0]).not.toHaveProperty("content_sha256");
  });
});

describe("tightenOnly", () => {
  const kinds = ["allow", "ask", "deny"] as const;
  it("keeps the earlier decision unless the current one is stricter, for all nine pairs", () => {
    for (const [e, earlier] of kinds.entries()) for (const [c, current] of kinds.entries()) {
      const result = tightenOnly({ kind: earlier }, { kind: current });
      expect(result.decision.kind).toBe(kinds[Math.max(e, c)]);
      expect(result.raised).toBe(c > e);
    }
  });
});
