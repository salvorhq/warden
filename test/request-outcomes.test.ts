import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { FakeApprover, makeApp, tempDb } from "./helpers.js";
import { hostedApp } from "./helpers/hosted-app.js";
import { fakeGoogle } from "./helpers/fake-google-fetch.js";

/** HAR-144: which change of a request makes an event, and that a problem of the outbox never stops an answer. */
// Each test uses the real function. One test makes the ID of an event fail.
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  return { ...real, randomBytes: vi.fn(real.randomBytes) };
});
const A = "vault://person/dob";
const B = "vault://home/address";
const HOUR = 3_600_000;
const cleanup: Array<() => unknown> = [];
afterEach(() => { vi.restoreAllMocks(); for (const end of cleanup.splice(0).reverse()) end(); });

function setup(db = tempDb()) {
  const clock = { now: new Date("2026-12-31T12:00:00.000Z") };
  const app = makeApp({}, () => clock.now, {}, "", db);
  cleanup.push(() => app.close());
  app.agents.add("bot");
  const later = (ms: number) => { clock.now = new Date(clock.now.getTime() + ms); };
  later(1000);
  const ask = (...uris: string[]) => app.pending.create({ agent: "bot", approvalMode: "owner", question: "MARKER-QUESTION", purpose: "MARKER-PURPOSE", taskId: null,
    items: uris.map((uri) => ({ uri, description: "MARKER-ITEM", reason: "rule: ask" })) }, 24).id;
  const events = () => app.outcomes!.after(0).map((event) => event.status);
  const bodies = () => app.outcomes!.after(0).map((event) => JSON.parse(event.body) as Record<string, string>);
  return { app, clock, later, ask, events, bodies };
}

