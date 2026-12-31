import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, type ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, type App } from "../../src/app.js";
import { OwnerDecisionError } from "../../src/application/lifecycle.js";
import { openDb } from "../../src/db.js";
import { startHttp } from "../../src/http.js";
import { FakeApprover, FICTIONAL, StubResolver, tempDb, testConfig, withoutHold } from "../helpers.js";
import { MemorySource } from "../helpers/fake-granola.js";
import { hostedApp } from "../helpers/hosted-app.js";
import { fakeGoogle, IDS } from "../helpers/fake-google-fetch.js";
import { answering, CONNECTORS, contextFor, itemStates, openWorld } from "../golden/worlds.js";

/**
 * Queue first, a form when the client supports it, and the first answer wins. The calls go over real HTTP, so the client
 * sees the same notifications/cancelled and the same held stream as a real one.
 */
const DOB = "vault://person/dob";
const ADDRESS = "vault://home/address";
const FITS = { relevance: 0.95, purposeFit: 0.95 };
const PURPOSE = "Fill in a fictional form";
/** Long enough for a loaded computer. A test that waits for it fails on its own time check. */
const LONG = "sync_wait_seconds: 20\nprompt_wait_seconds: 20";

type Reply = { status: string; items: Array<{ resource: string; value: unknown }>; meetings?: Array<{ id: string }>; pending: { request_id: string; message: string; approval_url?: string } | null };
type Answer = { action: "accept" | "decline" | "cancel"; content?: Record<string, string> };
interface Form { properties: string[]; message: string; signal: AbortSignal; answer: (value: Answer) => void }

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function serve(configText: string, options: { db?: ReturnType<typeof tempDb>; granola?: boolean } = {}) {
  const config = testConfig(configText);
  const app = withoutHold(buildApp(config, options.db ?? tempDb(), new StubResolver({ [DOB]: FITS, [ADDRESS]: FITS }), undefined,
    { whatsappEnabled: () => false, ...(options.granola ? { granolaSource: new MemorySource() } : {}) }));
  for (const [key, value] of Object.entries(FICTIONAL)) app.vault.set(key, value);
  const http = await startHttp(app, config, { port: 0 });
  closers.push(() => http.close());
  return { app, url: new URL(http.urls[0]!) };
}

/** A client that shows each form to the test. The test answers it, or leaves it open. */
async function connect(url: URL, token: string, capabilities: ClientCapabilities = { elicitation: { form: {} } }) {
  const forms: Form[] = [];
  const client = new Client({ name: "fictional-client", version: "1" }, { capabilities });
  if (capabilities.elicitation) {
    client.setRequestHandler(ElicitRequestSchema, (req, extra) => new Promise((resolve) => {
      const params = req.params as unknown as { message: string; requestedSchema: { properties: Record<string, unknown> } };
      forms.push({ properties: Object.keys(params.requestedSchema?.properties ?? {}), message: params.message, signal: extra.signal, answer: resolve as never });
    }));
  }
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  closers.push(() => client.close().catch(() => undefined));
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Reply> => {
    const reply = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 60_000 });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    return reply.structuredContent as unknown as Reply;
  };
  return { client, transport, forms, call, dob: () => call("request_data", { resource: DOB, purpose: PURPOSE }) };
}

const waitingId = (app: App) => vi.waitFor(() => { const id = app.owner.list()[0]?.id; expect(id).toBeDefined(); return id!; }, { timeout: 5_000 });
const openForm = (forms: Form[], count = 1) => vi.waitFor(() => { expect(forms).toHaveLength(count); return forms[count - 1]!; }, { timeout: 5_000 });
const idle = (app: App) => vi.waitFor(() => expect(app.lifecycle.waiters.size).toBe(0), { timeout: 5_000 });
const lastEntry = (app: App) => app.audit.tail(1)[0]!.entry;
const states = (app: App, id: string) => app.pending.get(id)!.items.map((item) => item.state);
/** A call that is still open after a moment. */
async function staysOpen(call: Promise<unknown>, ms = 200): Promise<void> {
  expect(await Promise.race([call.then(() => "ended"), new Promise((resolve) => setTimeout(() => resolve("open"), ms))])).toBe("open");
}

