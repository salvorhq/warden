import { describe, expect, it } from "vitest";
import { applyPurpose } from "../../src/policy.js";
import type { ResourceDecision, RuleDecision } from "../../src/types.js";
import { FakeApprover } from "../helpers.js";
import { approvedRequest, CONNECTORS, contextFor, itemStates, openWorld, WRITE_CONNECTORS, type ConnectorId, type World } from "./worlds.js";

/**
 * Security contract tests (refactor plan, Phase 0, section 3.8). One set of tests runs for every connector.
 * A later phase can move a connector onto the shared lifecycle only while these tests pass unchanged.
 *
 * The tests named "KNOWN GAP" describe plan section 2.1: today a write reaches the provider before the claim
 * and the audit entry are committed. They are NOT the wanted behaviour. Each has a partner "WANTED in Phase 3"
 * test, marked it.fails. When Phase 3 fixes the order, the it.fails test starts to pass and vitest reports it.
 * Then: change it.fails to it, and delete the KNOWN GAP partner.
 */
type Response = Record<string, unknown>;
const brokenAudit = (world: World): (() => void) => {
  const real = world.app.audit.append;
  world.app.audit.append = () => { throw new Error("fictional: disk full"); };
  return () => { world.app.audit.append = real; };
};
/** A thrown error holds no data, so it counts as "no data". */
const attempt = async (run: () => Promise<Response>): Promise<Response> => {
  try { return await run(); } catch (error) { return { thrown: (error as Error).message }; }
};

describe.each(CONNECTORS)("security contract: %s (read)", (id) => {
  /**
   * Vault, WhatsApp, Gmail, Calendar and Drive commit the delivery claim and the audit entry in one transaction.
   * Notion and Granola do not: the claim commits first, and the audit entry is a second transaction
   * (src/notion/flow.ts "reply", src/granola/flow.ts "reply"). An audit failure then returns no data (fail-closed),
   * but the approval is used up and no audit entry says so. Phase 0 found this. The plan (2.1) lists it only for Notion writes.
   */
  const claimIsAtomic = !["notion", "granola"].includes(id);

  it("an audit append that throws returns no data (approved request)", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world);
    const restore = brokenAudit(world);
    const failed = await attempt(() => world.app.warden.checkRequest(ctx, requestId) as Promise<never>);
    restore();
    expect(world.hasData(failed)).toBe(false);
  });

  (claimIsAtomic ? it : it.fails)(`${claimIsAtomic ? "" : "WANTED in Phase 3 or 4: "}an audit append that throws leaves no delivery claim, and the approval still works`, async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world);
    const restore = brokenAudit(world);
    await attempt(() => world.app.warden.checkRequest(ctx, requestId) as Promise<never>);
    restore();
    expect(itemStates(world, requestId)).not.toContain("delivered");
    // The approval is not used up: with a working audit log, the same request delivers.
    const retry = await world.app.warden.checkRequest(ctx, requestId) as unknown as Response;
    expect(world.hasData(retry)).toBe(true);
    expect(itemStates(world, requestId)).toContain("delivered");
  });

  if (!claimIsAtomic) it("KNOWN GAP (not wanted): today an audit failure uses up the approval, with no data and no audit entry", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world);
    const entriesBefore = world.app.audit.tail(1000).length;
    const restore = brokenAudit(world);
    const failed = await attempt(() => world.app.warden.checkRequest(ctx, requestId) as Promise<never>);
    restore();
    expect(world.hasData(failed)).toBe(false);
    expect(itemStates(world, requestId)).toContain("delivered");
    expect(world.app.audit.tail(1000)).toHaveLength(entriesBefore);
    expect(world.hasData(await world.app.warden.checkRequest(ctx, requestId) as unknown as Response)).toBe(false);
  });

  it("an audit append that throws returns no data (allow rule, no approval)", async () => {
    const world = await openWorld(id);
    world.ruleForRead("allow");
    const ctx = contextFor(world);
    const restore = brokenAudit(world);
    const failed = await attempt(() => world.read(ctx));
    restore();
    expect(world.hasData(failed)).toBe(false);
    // The rule itself works: with a working audit log, the read returns data.
    expect(world.hasData(await world.read(ctx))).toBe(true);
  });

  it("two concurrent check_request calls on one approved request deliver at most once", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world);
    const replies = await Promise.all([1, 2, 3].map(() => attempt(() => world.app.warden.checkRequest(ctx, requestId) as Promise<never>)));
    expect(replies.filter((reply) => world.hasData(reply))).toHaveLength(1);
    expect(itemStates(world, requestId).filter((state) => state === "delivered").length).toBeGreaterThan(0);
    // A later call finds the approval used.
    expect(world.hasData(await attempt(() => world.app.warden.checkRequest(ctx, requestId) as Promise<never>))).toBe(false);
  });

  it("check_request from another agent returns no data and uses no approval", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world);
    const other = contextFor(world, new FakeApprover("none"), "owner", "other-agent");
    expect(world.hasData(await attempt(() => world.app.warden.checkRequest(other, requestId) as Promise<never>))).toBe(false);
    expect(itemStates(world, requestId)).not.toContain("delivered");
    expect(world.hasData(await world.app.warden.checkRequest(ctx, requestId) as unknown as Response)).toBe(true);
  });
});

