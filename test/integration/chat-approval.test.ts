import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatApprover } from "../../src/approvals/chat.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { startHttp } from "../../src/http.js";
import { makeApp, testConfig } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";

/**
 * HAR-116. Grok Bot declares form elicitation and declines each form by itself, with no form on the screen. The agent must
 * still be able to ask the owner in its chat, for a read only.
 */
type Reply = { status: string; items: Array<{ value: unknown }>; events?: unknown[]; created?: boolean; message: string | null; pending: { request_id: string; message: string } | null };
const CONFIG = "sync_wait_seconds: 20\nprompt_wait_seconds: 20";
type Answer = ElicitResult | Promise<ElicitResult>;
const DECLINE: ElicitResult = { action: "decline" };

let app: ReturnType<typeof makeApp>;
let api: FakeCalendarApi;
let http: Awaited<ReturnType<typeof startHttp>>;
const clients: Client[] = [];

beforeEach(async () => {
  api = new FakeCalendarApi();
  // A long wait: a call that returns at once did not wait for the owner.
  app = makeApp({}, undefined, { calendarApiFor: () => api }, CONFIG);
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-x", refresh_token: "rt-x", expires_at: Date.now() + 86_400_000,
    scope: `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}` });
  http = await startHttp(app, testConfig(CONFIG), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
  vi.restoreAllMocks();
});

/** A client that declares forms and answers each one by itself, as Grok Bot does. `answer: null`: a client with no forms. */
async function connect(token: string, answer: (() => Answer) | null = () => DECLINE) {
  const client = new Client({ name: "fictional-client", version: "1" }, { capabilities: answer ? { elicitation: { form: {} } } : {} });
  let forms = 0;
  if (answer) client.setRequestHandler(ElicitRequestSchema, async () => { forms++; return answer(); });
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
    return r.structuredContent as unknown as Reply;
  };
  return {
    client, call, forms: () => forms,
    dob: () => call("request_data", { resource: "vault://person/dob", purpose: "Fill in a fictional form" }),
    events: () => call("gcal_list_events", { time_min: "2026-10-15T00:00:00Z", time_max: "2026-10-22T00:00:00Z", purpose: "Plan the week" }),
    create: () => call("gcal_create_event", { title: "Fictional call", start: "2026-10-20T12:00:00Z", end: "2026-10-20T12:30:00Z", purpose: "Book a call" }),
  };
}
const state = (id: string) => app.pending.get(id)!.items[0]!.state;
/** The row that an older version wrote for an agent with native approval. */
function former(id: string): string {
  const { token } = app.agents.add(id);
  app.db.prepare("UPDATE agents SET native_approval = 1, chat_approval = 1 WHERE id = ?").run(id);
  return token;
}
const fresh = (id: string) => app.agents.add(id).token;
/** Waits for the request of an open call, so the owner can answer it. */
const waitingId = () => vi.waitFor(() => { const id = app.owner.list()[0]?.id; expect(id).toBeDefined(); return id!; }, { timeout: 5_000 });

describe.each([["had native mode", former, 0], ["is new", fresh, 1]] as const)("a client that declines each form, on an agent that %s", (_name, make, forms) => {
  it("gets the pending request at once and approves a read through approve_request, once", async () => {
    const c = await connect(make("bot"));
    const started = Date.now();
    const first = await c.dob();
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(c.forms()).toBe(forms);
    expect(first).toMatchObject({ items: [], pending: { message: expect.stringContaining("Ask the owner in chat") } });
    const id = first.pending!.request_id;
    // The same request is in the one owner queue.
    expect(app.owner.list().map((r) => r.id)).toEqual([id]);
    const done = await c.call("approve_request", { request_id: id, decision: "allow_once" });
    expect(done.items).toMatchObject([{ value: "1980-02-29" }]);
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ approval_path: "chat", weak: true, request_id: id });
    expect((await c.call("approve_request", { request_id: id, decision: "allow_once" })).items).toEqual([]);
  });

  it("asks in chat for a read of a connected service too", async () => {
    const c = await connect(make("bot"));
    const first = await c.events();
    expect(first.pending!.message).toContain("Ask the owner in chat");
    const done = await c.call("approve_request", { request_id: first.pending!.request_id, decision: "allow_once" });
    expect([done.status, done.events?.length]).toEqual(["ok", 3]);
  });

  it("the first answer wins: an owner denial stops a later chat approval", async () => {
    const c = await connect(make("bot"));
    const id = (await c.dob()).pending!.request_id;
    app.owner.decide(id, "deny");
    expect((await c.call("approve_request", { request_id: id, decision: "allow_once" })).items).toEqual([]);
    expect(state(id)).toBe("denied");
  });
});

it("a former native agent cannot approve a write: the change waits for the owner, with no form", async () => {
  const c = await connect(former("bot"));
  const open = c.create();
  const id = await waitingId();
  const r = await c.call("approve_request", { request_id: id, decision: "allow_once" });
  expect(r).toMatchObject({ created: false, message: expect.stringContaining("needs the owner's own answer") });
  expect([state(id), api.inserted, c.forms()]).toEqual(["pending", [], 0]);
  app.owner.decide(id, "deny");
  await open;
  expect(api.inserted).toEqual([]);
});

