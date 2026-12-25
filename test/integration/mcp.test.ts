import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, McpError, type ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startHttp } from "../../src/http.js";
import { MAX_FEEDBACK_BODY, MAX_ATTACHMENT_BYTES, type FeedbackReceipt } from "../../src/feedback.js";
import { makeApp, testConfig } from "../helpers.js";

const dobId = "person/dob";
const winesId = "preferences/wines";
const DOB = "vault://person/dob";
const WINES = "vault://preferences/wines";
const fits = { relevance: 0.9, purposeFit: 0.9 };

let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
let url: URL;
const tokens: Record<string, string> = {};
const clients: Client[] = [];
const transports = new WeakMap<Client, StreamableHTTPClientTransport>();

beforeEach(async () => {
  app = makeApp({ [DOB]: fits, [WINES]: fits });
  tokens["claude-code"] = app.agents.add("claude-code").token;
  tokens["claude-fast"] = app.agents.add("claude-fast", { promptWaitS: 0.15 }).token;
  tokens["codex"] = app.agents.add("codex", { chatApproval: true }).token;
  tokens["plain"] = app.agents.add("plain").token;
  tokens["native-bot"] = app.agents.add("native-bot", { approvalMode: "native" }).token;
  http = await startHttp(app, testConfig(), { port: 0 });
  url = new URL(http.urls[0]!);
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
  vi.restoreAllMocks();
});

type ElicitHandler = (params: { message: string; requestedSchema: { properties: Record<string, unknown> } }, signal: AbortSignal) => Promise<{
  action: "accept" | "decline" | "cancel";
  content?: Record<string, string>;
}>;

