import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalHoldSeconds, checkApprovalHold } from "../../src/approval-hold.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { startHttp } from "../../src/http.js";
import { runStdioRelay } from "../../src/mcp/stdio-relay.js";
import { makeApp, testConfig } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";
import { MemorySource } from "../helpers/fake-granola.js";
import { MemoryNotionSource, ROADMAP } from "../helpers/fake-notion.js";
import { receiver } from "../helpers/webhook-receiver.js";

/** HAR-144: the short hold, the reuse of a waiting read and the notification, over the real MCP transport. */
type Reply = { status: string; items: Array<{ value: unknown }>; events?: unknown[]; created?: boolean; pending: { request_id: string } | null };
const CONFIG = "sync_wait_seconds: 20\nprompt_wait_seconds: 20";
const DOB = "vault://person/dob";
const FITS = { relevance: 0.95, purposeFit: 0.95 };
let app: ReturnType<typeof makeApp>;
let api: FakeCalendarApi;
let http: Awaited<ReturnType<typeof startHttp>>;
let hook: Awaited<ReturnType<typeof receiver>>;
const cleanup: Array<() => unknown> = [];

beforeEach(async () => {
  hook = await receiver();
  api = new FakeCalendarApi();
  app = makeApp({ [DOB]: FITS, "vault://home/address": FITS }, undefined, { calendarApiFor: () => api, granolaSource: new MemorySource(), notionSource: new MemoryNotionSource() }, CONFIG);
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-x", refresh_token: "rt-x", expires_at: Date.now() + 86_400_000, scope: `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}` });
  http = await startHttp(app, testConfig(CONFIG), { port: 0, outcomes: { pollMs: 20, resolve: async () => ["127.0.0.1"], ca: hook.ca } });
});
afterEach(async () => {
  for (const end of cleanup.splice(0).reverse()) await end();
  await http.close();
  await hook.close();
  vi.restoreAllMocks();
});

/** `form`: the client declares forms, and this answers each one. */
async function connect(id: string, options: { hold?: number; form?: () => void; client?: string } = {}) {
  const token = app.agents.get(id) ? app.agents.rotate(id) : app.agents.add(id, options.client ? { client: options.client } : {}).token;
  if (options.hold !== undefined) app.agents.setApprovalHold(id, options.hold);
  const client = new Client({ name: "fictional-client", version: "1" }, { capabilities: options.form ? { elicitation: { form: {} } } : {} });
  if (options.form) client.setRequestHandler(ElicitRequestSchema, async () => { options.form!(); return { action: "decline" as const }; });
  const told: unknown[] = [];
  client.setNotificationHandler(LoggingMessageNotificationSchema, ({ params }) => { told.push(params); });
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  cleanup.push(() => client.close().catch(() => undefined));
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const reply = await client.callTool({ name, arguments: args }, undefined, { ...(signal ? { signal } : {}), timeout: 60_000 });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    return reply.structuredContent as unknown as Reply;
  };
  return { client, told, call,
    dob: (purpose = "Fill in a fictional form", signal?: AbortSignal) => call("request_data", { resource: DOB, purpose }, signal),
    create: (signal?: AbortSignal) => call("gcal_create_event", { title: "Fictional call", start: "2026-10-20T12:00:00Z", end: "2026-10-20T12:30:00Z", purpose: "Book a call" }, signal) };
}
const waitingId = () => vi.waitFor(() => { const id = app.owner.list()[0]?.id; expect(id).toBeDefined(); return id!; }, { timeout: 5_000, interval: 10 });
const timed = async <T>(call: Promise<T>) => { const start = performance.now(); const reply = await call; return { reply, ms: performance.now() - start }; };

describe("the value", () => {
  it("is 10 by default, and at most 55, or 12 for Grok Bot, also for a value from before", () => {
    expect(approvalHoldSeconds({ id: "bot" })).toBe(10);
    expect(approvalHoldSeconds({ id: "bot", approval_hold_s: 0 })).toBe(0);
    expect(approvalHoldSeconds({ id: "grok-bot", client: "grok" })).toBe(10);
    expect(approvalHoldSeconds({ id: "grok-bot", client: "grok", approval_hold_s: 40 })).toBe(12);
    expect(() => checkApprovalHold({ id: "x", client: "grok" }, 13)).toThrow(/0 to 12/);
    for (const wrong of [-1, 1.5, 56, Number.NaN]) expect(() => checkApprovalHold({ id: "x", client: "codex" }, wrong)).toThrow(/0 to 55/);
  });
});

