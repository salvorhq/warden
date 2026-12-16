import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../../src/audit.js";
import { commandIdFor, WRITE_DONE_MESSAGE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage, type WriteExecution } from "../../src/executions.js";
import { FakeApprover } from "../helpers.js";
import { approvedRequest, contextFor, itemStates, openWorld, openWorldPair, WRITE_CONNECTORS, type World } from "./worlds.js";

/**
 * The write protocol (refactor plan 3.6, decisions 4 and 6), for every connector that changes provider data.
 *   1. One transaction claims the execution and appends a write-intent entry. When it fails, no provider call.
 *   2. The provider call.
 *   3. A second transaction appends the result: succeeded, failed_before_send or outcome_unknown.
 * An unknown result keeps the claim. Only a call that the provider provably did not make gives the approval back.
 */
type Response = Record<string, unknown> & { message?: string | null; pending?: { request_id: string } | null };
const check = (world: World, ctx: Parameters<World["read"]>[0], requestId: string) => world.app.warden.checkRequest(ctx, requestId) as unknown as Promise<Response>;
const entries = (world: World): Array<{ seq: number; entry: AuditEntry }> => world.app.audit.tail(1000);
const writeEntries = (world: World) => entries(world).filter((row) => row.entry.write);
const executionsOf = (world: World, requestId: string): WriteExecution[] => world.app.executions.forRequest(requestId);
/** The command id of the one execution of a request. The flows derive it from the request and its item. */
function commandOf(world: World, requestId: string): string {
  const item = (world.app.db.prepare("SELECT resource FROM pending_items WHERE request_id = ?").get(requestId) as { resource: string }).resource;
  return commandIdFor(requestId, item);
}