it("a new agent cannot approve a write: a declined form of a change is a denial, as before", async () => {
  const c = await connect(fresh("bot"));
  const open = c.create();
  const id = (await vi.waitFor(() => { const row = app.db.prepare("SELECT id FROM pending_requests").get() as { id: string } | undefined; expect(row).toBeDefined(); return row!; })).id;
  await open;
  expect([state(id), c.forms()]).toEqual(["denied", 1]);
  await c.call("approve_request", { request_id: id, decision: "allow_once" });
  expect([state(id), api.inserted]).toEqual(["denied", []]);
});

it("a new agent cannot approve a write while its form is open", async () => {
  let close!: (answer: ElicitResult) => void;
  const held = new Promise<ElicitResult>((resolve) => { close = resolve; });
  const c = await connect(fresh("bot"), () => held);
  const open = c.create();
  const id = await waitingId();
  await vi.waitFor(() => expect(c.forms()).toBe(1), { timeout: 5_000 });
  const r = await c.call("approve_request", { request_id: id, decision: "allow_once" });
  expect(r).toMatchObject({ created: false, message: expect.stringContaining("needs the owner's own answer") });
  expect([state(id), api.inserted]).toEqual(["pending", []]);
  close(DECLINE);
  await open;
  expect([state(id), api.inserted]).toEqual(["denied", []]);
});

it.each([
  ["an answer that is no choice", { action: "accept", content: { person_dob: "always_allow", query: "always_allow" } }],
  ["no answer", { action: "accept", content: {} }],
] as Array<[string, ElicitResult]>)("an accepted form with %s is a denial, not a question for the chat", async (_name, answer) => {
  const c = await connect(fresh("bot"), () => answer);
  expect(await c.dob()).toMatchObject({ items: [], pending: null });
  expect(await c.events()).toMatchObject({ events: [], pending: null });
  expect(c.forms()).toBe(2);
  expect(app.owner.list()).toEqual([]);
});

it("a cancelled form of a read also leaves the request for the chat", async () => {
  const c = await connect(fresh("bot"), () => ({ action: "cancel" }));
  const first = await c.dob();
  expect([state(first.pending!.request_id), c.forms()]).toEqual(["pending", 1]);
});

describe("chat approval that the owner turned off", () => {
  it("a declined form denies, and the agent has no approve_request", async () => {
    const c = await connect(app.agents.add("off", { approvalMode: "owner" }).token);
    expect((await c.client.listTools()).tools.map((t) => t.name)).not.toContain("approve_request");
    expect(await c.dob()).toMatchObject({ items: [], pending: null });
    expect(c.forms()).toBe(1);
  });

  it("a former native agent still skips the form, so its automatic decline denies nothing", async () => {
    const token = former("bot");
    app.agents.setApprovalMode("bot", "owner");
    const c = await connect(token);
    expect((await c.client.listTools()).tools.map((t) => t.name)).not.toContain("approve_request");
    const reply = c.dob();
    const id = await waitingId();
    app.owner.decide(id, "allow_once");
    expect((await reply).items).toHaveLength(1);
    expect(c.forms()).toBe(0);
    // The owner turns it on again: the agent asks in chat, still with no form.
    app.agents.setApprovalMode("bot", "client");
    const again = await connect(token);
    expect((await again.dob()).pending!.message).toContain("Ask the owner in chat");
    expect(again.forms()).toBe(0);
  });

  describe("a request from before the owner turned it on", () => {
    const read = { vault: "dob", calendar: "events" } as const;
    async function before(source: keyof typeof read) {
      const { token } = app.agents.add("bot", { approvalMode: "owner" });
      const c = await connect(token, null);
      // The call would wait for the owner, so it ends early.
      const open = c[read[source]]().catch(() => undefined);
      const id = await waitingId();
      await c.client.close();
      await open;
      app.agents.setApprovalMode("bot", "client");
      return { id, token };
    }

    it.each(["vault", "calendar"] as const)("still waits for the owner, and check_request does not point to the chat (%s)", async (source) => {
      const { id, token } = await before(source);
      // A call that cannot stay open gets the pending answer at once. It names the owner's page, not the chat.
      const now = await app.warden.checkRequest({ agent: app.agents.get("bot")!, approver: new ChatApprover(), hold: false }, id);
      expect(now.pending!.message).not.toMatch(/in chat|approve_request/);
      expect(now.pending!.message).toContain(`/approvals/${id}`);
      const c = await connect(token, null);
      const waiting = c.call("check_request", { request_id: id });
      expect((await c.call("approve_request", { request_id: id, decision: "allow_once" })).pending).toBeNull();
      expect(state(id)).toBe("pending");
      app.owner.decide(id, "allow_once");
      const done = await waiting;
      expect([...done.items, ...(done.events ?? [])].length).toBeGreaterThan(0);
      // A new request of the agent goes to the chat.
      expect((await c[read[source]]()).pending!.message).toContain("Ask the owner in chat");
    });

    it("an automatic decline of its form does not deny it", async () => {
      const { id, token } = await before("vault");
      const c = await connect(token);
      const waiting = c.call("check_request", { request_id: id });
      await vi.waitFor(() => expect(c.forms()).toBe(1), { timeout: 5_000 });
      expect(state(id)).toBe("pending");
      app.owner.decide(id, "allow_once");
      expect((await waiting).items).toHaveLength(1);
    });
  });
});
