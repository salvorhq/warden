import { describe, expect, it } from "vitest";
import { FakeApprover } from "./helpers.js";
import { CONNECTORS, WRITE_CONNECTORS, contextFor, itemStates, openWorld } from "./golden/worlds.js";

/** The route of check_request and approve_request through the lifecycle, for every built-in connector. */
const CASES = [...CONNECTORS.map((id) => [id, "read"] as const), ...WRITE_CONNECTORS.map((id) => [id, "write"] as const)];

describe.each(CASES)("approve_request cannot answer an owner-mode request: %s %s", (id, kind) => {
  it("leaves every item pending, for the owner-mode agent and for a chat agent", async () => {
    const world = await openWorld(id);
    const ctx = contextFor(world, new FakeApprover("none"), "owner", "owner-mode-agent");
    const first = kind === "write" ? await world.write!.request(ctx) : await world.read(ctx);
    const requestId = first.pending!.request_id;
    const before = itemStates(world, requestId);
    expect(before.every((s) => s === "pending")).toBe(true);
    const writes = world.write?.providerWrites() ?? 0;

    // The owner-mode agent, with a chat approver and the chat flag forced on.
    const forced = { agent: { ...ctx.agent, chat_approval: true }, approver: new FakeApprover("chat") } as typeof ctx;
    const a = await world.app.warden.approveRequest(forced, requestId, "allow_once") as never;
    expect(world.hasData(a)).toBe(false);
    expect(itemStates(world, requestId)).toEqual(before);

    // Another agent in client mode with chat approval.
    const other = world.app.agents.add("chat-agent", { chatApproval: true }).agent;
    const b = await world.app.warden.approveRequest({ agent: other, approver: new FakeApprover("chat") }, requestId, "allow_once") as never;
    expect(world.hasData(b)).toBe(false);
    expect(itemStates(world, requestId)).toEqual(before);
    const c = await world.app.warden.approveRequest({ agent: other, approver: new FakeApprover("chat") }, requestId, "deny") as never;
    expect(world.hasData(c)).toBe(false);
    expect(itemStates(world, requestId)).toEqual(before);
    expect(world.write?.providerWrites() ?? 0).toBe(writes);
    expect(world.app.audit.verify()).toEqual({ ok: true });
  });
});

describe("an envelope that names the wrong connector fails closed", () => {
  it.each([["whatsapp", "gmail"], ["gmail", "whatsapp"], ["calendar", "drive"], ["drive", "calendar"], ["notion", "granola"], ["granola", "notion"], ["calendar", "vault"], ["whatsapp", "vault"]] as const)(
    "a %s payload under the %s connector id delivers nothing", async (from, to) => {
      const LIFECYCLE_ID: Record<string, string> = { vault: "vault", whatsapp: "whatsapp", gmail: "email", calendar: "gcal", drive: "gdrive", notion: "notion", granola: "granola" };
      const world = await openWorld(from);
      const ctx = contextFor(world, new FakeApprover("none"), "owner", "owner-mode-agent");
      const requestId = (await world.read(ctx)).pending!.request_id;
      const row = world.app.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(requestId) as { operation: string };
      const envelope = JSON.parse(row.operation) as { connector: string; version: number };
      const target = world.app.lifecycle.connector(LIFECYCLE_ID[to]!)!;
      world.app.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify({ ...envelope, connector: target.id, version: target.payload.version }), requestId);
      expect(world.app.lifecycle.resolve(world.app.pending.get(requestId)!)).toBeUndefined();
      world.app.db.prepare("UPDATE pending_items SET state = 'approved_once' WHERE request_id = ?").run(requestId);
      const reply = await world.app.warden.checkRequest(ctx, requestId) as never;
      expect(world.hasData(reply)).toBe(false);
      expect(itemStates(world, requestId).some((s) => s === "delivered")).toBe(false);
    });
});