describe("queue first", () => {
  it("the owner sees the request while the client shows its form", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("forms").token);
    const reply = c.dob();
    const form = await openForm(c.forms);
    const queued = app.owner.list();
    expect(queued.map((r) => [r.agent, r.approval_mode])).toEqual([["forms", "client"]]);
    expect(app.owner.show(queued[0]!.id).items[0]!.state).toBe("pending");
    form.answer({ action: "accept", content: { person_dob: "allow_once" } });
    expect((await reply).items).toMatchObject([{ resource: "person/dob", value: "1980-02-29" }]);
    expect(app.owner.list()).toEqual([]);
  });

  it.each([
    ["no elicitation", {}],
    ["the URL mode only", { elicitation: { url: {} } }],
  ] as Array<[string, ClientCapabilities]>)("a client with %s gets no form, and its call waits for the owner", async (_name, capabilities) => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("plain", { approvalMode: "owner" }).token, capabilities);
    const reply = c.dob();
    const id = await waitingId(app);
    await staysOpen(reply);
    app.owner.decide(id, "allow_once");
    expect(await reply).toMatchObject({ status: "ok", items: [{ resource: "person/dob", value: "1980-02-29" }], pending: null });
    expect(c.forms).toEqual([]);
    expect(lastEntry(app)).toMatchObject({ approval_path: "owner", weak: false, request_id: id });
  });

  it("an agent in owner mode also gets a form when its client supports one", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("own", { approvalMode: "owner" }).token);
    const reply = c.dob();
    (await openForm(c.forms)).answer({ action: "accept", content: { person_dob: "allow_once" } });
    expect((await reply).items).toHaveLength(1);
    expect(lastEntry(app)).toMatchObject({ approval_path: "elicitation" });
  });
});

