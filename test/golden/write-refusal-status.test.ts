import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../../src/audit.js";
import type { CallContext } from "../../src/application/context.js";
import { DriveForbiddenError } from "../../src/drive/api.js";
import { SourceUnavailableError } from "../../src/messages/types.js";
import { approvedRequest, itemStates, openWorld, WRITE_CONNECTORS, type World } from "./worlds.js";

/**
 * A provider refusal gives the approval back (plan decision 6, Phase 4b decision 5): Google refused with HTTP 429, 401 or 403,
 * so nothing was sent. The failed_before_send result entry records the HTTP status in the optional field write.http_status.
 */
type Response = Record<string, unknown>;
const check = (world: World, ctx: CallContext, requestId: string) => world.app.warden.checkRequest(ctx, requestId) as unknown as Promise<Response>;
const writeEntries = (world: World): AuditEntry[] => world.app.audit.tail(1000).map((row) => row.entry).filter((entry) => entry.write);
const google = (status: number) => new SourceUnavailableError(`Google HTTP ${status}`, { status });

describe.each(["calendar", "drive"] as const)("%s write: a Google refusal", (id) => {
  it.each([429, 401, 403])("HTTP %i gives the approval back, records the status, and the retry makes the change one time", async (status) => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    world.write!.onNextWrite(async () => { throw google(status); });
    const refused = await check(world, ctx, requestId);
    expect(world.write!.written(refused)).toBe(false);
    expect(world.write!.providerWrites()).toBe(0);
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);

    const [intent, result] = writeEntries(world);
    expect(intent!.write).toEqual({ command_id: intent!.write!.command_id, phase: "intent" });
    expect(result!.write).toEqual({ command_id: intent!.write!.command_id, phase: "result", outcome: "failed_before_send", intent_seq: expect.any(Number), http_status: status });
    expect(world.app.executions.unreconciled()).toEqual([]);

    expect(world.write!.written(await check(world, ctx, requestId))).toBe(true);
    expect(world.write!.providerWrites()).toBe(1);
    expect(itemStates(world, requestId)).toEqual(["delivered"]);
    // The entries of the second attempt have no status: it is only on a failed_before_send result.
    for (const entry of writeEntries(world).slice(2)) expect(entry.write).not.toHaveProperty("http_status");
    expect(world.app.audit.verify().ok).toBe(true);
  });

  it("HTTP 500 and a lost answer are outcome_unknown: no give-back, and no status on the entry", async () => {
    for (const error of [google(500), world0Timeout()]) {
      const world = await openWorld(id);
      const { ctx, requestId } = await approvedRequest(world, "write");
      world.write!.onNextWrite(async () => { throw error; });
      expect(world.write!.written(await check(world, ctx, requestId))).toBe(false);
      expect(itemStates(world, requestId)).toEqual(["delivered"]);
      const result = writeEntries(world).at(-1)!;
      expect(result.write).toMatchObject({ phase: "result", outcome: "outcome_unknown" });
      expect(result.write).not.toHaveProperty("http_status");
    }
  });
});
const world0Timeout = () => new SourceUnavailableError("Google unreachable");

describe("the status field on other write entries", () => {
  it("drive: a typed permission refusal (DriveForbiddenError, from HTTP 403) gives the approval back with status 403", async () => {
    const world = await openWorld("drive");
    const { ctx, requestId } = await approvedRequest(world, "write");
    world.write!.onNextWrite(async () => { throw new DriveForbiddenError("insufficientFilePermissions"); });
    await check(world, ctx, requestId);
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
    expect(writeEntries(world).at(-1)!.write).toMatchObject({ phase: "result", outcome: "failed_before_send", http_status: 403 });
  });

  it("notion: HTTP 429 gives the approval back with status 429", async () => {
    const world = await openWorld("notion");
    const { ctx, requestId } = await approvedRequest(world, "write");
    world.write!.onNextWrite(async () => { throw world.write!.errors.rateLimited(); });
    await check(world, ctx, requestId);
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
    expect(writeEntries(world).at(-1)!.write).toMatchObject({ phase: "result", outcome: "failed_before_send", http_status: 429 });
  });

  it.each(WRITE_CONNECTORS)("%s: a write that succeeds has no status on any entry", async (id) => {
    const world = await openWorld(id);
    const { ctx, requestId } = await approvedRequest(world, "write");
    expect(world.write!.written(await check(world, ctx, requestId))).toBe(true);
    for (const entry of writeEntries(world)) expect(entry.write).not.toHaveProperty("http_status");
  });
});