describe.each(WRITE_CONNECTORS)("write protocol: %s", (id) => {
  it("the provider sees the call only after the claim, the intent entry and the execution row exist", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    const before = entries(world).length;
    let atCall: { states: string[]; last: AuditEntry; added: number; execution: WriteExecution | undefined } | undefined;
    world.write!.onNextWrite(async (apply) => {
      const rows = entries(world);
      atCall = { states: itemStates(world, requestId), last: rows.at(-1)!.entry, added: rows.length - before, execution: world.app.executions.get(commandOf(world, requestId)) };
      return apply();
    });
    const reply = await check(world, ctx, requestId);
    expect(world.write!.written(reply)).toBe(true);

    const command = commandOf(world, requestId);
    expect(atCall!.states).toEqual(["delivered"]);
    expect(atCall!.added).toBe(1);
    expect(atCall!.last).toMatchObject({ status: "intent", request_id: requestId, write: { command_id: command, phase: "intent" } });
    expect(atCall!.last.write).not.toHaveProperty("outcome");
    expect(atCall!.execution).toMatchObject({ state: "intent", attempts: 1, request_id: requestId, result_seq: null });

    const [intent, result] = writeEntries(world);
    expect(writeEntries(world)).toHaveLength(2);
    expect(result!.entry).toMatchObject({ status: "ok", request_id: requestId, write: { command_id: command, phase: "result", outcome: "succeeded", intent_seq: intent!.seq } });
    expect(world.app.executions.get(command)).toMatchObject({ state: "succeeded", intent_seq: intent!.seq, result_seq: result!.seq });
    expect(world.app.audit.verify().ok).toBe(true);
  });

  it("an audit failure at the intent: no provider call, no claim, no execution row, and the approval still works", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    const real = world.app.audit.append;
    world.app.audit.append = () => { throw new Error("fictional: disk full"); };
    const failed = await check(world, ctx, requestId).catch((error: Error) => ({ thrown: error.message }) as Response);
    world.app.audit.append = real;
    expect(world.write!.written(failed)).toBe(false);
    expect(world.write!.providerWrites()).toBe(0);
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
    expect(executionsOf(world, requestId)).toEqual([]);
    // With a working audit log, the same approval makes the change one time.
    expect(world.write!.written(await check(world, ctx, requestId))).toBe(true);
    expect(world.write!.providerWrites()).toBe(1);
  });

  it("an audit failure at the result: no success to the agent, the claim stays used, and a retry is refused as unknown", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    const real = world.app.audit.append.bind(world.app.audit);
    world.app.audit.append = (entry) => { if (world.write!.providerWrites() > 0) throw new Error("fictional: disk full"); return real(entry); };
    const failed = await check(world, ctx, requestId).catch((error: Error) => ({ thrown: error.message }) as Response);
    world.app.audit.append = real;
    expect(world.write!.providerWrites()).toBe(1);
    expect(world.write!.written(failed)).toBe(false);
    expect(failed.message).toBe(WRITE_UNRECORDED_MESSAGE);
    expect(failed.pending ?? null).toBeNull();
    expect(itemStates(world, requestId)).toEqual(["delivered"]);
    // The intent is on record and no result is: the state of a crash.
    expect(world.app.executions.get(commandOf(world, requestId))).toMatchObject({ state: "intent", result_seq: null });
    expect(writeEntries(world).map((row) => row.entry.write!.phase)).toEqual(["intent"]);

    const retry = await check(world, ctx, requestId);
    expect(world.write!.written(retry)).toBe(false);
    expect(retry.message).toBe(writeUnknownMessage(world.write!.provider));
    expect(world.write!.providerWrites()).toBe(1);
  });

  it("a lost answer gives outcome_unknown: the claim stays, and no retry reaches the provider", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    world.write!.onNextWrite(async (apply) => { await apply(); throw world.write!.errors.timeout(); });
    const lost = await check(world, ctx, requestId);
    expect(world.write!.written(lost)).toBe(false);
    expect(lost.message).toBe(writeUnknownMessage(world.write!.provider));
    // No instruction to retry.
    expect(lost.pending ?? null).toBeNull();
    expect(itemStates(world, requestId)).toEqual(["delivered"]);
    const command = commandOf(world, requestId);
    const [intent, result] = writeEntries(world);
    expect(result!.entry).toMatchObject({ note: "outcome_unknown", write: { command_id: command, phase: "result", outcome: "outcome_unknown", intent_seq: intent!.seq } });
    expect(result!.entry.status).not.toBe("ok");
    expect(world.app.executions.get(command)).toMatchObject({ state: "outcome_unknown", result_seq: result!.seq });
    expect(world.app.executions.unreconciled().map((e) => e.command_id)).toEqual([command]);

    for (let n = 0; n < 2; n++) {
      const retry = await check(world, ctx, requestId);
      expect(world.write!.written(retry)).toBe(false);
      expect(retry.message).toBe(writeUnknownMessage(world.write!.provider));
    }
    expect(world.write!.providerWrites()).toBe(1);
    expect(entries(world).at(-1)!.entry).toMatchObject({ note: "outcome_unknown", write: { command_id: command, phase: "receipt", outcome: "outcome_unknown" } });
  });

  it("the owner reconciles an unknown result: the command closes, and the approval is not given back", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    world.write!.onNextWrite(async (apply) => { await apply(); throw world.write!.errors.timeout(); });
    await check(world, ctx, requestId);
    const command = commandOf(world, requestId);
    expect(world.app.executions.reconcile(command, "not_applied")).toBe(true);
    expect(world.app.executions.unreconciled()).toEqual([]);
    expect(itemStates(world, requestId)).toEqual(["delivered"]);
    const after = await check(world, ctx, requestId);
    expect(world.write!.written(after)).toBe(false);
    expect(after.message).not.toBe(writeUnknownMessage(world.write!.provider));
    expect(world.write!.providerWrites()).toBe(1);
  });

  it("HTTP 429 before the change gives the approval back, and the retry makes the change one time", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    world.write!.onNextWrite(async () => { throw world.write!.errors.rateLimited(); });
    const refused = await check(world, ctx, requestId);
    expect(world.write!.written(refused)).toBe(false);
    expect(world.write!.providerWrites()).toBe(0);
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
    const command = commandOf(world, requestId);
    expect(world.app.executions.get(command)).toMatchObject({ state: "failed_before_send", attempts: 1 });
    expect(writeEntries(world).map((row) => [row.entry.write!.phase, row.entry.write!.outcome])).toEqual([["intent", undefined], ["result", "failed_before_send"]]);
    expect(world.app.executions.unreconciled()).toEqual([]);

    const retry = await check(world, ctx, requestId);
    expect(world.write!.written(retry)).toBe(true);
    expect(world.write!.providerWrites()).toBe(1);
    expect(world.app.executions.get(command)).toMatchObject({ state: "succeeded", attempts: 2 });
    expect(writeEntries(world).map((row) => [row.entry.write!.phase, row.entry.write!.outcome]))
      .toEqual([["intent", undefined], ["result", "failed_before_send"], ["intent", undefined], ["result", "succeeded"]]);
    expect(itemStates(world, requestId)).toEqual(["delivered"]);
  });

  it("a retry after success reads the first receipt: no second claim and no provider call", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    expect(world.write!.written(await check(world, ctx, requestId))).toBe(true);
    const callsBefore = world.providerCalls().length;
    let claims = 0;
    const claim = world.app.pending.claimDelivery.bind(world.app.pending);
    world.app.pending.claimDelivery = (rid, uris) => { claims++; return claim(rid, uris); };
    const again = await check(world, ctx, requestId);
    expect(world.write!.written(again)).toBe(false);
    expect(again.message).toBe(WRITE_DONE_MESSAGE);
    expect(claims).toBe(0);
    expect(world.providerCalls()).toHaveLength(callsBefore);
    const command = commandOf(world, requestId);
    expect(entries(world).at(-1)!.entry).toMatchObject({ request_id: requestId, note: "already_delivered", write: { command_id: command, phase: "receipt", outcome: "succeeded" } });
    expect(world.app.executions.get(command)).toMatchObject({ state: "succeeded", attempts: 1 });
  });

  it("two processes that race one approved write make one provider call", async () => {
    const [a, b] = await openWorldPair(id);
    const { ctx, requestId } = await approvedRequest(a, "write");
    const other = contextFor(b, new FakeApprover("none"), "owner");
    const replies = await Promise.all([check(a, ctx, requestId), check(b, other, requestId)]);
    expect(a.write!.providerWrites()).toBe(1);
    expect(replies.filter((reply) => a.write!.written(reply))).toHaveLength(1);
    expect(itemStates(a, requestId)).toEqual(["delivered"]);
    expect(executionsOf(b, requestId)).toMatchObject([{ state: "succeeded", attempts: 1 }]);
    expect(writeEntries(a).filter((row) => row.entry.write!.phase === "intent")).toHaveLength(1);
    expect(a.app.audit.verify().ok).toBe(true);
    // Later calls from each process find the receipt.
    for (const [world, c] of [[a, ctx], [b, other]] as const) expect((await check(world, c, requestId)).message).toBe(WRITE_DONE_MESSAGE);
    expect(a.write!.providerWrites()).toBe(1);
  });

  it("a crash between the provider's success and the result entry: the next process refuses the retry as unknown", async () => {
    const [first, restarted] = await openWorldPair(id);
    const { ctx, requestId } = await approvedRequest(first, "write");
    // The provider makes the change. Then the first process stops: its call never returns, so it writes no result.
    let applied!: () => void;
    const changed = new Promise<void>((resolve) => { applied = resolve; });
    first.write!.onNextWrite(async (apply) => { await apply(); applied(); return new Promise(() => {}); });
    void check(first, ctx, requestId);
    await changed;
    expect(first.write!.providerWrites()).toBe(1);

    const other = contextFor(restarted, new FakeApprover("none"), "owner");
    const retry = await check(restarted, other, requestId);
    expect(restarted.write!.written(retry)).toBe(false);
    expect(retry.message).toBe(writeUnknownMessage(restarted.write!.provider));
    expect(restarted.write!.providerWrites()).toBe(1);
    const command = commandOf(restarted, requestId);
    expect(restarted.app.executions.unreconciled()).toMatchObject([{ command_id: command, state: "intent", request_id: requestId }]);

    // The owner looks at the provider and closes the command. The agent then gets the plain "used" answer. No second call.
    // A young intent row can be a call in progress, so the default refuses it. The first process is known to be gone here.
    expect(restarted.app.executions.reconcile(command, "applied")).toBe(false);
    expect(restarted.app.executions.reconcile(command, "applied", { intentOlderThanMs: 0 })).toBe(true);
    const after = await check(restarted, other, requestId);
    expect(after.message).toBe(WRITE_DONE_MESSAGE);
    expect(restarted.write!.providerWrites()).toBe(1);
  });

  it("the owner closes the command during the provider call: the late result rolls back, with no success and no give-back", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    const command = commandOf(world, requestId);
    world.write!.onNextWrite(async () => {
      world.app.executions.reconcile(command, "not_applied", { intentOlderThanMs: 0 });
      throw world.write!.errors.rateLimited();
    });
    const reply = await check(world, ctx, requestId);
    expect(world.write!.written(reply)).toBe(false);
    expect(reply.message).toBe(WRITE_UNRECORDED_MESSAGE);
    // The refusal would give the approval back. The command is closed, so it does not.
    expect(itemStates(world, requestId)).toEqual(["delivered"]);
    expect(world.app.executions.get(command)).toMatchObject({ state: "reconciled", resolution: "not_applied" });
    expect(writeEntries(world).map((row) => row.entry.write!.phase)).toEqual(["intent", "reconcile"]);
    expect(world.write!.written(await check(world, ctx, requestId))).toBe(false);
    expect(world.write!.providerWrites()).toBe(0);
  });

  it("the caller is gone and the result append fails: no result entry is written outside the result transaction", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    const controller = new AbortController();
    const real = world.app.audit.append.bind(world.app.audit);
    let failures = 0;
    world.write!.onNextWrite(async (apply) => {
      const value = await apply();
      controller.abort();
      // The next append (the result entry) fails one time. A later append works again.
      world.app.audit.append = (entry) => { if (failures++ === 0) throw new Error("fictional: busy"); return real(entry); };
      return value;
    });
    const reply = await check(world, { ...ctx, signal: controller.signal }, requestId).catch((error: Error) => ({ thrown: error.message }) as Response);
    world.app.audit.append = real;
    expect(failures).toBeGreaterThan(0);
    expect(world.write!.written(reply)).toBe(false);
    expect(writeEntries(world).map((row) => row.entry.write!.phase)).toEqual(["intent"]);
    expect(world.app.executions.get(commandOf(world, requestId))).toMatchObject({ state: "intent", result_seq: null });
  });

  it("a write that a rule allows has an intent and a result too, and an unknown result is on the owner's list", async () => {
    const world = await openWorld(id);
    const write = world.write!.allowedByRule();
    const ctx = contextFor(world);
    const done = await write(ctx);
    expect(world.write!.written(done)).toBe(true);
    const [intent, result] = writeEntries(world);
    expect(writeEntries(world)).toHaveLength(2);
    expect(intent!.entry).toMatchObject({ status: "intent", request_id: null, write: { phase: "intent" } });
    expect(result!.entry).toMatchObject({ status: "ok", write: { command_id: intent!.entry.write!.command_id, phase: "result", outcome: "succeeded", intent_seq: intent!.seq } });
    expect(world.app.executions.get(intent!.entry.write!.command_id)).toMatchObject({ state: "succeeded", request_id: null, agent: ctx.agent.id });
  });

  it("a rule-allowed write with an audit failure at the intent makes no provider call", async () => {
    const world = await openWorld(id);
    const write = world.write!.allowedByRule();
    const real = world.app.audit.append;
    world.app.audit.append = () => { throw new Error("fictional: disk full"); };
    const failed = await write(contextFor(world)).catch((error: Error) => ({ thrown: error.message }) as Response);
    world.app.audit.append = real;
    expect(world.write!.written(failed)).toBe(false);
    expect(world.write!.providerWrites()).toBe(0);
    expect(world.app.executions.unreconciled()).toEqual([]);
  });

  it("no write entry holds content, and an entry without a write has no write field", async () => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    await check(world, ctx, requestId);
    for (const { entry } of entries(world)) {
      if (!entry.write) { expect(Object.hasOwn(entry, "write")).toBe(false); continue; }
      expect(Object.keys(entry.write).sort()).toEqual(entry.write.phase === "intent" ? ["command_id", "phase"] : ["command_id", "intent_seq", "outcome", "phase"]);
    }
    const text = JSON.stringify(writeEntries(world));
    for (const secret of ["Dinner with Sam", "Bring the plan.", "Fictional.", "New fictional text."]) expect(text).not.toContain(secret);
  });
});

