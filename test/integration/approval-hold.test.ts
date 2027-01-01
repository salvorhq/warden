import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalHoldSeconds, checkApprovalHold } from "../../src/approval-hold.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { openDb } from "../../src/db.js";
import { startHttp } from "../../src/http.js";
import { LocalBearerAuthenticator } from "../../src/adapters/auth/local-bearer.js";
import { createMcpFetchHandler } from "../../src/handlers/mcp.js";
import { LOCAL_TENANT } from "../../src/ports/auth.js";
import { McpOriginPolicy } from "../../src/transports/origin.js";
import { runStdioRelay } from "../../src/mcp/stdio-relay.js";
import { makeApp, testConfig } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";
import { MemorySource } from "../helpers/fake-granola.js";
import { DIARY, MemoryNotionSource, ROADMAP } from "../helpers/fake-notion.js";
import { buildWhatsAppFixture } from "../fixtures/whatsapp.js";
import { startTestReader } from "../helpers/reader.js";
import { receiver } from "../helpers/webhook-receiver.js";

/** HAR-144: the short hold, the reuse of a waiting read and the notification, over the real MCP transport. */
type Reply = { status: string; items: Array<{ value: unknown }>; events?: unknown[]; created?: boolean; pending: { request_id: string } | null };
const CONFIG = "sync_wait_seconds: 20\nprompt_wait_seconds: 20";
const METHOD = "notifications/warden/request_resolved";
/** Warden sends it to a new session too (transport-mcp.test.ts). */
const TOOLS = "notifications/tools/list_changed";
const DOB = "vault://person/dob";
const FITS = { relevance: 0.95, purposeFit: 0.95 };
let app: ReturnType<typeof makeApp>;
let api: FakeCalendarApi;
let meetings: MemorySource;
let notion: MemoryNotionSource;
let http: Awaited<ReturnType<typeof startHttp>>;
let hook: Awaited<ReturnType<typeof receiver>>;
const cleanup: Array<() => unknown> = [];

beforeEach(async () => {
  hook = await receiver();
  api = new FakeCalendarApi();
  meetings = new MemorySource();
  notion = new MemoryNotionSource();
  app = makeApp({ [DOB]: FITS, "vault://home/address": FITS }, undefined, { calendarApiFor: () => api, granolaSource: meetings, notionSource: notion }, CONFIG);
  connectEmail();
  http = await startHttp(app, testConfig(CONFIG), { port: 0, outcomes: { pollMs: 20, resolve: async () => ["127.0.0.1"], ca: hook.ca } });
});
afterEach(async () => {
  for (const end of cleanup.splice(0).reverse()) await end();
  await http.close();
  await hook.close();
  vi.restoreAllMocks();
});

function connectEmail() {
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-x", refresh_token: "rt-x", expires_at: Date.now() + 86_400_000, scope: `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}` });
}
/** The provider stops in the next insert until `release`. */
function slowInsert() {
  const insert = api.insert.bind(api);
  let release!: () => void;
  const free = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { api.insert = async (...args) => { resolve(); await free; return insert(...args); }; });
  cleanup.push(() => release());
  return { reached, release };
}