async function connect(agent: string, onElicit?: ElicitHandler, capabilities?: ClientCapabilities): Promise<Client> {
  const client = new Client(
    { name: `test-${agent}`, version: "1" },
    { capabilities: capabilities ?? (onElicit ? { elicitation: { form: {} } } : {}) },
  );
  if (onElicit) client.setRequestHandler(ElicitRequestSchema, async (req, extra) => onElicit(req.params as never, extra.signal) as never);
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${tokens[agent]}` } } });
  await client.connect(transport);
  transports.set(client, transport);
  clients.push(client);
  return client;
}

async function ask(client: Client, args: Record<string, unknown>, tool = "ask") {
  const r = await client.callTool({ name: tool, arguments: args });
  expect(r.isError).not.toBe(true);
  expect(r.content).toEqual([{ type: "text", text: JSON.stringify(r.structuredContent) }]);
  return r.structuredContent as { status: string; items: Array<{ resource: string; value: unknown }>; pending: { request_id: string; message: string } | null };
}

it("does not accept an open form after the owner changes the approval mode", async () => {
  const client = await connect("plain", async () => {
    app.agents.setApprovalMode("plain", "owner");
    return { action: "accept", content: { person_dob: "allow_once" } };
  });
  const reply = await ask(client, { question: "When was Alex born?", purpose: "A fictional form" });
  expect(reply.items).toEqual([]);
  expect(app.rules.list().filter(rule => rule.source === "grant")).toEqual([]);
  const next = await connect("plain", async () => { throw new Error("Owner mode must not use a form"); });
  const pending = await ask(next, { question: "When was Alex born?", purpose: "A fictional form" });
  expect(pending.pending).not.toBeNull();
});

function rawPost(headers: Record<string, string>, body?: string, method = "POST"): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: url.port, path: "/mcp", method, headers: { "Content-Type": "application/json", ...headers } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end(body ?? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }));
  });
}

it("sends instructions that name only the enabled sources", async () => {
  const client = await connect("plain");
  const text = client.getInstructions() ?? "";
  expect(text).toContain("Warden is the first place to look");
  expect(text).toContain("personal facts and preferences");
  expect(text).not.toContain("WhatsApp");
  expect(text).not.toContain("Granola");
});

describe("native forms over MCP", () => {
  it.each(["allow_once", "deny"] as const)("bypasses declared elicitation and applies %s once without a grant", async (decision) => {
    const elicit = vi.fn(async () => ({ action: "decline" as const }));
    const client = await connect("native-bot", elicit);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("approve_request");
    const pending = await ask(client, { resource: DOB, purpose: "Test a fictional native approval" }, "request_data");
    expect(pending.items).toEqual([]);
    const id = pending.pending!.request_id;
    expect(pending.pending!.message).toContain("native question tool");
    expect(pending.pending!.message).toContain("Allow once and Deny");
    // the agent keeps the request ID and the purpose out of chat. The data stays for approve_request.
    expect(pending.pending!.message).toContain("Do not show the request ID or the purpose in chat.");
    expect(pending.pending!.message).toContain(`approve_request with request_id=${id}`);
    expect(pending.pending!.message).not.toMatch(/Show (the|this) request/);
    expect(pending.pending!.message).toContain(id);
    expect(pending.pending!.message).toContain(dobId);
    expect(pending.pending!.message).toContain("Test a fictional native approval");
    expect(app.pending.get(id)?.approval_mode).toBe("native");
    const stillPending = await ask(client, { request_id: id }, "check_request");
    expect(stillPending.items).toEqual([]);
    expect(stillPending.pending?.request_id).toBe(id);
    const invalid = await client.callTool({ name: "approve_request", arguments: { request_id: id, decision: "always_allow" } });
    expect(invalid.isError).toBe(true);
    expect(app.pending.get(id)?.items[0]?.state).toBe("pending");
    const approved = await ask(client, { request_id: id, decision }, "approve_request");
    expect(approved.items).toEqual(decision === "allow_once" ? [expect.objectContaining({ resource: dobId, value: "1980-02-29" })] : []);
    expect(approved.pending).toBeNull();
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ tool: "approve_request", approval_path: "chat", weak: true });
    expect((await ask(client, { request_id: id, decision: "allow_once" }, "approve_request")).items).toEqual([]);
    expect((await ask(client, { request_id: id }, "check_request")).items).toEqual([]);
    expect(app.rules.list().filter((r) => r.source === "grant")).toEqual([]);
    expect(elicit).not.toHaveBeenCalled();
  });

  it("locks requests to the original identity and approval mode", async () => {
    const client = await connect("native-bot");
    const r = await ask(client, { resource: DOB, purpose: "Test native approval" }, "request_data");
    const id = r.pending!.request_id;
    expect((await ask(await connect("codex"), { request_id: id, decision: "allow_once" }, "approve_request")).items).toEqual([]);
    app.agents.setApprovalMode("native-bot", "client");
    expect((await ask(client, { request_id: id, decision: "allow_once" }, "approve_request")).status).toBe("not_available");
    const elicit = vi.fn(async () => ({ action: "accept" as const, content: { person_dob: "allow_once" } }));
    expect((await ask(await connect("native-bot", elicit), { request_id: id }, "check_request")).items).toEqual([]);
    expect(elicit).not.toHaveBeenCalled();
    expect(app.pending.get(id)?.items[0]?.state).toBe("pending");
    expect(app.rules.list().filter((r) => r.source === "grant")).toEqual([]);
  });

  it.each(["client", "owner"] as const)("cannot convert an old %s request into native approval", async (mode) => {
    app.agents.setApprovalMode("codex", mode);
    const id = app.pending.create({ agent: "codex", approvalMode: mode, question: "DOB?", purpose: "Fictional test", taskId: null,
      items: [{ uri: DOB, description: "Fictional date", reason: "ask" }] }, 24).id;
    app.agents.setApprovalMode("codex", "native");
    const r = await ask(await connect("codex"), { request_id: id, decision: "allow_once" }, "approve_request");
    expect(r.items).toEqual([]);
    expect(r.pending).toBeNull();
    expect(app.pending.get(id)?.items[0]?.state).toBe("pending");
  });
});

describe("transport and auth", () => {
  it.each(["check_request", "search_messages", "get_messages", "message_digest"].flatMap(firstTool =>
    [true, false].map(getSupported => ({ firstTool, getSupported })),
  ))("refreshes the native catalog on $firstTool (GET supported: $getSupported)", async ({ firstTool, getSupported }) => {
    const changed = vi.fn();
    const client = new Client({ name: "cached-catalog-client", version: "1" }, {
      capabilities: {}, listChanged: { tools: { autoRefresh: true, debounceMs: 0, onChanged: changed } },
    });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${tokens["native-bot"]}` } },
      fetch: async (input, init) => init?.method === "GET" && !getSupported ? new Response(null, { status: 405 }) : fetch(input, init),
    });
    clients.push(client);
    await client.connect(transport);
    // All tools use the async context. This fixture has no private message source.
    const firstArgs: Record<string, unknown> = firstTool === "check_request" ? { request_id: "req_missing" }
      : firstTool === "search_messages" ? { query: "fixture", purpose: "Test catalog refresh" }
      : firstTool === "get_messages" ? { chat: "whatsapp://chat/fixture", purpose: "Test catalog refresh" }
      : { window: "1h", purpose: "Test catalog refresh" };
    await ask(client, firstArgs, firstTool);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    const [error, tools] = changed.mock.calls[0]!;
    expect(error).toBeNull();
    const names = tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(["ask", "request_data", "check_request", "search_messages", "get_messages", "get_attachment", "message_digest", "gcal_list_calendars", "gcal_list_events", "gcal_get_event", "approve_request", "submit_feedback"]);
    // The refresh cannot add permissions, and listing again must not cause a loop.
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(names);
    await ask(client, { request_id: "req_missing" }, "check_request");
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("rejects a bad token with 401", async () => {
    expect(await rawPost({ Authorization: "Bearer wdn_wrong", Accept: "application/json, text/event-stream" })).toBe(401);
  });

  it("rejects a foreign Host header with 403", async () => {
    expect(
      await rawPost({ Host: "evil.example:80", Authorization: `Bearer ${tokens["plain"]}`, Accept: "application/json, text/event-stream" }),
    ).toBe(403);
  });

  it("lists approve_request only for chat agents", async () => {
    const names = async (agent: string) => (await (await connect(agent)).listTools()).tools.map((t) => t.name).sort();
    expect(await names("codex")).toEqual(["approve_request", "ask", "check_request", "gcal_get_event", "gcal_list_calendars", "gcal_list_events", "get_attachment", "get_messages", "message_digest", "request_data", "search_messages", "submit_feedback"]);
    expect(await names("plain")).toEqual(["ask", "check_request", "gcal_get_event", "gcal_list_calendars", "gcal_list_events", "get_attachment", "get_messages", "message_digest", "request_data", "search_messages", "submit_feedback"]);
  });
});