describe("a rule that changes during a provider call", () => {
  /** Lets a test act while one provider call is in flight. */
  function during<T extends object>(target: T, method: keyof T & string, act: () => void): void {
    const real = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target);
    (target as Record<string, unknown>)[method] = async (...args: unknown[]) => { const value = await real(...args); act(); return value; };
  }
  const driveApi = (world: World) => (world.app.drive as unknown as { deps: { apiFor(account: unknown): object } }).deps.apiFor(null) as { export: unknown; list: unknown };

  it("Drive read: an owner deny during the download stops the delivery (approved request)", async () => {
    const world = await openWorld("drive");
    const { ctx, requestId } = await approvedRequest(world);
    // The download is slow. While it runs, the owner denies the folder of the file.
    during(driveApi(world), "export", () => { world.app.rules.setOwnerRule("*", "gdrive:folder:fldFinance", "deny", "*"); });
    const reply = await check(world, ctx, requestId);
    expect(world.providerCalls().some((call) => call.startsWith("export:docBudget"))).toBe(true);
    expect(world.hasData(reply)).toBe(false);
    expect(reply).toMatchObject({ status: "not_available", content: null, files: [] });
    expect(JSON.stringify(reply)).not.toContain("Fictional line items");
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    const last = entries(world).at(-1)!.entry;
    expect(last).toMatchObject({ status: "not_available", note: "denied" });
    expect(last.items[0]).toMatchObject({ decision: "deny", outcome: "denied", delivered_count: 0 });
    expect(last.items[0]).not.toHaveProperty("content_sha256");
    // The deny is final: a later call gets nothing.
    expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
  });

  it("Drive read: an allow rule that the owner removes during the download stops the delivery (rule path)", async () => {
    const world = await openWorld("drive");
    world.ruleForRead("allow");
    during(driveApi(world), "export", () => { world.ruleForRead("ask"); });
    const reply = await world.read(contextFor(world));
    expect(world.hasData(reply)).toBe(false);
    expect(entries(world).at(-1)!.entry).toMatchObject({ status: "not_available", note: "rules_changed" });
  });

  it("Drive list: a deny on one folder after the files were judged takes its files out in the delivery transaction", async () => {
    const world = await openWorld("drive");
    world.ruleForRead("allow");
    // The flow judges each file after the list call. The deny arrives later: when the delivery transaction starts.
    const db = world.app.db as unknown as { transaction: (work: unknown) => unknown };
    const transaction = db.transaction.bind(world.app.db);
    let listed = false;
    during(driveApi(world), "list", () => { listed = true; });
    db.transaction = (work) => {
      if (listed) { listed = false; world.app.rules.setOwnerRule("*", "gdrive:folder:fldFinance", "deny", "*"); }
      return transaction(work);
    };
    const reply = await world.app.drive.search(contextFor(world), { query: "budget", purpose: "Prepare a fictional weekly review" }) as unknown as { files: Array<{ id: string }>; next_page_token: string | null; notice?: string };
    expect(reply.files.map((f) => f.id)).toEqual(["lnkBudget"]);
    expect(reply.next_page_token).toBeNull();
    expect(reply.notice).toBeDefined();
    expect(entries(world).at(-1)!.entry.items[0]).toMatchObject({ delivered_count: 1 });
  });

  it.each(["drive", "calendar"] as const)("%s write: a deny that arrives when the intent transaction starts stops the provider call", async (id) => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    // The intent transaction reads the request first. The deny arrives at that read: after every decision that the call made before.
    const get = world.app.pending.get.bind(world.app.pending);
    let armed = true;
    world.app.pending.get = (rid) => {
      if (armed && world.app.db.inTransaction) { armed = false; world.ruleForRead("deny"); }
      return get(rid);
    };
    const reply = await check(world, ctx, requestId);
    expect(armed).toBe(false);
    expect(world.write!.written(reply)).toBe(false);
    expect(world.write!.providerWrites()).toBe(0);
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    expect(writeEntries(world)).toEqual([]);
    expect(world.app.executions.forRequest(requestId)).toEqual([]);
  });

  it("notion write: a deny that arrives during the tool check stops the provider call", async () => {
    const world = await openWorld("notion");
    const { ctx, requestId } = await approvedRequest(world, "write");
    // The row decision is made before the tool check (an await). The intent transaction must decide again.
    const source = (world.app.notion as unknown as { d: { source: object } }).d.source as { prepare: unknown };
    during(source, "prepare", () => { world.ruleForRead("deny"); });
    const reply = await check(world, ctx, requestId);
    expect(world.providerCalls().some((call) => call.startsWith("prepare:"))).toBe(true);
    expect(world.write!.written(reply)).toBe(false);
    expect(world.write!.providerWrites()).toBe(0);
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    expect(writeEntries(world)).toEqual([]);
    expect(world.app.executions.forRequest(requestId)).toEqual([]);
  });
});