describe("a call that would return its pending request at once", () => {
  it("a chat read: an approval in the hold comes back in the same call", async () => {
    const c = await connect("bot");
    const reply = c.dob();
    app.owner.decide(await waitingId(), "allow_once");
    expect(await reply).toMatchObject({ status: "ok", items: [{ value: expect.anything() }], pending: null });
  });

  it("a denial in the hold gives no data and no pending request", async () => {
    const c = await connect("bot");
    const reply = c.dob();
    app.owner.decide(await waitingId(), "deny");
    expect(await reply).toMatchObject({ items: [], pending: null });
  });

  it("a change: an approval in the hold makes it one time", async () => {
    const c = await connect("bot");
    const reply = c.create();
    app.owner.decide(await waitingId(), "allow_once");
    expect(await reply).toMatchObject({ created: true, pending: null });
    expect(api.inserted).toHaveLength(1);
  });

  it("no answer: pending at the end of the hold, and the owner can still answer", async () => {
    const c = await connect("bot", { hold: 1 });
    const { reply, ms } = await timed(c.create());
    expect(ms).toBeGreaterThan(900);
    expect(ms).toBeLessThan(5_000);
    app.owner.decide(reply.pending!.request_id, "allow_once");
    expect(await c.call("check_request", { request_id: reply.pending!.request_id })).toMatchObject({ created: true });
    expect(api.inserted).toHaveLength(1);
  });

  it("0: pending at once, and check_request never holds", async () => {
    const c = await connect("bot", { hold: 0 });
    const { reply, ms } = await timed(c.dob());
    expect(ms).toBeLessThan(2_000);
    app.agents.setApprovalHold("bot", 55);
    const again = await timed(c.call("check_request", { request_id: reply.pending!.request_id }));
    expect(again.reply.pending!.request_id).toBe(reply.pending!.request_id);
    expect(again.ms).toBeLessThan(2_000);
  });

  it.each(["allow_once", "deny", null] as const)("a client that declines the form by itself keeps the rest of the hold: %s", async (answer) => {
    let forms = 0;
    const c = await connect("grok-bot", { client: "grok", form: () => { forms++; }, hold: answer ? 12 : 1 });
    const call = timed(c.dob());
    if (answer) { const id = await waitingId(); await vi.waitFor(() => expect(forms).toBe(1)); app.owner.decide(id, answer); }
    const { reply, ms } = await call;
    expect(forms).toBe(1);
    expect(ms).toBeLessThan(5_000);
    if (answer === "allow_once") expect(reply).toMatchObject({ items: [{}], pending: null });
    else if (answer === "deny") expect(reply).toMatchObject({ items: [], pending: null });
    else { expect(reply.pending).not.toBeNull(); expect(ms).toBeGreaterThan(900); }
  });

  it("a client that goes away leaves the request, with nothing collected", async () => {
    const c = await connect("bot");
    const gone = new AbortController();
    const reply = c.create(gone.signal).catch(() => "gone");
    const id = await waitingId();
    gone.abort();
    expect(await reply).toBe("gone");
    await vi.waitFor(() => expect(app.lifecycle.waiters.size).toBe(0));
    app.owner.decide(id, "allow_once");
    expect(api.inserted).toEqual([]);
    expect(await c.call("check_request", { request_id: id })).toMatchObject({ created: true });
    expect(api.inserted).toHaveLength(1);
  });
});

