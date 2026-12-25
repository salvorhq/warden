import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OwnerDecisionError } from "../src/application/lifecycle.js";
import type { AuditEntry } from "../src/audit.js";
import type { CallContext } from "../src/core.js";
import type { ConfigProvider } from "../src/ports/config.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { approvedRequest, contextFor, itemStates, openWorld, openWorldPair, WRITE_CONNECTORS, type World } from "./golden/worlds.js";
import { FakeApprover } from "./helpers.js";

/**
 * Withdraw approval (Phase 5b): the owner changes an approved request back to denied before the delivery.
 * The withdrawal and the delivery change the same rows with the same guard, so exactly one wins.
 */
const TOO_LATE = "The delivery already happened or started. The approval cannot be withdrawn.";
const NOT_APPROVED = "The request is not approved. Deny it instead.";
const NONE_LEFT = "No approval remains to withdraw. The request is denied or expired already.";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-withdraw-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const noSettings = { load: async () => { throw new Error("no config in this test"); }, update: async () => { throw new Error("read-only"); } } as unknown as ConfigProvider;
const entries = (world: World): AuditEntry[] => world.app.audit.tail(1000).map((row) => row.entry);
const withdrawals = (world: World) => entries(world).filter((e) => e.status === "approval_withdrawn");
const check = (world: World, ctx: CallContext, requestId: string) => world.app.warden.checkRequest(ctx, requestId) as unknown as Promise<Record<string, unknown>>;
/** One withdrawal. True: it won. False: it was refused as too late. Every other error fails the test. */
function tryWithdraw(world: World, requestId: string): boolean {
  try { world.app.owner.withdraw(requestId); return true; } catch (error) {
    if (error instanceof OwnerDecisionError && error.message === TOO_LATE) return false;
    throw error;
  }
}