describe("feedback over MCP", () => {
  it.each(["plain", "codex", "native-bot", "owner-bot"])("accepts feedback from %s without Jev or approval", async agent => {
    if (agent === "owner-bot") tokens[agent] = app.agents.add(agent, { approvalMode: "owner" }).token;
    app.resolver.fail = true;
    const elicit = vi.fn(async () => ({ action: "decline" as const }));
    const client = await connect(agent, elicit);
    const tool = (await client.listTools()).tools.find(t => t.name === "submit_feedback");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(client.getInstructions()).toContain("submit_feedback");
    const response = await client.callTool({ name: "submit_feedback", arguments: { message: "The form needs a clearer label." } });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ status: "received", feedback_id: expect.stringMatching(/^fb_/), attachment_count: 0 });
    expect(response.content).toEqual([{ type: "text", text: JSON.stringify(response.structuredContent) }]);
    expect(app.feedback.get((response.structuredContent as FeedbackReceipt).feedback_id)).toMatchObject({ agent, message: "The form needs a clearer label." });
    expect(app.resolver.calls).toBe(0);
    expect(elicit).not.toHaveBeenCalled();
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM pending_requests").get()).toEqual({ n: 0 });
    expect(app.rules.list()).toEqual([]);
  });

  it("preserves files at the full 10 MiB limit through HTTP", async () => {
    const client = await connect("plain");
    const bytes = Buffer.alloc(MAX_ATTACHMENT_BYTES, 0xa5);
    const file = { filename: "fixture.bin", mime_type: "application/octet-stream", data_base64: bytes.toString("base64") };
    const response = await client.callTool({ name: "submit_feedback", arguments: { message: "A fictional issue", attachments: [file, file] } });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ status: "received", attachment_count: 2 });
    const saved = app.feedback.get((response.structuredContent as FeedbackReceipt).feedback_id)!;
    for (const attachment of saved.attachments) expect(app.feedback.attachment(attachment.id)!.data.equals(bytes)).toBe(true);
  });

  it("rejects invalid files without a receipt or a partial record", async () => {
    const client = await connect("plain");
    const file = { filename: "fixture.txt", mime_type: "text/plain", data_base64: "Zg==" };
    for (const args of [
      { message: " " },
      { message: "An issue", attachments: [{ ...file, data_base64: "invalid!!" }] },
      { message: "An issue", attachments: [{ ...file, filename: "../fixture.txt" }] },
      { message: "An issue", attachments: [{ filename: "fixture.txt", mime_type: "text/plain", url: "http://127.0.0.1/private" }] },
    ]) {
      const response = await client.callTool({ name: "submit_feedback", arguments: args });
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toBeUndefined();
    }
    expect(app.feedback.list()).toEqual([]);
  });

  it("hides storage errors and returns no receipt when the transaction fails", async () => {
    const client = await connect("plain");
    vi.spyOn(app.audit, "append").mockImplementation(() => { throw new Error("private-error-marker"); });
    const response = await client.callTool({ name: "submit_feedback", arguments: { message: "An issue" } });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response)).not.toContain("private-error-marker");
    expect(app.feedback.list()).toEqual([]);
  });

  it("rejects a revoked token and a session whose approval mode changed", async () => {
    const client = await connect("plain");
    app.agents.setApprovalMode("plain", "owner");
    expect((await client.callTool({ name: "submit_feedback", arguments: { message: "An issue" } })).isError).toBe(true);
    app.agents.remove("plain");
    await expect(client.callTool({ name: "submit_feedback", arguments: { message: "An issue" } })).rejects.toThrow();
    expect(app.feedback.list()).toEqual([]);
  });

  it("never exposes saved feedback through an MCP read tool or the vault", async () => {
    const saved = app.feedback.submit("codex", { message: "A private feedback marker" });
    const client = await connect("plain");
    expect((await client.callTool({ name: "get_feedback", arguments: { feedback_id: saved.feedback_id } })).isError).toBe(true);
    const response = await ask(client, { resource: saved.feedback_id, purpose: "Read another agent's feedback" }, "request_data");
    expect(response.items).toEqual([]);
  });

  it("keeps the 1 MiB limit for other tools and caps feedback bodies at 16 MiB", async () => {
    const client = await connect("plain");
    const headers = { Authorization: `Bearer ${tokens.plain}`, "mcp-session-id": transports.get(client)!.sessionId!,
      Accept: "application/json, text/event-stream" };
    expect(await rawPost(headers, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "ask", arguments: { question: "x".repeat(1024 * 1024), purpose: "A test" } } }))).toBe(413);
    expect(await rawPost(headers, JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "submit_feedback", arguments: { message: "x".repeat(MAX_FEEDBACK_BODY) } } }))).toBe(413);
    expect(app.feedback.list()).toEqual([]);
  });
});