describe("the first answer wins", () => {
  it("the form wins: the owner's later answer is refused, and the value is delivered once", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("forms").token);
    const reply = c.dob();
    const form = await openForm(c.forms);
    const id = await waitingId(app);
    form.answer({ action: "accept", content: { person_dob: "allow_once" } });
    expect((await reply).items).toHaveLength(1);
    expect(() => app.owner.decide(id, "deny")).toThrow(expect.objectContaining({ constructor: OwnerDecisionError, reason: "answered" }));
    expect((await c.call("check_request", { request_id: id })).items).toEqual([]);
    expect(app.audit.tail(10).filter((row) => row.entry.items.some((item) => item.outcome === "returned"))).toHaveLength(1);
    expect(app.audit.tail(10).some((row) => row.entry.tool === "owner_decision")).toBe(false);
    expect(app.audit.tail(10).find((row) => row.entry.tool === "request_data")!.entry.approval_path).toBe("elicitation");
  });

  it("the owner wins: the client gets notifications/cancelled, the call delivers, and a late form answer changes nothing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { app, url } = await serve(LONG);
    const agent = app.agents.add("forms");
    // This client ignores the cancel and answers later, as a slow person does.
    const sent: string[] = [];
    let formId: unknown;
    const c = await connect(url, agent.token);
    const receive = c.transport.onmessage!;
    c.transport.onmessage = (message) => {
      const m = message as { method?: string; id?: unknown };
      if (m.method === "elicitation/create") formId = m.id;
      if (m.method) sent.push(m.method);
      receive(message);
    };
    const reply = c.dob();
    const form = await openForm(c.forms);
    const id = await waitingId(app);
    expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
    expect(await reply).toMatchObject({ status: "ok", items: [{ resource: "person/dob", value: "1980-02-29" }], pending: null });
    await vi.waitFor(() => expect(form.signal.aborted).toBe(true));
    expect(sent).toContain("notifications/cancelled");
    expect(lastEntry(app)).toMatchObject({ approval_path: "owner", weak: false });
    const entries = app.audit.tail(50).length;
    await c.transport.send({ jsonrpc: "2.0", id: formId, result: { action: "decline", content: { person_dob: "private-late-marker" } } } as never);
    await vi.waitFor(() => expect(log.mock.calls.flat().join("\n")).toContain('{"event":"late_elicitation_response"}'));
    expect(log.mock.calls.flat().join("\n")).not.toContain("private-late-marker");
    expect(states(app, id)).toEqual(["delivered"]);
    expect(app.audit.tail(50)).toHaveLength(entries);
    await idle(app);
  });

  it("the owner denies while the form is open: the form closes, and the call returns not_available", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("forms").token);
    const reply = c.dob();
    const form = await openForm(c.forms);
    app.owner.decide(await waitingId(app), "deny");
    expect(await reply).toMatchObject({ status: "not_available", items: [], pending: null });
    await vi.waitFor(() => expect(form.signal.aborted).toBe(true));
  });

  it("a current deny rule defeats the owner's allow while the form is open", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("forms").token);
    const reply = c.dob();
    await openForm(c.forms);
    app.rules.setOwnerRule("forms", DOB, "deny");
    expect(app.owner.decide(await waitingId(app), "allow_once")).toEqual({ changed: 1, denied: 1 });
    expect(await reply).toMatchObject({ status: "not_available", items: [], pending: null });
  });

  it.each(["decline", "cancel"] as const)("without chat approval, a %s of the form denies the request for the owner too", async (action) => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("forms", { approvalMode: "owner" }).token);
    const reply = c.dob();
    const form = await openForm(c.forms);
    const id = await waitingId(app);
    form.answer({ action });
    expect(await reply).toMatchObject({ status: "not_available", items: [], pending: null });
    expect(states(app, id)).toEqual(["denied"]);
    expect(() => app.owner.decide(id, "allow_once")).toThrow(/already answered/);
  });

  it("an answer from another process (the web service or the local command) also wins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-two-processes-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const open = () => { const db = openDb(join(dir, "warden.db")); closers.push(() => { if (db.open) db.close(); }); return db; };
    const { app, url } = await serve(LONG, { db: open() });
    const other = buildApp(testConfig(), open(), new StubResolver(), undefined, { whatsappEnabled: () => false });
    const c = await connect(url, app.agents.add("forms").token);
    const reply = c.dob();
    const form = await openForm(c.forms);
    other.owner.decide(other.owner.list()[0]!.id, "allow_once");
    expect((await reply).items).toHaveLength(1);
    await vi.waitFor(() => expect(form.signal.aborted).toBe(true));
    expect(lastEntry(app)).toMatchObject({ approval_path: "owner" });
  });
});

