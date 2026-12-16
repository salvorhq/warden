import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../../src/audit.js";
import type { CallContext } from "../../src/application/context.js";
import { commandIdFor, writeUnknownMessage } from "../../src/executions.js";
import { approvedRequest, contextFor, itemStates, openWorld, type World } from "./worlds.js";

/**
 * A Notion write whose caller goes away during the provider call (Phase 4b, Jay's decision 3).
 * The call still writes its result entry: outcome_unknown, in the shape of every other unknown result.
 * The claim stays, so a retry is refused until the owner reconciles the command. The gone caller gets no answer.
 */
type Response = Record<string, unknown> & { message?: string | null; pending?: { request_id: string } | null };
const check = (world: World, ctx: CallContext, requestId: string) => world.app.warden.checkRequest(ctx, requestId) as unknown as Promise<Response>;
const entries = (world: World): Array<{ seq: number; entry: AuditEntry }> => world.app.audit.tail(1000);
const writeEntries = (world: World) => entries(world).filter((row) => row.entry.write);
function commandOf(world: World, requestId: string): string {
  const item = (world.app.db.prepare("SELECT resource FROM pending_items WHERE request_id = ?").get(requestId) as { resource: string }).resource;
  return commandIdFor(requestId, item);
}
/** The provider call starts, the client aborts, and the call ends with a lost answer. */
function abortDuringWrite(world: World, controller: AbortController, applied = true): void {
  world.write!.onNextWrite(async (apply) => {
    if (applied) await apply();
    controller.abort();
    throw world.write!.errors.timeout();
  });
}
/** An entry without the values that differ between two runs. */
const shapeOf = (entry: AuditEntry) => JSON.parse(JSON.stringify(entry, (key, value) =>
  ["ts", "request_id", "command_id", "intent_seq"].includes(key) ? "<id>" : value)) as unknown;