describe("ask over MCP", () => {
  it("returns an allowed item", async () => {
    const r = await ask(await connect("plain"), { question: "Wine?", purpose: "Book dinner" });
    expect(r.items.map((i) => i.resource)).toEqual([winesId]);
  });

  it("rejects empty purpose and oversized question", async () => {
    const c = await connect("plain");
    const calls = app.resolver.calls;
    const bad1 = await c.callTool({ name: "ask", arguments: { question: "x", purpose: "" } }).catch((e) => ({ isError: true, e }));
    const bad2 = await c.callTool({ name: "ask", arguments: { question: "x".repeat(50_000), purpose: "p" } }).catch((e) => ({ isError: true, e }));
    expect(bad1.isError).toBe(true);
    expect(bad2.isError).toBe(true);
    expect(app.resolver.calls).toBe(calls);
  });

  it("elicitation allow_once returns the value", async () => {
    const c = await connect("claude-code", async (p) => ({
      action: "accept",
      content: Object.fromEntries(Object.keys(p.requestedSchema.properties).map((k) => [k, "allow_once"])),
    }));
    const r = await ask(c, { question: "DOB?", purpose: "Tax form" });
    expect(r.items.map((i) => i.resource).sort()).toEqual([dobId, winesId].sort());
  });

  it("allow_once prompts again on the next request and creates no rule", async () => {
    let prompts = 0;
    const c = await connect("claude-code", async () => (prompts++, { action: "accept", content: { person_dob: "allow_once" } }));
    await ask(c, { question: "DOB?", purpose: "Tax form" });
    const r = await ask(c, { question: "DOB?", purpose: "Tax form" });
    expect(prompts).toBe(2);
    expect(r.items.some((i) => i.resource === dobId)).toBe(true);
    expect(app.rules.list()).toEqual([]);
  });

  it("the approval form offers only allow_once and deny", async () => {
    let schema: unknown;
    const c = await connect("claude-code", async (p) => (schema = p.requestedSchema, { action: "decline" }));
    await ask(c, { question: "DOB?", purpose: "Tax form" });
    expect(JSON.stringify(schema)).not.toMatch(/always/i);
    expect(JSON.stringify(schema)).toContain("allow_once");
  });

  it("decline denies the item", async () => {
    const c = await connect("claude-code", async () => ({ action: "decline" }));
    const r = await ask(c, { question: "DOB?", purpose: "Tax form" });
    expect(r.items.map((i) => i.resource)).toEqual([winesId]);
    expect(r.pending).toBeNull();
  });

  it("timeout returns pending; check_request later returns the value", async () => {
    const never = await connect("claude-fast", () => new Promise(() => {}));
    const r = await ask(never, { question: "DOB?", purpose: "Tax form" });
    expect(r.pending?.request_id).toMatch(/^req_/);
    const yes = await connect("claude-fast", async () => ({ action: "accept", content: { person_dob: "allow_once" } }));
    const later = await ask(yes, { request_id: r.pending!.request_id }, "check_request");
    expect(later.items.map((i) => i.resource)).toEqual([dobId]);
  });

  it("chat fallback: pending, then approve_request returns the value", async () => {
    const c = await connect("codex");
    const r = await ask(c, { question: "DOB?", purpose: "Tax form" });
    expect(r.pending?.message).toContain("approve_request");
    const ok = await ask(c, { request_id: r.pending!.request_id, decision: "allow_once" }, "approve_request");
    expect(ok.items.map((i) => i.resource)).toEqual([dobId]);
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ approval_path: "chat", weak: true });
  });

  it("no elicitation and no chat approval: the item is not returned", async () => {
    const r = await ask(await connect("plain"), { question: "DOB?", purpose: "Tax form" });
    expect(r.items.map((i) => i.resource)).toEqual([winesId]);
    expect(r.pending).toBeNull();
  });

  it("resolver_unavailable passes through", async () => {
    app.resolver.fail = true;
    const r = await ask(await connect("plain"), { question: "Wine?", purpose: "Dinner" });
    expect(r.status).toBe("resolver_unavailable");
  });
});