describe("an answer of another surface", () => {
  it.each(["allow_once", "deny"] as const)("the owner answers %s right before the watch starts: no form opens, and the call ends at once", async (answer) => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("forms").token);
    const watch = app.lifecycle.watch.bind(app.lifecycle);
    vi.spyOn(app.lifecycle, "watch").mockImplementationOnce((id, ...rest) => {
      app.owner.decide(id, answer);
      return watch(id, ...rest);
    });
    const started = Date.now();
    const reply = await c.dob();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(reply).toMatchObject({ status: answer === "deny" ? "not_available" : "ok", pending: null });
    expect(reply.items).toHaveLength(answer === "deny" ? 0 : 1);
    expect(c.forms).toEqual([]);
    expect(lastEntry(app)).toMatchObject({ tool: "request_data", approval_path: "owner", weak: false });
    await idle(app);
  });

  it("the request has an answer before the call can prompt: no form opens", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("forms").token);
    const create = app.pending.create.bind(app.pending);
    const get = app.pending.get.bind(app.pending);
    let reads = 0;
    vi.spyOn(app.pending, "create").mockImplementationOnce((...args) => {
      const made = create(...args);
      // The connector reads the request once before the prompt. The answer of another process comes after that read.
      vi.spyOn(app.pending, "get").mockImplementation((id) => { if (++reads === 2) app.db.prepare("UPDATE pending_items SET state = 'denied' WHERE request_id = ?").run(id); return get(id); });
      return made;
    });
    const started = Date.now();
    expect(await c.dob()).toMatchObject({ status: "not_available", items: [], pending: null });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(c.forms).toEqual([]);
  });

  it.each([["vault", false], ["granola", true]] as const)("a chat denial closes the open form, and the entry of the first call names the chat (%s)", async (_name, granola) => {
    const { app, url } = await serve(LONG, { granola });
    const c = await connect(url, app.agents.add("chat", { chatApproval: true }).token);
    const reply = granola ? c.call("granola_get_meeting", { ids: ["m-team-1"], purpose: PURPOSE }) : c.dob();
    const form = await openForm(c.forms);
    const id = await waitingId(app);
    await c.call("approve_request", { request_id: id, decision: "deny" });
    const first = await reply;
    expect([first.items ?? [], first.meetings ?? [], first.pending]).toEqual([[], [], null]);
    await vi.waitFor(() => expect(form.signal.aborted).toBe(true));
    expect(states(app, id)).toEqual(["denied"]);
    const entry = app.audit.tail(10).map((row) => row.entry).find((e) => e.tool === (granola ? "granola_get_meeting" : "request_data"))!;
    expect(entry).toMatchObject({ request_id: id, approval_path: "chat", weak: true });
  });

  /** A held Granola call with an open form, and a second call that answers the request in the chat. */
  async function heldGranola() {
    const { app, url } = await serve(LONG, { granola: true });
    const c = await connect(url, app.agents.add("chat", { chatApproval: true }).token);
    const reply = c.call("granola_get_meeting", { ids: ["m-team-1"], purpose: PURPOSE });
    await openForm(c.forms);
    const id = await waitingId(app);
    const entry = (tool: string) => app.audit.tail(10).map((row) => row.entry).find((e) => e.tool === tool)!;
    return { app, reply, id, entry, chat: (decision: "allow_once" | "deny") => c.call("approve_request", { request_id: id, decision }) };
  }

  it("granola: an owner approval during the metadata read of a chat denial does not replace it", async () => {
    const { app, reply, id, entry, chat } = await heldGranola();
    const read = MemorySource.prototype.listMeetings;
    let refused: unknown;
    vi.spyOn(MemorySource.prototype, "listMeetings").mockImplementationOnce(async function (this: MemorySource) {
      try { app.owner.decide(id, "allow_once"); } catch (error) { refused = error; }
      return read.call(this);
    });
    expect(await chat("deny")).toMatchObject({ meetings: [], pending: null });
    expect(await reply).toMatchObject({ meetings: [], pending: null });
    expect(refused).toMatchObject({ reason: "answered" });
    expect(states(app, id)).toEqual(["denied"]);
    expect(entry("granola_get_meeting")).toMatchObject({ approval_path: "chat", weak: true });
  });

  it("granola: a failed metadata read keeps and records the chat denial, and the first call names the chat", async () => {
    const { app, reply, id, entry, chat } = await heldGranola();
    vi.spyOn(MemorySource.prototype, "listMeetings").mockRejectedValueOnce(new Error("fictional failure"));
    // The reply of approve_request has no upstream_error status. The entry keeps it.
    expect(await chat("deny")).toMatchObject({ status: "not_available", meetings: [], pending: null });
    expect(await reply).toMatchObject({ meetings: [], pending: null });
    expect(states(app, id)).toEqual(["denied"]);
    expect(entry("approve_request")).toMatchObject({ request_id: id, approval_path: "chat", weak: true, status: "upstream_error",
      items: [{ resource: "granola:meeting:m-team-1", approval: "deny", outcome: "denied" }] });
    expect(entry("granola_get_meeting")).toMatchObject({ request_id: id, approval_path: "chat", weak: true });
  });

  it.each(["owner", "chat"] as const)("granola: a failed read of the first call still names the surface that answered (%s)", async (surface) => {
    const { app, reply, id, entry, chat } = await heldGranola();
    // The chat call fails its own read too, so the approval stays for the first call.
    const read = vi.spyOn(MemorySource.prototype, "getMeetings").mockRejectedValue(new Error("fictional failure"));
    if (surface === "owner") app.owner.decide(id, "allow_once");
    else await chat("allow_once");
    expect(await reply).toMatchObject({ status: "upstream_error", meetings: [] });
    expect(read).toHaveBeenCalledTimes(surface === "owner" ? 1 : 2);
    expect(states(app, id)).toEqual(["approved_once"]);
    expect(entry("granola_get_meeting")).toMatchObject({ request_id: id, status: "upstream_error", approval_path: surface, weak: surface === "chat" });
  });

  it("granola: a deny rule that defeats a chat approval does not hide the chat from the first call", async () => {
    const { app, reply, id, entry, chat } = await heldGranola();
    app.rules.setOwnerRule("chat", "granola:meeting:m-team-1", "deny");
    expect(await chat("allow_once")).toMatchObject({ meetings: [], pending: null });
    expect(await reply).toMatchObject({ meetings: [], pending: null });
    expect(states(app, id)).toEqual(["denied"]);
    const denied = entry("approve_request");
    expect(denied).toMatchObject({ approval_path: "chat", weak: true });
    expect(denied.items).toMatchObject([{ decision: "deny", outcome: "denied", ignored_answer: "allow_once" }]);
    expect(denied.items[0]).not.toHaveProperty("approval");
    expect(entry("granola_get_meeting")).toMatchObject({ request_id: id, approval_path: "chat", weak: true });
  });
});

