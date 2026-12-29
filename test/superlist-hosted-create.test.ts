/**
 * The new task of hosted Superlist: opt-in with options.superlistWrites, and the same rules, approvals and write protocol as
 * self-hosted Warden (superlist-flow.test.ts). The reads of a hosted context stay in superlist-hosted.test.ts. Fictional data.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallContext } from "../src/core.js";
import { notConnectedCredentials } from "../src/hosted-entry.js";
import { buildMcpServer } from "../src/mcp/server.js";
import type { SuperlistRequest } from "../src/superlist/flow.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import { NotSentError, type Fingerprint } from "../src/upstream/mcp.js";
import { RuleChanges } from "../src/web/rule-changes.js";
import { FakeApprover } from "./helpers.js";
import { ACME, CLIENTS, HOME, MemorySuperlist, NEW_TASK, startFakeSuperlist } from "./helpers/fake-superlist-hosted.js";
import { hostedApp, hostedPorts } from "./helpers/hosted-app.js";
import { dumpAll } from "./helpers/sqlite-dump.js";

const PURPOSE = "Add the commitments of a fictional meeting";
const list = (id: string) => `superlist:list:${id}`;
const INBOX = "superlist:inbox";
const TITLE = "Send Priya Example the signed offer";
const NOTES = "Agreed in the weekly call.\n- [ ] Attach the PDF";
const CREATE = { tool: "superlist_create_task", title: TITLE, notes: NOTES, list_uuid: ACME, due_date: "2027-01-08" } as const satisfies SuperlistRequest;
const allow = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "allow_once" as const])) });

let fake: Awaited<ReturnType<typeof startFakeSuperlist>>;
let pin: Fingerprint;
beforeEach(async () => { fake = await startFakeSuperlist(); pin = await fake.fingerprint(); });
afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); await fake.close(); });

function setup(o: { writes?: boolean; approvalMode?: "owner" | "client"; chat?: boolean; fetch?: typeof fetch; now?: () => Date } = {}) {
  const state = { on: o.writes ?? true };
  const vault = new MemorySuperlist({ resource: fake.mcpUrl, fingerprint: pin, connection: "g1" });
  const changed = vi.fn();
  const createChanged = vi.fn();
  const h = hostedApp({ approvalMode: o.approvalMode, chat: o.chat, now: o.now, config: (c) => { c.superlist.mcp_url = fake.mcpUrl; }, connectors: { ...notConnectedCredentials(), superlist: vault },
    superlist: { superlistFetch: o.fetch ?? fake.fetch, onSuperlistToolChange: changed, onSuperlistCreateToolChange: createChanged, superlistWrites: () => state.on } });
  const { app } = h;
  const ctx = (approver = new FakeApprover("elicitation")) => ({ ...h.ctx(approver), isAuthorized: () => app.agents.get("agent-one") !== undefined }) as unknown as CallContext;
  const run = (request: SuperlistRequest = CREATE, approver?: FakeApprover) => app.superlistCreate!.run(ctx(approver), { purpose: PURPOSE }, request);
  const ask = async () => { const r = await run(); expect(r.pending?.request_id, JSON.stringify(r)).toMatch(/^req_/); return r.pending!.request_id; };
  const resume = (id: string, answer?: "allow_once" | "deny") => app.superlistCreate!.resume(ctx(), id, answer);
  const exact = (resource: string, decision: "allow" | "deny" | "ask", agent = "agent-one") => app.rules.createOwnerRule(agent, resource, decision, "create", null);
  const last = () => app.audit.tail(1)[0]!.entry;
  const stateOf = (id: string) => app.pending.get(id)!.items[0]!.state;
  const holds = () => [TITLE, "Attach the PDF", "Acme launch"].filter((s) => JSON.stringify(dumpAll(h.db)).includes(s));
  return { ...h, state, vault, changed, createChanged, ctx, run, ask, resume, exact, last, stateOf, holds };
}
async function client(app: ReturnType<typeof setup>["app"]) {
  const server = buildMcpServer(app, hostedPorts().config, app.agents.get("agent-one")!);
  const c = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}
const sent = () => fake.calls.filter((c) => c.tool === "add_task").length;

describe("a new task in hosted Superlist", () => {
  it("a context without the option has no way to add a task", () => {
    const h = hostedApp({ superlist: { superlistFetch: fake.fetch } });
    expect(h.app.hostedSuperlist).toBeDefined();
    expect(h.app.superlistCreate).toBeNull();
    expect(h.app.superlistPolicy.create("agent-one", { own: "inbox", above: [] })).toMatchObject({ kind: "deny" });
  });

  it("has one tool and one connector, and reads nothing for an agent", async () => {
    const h = setup();
    expect(h.app.superlistCreate!.connector).toMatchObject({ id: "superlist_create", source: "superlist" });
    expect(h.app.superlistCreate!.connector.tools.map((t) => t.name)).toEqual(["superlist_create_task"]);
    h.app.rules.setOwnerRule("agent-one", "superlist:*", "allow");
    await expect(h.run({ tool: "superlist_inbox" })).rejects.toThrow();
    expect(fake.calls).toEqual([]);
  });

  it("asks by default, shows the owner the whole task, and adds exactly that one time", async () => {
    const h = setup();
    const first = await h.run();
    expect(first).toMatchObject({ status: "ok", superlist: null });
    const id = first.pending!.request_id;
    expect(JSON.stringify(first)).not.toMatch(/Acme launch|Attach the PDF/);
    expect(h.app.owner.show(id)!.question).toBe(`Create a Superlist task\nList: “Acme launch” (${ACME})\nTitle: ${TITLE}\nDue: Friday, January 8, 2027\nNotes (1 checklist line becomes a subtask):\n| Agreed in the weekly call.\n| - [ ] Attach the PDF`);
    // The open request has the name of the list, for the owner's approval. No other table has it, and no audit entry.
    expect(h.holds()).toEqual([TITLE, "Attach the PDF", "Acme launch"]);
    expect(new Set(dumpAll(h.db).filter((cell) => cell.value.includes("Acme launch")).map((cell) => `${cell.table}.${cell.column}`))).toEqual(new Set(["pending_requests.operation"]));
    expect(fake.made).toEqual([]);
    h.app.owner.decide(id, "allow_once");
    expect(await h.resume(id)).toMatchObject({ status: "ok", superlist: { created: { task_uuid: NEW_TASK } } });
    expect(fake.made).toEqual([{ title: TITLE, content: NOTES, list_uuid: ACME, due_date: "2027-01-08" }]);
    expect(h.holds()).toEqual([]);
    expect(await h.resume(id)).toMatchObject({ superlist: null });
    expect(sent()).toBe(1);
  });

  it("a list with a new name after the approval closes the request, and no table has either name", async () => {
    const h = setup();
    const id = await h.ask();
    h.app.owner.decide(id, "allow_once");
    fake.state.titles[ACME] = "Acme archive";
    expect(await h.resume(id)).toMatchObject({ status: "not_available", superlist: null, message: expect.stringContaining("The name of the list changed after the request.") });
    expect(h.last().note).toBe("list_changed");
    expect(h.stateOf(id)).toBe("denied");
    expect(h.holds()).toEqual([]);
    expect(JSON.stringify(dumpAll(h.db))).not.toContain("Acme archive");
    expect(sent()).toBe(0);
  });

  it("only an exact rule for new tasks skips the question, and a deny wins", async () => {
    const h = setup();
    h.app.rules.setOwnerRule("agent-one", "superlist:*", "allow");
    h.app.rules.setOwnerRule("agent-one", list(ACME), "allow");
    expect((await h.run()).pending).not.toBeNull();
    h.exact(list(ACME), "allow");
    expect((await h.run()).superlist?.created).toEqual({ task_uuid: NEW_TASK });
    h.exact(list(CLIENTS), "deny", "*");
    expect(await h.run()).toMatchObject({ status: "not_available", superlist: null, pending: null });
    expect(sent()).toBe(1);
  });

  it("the chat cannot approve a new task", async () => {
    const h = setup({ approvalMode: "client", chat: true });
    const id = await h.ask();
    expect(await h.resume(id, "allow_once")).toMatchObject({ superlist: null, message: expect.stringContaining("owner's own answer") });
    expect(h.stateOf(id)).toBe("pending");
    expect(sent()).toBe(0);
  });

  it("an unknown result is never sent again", async () => {
    const h = setup();
    const id = await h.ask();
    h.app.owner.decide(id, "allow_once");
    fake.state.add = "lost";
    expect(await h.resume(id)).toMatchObject({ status: "upstream_error", superlist: null });
    fake.state.add = "ok";
    expect(await h.resume(id)).toMatchObject({ superlist: null });
    expect(sent()).toBe(1);
    expect(h.db.prepare("SELECT state FROM write_executions").pluck().all()).toEqual(["outcome_unknown"]);
  });

  it("a denied request and a disconnect leave no text of the task", async () => {
    const h = setup();
    h.app.owner.decide(await h.ask(), "deny");
    expect(h.holds()).toEqual([]);
    const id = await h.ask();
    expect(h.holds()).not.toEqual([]);
    h.vault.view = null;
    h.app.pending.closeAll("superlist:", "superlist");
    expect(h.stateOf(id)).toBe("denied");
    expect(h.holds()).toEqual([]);
  });

  it("a request of an earlier connection adds nothing to the new account", async () => {
    const h = setup();
    const id = await h.ask();
    h.app.owner.decide(id, "allow_once");
    h.vault.view = { ...h.vault.view!, connection: "g2" };
    expect(await h.resume(id)).toMatchObject({ status: "not_available", superlist: null });
    expect(sent()).toBe(0);
  });
});

describe("the switch for new tasks", () => {
  it("off: an exact allow rule adds no task, and no request opens", async () => {
    const h = setup({ writes: false });
    h.exact(list(ACME), "allow");
    expect(await h.run()).toMatchObject({ status: "not_available", superlist: null, pending: null });
    expect(h.last().items.at(-1)).toMatchObject({ rule: "Superlist is read-only", decision: "deny", outcome: "denied" });
    expect(sent()).toBe(0);
  });

  it("turned off after the approval: the request closes, its text goes, and nothing is sent", async () => {
    const h = setup();
    const id = await h.ask();
    h.app.owner.decide(id, "allow_once");
    h.state.on = false;
    expect(await h.resume(id)).toMatchObject({ status: "not_available", superlist: null });
    expect(h.stateOf(id)).toBe("denied");
    expect(h.holds()).toEqual([]);
    expect(sent()).toBe(0);
  });

  it("the reads do not change when it is off", async () => {
    const h = setup({ writes: false });
    h.app.rules.setOwnerRule("agent-one", "superlist:*", "allow");
    expect((await h.app.hostedSuperlist!.run(h.ctx(), { purpose: PURPOSE }, { tool: "superlist_inbox" })).superlist?.tasks).toHaveLength(1);
  });

  it("a transport that did not send the task gives the approval back", async () => {
    let stop = true;
    const h = setup({ fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (stop && typeof init?.body === "string" && init.body.includes('"add_task"')) throw new NotSentError("Write is off.");
      return fake.fetch(input, init);
    }) as typeof fetch });
    const id = await h.ask();
    h.app.owner.decide(id, "allow_once");
    expect(await h.resume(id)).toMatchObject({ status: "upstream_error", superlist: null });
    expect(h.stateOf(id)).toBe("approved_once");
    expect(h.db.prepare("SELECT state FROM write_executions").pluck().all()).toEqual(["failed_before_send"]);
    stop = false;
    expect((await h.resume(id)).superlist?.created).toEqual({ task_uuid: NEW_TASK });
    expect(sent()).toBe(1);
  });
});

describe("a changed tool", () => {
  it("add_task: no task is sent, the host gets the change, and the reads still work", async () => {
    const h = setup();
    h.app.rules.setOwnerRule("agent-one", "superlist:*", "allow");
    fake.state.addSchema = "v2";
    const r = await h.run();
    expect(r).toMatchObject({ status: "not_available", superlist: null, pending: null });
    expect(r.message).toBe("Superlist is not ready. Tell the owner to check Superlist in Warden.");
    expect(h.createChanged).toHaveBeenCalledTimes(1);
    expect(h.changed).not.toHaveBeenCalled();
    expect(sent()).toBe(0);
    expect((await h.app.hostedSuperlist!.run(h.ctx(), { purpose: PURPOSE }, { tool: "superlist_inbox" })).superlist?.tasks).toHaveLength(1);
  });
});

describe("a changed read tool", () => {
  it("found by a new task: the host gets a change of the reads, not of add_task", async () => {
    const h = setup();
    fake.state.schema = "v2";
    expect(await h.run()).toMatchObject({ status: "not_available", pending: null });
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect(h.createChanged).not.toHaveBeenCalled();
    expect(sent()).toBe(0);
  });
});

describe("the MCP tools", () => {
  it("lists the new tool next to the five reads, and gives its result through the output schema", async () => {
    const h = setup();
    const c = await client(h.app);
    expect((await c.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("superlist_")).sort())
      .toEqual(["superlist_create_task", "superlist_get_list", "superlist_get_task", "superlist_inbox", "superlist_list_lists", "superlist_search"]);
    expect(c.getInstructions()).toContain("Every new task asks the owner unless an exact rule allows it.");
    const pending = (await c.callTool({ name: "superlist_create_task", arguments: { title: TITLE, purpose: PURPOSE } })).structuredContent as { pending: { request_id: string } };
    h.app.owner.decide(pending.pending.request_id, "allow_once");
    expect((await c.callTool({ name: "check_request", arguments: { request_id: pending.pending.request_id } })).structuredContent).toMatchObject({ superlist: { created: { task_uuid: NEW_TASK } } });
    await c.close();
  });

  it("without the option there is no new tool and no word about one", async () => {
    const h = hostedApp({ config: (c) => { c.superlist.mcp_url = fake.mcpUrl; }, connectors: { ...notConnectedCredentials(), superlist: new MemorySuperlist({ resource: fake.mcpUrl, fingerprint: pin, connection: "g1" }) },
      superlist: { superlistFetch: fake.fetch } });
    const c = await client(h.app);
    expect((await c.listTools()).tools.map((t) => t.name)).not.toContain("superlist_create_task");
    expect(c.getInstructions()).toContain("cannot add or change them");
    await c.close();
  });
});

it("the hosted rule writes take a rule for new tasks: Allow on one list or the inbox only, and no other change", () => {
  const h = setup();
  const rules = new RuleChanges(h.db, h.app.rules, h.app.audit, () => new Date());
  const input = (decision: string, operation = "create") => ({ agent: "agent-one", decision, operation, note: "" });
  expect(rules.create(INBOX, input("allow")).operation).toBe("create");
  expect(rules.create(list(HOME), input("allow")).operation).toBe("create");
  expect(() => rules.create("superlist:*", input("allow"))).toThrow("To let an agent add tasks without asking you, choose one Superlist list or the inbox.");
  expect(rules.create("superlist:*", input("deny")).decision).toBe("deny");
  for (const operation of ["update", "delete", "move", "comment"]) expect(() => rules.create(INBOX, input("deny", operation))).toThrow();
});