describe.each(WRITE_CONNECTORS)("security contract: %s (write)", (id) => {
  it("two concurrent check_request calls on one approved write call the provider at most once", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    const replies = await Promise.all([1, 2, 3].map(() => attempt(() => world.app.warden.checkRequest(ctx, requestId) as Promise<never>)));
    expect(world.write!.providerWrites()).toBe(1);
    expect(replies.filter((reply) => world.write!.written(reply))).toHaveLength(1);
    await attempt(() => world.app.warden.checkRequest(ctx, requestId) as Promise<never>);
    expect(world.write!.providerWrites()).toBe(1);
  });

  it("a denied write makes no provider call", async () => {
    const world = await openWorld(id);
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const first = await world.write!.request(ctx) as { pending: { request_id: string } };
    world.app.owner.decide(first.pending.request_id, "deny");
    const reply = await attempt(() => world.app.warden.checkRequest(ctx, first.pending.request_id) as Promise<never>);
    expect(world.write!.written(reply)).toBe(false);
    expect(world.write!.providerWrites()).toBe(0);
  });

  it("an audit append that throws never reports the write as done", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    const restore = brokenAudit(world);
    const reply = await attempt(() => world.app.warden.checkRequest(ctx, requestId) as Promise<never>);
    restore();
    expect(world.write!.written(reply)).toBe(false);
  });

  /** Records, for one approved write, what was already true when each event happened. */
  async function order(world: World) {
    const { ctx, requestId } = await approvedRequest(world, "write");
    const seen = { claimAfterProvider: null as boolean | null, auditAfterProvider: [] as boolean[] };
    const claim = world.app.pending.claimDelivery.bind(world.app.pending);
    world.app.pending.claimDelivery = (rid, uris) => { seen.claimAfterProvider ??= world.write!.providerWrites() > 0; return claim(rid, uris); };
    const append = world.app.audit.append.bind(world.app.audit);
    world.app.audit.append = (entry) => { seen.auditAfterProvider.push(world.write!.providerWrites() > 0); return append(entry); };
    const reply = await world.app.warden.checkRequest(ctx, requestId) as unknown as Response;
    expect(world.write!.written(reply)).toBe(true);
    return seen;
  }

  // Plan 2.1. Drive and Calendar: provider call, then claim and audit together. Notion: claim, provider call, then audit.
  const TODAY: Record<typeof WRITE_CONNECTORS[number], { claimAfterProvider: boolean }> = {
    calendar: { claimAfterProvider: true }, drive: { claimAfterProvider: true }, notion: { claimAfterProvider: false },
  };

  it("KNOWN GAP (plan 2.1, not wanted): today the provider call comes before the audit entry of the write", async () => {
    const seen = await order(await openWorld(id));
    expect(seen.claimAfterProvider).toBe(TODAY[id].claimAfterProvider);
    // No audit entry exists before the provider call: no intent is on record when the provider changes data.
    expect(seen.auditAfterProvider.length).toBeGreaterThan(0);
    expect(seen.auditAfterProvider.every((after) => after)).toBe(true);
  });

  it.fails("WANTED in Phase 3: the claim and an intent audit entry are committed before the provider call", async () => {
    const seen = await order(await openWorld(id));
    expect(seen.claimAfterProvider).toBe(false);
    expect(seen.auditAfterProvider[0]).toBe(false);
  });

  it("KNOWN GAP (plan 2.1, not wanted): today an audit failure comes after the provider changed data", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    const restore = brokenAudit(world);
    await attempt(() => world.app.warden.checkRequest(ctx, requestId) as Promise<never>);
    restore();
    expect(world.write!.providerWrites()).toBe(1);
    // Drive and Calendar: the approval is still open, so the write can run again. Notion: the claim stays, the result audit is missing.
    expect(itemStates(world, requestId).includes("delivered")).toBe(id === "notion");
  });

  it.fails("WANTED in Phase 3: an audit failure stops the write before the provider call", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    const restore = brokenAudit(world);
    await attempt(() => world.app.warden.checkRequest(ctx, requestId) as Promise<never>);
    restore();
    expect(world.write!.providerWrites()).toBe(0);
  });
});