describe("withdraw approval: the AdminApi command", () => {
  it("before the delivery: the approved request becomes denied, and one audit entry records it", async () => {
    const world = await openWorld("vault");
    const { admin, close } = localAdmin(world.app, { settings: noSettings, webTokenPath: join(dir, "web-token") });
    const { ctx, requestId } = await approvedRequest(world);
    // The request is in the list of approvals that the owner can withdraw, and not in the list that waits.
    expect((await admin.approvals.approved()).map((r) => r.id)).toEqual([requestId]);
    expect(await admin.approvals.list()).toEqual([]);
    const before = entries(world);

    expect(await admin.approvals.withdraw(requestId)).toEqual({ changed: 1 });
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    expect(await admin.approvals.approved()).toEqual([]);
    const after = entries(world);
    // One new entry. The entries before it keep their bytes.
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
    const entry = after.at(-1)!;
    expect(entry).toMatchObject({ tool: "owner_decision", status: "approval_withdrawn", request_id: requestId, approval_path: "owner", weak: false, withdrawal: { items: 1 } });
    expect(entry.items).toEqual([expect.objectContaining({ rule: "approval withdrawn", decision: "deny", approval: "deny", outcome: "denied", delivered_count: 0 })]);
    // A command with no `by` names no surface, as for an answer of the local command.
    expect(entry).not.toHaveProperty("approved_by");
    // The first answer has no new field.
    expect(before.find((e) => e.tool === "owner_decision")).not.toHaveProperty("withdrawal");

    // As for a deny: nothing for the agent, and no later answer opens the request.
    expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
    await expect(admin.approvals.decide(requestId, "allow_once")).rejects.toMatchObject({ reason: "answered" });
    expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    expect(world.app.audit.verify().ok).toBe(true);
    close();
  });

  it("a withdrawal from the web names its surface", async () => {
    const world = await openWorld("vault");
    const { admin, close } = localAdmin(world.app, { settings: noSettings, webTokenPath: join(dir, "web-token") });
    const { requestId } = await approvedRequest(world);
    await admin.approvals.withdraw(requestId, { by: { surface: "web", user: "owner" } });
    expect(withdrawals(world)[0]).toMatchObject({ approved_by: { surface: "web", user: "owner" } });
    close();
  });

  it("each refusal is typed, has a clear message, and changes nothing", async () => {
    const world = await openWorld("vault");
    const { admin, close } = localAdmin(world.app, { settings: noSettings, webTokenPath: join(dir, "web-token") });
    const count = () => entries(world).length;

    // No such request.
    await expect(admin.approvals.withdraw("req_missing")).rejects.toMatchObject({ reason: "not_found", message: "No owner request has this ID." });

    // A request that still waits is not approved. The withdrawal refuses it: the owner denies it with the Deny answer.
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const waitingId = ((await world.read(ctx)) as { pending: { request_id: string } }).pending.request_id;
    let before = count();
    await expect(admin.approvals.withdraw(waitingId)).rejects.toMatchObject({ reason: "refused", message: NOT_APPROVED });
    expect(itemStates(world, waitingId)).toEqual(["pending"]);
    expect(count()).toBe(before);

    // A delivered request.
    const delivered = await approvedRequest(world);
    expect(world.hasData(await check(world, delivered.ctx, delivered.requestId))).toBe(true);
    before = count();
    await expect(admin.approvals.withdraw(delivered.requestId)).rejects.toMatchObject({ reason: "refused", message: TOO_LATE });
    await expect(admin.approvals.withdraw(delivered.requestId)).rejects.toBeInstanceOf(OwnerDecisionError);
    expect(itemStates(world, delivered.requestId)).toEqual(["delivered"]);
    expect(count()).toBe(before);

    // A second withdrawal, and a withdrawal of a denied request.
    const twice = await approvedRequest(world);
    expect(await admin.approvals.withdraw(twice.requestId)).toEqual({ changed: 1 });
    before = count();
    await expect(admin.approvals.withdraw(twice.requestId)).rejects.toMatchObject({ reason: "answered", message: NONE_LEFT });
    await admin.approvals.decide(waitingId, "deny");
    before = count();
    await expect(admin.approvals.withdraw(waitingId)).rejects.toMatchObject({ reason: "answered", message: NONE_LEFT });
    expect(count()).toBe(before);

    // An item that the request does not have.
    const other = await approvedRequest(world);
    await expect(admin.approvals.withdraw(other.requestId, { resource: "vault://no/such" })).rejects.toMatchObject({ reason: "refused", message: "The request has no such item." });
    expect(itemStates(world, other.requestId)).toEqual(["approved_once"]);
    expect(withdrawals(world)).toHaveLength(1);
    close();
  });

  it("takes back an approval of a client mode request too", async () => {
    const world = await openWorld("vault");
    const first = await world.read(contextFor(world, new FakeApprover("none"), "client"));
    const id = first.pending!.request_id;
    world.app.owner.decide(id, "allow_once");
    expect(world.app.owner.approved().map((r) => r.id)).toEqual([id]);
    expect(world.app.owner.withdraw(id)).toEqual({ changed: 1 });
    expect(itemStates(world, id)).toEqual(["denied"]);
  });

  it("a failed audit append rolls the withdrawal back: the approval stays, and nothing is half done", async () => {
    const world = await openWorld("vault");
    const { requestId } = await approvedRequest(world);
    const append = world.app.audit.append.bind(world.app.audit);
    world.app.audit.append = () => { throw new Error("audit failed"); };
    expect(() => world.app.owner.withdraw(requestId)).toThrow("audit failed");
    world.app.audit.append = append;
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
    expect(withdrawals(world)).toHaveLength(0);
  });
});