/** `form`: the client declares forms, and this answers each one. */
async function connect(id: string, options: { hold?: number; form?: () => void; client?: string; ignores?: boolean; token?: string } = {}) {
  const token = options.token ?? (app.agents.get(id) ? app.agents.rotate(id) : app.agents.add(id, options.client ? { client: options.client } : {}).token);
  if (options.hold !== undefined) app.agents.setApprovalHold(id, options.hold);
  const client = new Client({ name: "fictional-client", version: "1" }, { capabilities: options.form ? { elicitation: { form: {} } } : {} });
  if (options.form) client.setRequestHandler(ElicitRequestSchema, async () => { options.form!(); return { action: "decline" as const }; });
  const told: unknown[] = [];
  // As a client that knows no method of Warden: the SDK gives what no handler takes.
  if (!options.ignores) client.fallbackNotificationHandler = async (notification) => { if (notification.method !== TOOLS) told.push(notification); };
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  cleanup.push(() => client.close().catch(() => undefined));
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const reply = await client.callTool({ name, arguments: args }, undefined, { ...(signal ? { signal } : {}), timeout: 60_000 });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    return reply.structuredContent as unknown as Reply;
  };
  return { client, told, call, token,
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

describe("a call and its provider or its owner in another place", () => {
  it("a slow write whose reply is lost: check_request with the same ID says that the change is done, and Warden made it one time", async () => {
    const c = await connect("bot");
    const provider = slowInsert();
    const gone = new AbortController();
    const reply = c.create(gone.signal).catch(() => "gone");
    const id = await waitingId();
    app.owner.decide(id, "allow_once");
    await provider.reached;
    gone.abort();
    expect(await reply).toBe("gone");
    provider.release();
    await vi.waitFor(() => expect(api.inserted).toHaveLength(1));
    const again = await vi.waitFor(async () => {
      const found = await c.call("check_request", { request_id: id });
      expect(found).toMatchObject({ message: expect.stringContaining("This change is already done.") });
      return found;
    }, { timeout: 5_000 });
    expect(again.pending).toBeNull();
    expect(api.inserted).toHaveLength(1);
    expect(app.owner.list()).toEqual([]);
  });

  it("an approval from another process ends the short hold with the data", async () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-hold-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    await http.close();
    app = makeApp({ [DOB]: FITS }, undefined, {}, CONFIG, openDb(join(dir, "warden.db")));
    http = await startHttp(app, testConfig(CONFIG), { port: 0 });
    const file = join(dir, "approve.mts");
    const from = (path: string) => JSON.stringify(new URL(`../../src/${path}`, import.meta.url).href);
    writeFileSync(file, `
      import { openDb } from ${from("db.ts")};
      import { PendingStore } from ${from("pending.ts")};
      const pending = new PendingStore(openDb(process.argv[2]));
      console.log("ready");
      process.stdin.once("data", (id) => { pending.answer(String(id).trim(), { ${JSON.stringify(DOB)}: "allow_once" }); process.exit(0); });`);
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), file, join(dir, "warden.db")], { stdio: ["pipe", "pipe", "inherit"] });
    cleanup.push(() => { child.kill(); });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const ended = new Promise((resolve) => child.once("exit", resolve));
    const c = await connect("bot");
    const reply = timed(c.dob());
    child.stdin.write(`${await waitingId()}\n`);
    expect(await ended).toBe(0);
    const { reply: got, ms } = await reply;
    expect(got).toMatchObject({ items: [{ value: expect.anything() }], pending: null });
    expect(ms).toBeLessThan(9_000);
  }, 30_000);

  it("two sources of one call share one hold", async () => {
    await http.close();
    const reader = await startTestReader(buildWhatsAppFixture().path);
    cleanup.push(() => reader.close());
    app = makeApp({}, undefined, { messageSource: reader.source, calendarApiFor: () => api }, CONFIG);
    connectEmail();
    http = await startHttp(app, testConfig(CONFIG), { port: 0 });
    const c = await connect("bot", { hold: 2 });
    const { reply, ms } = await timed(c.call("search_messages", { query: "lunch", purpose: "A fictional purpose" }) as Promise<Reply & { more_pending?: unknown[] }>);
    expect(app.owner.list()).toHaveLength(2);
    expect([reply.pending, ...reply.more_pending ?? []]).toHaveLength(2);
    expect(ms).toBeGreaterThan(1_900);
    // Two holds one after the other take 4 seconds.
    expect(ms).toBeLessThan(3_500);
  });
});

