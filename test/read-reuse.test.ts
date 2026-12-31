import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CallContext } from "../src/core.js";
import { readIdentityOf } from "../src/mcp/read-identity.js";
import { connectSuperlist } from "../src/superlist/connect.js";
import { SuperlistVault } from "../src/superlist/credentials.js";
import { CONNECTORS, contextFor, openWorld, openWorldPair } from "./golden/worlds.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { P, SAM, setup as beeperSetup } from "./helpers/fake-beeper.js";
import { ACME, startFakeSuperlist } from "./helpers/fake-superlist.js";

/** HAR-144: an identical read keeps the request that still waits, for each connector. */
type Read = (ctx: CallContext) => Promise<{ pending?: { request_id: string } | null }>;
async function check(ctx: CallContext, read: Read, app: Pick<ReturnType<typeof makeApp>, "owner" | "warden" | "outcomes">, hasData: (r: never) => boolean) {
  const ask = async (readIdentity?: string) => (await read({ ...ctx, ...(readIdentity ? { readIdentity } : {}) })).pending!.request_id;
  const first = await ask("one");
  expect(await ask("one")).toBe(first);
  const other = await ask("two");
  expect(other).not.toBe(first);
  // A call with no identity, as in hosted Warden, is never reused.
  expect([first, other]).not.toContain(await ask());
  app.owner.decide(first, "allow_once");
  const next = await ask("one");
  expect(next).not.toBe(first);
  // One approval gives one answer.
  expect(hasData(await app.warden.checkRequest(ctx, first) as never)).toBe(true);
  expect(hasData(await app.warden.checkRequest(ctx, first) as never)).toBe(false);
}

describe("an identical read", () => {
  it.each(CONNECTORS)("%s", async (id) => {
    const world = await openWorld(id);
    world.ruleForRead("ask");
    await check(contextFor(world, new FakeApprover("none"), "owner"), (ctx) => world.read(ctx) as never, world.app, (r) => world.hasData(r));
  });

  it("beeper", async () => {
    const s = await beeperSetup();
    await check(s.ctx(), (ctx) => s.flow.read(ctx, { chat: SAM, ...P }), s.app, (r: { beeper?: { messages: unknown[] } }) => (r.beeper?.messages.length ?? 0) > 0);
  });

  it("superlist", async () => {
    const home = mkdtempSync(join(tmpdir(), "warden-superlist-"));
    const fake = await startFakeSuperlist();
    const vault = new SuperlistVault(home);
    await connectSuperlist({ mcpUrl: fake.mcpUrl, vault, store: (_credentials, save) => save(), out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
    const app = makeApp({}, undefined, { superlistHome: home }, `superlist: { mcp_url: "${fake.mcpUrl}" }`);
    try {
      const { agent } = app.agents.add("bot", { approvalMode: "owner" });
      await check({ agent, approver: new FakeApprover("none") }, (ctx) => app.superlist.run(ctx, { purpose: "A fictional purpose" }, { tool: "superlist_get_list", list_uuid: ACME }), app,
        (r) => JSON.stringify(r).includes("Acme launch"));
    } finally { app.close(); await fake.close(); rmSync(home, { recursive: true, force: true }); }
  });

  it("two processes on one database file make one request", async () => {
    const [a, b] = await openWorldPair("calendar");
    const [first, second] = [contextFor(a, new FakeApprover("none"), "owner"), contextFor(b, new FakeApprover("none"), "owner")];
    const replies = await Promise.all([a.read({ ...first, readIdentity: "one" }), b.read({ ...second, readIdentity: "one" })]);
    expect(replies[0]!.pending!.request_id).toBe(replies[1]!.pending!.request_id);
    expect(a.app.owner.list()).toHaveLength(1);
  });

  it("a request that expired is not taken again", async () => {
    const world = await openWorld("calendar");
    const ctx = { ...contextFor(world, new FakeApprover("none"), "owner"), readIdentity: "one" };
    const first = (await world.read(ctx)).pending!.request_id;
    world.app.db.prepare("UPDATE pending_requests SET expires_at = '2026-10-13T00:00:00.000Z' WHERE id = ?").run(first);
    expect((await world.read(ctx)).pending!.request_id).not.toBe(first);
  });
});

it("the identity has the tool and the raw arguments, without the purpose, the task and the empty values", () => {
  const of = (args: object, name = "message_digest") => readIdentityOf({ name, arguments: args });
  expect(of({ window: "7d", purpose: "a", task_id: "t" })).toBe(of({ window: " 7d ", purpose: "b", chat: null }));
  expect(of({ window: "7d" })).not.toBe(of({ window: "8d" }));
  expect(of({ window: "7d" })).not.toBe(of({ window: "7d" }, "search_messages"));
  expect(of({ a: 1, b: 2 })).toBe(of({ b: 2, a: 1 }));
  for (const bad of [undefined, {}, { name: "x", arguments: [] }, { name: "x", arguments: "y" }]) expect(readIdentityOf(bad)).toBeUndefined();
});