describe("a request with several items", () => {
  it("vault: the owner allows one of two, the form closes, that item is delivered and the other one waits", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("forms").token);
    const reply = c.call("ask", { question: "Birthday and address?", purpose: PURPOSE });
    const form = await openForm(c.forms);
    expect(form.properties).toHaveLength(2);
    const id = await waitingId(app);
    app.owner.decide(id, "allow_once", DOB);
    const first = await reply;
    expect(first.items.map((item) => item.resource)).toEqual(["person/dob"]);
    expect(first.pending).toMatchObject({ request_id: id, approval_url: `/approvals/${id}`, message: expect.stringContaining("check_request") });
    await vi.waitFor(() => expect(form.signal.aborted).toBe(true));
    // check_request shows the rest in a new form.
    const rest = c.call("check_request", { request_id: id });
    const second = await openForm(c.forms, 2);
    expect(second.properties).toEqual(["home_address"]);
    second.answer({ action: "accept", content: { home_address: "allow_once" } });
    expect((await rest).items.map((item) => item.resource)).toEqual(["home/address"]);
    expect(states(app, id)).toEqual(["delivered", "delivered"]);
  });

  it("granola: the owner allows one of two meetings, and the other one waits", async () => {
    const { app, url } = await serve(LONG, { granola: true });
    const c = await connect(url, app.agents.add("forms").token);
    const reply = c.call("granola_get_meeting", { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE });
    const form = await openForm(c.forms);
    const id = await waitingId(app);
    app.owner.decide(id, "allow_once", "granola:meeting:m-team-1");
    const first = await reply;
    expect(first.meetings!.map((meeting) => meeting.id)).toEqual(["m-team-1"]);
    expect(first.pending).toMatchObject({ request_id: id, approval_url: `/approvals/${id}` });
    await vi.waitFor(() => expect(form.signal.aborted).toBe(true));
    expect(states(app, id).sort()).toEqual(["delivered", "pending"]);
  });
});