describe("an identical read", () => {
  it.each([
    ["vault", "request_data", { resource: DOB }],
    ["calendar", "gcal_list_events", { time_min: "2026-10-15T00:00:00Z", time_max: "2026-10-22T00:00:00Z" }],
    ["granola", "granola_get_meeting", { ids: ["m-team-1"] }],
    ["notion", "notion_fetch", { id: ROADMAP }],
  ] as const)("%s: keeps the request that waits, and a different purpose or an answer makes a new one", async (_name, tool, args) => {
    const c = await connect("bot", { hold: 0 });
    const purpose = "A fictional purpose";
    const ask = async (more: Record<string, unknown> = {}) => (await c.call(tool, { ...args, purpose, ...more })).pending!.request_id;
    const first = await ask();
    expect(await ask({ task_id: undefined, purpose: ` ${purpose} ` })).toBe(first);
    expect(app.owner.list()).toHaveLength(1);
    const other = await ask({ purpose: "Another fictional purpose" });
    expect(other).not.toBe(first);
    app.owner.decide(first, "deny");
    expect([first, other]).not.toContain(await ask());
  });

  it("two calls wait for one request, and only one gets the data", async () => {
    const c = await connect("bot");
    const calls = [c.dob(), c.dob()];
    const id = await waitingId();
    await vi.waitFor(() => expect(app.lifecycle.waiters.size).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(app.owner.list()).toHaveLength(1);
    app.owner.decide(id, "allow_once");
    const replies = await Promise.all(calls);
    expect(replies.filter((reply) => reply.items.length > 0)).toHaveLength(1);
  });

  it("another agent has its own request", async () => {
    const [a, b] = [await connect("bot", { hold: 0 }), await connect("second", { hold: 0 })];
    expect((await a.dob()).pending!.request_id).not.toBe((await b.dob()).pending!.request_id);
  });
});

describe("the notification", () => {
  it("goes to each open session of the agent only, with the ID and the status", async () => {
    const a = await connect("bot", { hold: 0 });
    const b = await connect("second", { hold: 0 });
    const id = (await a.dob()).pending!.request_id;
    app.owner.decide(id, "allow_once");
    await vi.waitFor(() => expect(a.told).toEqual([{ level: "info", logger: "warden.requests", data: { request_id: id, status: "approved" } }]), { timeout: 5_000 });
    expect((await a.call("check_request", { request_id: id })).items).toHaveLength(1);
    expect(b.told).toEqual([]);
  });

  it("a notification during a held call takes nothing from that call", async () => {
    const c = await connect("bot");
    const reply = c.dob();
    app.owner.decide(await waitingId(), "allow_once");
    await vi.waitFor(() => expect(c.told).toHaveLength(1), { timeout: 5_000 });
    expect((await reply).items).toHaveLength(1);
  });

  it("the stdio relay passes it on", async () => {
    const { token } = app.agents.add("relay");
    app.agents.setApprovalHold("relay", 0);
    const [near, far] = InMemoryTransport.createLinkedPair();
    const done = runStdioRelay({ local: far, url: new URL(http.urls[0]!), token, log: () => undefined, reconnect: { initialMs: 50, maxMs: 100 } });
    const client = new Client({ name: "t", version: "1" });
    const told: unknown[] = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, ({ params }) => { told.push(params.data); });
    cleanup.push(async () => { await client.close(); await done; });
    await client.connect(near);
    const reply = await client.callTool({ name: "request_data", arguments: { resource: DOB, purpose: "A fictional purpose" } });
    const id = (reply.structuredContent as unknown as Reply).pending!.request_id;
    app.owner.decide(id, "deny");
    await vi.waitFor(() => expect(told).toEqual([{ request_id: id, status: "denied" }]), { timeout: 5_000 });
  });
});

it("the webhook gets the outcome, and the settings are in no tool and no answer", async () => {
  const c = await connect("bot", { hold: 0 });
  await app.webhooks!.save("bot", { webhookUrl: hook.url, webhookSecret: "fictional-secret-0123456789-abcdefgh", allowPrivate: true });
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const first = await c.dob("MARKER-PURPOSE");
  const id = first.pending!.request_id;
  app.owner.decide(id, "allow_once");
  await vi.waitFor(() => expect(hook.got).toHaveLength(1), { timeout: 5_000 });
  const [sent] = hook.got;
  expect(JSON.parse(sent!.body.toString())).toMatchObject({ request_id: id, agent_id: "bot", status: "approved" });
  expect(JSON.stringify(sent!.headers) + sent!.body.toString()).not.toMatch(/MARKER|person|dob|1980/);
  await vi.waitFor(() => expect(app.audit.tail(20).filter((row) => row.entry.tool === "webhook_delivery")).toHaveLength(1));
  const tools = await c.client.listTools();
  const last = await c.call("check_request", { request_id: id });
  expect(JSON.stringify([tools, first, last]) + log.mock.calls.join()).not.toMatch(/hooks\.example|fictional-secret|webhook_url|approval_hold/);
  expect(tools.tools.map((tool) => tool.name).filter((name) => /setting|webhook/.test(name))).toEqual([]);
});