describe("notion write: the client aborts during the provider call", () => {
  it("writes an outcome_unknown result entry, keeps the claim, and gives the gone caller no answer", async () => {
    const world = await openWorld("notion");
    const { ctx, requestId } = await approvedRequest(world, "write");
    const controller = new AbortController();
    abortDuringWrite(world, controller);
    const reply = await check(world, { ...ctx, signal: controller.signal }, requestId).catch((error: Error) => ({ thrown: error.message }) as Response);
    expect(reply).toHaveProperty("thrown");
    expect(world.write!.written(reply)).toBe(false);
    expect(world.write!.providerWrites()).toBe(1);

    const command = commandOf(world, requestId);
    const [intent, result] = writeEntries(world);
    expect(writeEntries(world).map((row) => row.entry.write!.phase)).toEqual(["intent", "result"]);
    expect(result!.entry).toMatchObject({ status: "upstream_error", note: "outcome_unknown", request_id: requestId,
      write: { command_id: command, phase: "result", outcome: "outcome_unknown", intent_seq: intent!.seq } });
    expect(world.app.executions.get(command)).toMatchObject({ state: "outcome_unknown", result_seq: result!.seq });
    expect(world.app.executions.unreconciled().map((e) => e.command_id)).toEqual([command]);
    // The claim stays.
    expect(itemStates(world, requestId)).toEqual(["delivered"]);
    expect(world.app.audit.verify().ok).toBe(true);

    // A retry is refused until the owner reconciles the command. It does not reach Notion.
    for (let n = 0; n < 2; n++) {
      const retry = await check(world, ctx, requestId);
      expect(world.write!.written(retry)).toBe(false);
      expect(retry.message).toBe(writeUnknownMessage("Notion"));
    }
    expect(world.write!.providerWrites()).toBe(1);
    expect(world.app.executions.reconcile(command, "applied")).toBe(true);
    expect((await check(world, ctx, requestId)).message).not.toBe(writeUnknownMessage("Notion"));
    expect(world.write!.providerWrites()).toBe(1);
  });

  it("the result entry has the same shape as the unknown result of a caller that stayed", async () => {
    const run = async (abort: boolean) => {
      const world = await openWorld("notion");
      const { ctx, requestId } = await approvedRequest(world, "write");
      const controller = new AbortController();
      if (abort) abortDuringWrite(world, controller);
      else world.write!.onNextWrite(async (apply) => { await apply(); throw world.write!.errors.timeout(); });
      await check(world, { ...ctx, signal: controller.signal }, requestId).catch(() => undefined);
      return shapeOf(writeEntries(world).at(-1)!.entry);
    };
    const gone = await run(true);
    expect(gone).toMatchObject({ note: "outcome_unknown", write: { phase: "result", outcome: "outcome_unknown" } });
    expect(gone).toEqual(await run(false));
  });

  it("a write that a rule allows gets the same result entry, and the command is on the owner's list", async () => {
    const world = await openWorld("notion");
    const write = world.write!.allowedByRule();
    const controller = new AbortController();
    abortDuringWrite(world, controller);
    const reply = await write({ ...contextFor(world), signal: controller.signal }).catch((error: Error) => ({ thrown: error.message }) as Response);
    expect(reply).toHaveProperty("thrown");
    const [intent, result] = writeEntries(world);
    expect(result!.entry).toMatchObject({ note: "outcome_unknown", request_id: null,
      write: { command_id: intent!.entry.write!.command_id, phase: "result", outcome: "outcome_unknown", intent_seq: intent!.seq } });
    expect(world.app.executions.unreconciled()).toMatchObject([{ command_id: intent!.entry.write!.command_id, state: "outcome_unknown" }]);
  });

  it("when the result entry cannot be written: the claim stays, no success leaves, and a retry is refused as unknown", async () => {
    const world = await openWorld("notion");
    const { ctx, requestId } = await approvedRequest(world, "write");
    const controller = new AbortController();
    const real = world.app.audit.append.bind(world.app.audit);
    let failures = 0;
    world.write!.onNextWrite(async (apply) => {
      await apply();
      controller.abort();
      // Every append fails from now on: the result entry, and any other entry of this call.
      world.app.audit.append = () => { failures++; throw new Error("fictional: disk full"); };
      throw world.write!.errors.timeout();
    });
    const reply = await check(world, { ...ctx, signal: controller.signal }, requestId).catch((error: Error) => ({ thrown: error.message }) as Response);
    world.app.audit.append = real;
    expect(failures).toBeGreaterThan(0);
    expect(reply).toHaveProperty("thrown");
    expect(world.write!.written(reply)).toBe(false);
    // No result entry, the command is still open, and the claim stays.
    expect(writeEntries(world).map((row) => row.entry.write!.phase)).toEqual(["intent"]);
    expect(world.app.executions.get(commandOf(world, requestId))).toMatchObject({ state: "intent", result_seq: null });
    expect(itemStates(world, requestId)).toEqual(["delivered"]);

    const retry = await check(world, ctx, requestId);
    expect(world.write!.written(retry)).toBe(false);
    expect(retry.message).toBe(writeUnknownMessage("Notion"));
    expect(world.write!.providerWrites()).toBe(1);
  });

  it("a refusal that proves Notion made no change (HTTP 429) is still failed_before_send when the caller is gone", async () => {
    const world = await openWorld("notion");
    const { ctx, requestId } = await approvedRequest(world, "write");
    const controller = new AbortController();
    world.write!.onNextWrite(async () => { controller.abort(); throw world.write!.errors.rateLimited(); });
    const reply = await check(world, { ...ctx, signal: controller.signal }, requestId).catch((error: Error) => ({ thrown: error.message }) as Response);
    expect(reply).toHaveProperty("thrown");
    expect(world.write!.providerWrites()).toBe(0);
    expect(writeEntries(world).map((row) => [row.entry.write!.phase, row.entry.write!.outcome])).toEqual([["intent", undefined], ["result", "failed_before_send"]]);
    // Decision 6: the approval comes back only with this proof.
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
  });
});