const answerAll: ElicitHandler = async (params) => ({
  action: "accept", content: Object.fromEntries(Object.keys(params.requestedSchema.properties).map((key) => [key, "allow_once"])),
});
const exact = (client: Client, resource = DOB) => ask(client, { resource, purpose: "Fill in the tax form" }, "request_data");
const unavailable = { status: "not_available", items: [], pending: null, message: null };

it.each(["decline", "cancel"] as const)("records a %s form response without request details", async (action) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const client = await connect("claude-code", async () => ({ action }));
  const result = await ask(client, { resource: DOB, purpose: "private-purpose-marker" }, "request_data");
  expect(result).toEqual(unavailable);
  const output = log.mock.calls.map((args) => args.join(" ")).join("\n");
  expect(output).toContain('"event":"form_requested"');
  expect(output).toContain(`"action":"${action}"`);
  expect(output).not.toContain("private-purpose-marker");
  expect(output).not.toContain(DOB);
  expect(output).not.toContain(tokens["claude-code"]);
});

it("records the form error code without its sensitive message or data", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const client = await connect("claude-code", async () => {
    throw new McpError(-32602, "private-error-marker", { secret: "private-data-marker" });
  });
  expect(await exact(client)).toEqual(unavailable);
  const output = log.mock.calls.map((args) => args.join(" ")).join("\n");
  expect(output).toContain('"event":"form_error"');
  expect(output).toContain('"code":-32602');
  expect(output).not.toContain("private-error-marker");
  expect(output).not.toContain("private-data-marker");
});

it("records accepted answer counts without form content", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const client = await connect("claude-code", async () => ({ action: "accept", content: { person_dob: "deny", unrelated: "private-form-marker" } }));
  expect(await exact(client)).toEqual(unavailable);
  const output = log.mock.calls.map((args) => args.join(" ")).join("\n");
  expect(output).toContain('"action":"accept"');
  expect(output).toContain('"deny":1');
  expect(output).not.toContain("private-form-marker");
  expect(output).not.toContain("person_dob");
});

it("supports the legacy empty elicitation capability", async () => {
  const client = await connect("claude-code", answerAll, { elicitation: {} });
  expect((await exact(client)).items.map((item) => item.resource)).toEqual([dobId]);
});