describe("security contract: the purpose check can only make a decision stricter", () => {
  const RANK: Record<RuleDecision, number> = { allow: 0, ask: 1, deny: 2 };
  const KINDS: RuleDecision[] = ["allow", "ask", "deny"];
  /** A small fixed random source, so a failure repeats. */
  function random(seed: number): () => number {
    let state = seed;
    return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 0x100000000; };
  }
  const ODD: Array<number | null> = [null, NaN, Infinity, -Infinity, -0.0001, 1.0001, -1, 2, 1e308, -0, 0, 1, 0.5, Number.MIN_VALUE, Number.EPSILON];

  it("applyPurpose never returns a more permissive decision, for any score and any threshold", () => {
    const next = random(20261216);
    const scores: Array<number | null> = [...ODD, ...Array.from({ length: 2000 }, () => next() * 1.4 - 0.2)];
    const thresholds = [0, 0.3, 0.7, 1, ...Array.from({ length: 20 }, () => next())];
    let checked = 0;
    for (const kind of KINDS) for (const fit of scores) for (const min of thresholds) {
      const base: ResourceDecision = { resource: "vault://fictional/item", kind, ruleSource: "default", reason: `rule: ${kind} (default)` };
      const result = applyPurpose(base, fit, min);
      checked++;
      expect(RANK[result.kind], `${kind} with fit ${fit} and threshold ${min}`).toBeGreaterThanOrEqual(RANK[kind]);
      expect(result.resource).toBe(base.resource);
      if (kind === "deny") expect(result).toBe(base);
      // "allow" survives only with a valid score at or above the threshold.
      if (result.kind === "allow") expect(kind === "allow" && typeof fit === "number" && fit >= 0 && fit <= 1 && fit >= min).toBe(true);
    }
    expect(checked).toBe(3 * scores.length * thresholds.length);
  });

  it("applyPurpose treats a score that is not a number as unavailable", () => {
    const base: ResourceDecision = { resource: "vault://fictional/item", kind: "allow", ruleSource: "default", reason: "rule: allow (default)" };
    for (const bad of ["0.9", {}, [], true, undefined] as unknown as number[]) {
      const kind = applyPurpose(base, bad, 0.7).kind;
      expect(kind, `score ${JSON.stringify(bad)}`).not.toBe("allow");
    }
  });

  const PURPOSE_CONNECTORS = CONNECTORS.filter((c) => !["notion", "granola"].includes(c));
  /** What the resolver gives: a score, or an outage. */
  const OUTCOMES: Array<{ name: string; fit: number | null; down?: boolean; fits: boolean }> = [
    { name: "fits (0.9)", fit: 0.9, fits: true }, { name: "does not fit (0.1)", fit: 0.1, fits: false },
    { name: "no score (null)", fit: null, fits: false }, { name: "NaN", fit: NaN, fits: false },
    { name: "out of range (7)", fit: 7, fits: false }, { name: "negative (-1)", fit: -1, fits: false },
    { name: "resolver down", fit: 0.9, down: true, fits: false },
  ];

  describe.each(PURPOSE_CONNECTORS)("%s", (id: ConnectorId) => {
    it.each(KINDS.flatMap((rule) => OUTCOMES.map((outcome) => ({ rule, outcome, label: `rule ${rule}, purpose ${outcome.name}` }))))("$label: data only when the rule allows and the purpose fits", async ({ rule, outcome }) => {
      const world = await openWorld(id);
      world.ruleForRead(rule);
      world.app.resolver.purposeFit = outcome.fit;
      for (const row of Object.values(world.app.resolver.table)) row.purposeFit = outcome.fit;
      world.app.resolver.fail = outcome.down === true;
      // The owner never answers, so only the rule and the purpose check can release data.
      const approver = new FakeApprover("elicitation");
      const reply = await attempt(() => world.read(contextFor(world, approver)));
      expect(world.hasData(reply)).toBe(rule === "allow" && outcome.fits);
      // A deny rule never becomes a question to the owner.
      if (rule === "deny") expect(approver.prompts).toHaveLength(0);
    });
  });

  it.each(["notion", "granola"] as const)("%s has no purpose check: the resolver is never called (plan decision 9)", async (id) => {
    const world = await openWorld(id);
    expect(world.needsPurpose).toBe(false);
    world.ruleForRead("allow");
    world.app.resolver.fail = true;
    expect(world.hasData(await world.read(contextFor(world)))).toBe(true);
    expect(world.app.resolver.calls).toBe(0);
    expect(world.app.resolver.purposeCalls).toEqual([]);
  });
});