describe.each(WRITE_CONNECTORS)("withdraw approval and a %s write", (id) => {
  it("before the write: the provider is not called, and a later call is refused", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    expect(world.app.owner.withdraw(requestId)).toEqual({ changed: 1 });
    for (let call = 0; call < 2; call++) {
      const reply = await check(world, ctx, requestId);
      expect(world.write!.written(reply)).toBe(false);
    }
    expect(world.write!.providerWrites()).toBe(0);
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    expect(entries(world).some((e) => e.write?.phase === "intent")).toBe(false);
    expect(world.app.audit.verify().ok).toBe(true);
  });

  it("a write that claimed the approval already wins: the withdrawal is refused while the provider call runs, and after it", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    let during: boolean | undefined;
    world.write!.onNextWrite(async (apply) => { during = tryWithdraw(world, requestId); return apply(); });
    const reply = await check(world, ctx, requestId);
    expect(during).toBe(false);
    expect(world.write!.written(reply)).toBe(true);
    expect(world.write!.providerWrites()).toBe(1);
    expect(tryWithdraw(world, requestId)).toBe(false);
    expect(itemStates(world, requestId)).toEqual(["delivered"]);
    expect(withdrawals(world)).toHaveLength(0);
  });

  it("a write with an unknown result keeps its claim: the withdrawal is refused", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    world.write!.onNextWrite(async (apply) => { await apply(); throw world.write!.errors.timeout(); });
    await check(world, ctx, requestId);
    expect(itemStates(world, requestId)).toEqual(["delivered"]);
    expect(tryWithdraw(world, requestId)).toBe(false);
    expect(withdrawals(world)).toHaveLength(0);
  });

  it("an approval that came back (the provider refused the write) can be withdrawn, and the retry is then refused", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    world.write!.onNextWrite(async () => { throw world.write!.errors.rateLimited(); });
    await check(world, ctx, requestId);
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
    expect(world.app.owner.withdraw(requestId)).toEqual({ changed: 1 });
    const retry = await check(world, ctx, requestId);
    expect(world.write!.written(retry)).toBe(false);
    expect(world.write!.providerWrites()).toBe(0);
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    expect(world.app.audit.verify().ok).toBe(true);
  });

  /** Two Warden processes on one database file. The owner withdraws in one, and the agent asks for the delivery in the other. */
  const pair = async () => {
    const [owner, agent] = await openWorldPair(id);
    const { requestId } = await approvedRequest(owner, "write");
    return { owner, agent, requestId, ctx: contextFor(agent, new FakeApprover("none"), "owner") };
  };
  /** Exactly one of the two won, and the database, the provider and the audit log agree on which one. */
  function expectOneWinner(owner: World, requestId: string, withdrawn: boolean, written: boolean): void {
    expect([withdrawn, written].filter(Boolean)).toHaveLength(1);
    expect(owner.write!.providerWrites()).toBe(written ? 1 : 0);
    expect(itemStates(owner, requestId)).toEqual([written ? "delivered" : "denied"]);
    expect(withdrawals(owner)).toHaveLength(withdrawn ? 1 : 0);
    expect(entries(owner).filter((e) => e.write?.phase === "intent")).toHaveLength(written ? 1 : 0);
    expect(owner.app.audit.verify().ok).toBe(true);
  }

  it("two processes: the withdrawal commits first, and the delivery in the other process is refused", async () => {
    const { owner, agent, requestId, ctx } = await pair();
    const withdrawn = tryWithdraw(owner, requestId);
    const reply = await check(agent, ctx, requestId);
    expect(withdrawn).toBe(true);
    expectOneWinner(owner, requestId, withdrawn, agent.write!.written(reply));
  });

  it("two processes: the delivery commits its claim first, and the withdrawal in the other process is refused with the message", async () => {
    const { owner, agent, requestId, ctx } = await pair();
    let withdrawn: boolean | undefined;
    // The other process withdraws after the intent transaction of the write committed, before the provider answers.
    agent.write!.onNextWrite(async (apply) => { withdrawn = tryWithdraw(owner, requestId); return apply(); });
    const reply = await check(agent, ctx, requestId);
    expect(withdrawn).toBe(false);
    expect(() => owner.app.owner.withdraw(requestId)).toThrow(TOO_LATE);
    expectOneWinner(owner, requestId, false, agent.write!.written(reply));
  });

  it("two processes that race: exactly one of the withdrawal and the delivery wins, at each point of the race", async () => {
    const wins = { withdrawn: 0, written: 0 };
    // The withdrawal starts after 0 to 11 turns of the event loop, so it lands before, inside and after the steps of the delivery.
    for (let turns = 0; turns < 12; turns++) {
      const { owner, agent, requestId, ctx } = await pair();
      const delivery = check(agent, ctx, requestId);
      const withdrawal = (async () => {
        for (let n = 0; n < turns; n++) await new Promise<void>((resolve) => setImmediate(resolve));
        return tryWithdraw(owner, requestId);
      })();
      const [reply, withdrawn] = await Promise.all([delivery, withdrawal]);
      const written = agent.write!.written(reply);
      expectOneWinner(owner, requestId, withdrawn, written);
      wins[withdrawn ? "withdrawn" : "written"]++;
      // The loser stays the loser: a second try of each side changes nothing.
      expect(() => owner.app.owner.withdraw(requestId)).toThrow(withdrawn ? NONE_LEFT : TOO_LATE);
      expect(agent.write!.written(await check(agent, ctx, requestId))).toBe(false);
      expect(owner.write!.providerWrites()).toBe(written ? 1 : 0);
    }
    expect(wins.withdrawn + wins.written).toBe(12);
    // With no turn before it, the withdrawal runs before the first transaction of the delivery. So it wins at least one time.
    expect(wins.withdrawn).toBeGreaterThanOrEqual(1);
  });
});