it("does not treat URL-only elicitation as form support", async () => {
  const handler = vi.fn(answerAll);
  const client = await connect("codex", handler, { elicitation: { url: {} } });
  expect((await exact(client)).pending?.message).toContain("approve_request");
  expect(handler).not.toHaveBeenCalled();
});

it("cancels the first timed-out form and resumes it once", async () => {
  let aborted = false;
  const client = await connect("claude-fast", async (_params, signal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => { aborted = true; resolve({ action: "cancel" }); }, { once: true });
  }));
  const result = await exact(client);
  expect(result.pending?.request_id).toMatch(/^req_/);
  await vi.waitFor(() => expect(aborted).toBe(true));
  const resumed = await connect("claude-fast", answerAll);
  const check = () => ask(resumed, { request_id: result.pending!.request_id }, "check_request");
  expect((await check()).items.map((item) => item.resource)).toEqual([dobId]);
  expect(await check()).toEqual(unavailable);
});

it("keeps a client-cancelled tool request pending", async () => {
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const client = await connect("claude-code", async (_params, signal) => new Promise((resolve) => {
    started.resolve();
    signal.addEventListener("abort", () => { cancelled.resolve(); resolve({ action: "cancel" }); }, { once: true });
  }));
  const abort = new AbortController();
  const call = client.callTool({ name: "request_data", arguments: { resource: DOB, purpose: "Tax form" } }, undefined, { signal: abort.signal });
  const rejected = expect(call).rejects.toThrow();
  await started.promise;
  abort.abort();
  await rejected;
  await cancelled.promise;
  const row = app.db.prepare("SELECT id FROM pending_requests ORDER BY rowid DESC LIMIT 1").get() as { id: string };
  const resumed = await connect("claude-code", answerAll);
  expect((await ask(resumed, { request_id: row.id }, "check_request")).items.map((item) => item.resource)).toEqual([dobId]);
});

it("returns only allowed items from a mixed approval form", async () => {
  app.resolver.table["vault://home/address"] = fits;
  const client = await connect("claude-code", async () => ({
    action: "accept", content: { person_dob: "allow_once", home_address: "deny" },
  }));
  const result = await ask(client, { question: "Contact details", purpose: "Tax form" });
  expect(result.items.map((item) => item.resource).sort()).toEqual([dobId, winesId].sort());
  expect(result.pending).toBeNull();
});

it("makes denied and absent resources indistinguishable over MCP", async () => {
  const client = await connect("codex");
  app.rules.setOwnerRule("codex", DOB, "deny");
  expect(await exact(client)).toEqual(await exact(client, "vault://absent/item"));
  app.resolver.table = { [DOB]: { relevance: 0.5, purposeFit: 0.9 } };
  const denied = await ask(client, { question: "Birth detail", purpose: "Tax form" });
  app.vault.clear("person_dob");
  expect(await ask(client, { question: "Birth detail", purpose: "Tax form" })).toEqual(denied);
  expect(denied).toEqual(unavailable);
});

it("does not deliver an expired request or a request under a new deny rule", async () => {
  const client = await connect("codex");
  const expired = await exact(client);
  app.db.prepare("UPDATE pending_requests SET expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", expired.pending!.request_id);
  expect(await ask(client, { request_id: expired.pending!.request_id, decision: "allow_once" }, "approve_request")).toEqual(unavailable);
  const denied = await exact(client);
  app.rules.setOwnerRule("codex", DOB, "deny");
  expect(await ask(client, { request_id: denied.pending!.request_id, decision: "allow_once" }, "approve_request")).toEqual(unavailable);
});

it("checks pending request ownership on both chat tools", async () => {
  tokens.other = app.agents.add("other", { chatApproval: true }).token;
  const owner = await connect("codex");
  const other = await connect("other");
  const result = await exact(owner);
  expect(await ask(other, { request_id: result.pending!.request_id }, "check_request")).toEqual(unavailable);
  expect(await ask(other, { request_id: result.pending!.request_id, decision: "allow_once" }, "approve_request")).toEqual(unavailable);
  expect((await ask(owner, { request_id: result.pending!.request_id, decision: "allow_once" }, "approve_request")).items).toHaveLength(1);
});