describe("the call stays open for the owner", () => {
  it("the form times out, the call stays open, and the owner's answer delivers in the same call", async () => {
    const { app, url } = await serve("sync_wait_seconds: 20");
    const c = await connect(url, app.agents.add("fast", { promptWaitS: 0.2 }).token);
    const reply = c.dob();
    const form = await openForm(c.forms);
    await vi.waitFor(() => expect(form.signal.aborted).toBe(true), { timeout: 5_000 });
    await staysOpen(reply);
    const id = await waitingId(app);
    app.owner.decide(id, "allow_once");
    expect(await reply).toMatchObject({ status: "ok", items: [{ resource: "person/dob" }], pending: null });
    await idle(app);
  });

  it("the end of the wait returns the pending answer, and check_request delivers later", async () => {
    const { app, url } = await serve("sync_wait_seconds: 0.6");
    const c = await connect(url, app.agents.add("fast", { promptWaitS: 0.2 }).token);
    const started = Date.now();
    const reply = await c.dob();
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    const id = reply.pending!.request_id;
    expect(reply).toMatchObject({ status: "ok", items: [], pending: { approval_url: `/approvals/${id}`, message: expect.stringContaining("check_request") } });
    expect(states(app, id)).toEqual(["pending"]);
    await idle(app);
    app.owner.decide(id, "allow_once");
    expect((await c.call("check_request", { request_id: id })).items).toHaveLength(1);
  });

  it("sync_wait_seconds counts from the creation of the request, so check_request does not wait again after it", async () => {
    const { app, url } = await serve("sync_wait_seconds: 0.3");
    const c = await connect(url, app.agents.add("plain").token, {});
    const id = (await c.dob()).pending!.request_id;
    const started = Date.now();
    expect((await c.call("check_request", { request_id: id })).pending!.request_id).toBe(id);
    expect(Date.now() - started).toBeLessThan(250);
  });

  it("sync_wait_seconds is shorter than prompt_wait_seconds: the form closes at the end of the call, and the request waits", async () => {
    const { app, url } = await serve("sync_wait_seconds: 0.6\nprompt_wait_seconds: 20");
    const c = await connect(url, app.agents.add("forms").token);
    const started = Date.now();
    const reply = await c.dob();
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(c.forms).toHaveLength(1);
    await vi.waitFor(() => expect(c.forms[0]!.signal.aborted).toBe(true));
    const id = reply.pending!.request_id;
    expect(reply).toMatchObject({ status: "ok", items: [], pending: { approval_url: `/approvals/${id}` } });
    expect(states(app, id)).toEqual(["pending"]);
    await idle(app);
    // The wait since the creation of the request is over. A later check_request still shows a form.
    const rest = c.call("check_request", { request_id: id });
    (await openForm(c.forms, 2)).answer({ action: "accept", content: { person_dob: "allow_once" } });
    expect((await rest).items).toHaveLength(1);
  });

  it("sync_wait_seconds: 0 keeps the form's own time, and no wait follows it", async () => {
    const { app, url } = await serve("sync_wait_seconds: 0\nprompt_wait_seconds: 0.6");
    const c = await connect(url, app.agents.add("forms").token);
    const started = Date.now();
    const reply = await c.dob();
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(c.forms).toHaveLength(1);
    expect(states(app, reply.pending!.request_id)).toEqual(["pending"]);
  });

  it.each([
    ["a long wait", LONG], ["sync_wait_seconds: 0", "sync_wait_seconds: 0\nprompt_wait_seconds: 20"],
  ])("the request ends before the form does: the form closes at the expiry (%s)", async (_name, config) => {
    const { app, url } = await serve(config);
    const c = await connect(url, app.agents.add("forms").token);
    const create = app.pending.create.bind(app.pending);
    vi.spyOn(app.pending, "create").mockImplementation((input) => create(input, 0.6 / 3600));
    const started = Date.now();
    expect(await c.dob()).toMatchObject({ status: "not_available", items: [], pending: null });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(c.forms).toHaveLength(1);
    await vi.waitFor(() => expect(c.forms[0]!.signal.aborted).toBe(true));
  });

  it("a cancel of one call during the first ping does not stop the form of another call", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("forms").token);
    // The client does not answer the first ping, so both calls wait for it when the first call ends.
    let pings = 0;
    const receive = c.transport.onmessage!;
    c.transport.onmessage = (message) => {
      if ((message as { method?: string }).method === "ping" && ++pings === 1) return;
      receive(message);
    };
    const abort = new AbortController();
    const first = expect(c.call("request_data", { resource: DOB, purpose: PURPOSE }, abort.signal)).rejects.toThrow();
    await vi.waitFor(() => expect(pings).toBe(1), { timeout: 5_000 });
    const second = c.call("request_data", { resource: ADDRESS, purpose: PURPOSE });
    await vi.waitFor(() => expect(app.lifecycle.waiters.size).toBe(2), { timeout: 5_000 });
    abort.abort();
    await first;
    const form = await openForm(c.forms);
    expect(form.properties).toEqual(["home_address"]);
    expect(pings).toBe(2);
    form.answer({ action: "accept", content: { home_address: "allow_once" } });
    expect((await second).items).toMatchObject([{ resource: "home/address" }]);
    expect(c.forms).toHaveLength(1);
    await idle(app);
  });

  it("the request ends before the wait does: the call ends at the expiry", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("plain", { approvalMode: "owner" }).token, {});
    const create = app.pending.create.bind(app.pending);
    vi.spyOn(app.pending, "create").mockImplementation((input) => create(input, 0.5 / 3600));
    const started = Date.now();
    expect(await c.dob()).toMatchObject({ status: "not_available", items: [], pending: null });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it.each(["a cancel of the call", "a closed connection"] as const)("%s ends the wait at once, claims nothing and leaves the request open", async (how) => {
    const { app, url } = await serve(LONG);
    const agent = app.agents.add("plain", { approvalMode: "owner" });
    const c = await connect(url, agent.token, {});
    if (how === "a cancel of the call") {
      const abort = new AbortController();
      const reply = c.call("request_data", { resource: DOB, purpose: PURPOSE }, abort.signal);
      const rejected = expect(reply).rejects.toThrow();
      await waitingId(app);
      abort.abort();
      await rejected;
    } else {
      // A raw request, so the test can close the socket and nothing sends notifications/cancelled.
      const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { Authorization: `Bearer ${agent.token}`,
        "Mcp-Session-Id": c.transport.sessionId!, "Mcp-Protocol-Version": "2025-06-18", "Content-Type": "application/json", Accept: "application/json, text/event-stream" } });
      req.on("error", () => undefined);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "request_data", arguments: { resource: DOB, purpose: PURPOSE } } }));
      await waitingId(app);
      req.destroy();
    }
    await idle(app);
    const id = await waitingId(app);
    expect(states(app, id)).toEqual(["pending"]);
    app.owner.decide(id, "allow_once");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(states(app, id)).toEqual(["approved_once"]);
    const next = await connect(url, agent.token, {});
    expect((await next.call("check_request", { request_id: id })).items).toHaveLength(1);
  });

  it("a revoked agent gets nothing, also when the owner allowed the request during the wait", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("plain").token, {});
    const reply = c.dob();
    const id = await waitingId(app);
    app.agents.rotate("plain");
    app.owner.decide(id, "allow_once");
    expect((await reply).items).toEqual([]);
    expect(states(app, id)).toEqual(["approved_once"]);
  });

  it("every connector delivers in the held call after the owner's answer, and closes its form", async () => {
    for (const id of CONNECTORS) {
      const world = await openWorld(id, LONG);
      const form = new FakeApprover("elicitation", () => new Promise(() => undefined));
      const reply = world.read({ ...contextFor(world, form), signal: new AbortController().signal } as never);
      const request = await waitingId(world.app);
      await vi.waitFor(() => expect(form.prompts).toHaveLength(1));
      world.app.owner.decide(request, "allow_once");
      expect([id, (await reply).pending ?? null]).toEqual([id, null]);
      expect([id, new Set(itemStates(world, request))]).toEqual([id, new Set(["delivered"])]);
      expect([id, lastEntry(world.app).approval_path]).toEqual([id, "owner"]);
    }
  });

  it("every change (calendar, drive, notion) runs once in the held call after the owner's answer", async () => {
    for (const id of CONNECTORS) {
      const world = await openWorld(id, LONG);
      if (!world.write) continue;
      const reply = world.write.request({ ...contextFor(world, new FakeApprover("none")), signal: new AbortController().signal } as never);
      const request = await waitingId(world.app);
      expect([id, world.write.providerWrites()]).toEqual([id, 0]);
      world.app.owner.decide(request, "allow_once");
      expect([id, world.write.written(await reply)]).toEqual([id, true]);
      expect([id, world.write.providerWrites()]).toEqual([id, 1]);
    }
  });

  it("every connector answers a request of an owner mode agent after the agent moved to client mode", async () => {
    for (const id of CONNECTORS) {
      const world = await openWorld(id);
      const first = await world.read(contextFor(world, new FakeApprover("none"), "owner"));
      const agent = world.app.agents.list()[0]!.id;
      world.app.agents.setApprovalMode(agent, "client");
      const done = await world.app.warden.checkRequest(contextFor(world, answering("allow_once")), first.pending!.request_id);
      expect([id, done.pending ?? null]).toEqual([id, null]);
      expect([id, new Set(itemStates(world, first.pending!.request_id))]).toEqual([id, new Set(["delivered"])]);
    }
  });
});