describe("an identical read", () => {
  const EMAIL = { query: "from:Vanmoerkerke", source: "email", purpose: "A fictional purpose" };

  it("an email search with no limit and with the default limit keeps one request", async () => {
    const c = await connect("bot", { hold: 0 });
    const ask = async (more: object = {}) => (await c.call("search_messages", { ...EMAIL, ...more })).pending!.request_id;
    const first = await ask();
    expect(await ask({ limit: 20 })).toBe(first);
    expect(await ask({ query: " from:Vanmoerkerke " })).toBe(first);
    expect(await ask({ limit: 21 })).not.toBe(first);
    // The words of the time count, not the time that they mean now.
    const week = await ask({ since: "7d" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await ask({ since: "7d", limit: 20 })).toBe(week);
    expect(app.owner.list()).toHaveLength(3);
  });

  it("a stateless call keeps the request too, and does not hold", async () => {
    const config = testConfig(CONFIG);
    const handler = createMcpFetchHandler({ app, config, tenant: LOCAL_TENANT, authenticator: new LocalBearerAuthenticator(app.agents), originPolicy: new McpOriginPolicy(new Set(["warden.example"]), { scheme: "https" }) });
    const { token } = app.agents.add("bot");
    const ask = async (more: object = {}) => {
      const reply = await handler(new Request("https://warden.example/mcp", { method: "POST",
        headers: { host: "warden.example", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_messages", arguments: { ...EMAIL, ...more } } }) }));
      return ((await reply.json()) as { result: { structuredContent: Reply } }).result.structuredContent.pending!.request_id;
    };
    const { reply: first, ms } = await timed(ask());
    expect(ms).toBeLessThan(5_000);
    expect(await ask({ limit: 20 })).toBe(first);
    expect(await ask({ limit: 21 })).not.toBe(first);
    expect(app.owner.list()).toHaveLength(2);
  });

  it("A, B, B: each request that waits can be found, not only the oldest one", async () => {
    const c = await connect("bot", { hold: 0 });
    app.rules.setOwnerRule("bot", "granola:*", "ask");
    app.rules.setOwnerRule("bot", "notion:*", "ask");
    const all = meetings.meetings;
    const ask = async (n: number) => { meetings.meetings = [all[n]!]; return (await c.call("granola_list_meetings", { purpose: "A fictional purpose" })).pending!.request_id; };
    // The same search finds another page each time.
    const hits = [ROADMAP, DIARY];
    const search = async (n: number) => {
      notion.search = async () => [{ id: hits[n]!, kind: "page", title: "Fictional", edited: "2026-10-01T10:00:00.000Z", ancestors: null }];
      return (await c.call("notion_search", { query: "plan", purpose: "A fictional purpose" })).pending!.request_id;
    };
    for (const read of [ask, search]) {
      const [a, b] = [await read(0), await read(1)];
      expect(b).not.toBe(a);
      expect(await read(1)).toBe(b);
      expect(await read(0)).toBe(a);
    }
    expect(app.owner.list()).toHaveLength(4);
  });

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
    await vi.waitFor(() => expect(a.told).toEqual([{ jsonrpc: "2.0", method: METHOD, params: { request_id: id, status: "approved" } }]), { timeout: 5_000 });
    expect((await a.call("check_request", { request_id: id })).items).toHaveLength(1);
    expect(b.told).toEqual([]);
  });

  it("arrives while the original call is still open, and takes nothing from that call", async () => {
    const c = await connect("bot");
    const provider = slowInsert();
    let open = true;
    const reply = c.create().finally(() => { open = false; });
    const id = await waitingId();
    app.owner.decide(id, "allow_once");
    await provider.reached;
    await vi.waitFor(() => expect(c.told).toEqual([{ jsonrpc: "2.0", method: METHOD, params: { request_id: id, status: "approved" } }]), { timeout: 5_000 });
    // The provider has not answered, so the call cannot have an answer. A round trip proves that no answer is on its way.
    await c.client.ping();
    expect(open).toBe(true);
    provider.release();
    expect(await reply).toMatchObject({ created: true, pending: null });
    expect(api.inserted).toHaveLength(1);
    expect(await c.call("check_request", { request_id: id })).not.toMatchObject({ created: true });
    expect(api.inserted).toHaveLength(1);
  });

  it("does not depend on the log level of the client", async () => {
    const c = await connect("bot", { hold: 0 });
    await c.client.setLoggingLevel("warning");
    const id = (await c.dob()).pending!.request_id;
    app.owner.decide(id, "allow_once");
    await vi.waitFor(() => expect(c.told).toEqual([{ jsonrpc: "2.0", method: METHOD, params: { request_id: id, status: "approved" } }]), { timeout: 5_000 });
  });

  it("a client that ignores it works as before", async () => {
    const deaf = await connect("bot", { hold: 0, ignores: true });
    const other = await connect("bot", { token: deaf.token });
    const errors: unknown[] = [];
    deaf.client.onerror = (error) => { errors.push(error); };
    const id = (await deaf.dob()).pending!.request_id;
    app.owner.decide(id, "allow_once");
    await vi.waitFor(() => expect(other.told).toHaveLength(1), { timeout: 5_000 });
    expect((await deaf.call("check_request", { request_id: id })).items).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("the stdio relay passes it on", async () => {
    const { token } = app.agents.add("relay");
    app.agents.setApprovalHold("relay", 0);
    const [near, far] = InMemoryTransport.createLinkedPair();
    const done = runStdioRelay({ local: far, url: new URL(http.urls[0]!), token, log: () => undefined, reconnect: { initialMs: 50, maxMs: 100 } });
    const client = new Client({ name: "t", version: "1" });
    const told: unknown[] = [];
    client.fallbackNotificationHandler = async ({ method, params }) => { if (method !== TOOLS) told.push([method, params]); };
    cleanup.push(async () => { await client.close(); await done; });
    await client.connect(near);
    const reply = await client.callTool({ name: "request_data", arguments: { resource: DOB, purpose: "A fictional purpose" } });
    const id = (reply.structuredContent as unknown as Reply).pending!.request_id;
    app.owner.decide(id, "deny");
    await vi.waitFor(() => expect(told).toEqual([[METHOD, { request_id: id, status: "denied" }]]), { timeout: 5_000 });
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

it("the session instructions and check_request name the short hold, both signals and the reuse of a read", async () => {
  const c = await connect("bot");
  const { tools } = await c.client.listTools();
  const text = (name: string) => tools.find((tool) => tool.name === name)!.description!;
  for (const words of [c.client.getInstructions()!, text("check_request")]) {
    expect(words).toContain(METHOD);
    expect(words).toContain("webhook");
    expect(words).toMatch(/short (time|hold)/);
    expect(words).toContain("The same read with the same purpose keeps the request that still waits");
    expect(words).toContain("while the original call is still open");
    expect(words).not.toContain("notifications/message");
  }
  expect(text("check_request")).toMatch(/long wait, 120 seconds.*short hold, 10 seconds/);
  for (const name of ["ask", "request_data", "search_messages", "get_messages", "message_digest"]) expect(text(name)).toContain("keeps the request that still waits");
});
