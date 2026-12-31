import { GOOGLE_TOOLS } from "../helpers/google-tools.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHttp } from "../../src/http.js";
import { FORM_EXPERIMENTS } from "../../src/mcp/form-experiments.js";
import { makeApp, testConfig } from "../helpers.js";
import { setTimeout as delay } from "node:timers/promises";

const clients: Client[] = [];
const servers: Awaited<ReturnType<typeof startHttp>>[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await server.close();
  vi.restoreAllMocks();
});

async function fixture(options: { blockGet?: boolean; getDelayMs?: number; url?: boolean; until?: string; wait?: number } = {}) {
  const app = makeApp();
  const { token } = app.agents.add("experiment", { approvalMode: "owner" });
  const until = options.until ?? new Date(Date.now() + 60_000).toISOString();
  const http = await startHttp(app, testConfig(`form_probe_until: "${until}"\nprompt_wait_seconds: ${options.wait ?? 3}`), { port: 0 });
  servers.push(http);
  const client = new Client({ name: "experiment-test", version: "1" }, {
    capabilities: { elicitation: { form: {}, ...(options.url ? { url: {} } : {}) } },
  });
  const transport = new StreamableHTTPClientTransport(new URL(http.urls[0]!), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: async (input, init) => {
      if (init?.method === "GET") {
        if (options.blockGet) return new Response(null, { status: 405 });
        if (options.getDelayMs) await delay(options.getDelayMs, undefined, { signal: init.signal ?? undefined });
      }
      return fetch(input, init);
    },
  });
  clients.push(client);
  await client.connect(transport);
  const frames: JSONRPCMessage[] = [];
  const receive = transport.onmessage!;
  transport.onmessage = message => { frames.push(message); receive(message); };
  client.setRequestHandler(ElicitRequestSchema, async req => {
    if (req.params.mode === "url") return { action: "accept" };
    const content = Object.fromEntries(Object.entries(req.params.requestedSchema.properties).map(([key, field]) => [key,
      field.type === "boolean" ? true : field.type === "integer" || field.type === "number" ? 1 :
        "enum" in field ? field.enum![0] : "sample-secret-text",
    ]));
    return { action: "accept", content };
  });
  const call = async (id: string, progress = false) => {
    const result = await client.callTool({
      name: id === "unannotated" ? "test_form_unannotated" : "test_form_experiment",
      arguments: id === "unannotated" ? {} : { case_id: id },
      ...(progress ? { _meta: { progressToken: "fictional-progress" } } : {}),
    });
    expect(result.isError).not.toBe(true);
    return result.structuredContent!;
  };
  const catalog = async () => (await client.callTool({ name: "list_form_experiments", arguments: {} })).structuredContent as Record<string, unknown>;
  return { app, client, frames, call, catalog, until };
}