describe("each decision that changes what the agent can collect", () => {
  it.each([["allow_once", "approved"], ["deny", "denied"]] as const)("%s makes one %s event with no content", (answer, status) => {
    const s = setup();
    const id = s.ask(A);
    s.app.owner.decide(id, answer);
    expect(s.bodies()).toEqual([{ event_id: expect.stringMatching(/^evt_/), request_id: id, agent_id: "bot", status, resolved_at: "2026-12-31T12:00:01.000Z" }]);
    expect(JSON.stringify(s.app.db.prepare("SELECT * FROM request_outcomes").all())).not.toMatch(/MARKER|vault:/);
  });

  it("a mixed answer says approved. Answers one at a time make one event for each change, and a denial never says approved", () => {
    const s = setup();
    s.app.pending.answer(s.ask(A, B), { [A]: "allow_once", [B]: "deny" });
    expect(s.events()).toEqual(["approved"]);
    const second = s.ask(A, B);
    s.app.pending.answer(second, { [A]: "deny" });
    expect(s.events()).toEqual(["approved"]); // Nothing to collect, and an item still waits.
    s.app.pending.answer(second, { [B]: "allow_once" });
    expect(s.events()).toEqual(["approved", "approved"]);
    const third = s.ask(A, B);
    s.app.pending.answer(third, { [A]: "allow_once" });
    s.app.pending.answer(third, { [B]: "deny" });
    expect(s.events()).toEqual(["approved", "approved", "approved", "denied"]);
    const ids = s.bodies().map((body) => body.event_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("a withdrawal makes a second event, denied", () => {
    const s = setup();
    const id = s.ask(A);
    s.app.owner.decide(id, "allow_once");
    s.app.owner.withdraw(id);
    expect(s.events()).toEqual(["approved", "denied"]);
  });

  it("an expiry has the time of the expiry, and comes one time", () => {
    const s = setup();
    const id = s.ask(A);
    s.later(25 * HOUR);
    expect(s.app.pending.expireAllDue()).toBe(1);
    expect(s.app.pending.expireAllDue()).toBe(0);
    s.app.pending.get(id);
    expect(s.bodies()).toMatchObject([{ status: "expired", request_id: id, resolved_at: "2027-01-01T12:00:01.000Z" }]);
  });

  it("a rollback leaves no event", () => {
    const s = setup();
    const id = s.ask(A);
    expect(() => s.app.db.transaction(() => { s.app.owner.decide(id, "allow_once"); throw new Error("stop"); })()).toThrow("stop");
    expect(s.events()).toEqual([]);
  });

  it("a removed agent, or a new agent with its ID, gets no event of an old request", () => {
    const s = setup();
    const id = s.ask(A);
    s.app.agents.remove("bot");
    s.later(1000);
    s.app.agents.add("bot");
    try { s.app.owner.decide(id, "deny"); } catch { /* The request can be closed already. */ }
    s.later(25 * HOUR);
    s.app.pending.expireAllDue();
    expect(s.events()).toEqual([]);
  });

  it("with a clock that stands still, a new agent gets the event of its own request, and none of the agent before it", async () => {
    const s = setup();
    const old = s.ask(A);
    s.app.agents.remove("bot");
    // The agent gets a time after the clock, and its first read must not look older than the agent.
    const { agent } = s.app.agents.add("bot", { approvalMode: "owner" });
    expect(agent.created_at > s.clock.now.toISOString()).toBe(true);
    s.app.resolver.table[A] = { relevance: 0.95, purposeFit: 0.95 };
    const reply = await s.app.warden.requestData({ agent, approver: new FakeApprover("none") }, { resource: A, purpose: "A fictional purpose" });
    const id = reply.pending!.request_id;
    expect(s.app.pending.get(id)!.created_at >= agent.created_at).toBe(true);
    s.app.owner.decide(id, "allow_once");
    expect(s.bodies()).toMatchObject([{ request_id: id, status: "approved" }]);
    expect(id).not.toBe(old);
  });

  it("an owner in another process writes the event into the same file", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-outcomes-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const s = setup(openDb(join(dir, "warden.db")));
    const id = s.ask(A);
    const other = makeApp({}, () => s.clock.now, {}, "", openDb(join(dir, "warden.db")));
    cleanup.push(() => other.close());
    other.owner.decide(id, "allow_once");
    expect(s.bodies()).toMatchObject([{ request_id: id, status: "approved" }]);
  });

  it("the hosted profile writes no event", () => {
    vi.stubGlobal("fetch", vi.fn());
    const h = hostedApp({ google: fakeGoogle() });
    expect(h.app).not.toHaveProperty("webhooks");
    vi.unstubAllGlobals();
  });
});

describe("a problem of the outbox", () => {
  const broken = (s: ReturnType<typeof setup>) => s.app.db.exec("CREATE TRIGGER broken BEFORE INSERT ON request_outcomes BEGIN SELECT RAISE(ABORT, 'disk'); END");

  it("the approval still commits, and the event comes later with the same ID", () => {
    const s = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    broken(s);
    const id = s.ask(A);
    s.app.owner.decide(id, "allow_once");
    s.app.owner.withdraw(id);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expect(s.events()).toEqual([]);
    const kept = JSON.parse((s.app.db.prepare("SELECT outcome_backlog AS b FROM pending_requests WHERE id = ?").get(id) as { b: string }).b) as Array<{ event_id: string }>;
    expect(kept).toHaveLength(2);
    expect(() => s.app.outcomes!.recover()).toThrow();
    s.app.db.exec("DROP TRIGGER broken");
    expect(s.app.outcomes!.recover()).toBe(2);
    expect(s.app.outcomes!.recover()).toBe(0);
    expect(s.events()).toEqual(["approved", "denied"]);
    expect(s.bodies().map((body) => body.event_id)).toEqual(kept.map((event) => event.event_id));
    expect(log.mock.calls.join()).not.toMatch(/MARKER|vault:/);
  });

  it.each([
    ["the webhook lookup", "agent_webhooks", "allow_once", "delivered"], ["the webhook lookup", "agent_webhooks", "deny", "denied"],
    ["the outbox", "request_outcomes", "allow_once", "delivered"], ["the outbox", "request_outcomes", "deny", "denied"],
  ] as const)("a failure of %s (%s) stops no decision: %s", async (_name, table, answer, state) => {
    const s = setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await s.app.webhooks!.save("bot", { webhookUrl: "https://127.0.0.1/first", allowPrivate: true });
    const id = s.ask(A);
    s.app.db.exec(`ALTER TABLE ${table} RENAME TO away`);
    s.app.owner.decide(id, answer);
    s.app.db.exec(`ALTER TABLE away RENAME TO ${table}`);
    expect(s.app.pending.waitState(id)).toBe("settled");
    if (answer === "allow_once") expect(s.app.pending.claimDelivery(id, [A])).toEqual([A]);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe(state);
    // The event is kept. When its webhook is not known, it goes to no webhook, so a later one never gets it.
    expect(s.app.outcomes!.recover()).toBe(1);
    expect(s.bodies()).toMatchObject([{ request_id: id, status: answer === "deny" ? "denied" : "approved" }]);
    expect(s.app.db.prepare("SELECT webhook_state AS state FROM request_outcomes").all()).toEqual([{ state: table === "agent_webhooks" ? "none" : "waiting" }]);
  });

  it.each(["allow_once", "deny"] as const)("%s commits also when the event cannot be kept at all", (answer) => {
    const s = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    broken(s);
    s.app.db.exec("CREATE TRIGGER broken_too BEFORE UPDATE OF outcome_backlog ON pending_requests BEGIN SELECT RAISE(ABORT, 'disk'); END");
    const id = s.ask(A);
    s.app.owner.decide(id, answer);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe(answer === "deny" ? "denied" : "approved_once");
    expect(log.mock.calls.join()).toContain("the event is lost");
    expect(log.mock.calls.join()).not.toMatch(/MARKER|vault:|disk/);
  });

  it.each([["event ID", "allow_once"], ["event ID", "deny"], ["time of the event", "allow_once"], ["time of the event", "deny"]] as const)("a failure to make the %s stops no decision: %s", (part, answer) => {
    const s = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const id = s.ask(A);
    const fail = vi.fn(() => { throw new Error("MARKER-FAILURE"); });
    const real = vi.mocked(randomBytes).getMockImplementation()!;
    if (part === "event ID") vi.mocked(randomBytes).mockImplementation(((size: number) => size === 18 ? fail() : (real as (size: number) => Buffer)(size)) as never);
    else Object.assign(s.app.outcomes!, { now: fail });
    try { s.app.owner.decide(id, answer); } finally { vi.mocked(randomBytes).mockImplementation(real as never); }
    expect(fail).toHaveBeenCalledTimes(1);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe(answer === "deny" ? "denied" : "approved_once");
    expect(s.app.outcomes!.recover()).toBe(0);
    expect(s.events()).toEqual([]);
    expect(log.mock.calls).toEqual([["[warden] request outcome: the event could not be made, and it is lost"]]);
  });

  it.each(["allow_once", "deny"] as const)("when the database takes back the whole decision during the backlog update, the caller gets its first error: %s", (answer) => {
    const s = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    broken(s);
    s.app.db.exec("CREATE TRIGGER broken_too BEFORE UPDATE OF outcome_backlog ON pending_requests BEGIN SELECT RAISE(ROLLBACK, 'full'); END");
    const id = s.ask(A);
    expect(() => s.app.owner.decide(id, answer)).toThrow(/^full$/);
    expect(log).not.toHaveBeenCalled();
    s.app.db.exec("DROP TRIGGER broken; DROP TRIGGER broken_too");
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("pending");
    expect(s.app.outcomes!.recover()).toBe(0);
    expect(s.events()).toEqual([]);
  });

  it("when the database takes back the whole decision, no event tells of it", () => {
    const s = setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    s.app.db.exec("CREATE TRIGGER broken BEFORE INSERT ON request_outcomes BEGIN SELECT RAISE(ROLLBACK, 'full'); END");
    const id = s.ask(A);
    expect(() => s.app.owner.decide(id, "allow_once")).toThrow();
    s.app.db.exec("DROP TRIGGER broken");
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("pending");
    expect(s.app.outcomes!.recover()).toBe(0);
    expect(s.events()).toEqual([]);
  });

  // The clock stands still, so a time cannot tell the webhooks apart.
  it.each([["added", "none"], ["replaced", "none"], ["removed", "none"], ["kept", "waiting"], ["renamed", "waiting"]] as const)("a recovered event goes only to the webhook of its time: %s", async (change, state) => {
    const s = setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const save = (path: string) => s.app.webhooks!.save("bot", { webhookUrl: `https://127.0.0.1/${path}`, allowPrivate: true });
    const hook = () => (s.app.db.prepare("SELECT id FROM agent_webhooks").get() as { id: string } | undefined)?.id ?? null;
    if (change !== "added") await save("first");
    const first = hook();
    broken(s);
    s.app.owner.decide(s.ask(A), "allow_once");
    s.app.db.exec("DROP TRIGGER broken");
    if (change === "added" || change === "replaced") await save("second");
    if (change === "removed") s.app.webhooks!.remove("bot", s.app.webhooks!.settings("bot")!.revision);
    if (change === "renamed") s.app.agents.rename("bot", "renamed");
    expect(s.app.outcomes!.recover()).toBe(1);
    expect(s.app.db.prepare("SELECT webhook_state AS state, webhook_id AS id FROM request_outcomes").all()).toEqual([{ state, id: state === "waiting" ? first : null }]);
  });
});

it("deletes finished events after seven days, and never one that waits", async () => {
  const s = setup();
  s.app.owner.decide(s.ask(A), "allow_once");
  await s.app.webhooks!.save("bot", { webhookUrl: "https://127.0.0.1/hook", allowPrivate: true });
  s.app.owner.decide(s.ask(B), "allow_once");
  s.later(8 * 24 * HOUR);
  expect(s.app.outcomes!.prune()).toBe(1);
  expect(s.events()).toEqual(["approved"]);
});
