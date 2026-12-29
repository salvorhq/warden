import { describe, expect, it } from "vitest";
import type { App } from "../../src/app.js";
import { FakeApprover } from "../helpers.js";
import { CONNECTORS, contextFor, itemStates, openWorld, WRITE_CONNECTORS, type ConnectorId, type World } from "./worlds.js";

/**
 * A pending request that was stored before the payload envelope (main, and Phases 1 to 3 of the refactor) must still work.
 * Those versions wrote the connector's own JSON into the `operation` column, or NULL for a vault request.
 * Each test writes such a row with the exact SQL of those versions, then runs the owner path and check_request on it.
 */

// The two statements of PendingStore.create at fa8e7d2 (main), unchanged.
const OLD_REQUEST_SQL = "INSERT INTO pending_requests (id, agent, approval_mode, native_approval, question, purpose, task_id, created_at, expires_at, operation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
const OLD_ITEM_SQL = "INSERT INTO pending_items (request_id, resource, description, reason, state, count) VALUES (?, ?, ?, ?, 'pending', ?)";

const LIFECYCLE_ID: Record<ConnectorId, string> = { vault: "vault", whatsapp: "whatsapp", gmail: "email", calendar: "gcal", drive: "gdrive", notion: "notion", granola: "granola" };

interface RequestRow { id: string; agent: string; approval_mode: string; native_approval: number; question: string | null; purpose: string; task_id: string | null; created_at: string; expires_at: string; operation: string | null }

/** Copies a new request into a row of the old shape: the same fields, and the connector's JSON with no envelope. */
function asOldRow(app: App, requestId: string): { id: string; stored: unknown } {
  const row = app.db.prepare("SELECT * FROM pending_requests WHERE id = ?").get(requestId) as RequestRow;
  const items = app.db.prepare("SELECT resource, description, reason, count FROM pending_items WHERE request_id = ? ORDER BY rowid").all(requestId) as
    Array<{ resource: string; description: string; reason: string; count: number | null }>;
  const envelope = row.operation === null ? null : JSON.parse(row.operation) as { warden_payload: number; payload: unknown };
  if (envelope) expect(envelope.warden_payload).toBe(1);
  // What the old code wrote: JSON.stringify(operation ?? granola ?? notion), or NULL.
  const stored = envelope ? envelope.payload : null;
  const id = `req_old_${requestId.slice(4, 12)}`;
  app.db.prepare(OLD_REQUEST_SQL).run(id, row.agent, row.approval_mode, row.native_approval, row.question, row.purpose, row.task_id, row.created_at, row.expires_at,
    stored === null ? null : JSON.stringify(stored));
  // As the migration to version 8: the agent is older than the request.
  app.db.prepare("UPDATE pending_requests SET agent_uid = (SELECT uid FROM agents WHERE id = agent) WHERE id = ?").run(id);
  const insert = app.db.prepare(OLD_ITEM_SQL);
  for (const item of items) insert.run(id, item.resource, item.description, item.reason, item.count);
  return { id, stored };
}

const CASES = [...CONNECTORS.map((id) => [id, "read"] as const), ...WRITE_CONNECTORS.map((id) => [id, "write"] as const)];

describe.each(CASES)("an old-shape pending row: %s %s", (id, kind) => {
  async function oldRequest() {
    const world: World = await openWorld(id);
    const { app } = world;
    const ctx = contextFor(world, new FakeApprover("none"), "owner", "owner-mode-agent");
    const first = kind === "write" ? await world.write!.request(ctx) : await world.read(ctx);
    const newId = first.pending!.request_id;
    const old = asOldRow(app, newId);
    return { world, app, ctx, newId, old };
  }

  it("reads as a payload with no connector name, and the lifecycle finds its connector", async () => {
    const { app, newId, old } = await oldRequest();
    const request = app.pending.get(old.id)!;
    if (id === "vault") {
      expect(app.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(old.id)).toEqual({ operation: null });
      expect(request.payload).toBeNull();
    } else {
      expect(request.payload).toEqual({ connector: null, version: null, payload: old.stored });
      // The new row names its connector. The old row does not.
      expect(app.pending.get(newId)!.payload).toMatchObject({ connector: LIFECYCLE_ID[id], payload: old.stored });
    }
    expect(app.lifecycle.resolve(request)?.connector.id).toBe(LIFECYCLE_ID[id]);
  });

  it("shows in the owner queue with the same words as a new row", async () => {
    const { app, newId, old } = await oldRequest();
    expect({ ...app.owner.show(old.id), id: newId }).toEqual(app.owner.show(newId));
    expect(app.owner.list().map((request) => request.id).sort()).toEqual([newId, old.id].sort());
  });

  it("takes the owner's answer, delivers one time through check_request, and keeps the audit chain", async () => {
    const { world, app, ctx, old } = await oldRequest();
    const decided = app.owner.decide(old.id, "allow_once");
    expect(decided.denied).toBe(0);
    expect(decided.changed).toBeGreaterThan(0);
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ tool: "owner_decision", request_id: old.id, status: "decision_recorded" });

    const writesBefore = world.write?.providerWrites() ?? 0;
    const delivered = await app.warden.checkRequest(ctx, old.id) as unknown as Parameters<World["hasData"]>[0];
    expect(delivered.status).toBe("ok");
    if (kind === "write") {
      expect(world.write!.written(delivered)).toBe(true);
      expect(world.write!.providerWrites()).toBe(writesBefore + 1);
    } else expect(world.hasData(delivered)).toBe(true);
    expect(itemStates(world, old.id).every((state) => state === "delivered")).toBe(true);
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ tool: "check_request", request_id: old.id });

    // The approval is used: a second call delivers nothing and changes nothing at the provider.
    const again = await app.warden.checkRequest(ctx, old.id) as unknown as Parameters<World["hasData"]>[0];
    expect(world.hasData(again)).toBe(false);
    if (kind === "write") {
      expect(world.write!.written(again)).toBe(false);
      expect(world.write!.providerWrites()).toBe(writesBefore + 1);
    }
    expect(app.audit.verify()).toEqual({ ok: true });
  });

  it("does not deliver to another agent", async () => {
    const { world, app, old } = await oldRequest();
    app.owner.decide(old.id, "allow_once");
    const other = contextFor(world, new FakeApprover("none"), "owner", "another-agent");
    const answer = await app.warden.checkRequest(other, old.id) as unknown as Parameters<World["hasData"]>[0];
    expect(world.hasData(answer)).toBe(false);
    expect(itemStates(world, old.id).some((state) => state === "delivered")).toBe(false);
  });
});