describe("form experiments", () => {
  it.each(FORM_EXPERIMENTS.filter(c => c.id !== "native_question").map(c => c.id))("executes %s without touching owner state", async id => {
    const { app, client, call, catalog } = await fixture({ url: true });
    if (id === "get_stream") await vi.waitFor(async () => expect((await catalog()).standalone_sse).toBe(true));
    const before = app.db.serialize();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await call(id, id === "progress");
    expect(result).toMatchObject({ case_id: id, status: "response", action: "accept", valid_answer: true,
      completed_steps: id === "two_steps" ? 2 : 1, negotiated_protocol: "2025-11-25" });
    expect(JSON.stringify([result, log.mock.calls])).not.toContain("sample-secret-text");
    expect(app.db.serialize()).toEqual(before);
    expect(app.resolver.calls).toBe(0);
    if (id === "unannotated") {
      expect((await client.listTools()).tools.find(t => t.name === "test_form_unannotated")?.annotations).toBeUndefined();
    }
  });

  it("omits mode on the actual wire for legacy_mode", async () => {
    const { frames, call } = await fixture();
    await call("legacy_mode");
    const frame = frames.find(f => "method" in f && f.method === "elicitation/create");
    expect(frame && "params" in frame ? frame.params : undefined).not.toHaveProperty("mode");
    expect(frame && "params" in frame ? frame.params : undefined).toHaveProperty("requestedSchema");
  });

  it("sends the no_ping form as the first server request on a fresh session", async () => {
    const { frames, call } = await fixture();
    await call("no_ping");
    const requests = frames.filter(f => "method" in f && "id" in f);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ id: 0, method: "elicitation/create" });
  });

  it("sends progress before the form", async () => {
    const { client, frames, call } = await fixture();
    await client.listTools(); // As a real client does. Without it, the first call carries tools/list_changed.
    await call("progress", true);
    const methods = frames.filter(f => "method" in f).map(f => (f as { method: string }).method);
    expect(methods).toEqual(["ping", "notifications/progress", "elicitation/create"]);
  });

  it("distinguishes missing progress, missing GET stream, and absent URL support", async () => {
    const { call } = await fixture({ blockGet: true });
    expect(await call("progress")).toMatchObject({ status: "skipped", reason: "no_progress_token" });
    expect(await call("get_stream")).toMatchObject({ status: "skipped", reason: "no_standalone_sse" });
    expect(await call("url")).toMatchObject({ status: "unsupported", declared_url_support: false });
  });

  it("waits for a delayed GET stream before sending the form", async () => {
    const { call, catalog } = await fixture({ getDelayMs: 300 });
    expect((await catalog()).standalone_sse).toBe(false);
    expect(await call("get_stream")).toMatchObject({ status: "response", action: "accept", standalone_sse: true });
  });

  it("bounds the GET stream wait by the prompt deadline", async () => {
    const { call, frames } = await fixture({ blockGet: true, wait: 0.1 });
    expect(await call("get_stream")).toMatchObject({ status: "timeout", stage: "get_stream" });
    expect(frames.some(f => "method" in f && f.method === "elicitation/create")).toBe(false);
  });

  it("stops a two-step experiment after decline", async () => {
    const { client, frames, call } = await fixture();
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "decline" }));
    expect(await call("two_steps")).toMatchObject({ action: "decline", completed_steps: 1 });
    expect(frames.filter(f => "method" in f && f.method === "elicitation/create")).toHaveLength(1);
  });

  it("keeps a native question separate from an MCP form and from approval", async () => {
    const { app, call, frames } = await fixture();
    const before = app.db.serialize();
    expect(await call("native_question")).toMatchObject({ status: "native_handoff", approval_evidence: false,
      choices: ["Blue", "Green", "Orange"] });
    expect(frames.some(f => "method" in f && f.method === "elicitation/create")).toBe(false);
    expect(app.db.serialize()).toEqual(before);
  });

  it("blocks all experiment calls after the deadline", async () => {
    const { catalog, call, until, frames } = await fixture();
    expect((await catalog()).cases).toHaveLength(18);
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(until) + 1);
    expect(await catalog()).toEqual({ status: "disabled" });
    expect(await call("text")).toMatchObject({ status: "disabled" });
    expect(await call("native_question")).toMatchObject({ status: "disabled" });
    expect(await call("unannotated")).toMatchObject({ status: "disabled" });
    expect(frames.some(f => "method" in f && f.method === "elicitation/create")).toBe(false);
  });

  it("does not advertise expired experiments", async () => {
    const { client } = await fixture({ until: new Date(Date.now() - 1000).toISOString() });
    expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual([...GOOGLE_TOOLS, "ask", "request_data", "check_request", "search_messages", "get_messages", "get_attachment", "message_digest", "submit_feedback"].sort());
  });

  it("rejects overlapping experiments and releases the slot after a timeout", async () => {
    const { client, call } = await fixture({ wait: 0.1 });
    let opened!: () => void;
    const ready = new Promise<void>(resolve => { opened = resolve; });
    client.setRequestHandler(ElicitRequestSchema, async (_req, extra) => new Promise(resolve => {
      opened();
      extra.signal.addEventListener("abort", () => resolve({ action: "cancel" }), { once: true });
    }));
    const first = call("text");
    await ready;
    expect(await call("text")).toMatchObject({ status: "busy" });
    expect(await first).toMatchObject({ status: "timeout", stage: "form" });
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "cancel" }));
    expect(await call("text")).toMatchObject({ status: "response", action: "cancel" });
  });

  it("does not accept a reply after session authority changes", async () => {
    const { app, client, call } = await fixture();
    client.setRequestHandler(ElicitRequestSchema, async () => {
      app.agents.setApprovalMode("experiment", "client");
      return { action: "accept", content: { answer: "sample" } };
    });
    expect(await call("text")).toMatchObject({ status: "disabled" });
  });
});