describe("chat approval is on, unless the owner turned it off", () => {
  const tools = async (url: URL, token: string) => (await (await connect(url, token)).client.listTools()).tools.map((tool) => tool.name);

  it("a new agent and a legacy native agent get approve_request, and an agent in owner mode does not", async () => {
    const { app, url } = await serve("sync_wait_seconds: 0");
    const fresh = app.agents.add("fresh");
    const legacy = app.agents.add("legacy");
    // The row that an older version wrote for native approval.
    app.db.prepare("UPDATE agents SET native_approval = 1, chat_approval = 1 WHERE id = 'legacy'").run();
    const off = app.agents.add("off", { approvalMode: "owner" });
    expect(await tools(url, fresh.token)).toContain("approve_request");
    expect(await tools(url, legacy.token)).toContain("approve_request");
    expect(await tools(url, off.token)).not.toContain("approve_request");
    // Without it, the request waits for the owner.
    const c = await connect(url, off.token, {});
    const first = await c.dob();
    expect(first.pending!.message).not.toContain("approve_request");
    app.owner.decide(first.pending!.request_id, "allow_once");
    expect((await c.call("check_request", { request_id: first.pending!.request_id })).items).toHaveLength(1);
  });

  it("a chat agent without forms gets the pending answer at once, and the owner can still answer in Warden", async () => {
    const { app, url } = await serve(LONG);
    const c = await connect(url, app.agents.add("chat", { chatApproval: true }).token, {});
    const started = Date.now();
    const first = await c.dob();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(first.pending!.message).toContain("approve_request");
    const id = first.pending!.request_id;
    app.owner.decide(id, "deny");
    expect((await c.call("approve_request", { request_id: id, decision: "allow_once" })).items).toEqual([]);
  });
});

it("hosted: the call holds no timer and returns the pending answer at once, also with a sync wait in the config", async () => {
  const h = hostedApp({ google: fakeGoogle(), config: (config) => { config.sync_wait_seconds = 120; } });
  const timers = vi.spyOn(globalThis, "setInterval");
  const started = Date.now();
  const reply = await h.app.calendar.listEvents({ ...h.ctx(new FakeApprover("none")), signal: new AbortController().signal }, {
    calendar: IDS.calendar, time_min: "2026-12-15T00:00:00Z", time_max: "2026-12-20T00:00:00Z", purpose: "plan the week" });
  expect(reply.pending!.request_id).toMatch(/^req_/);
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(timers).not.toHaveBeenCalled();
  expect(h.app.lifecycle.waiters.size).toBe(0);
  vi.unstubAllGlobals();
});