it("binds a session to its agent and token", async () => {
  const client = await connect("plain");
  const sid = transports.get(client)!.sessionId!;
  const headers = { Authorization: `Bearer ${tokens.codex}`, "mcp-session-id": sid, Accept: "application/json, text/event-stream" };
  expect(await rawPost(headers)).toBe(403);
  app.agents.remove("plain");
  const replacement = app.agents.add("plain").token;
  expect(await rawPost({ ...headers, Authorization: `Bearer ${replacement}` })).toBe(403);
  expect(await rawPost({ ...headers, Authorization: `Bearer ${tokens.plain}` })).toBe(401);
});

it("blocks a revoked token while its approval form is open", async () => {
  const client = await connect("claude-fast", async (params) => {
    app.agents.remove("claude-fast");
    return answerAll(params, new AbortController().signal);
  });
  expect(await exact(client)).toEqual(unavailable);
  expect(app.rules.list().filter((rule) => rule.source === "grant")).toHaveLength(0);
});

it("rejects foreign origins, malformed JSON, and oversized bodies", async () => {
  const headers = { Authorization: `Bearer ${tokens.plain}`, Accept: "application/json, text/event-stream" };
  expect(await rawPost({ ...headers, Origin: "https://evil.example" })).toBe(403);
  expect(await rawPost(headers, "{")).toBe(400);
  expect(await rawPost(headers, JSON.stringify({ value: "x".repeat(1024 * 1024) }))).toBe(413);
});

it("does not permit unsafe bind addresses", async () => {
  for (const address of ["0.0.0.0", "192.168.1.5", "::", "8.8.8.8"]) {
    await expect(startHttp(app, { ...testConfig(), bind: ["127.0.0.1", address] }, { port: 0 })).rejects.toThrow(/Bind only/);
  }
});

it("closes a partial listener if the second bind fails", async () => {
  const { createServer } = await import("node:net");
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as import("node:net").AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  await expect(startHttp(app, { ...testConfig(), bind: ["127.0.0.1", "100.64.255.254"] }, { port })).rejects.toThrow();
  const replacement = createServer();
  await new Promise<void>((resolve, reject) => {
    replacement.once("error", reject);
    replacement.listen(port, "127.0.0.1", resolve);
  });
  await new Promise<void>((resolve) => replacement.close(() => resolve()));
});

it("keeps a disconnected client's request available for resume", async () => {
  const opened = Promise.withResolvers<void>();
  const client = await connect("claude-fast", async () => {
    opened.resolve();
    return new Promise(() => {});
  });
  const call = exact(client);
  const rejected = expect(call).rejects.toThrow();
  await opened.promise;
  await client.close();
  await rejected;
  const row = app.db.prepare("SELECT id FROM pending_requests ORDER BY rowid DESC LIMIT 1").get() as { id: string };
  const resumed = await connect("claude-fast", answerAll);
  expect((await ask(resumed, { request_id: row.id }, "check_request")).items.map((item) => item.resource)).toEqual([dobId]);
});

it("returns one approved value across concurrent HTTP checks", async () => {
  const chat = await connect("codex");
  const result = await exact(chat);
  app.pending.answer(result.pending!.request_id, { [DOB]: "allow_once" });
  const read = app.vault.read.bind(app.vault);
  vi.spyOn(app.vault, "read").mockImplementation(async (resource) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return read(resource);
  });
  const calls = await Promise.all([
    ask(chat, { request_id: result.pending!.request_id }, "check_request"),
    ask(chat, { request_id: result.pending!.request_id }, "check_request"),
  ]);
  expect(calls.flatMap((response) => response.items)).toHaveLength(1);
});

it("returns no values and no grant if the audit append fails", async () => {
  const client = await connect("claude-code", async () => ({ action: "accept", content: { person_dob: "allow_once" } }));
  const append = vi.spyOn(app.audit, "append").mockImplementation(() => { throw new Error("Simulated audit failure"); });
  expect(await exact(client)).toEqual(unavailable);
  expect(app.rules.list().filter((rule) => rule.source === "grant")).toHaveLength(0);
  append.mockRestore();
});

it("does not offer a permanent chat approval", async () => {
  const client = await connect("codex");
  const result = await exact(client);
  const response = await client.callTool({ name: "approve_request", arguments: { request_id: result.pending!.request_id, decision: "always_allow" } });
  expect(response.isError).toBe(true);
  expect(app.rules.list().filter((rule) => rule.source === "grant")).toHaveLength(0);
});
