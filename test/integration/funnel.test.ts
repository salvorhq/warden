import { GOOGLE_TOOLS } from "../helpers/google-tools.js";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { legacyEnabled, startFunnelProxy } from "../../src/funnel-proxy.js";
import { startHttp } from "../../src/http.js";
import type { FeedbackReceipt } from "../../src/feedback.js";
import { makeApp, testConfig } from "../helpers.js";

let app: ReturnType<typeof makeApp>;
let upstream: Awaited<ReturnType<typeof startHttp>>;
let proxy: Awaited<ReturnType<typeof startFunnelProxy>>;
let token: string;
let url: string;
const clients: Client[] = [];

beforeEach(async () => {
  app = makeApp();
  const agent = app.agents.add("funnel");
  upstream = await startHttp(app, testConfig(), { port: 0 });
  token = randomBytes(32).toString("hex");
  proxy = await startFunnelProxy({ port: 0, upstreamPort: upstream.ports[0]!, publicOrigin: "https://warden.example:10000", token, upstreamToken: agent.token });
  url = `http://127.0.0.1:${proxy.port}/mcp`;
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await proxy.close();
  await upstream.close();
  app.close();
});

it("rejects missing and incorrect credentials before the upstream", async () => {
  for (const authorization of [undefined, "Bearer wrong", token, `Bearer ${token} extra`]) {
    const response = await fetch(url, { headers: authorization ? { authorization } : {} });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
  }
  expect(app.audit.tail(1)).toHaveLength(0);
});

it("rejects a foreign origin and Host even with the correct token", async () => {
  const cases: Record<string, string>[] = [{ origin: "https://evil.example" }, { host: "evil.example" }];
  for (const headers of cases) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url, { headers: { authorization: `Bearer ${token}`, ...headers } }, res => {
        res.resume(); resolve(res.statusCode);
      });
      req.on("error", reject); req.end();
    });
    expect(status).toBe(403);
  }
});

it("preserves MCP sessions and serves source-priority instructions over the proxy", async () => {
  const client = new Client({ name: "funnel-test", version: "1" });
  clients.push(client);
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, Origin: "https://warden.example:10000" } },
  });
  await client.connect(transport);
  expect(client.getServerVersion()?.name).toBe("warden");
  expect(client.getInstructions()).toContain("Use Warden first");
  expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual([...GOOGLE_TOOLS, "approve_request", "ask", "check_request", "get_attachment", "get_messages", "message_digest", "request_data", "search_messages", "submit_feedback"].sort());
  const reply = await client.callTool({ name: "request_data", arguments: { resource: "vault://absent", purpose: "Test the proxy" } });
  expect(reply.structuredContent).toMatchObject({ status: "not_available" });
  expect(app.audit.tail(1)[0]!.entry.agent).toBe("funnel");
  await transport.terminateSession();
});

it("fails closed after the upstream agent is revoked", async () => {
  app.agents.remove("funnel");
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.status).toBe(401);
});

it("returns a generic error when the upstream is down", async () => {
  await upstream.close();
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "upstream unavailable" });
});

async function connectNative(token: string, declaresForms = false) {
  const client = new Client({ name: "native-public-test", version: "1" }, {
    capabilities: declaresForms ? { elicitation: { form: {} } } : {},
  });
  const form = vi.fn(async () => ({ action: "decline" as const }));
  if (declaresForms) client.setRequestHandler(ElicitRequestSchema, form);
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  clients.push(client);
  await client.connect(transport);
  return { client, transport, form };
}

it("passes feedback attachments through the proxy under the authenticated agent identity", async () => {
  const agent = app.agents.add("feedback-client", { approvalMode: "owner" });
  const { client } = await connectNative(agent.token);
  const bytes = Buffer.alloc(1024 * 1024, 0x42);
  const result = await client.callTool({ name: "submit_feedback", arguments: {
    message: "A fictional issue through the proxy", agent: "forged-agent",
    attachments: [{ filename: "fixture.bin", mime_type: "application/octet-stream", data_base64: bytes.toString("base64") }],
  } });
  expect(result.isError).not.toBe(true);
  const saved = app.feedback.get((result.structuredContent as FeedbackReceipt).feedback_id)!;
  expect(saved.agent).toBe("feedback-client");
  expect(app.feedback.attachment(saved.attachments[0]!.id)!.data.equals(bytes)).toBe(true);
  expect(app.audit.tail(1)[0]!.entry.agent).toBe("feedback-client");
});

it("preserves separate public identities, approvals, sessions, and audit entries", async () => {
  const dob = "vault://person/dob";
  app.resolver.table[dob] = { relevance: 0.95, purposeFit: 0.95 };
  const grok = app.agents.add("grok-bot", { approvalMode: "owner" });
  const claude = app.agents.add("claude-code", { approvalMode: "owner" });
  const one = await connectNative(grok.token);
  const two = await connectNative(claude.token);
  expect((await one.client.listTools()).tools.map(tool => tool.name)).not.toContain("approve_request");
  const reply = (await one.client.callTool({ name: "ask", arguments: { question: "When was Alex born?", purpose: "Test a fictional tax form" } })).structuredContent as Record<string, unknown>;
  expect(reply.items).toEqual([]);
  const pending = reply.pending as { request_id: string };
  expect(pending.request_id).toBeTruthy();
  expect(one.form).not.toHaveBeenCalled();
  const wrongSession = await fetch(url, { method: "DELETE", headers: {
    Authorization: `Bearer ${claude.token}`, "Mcp-Session-Id": one.transport.sessionId!,
  } });
  expect(wrongSession.status).toBe(403);
  const denied = await two.client.callTool({ name: "check_request", arguments: { request_id: pending.request_id } });
  expect(denied.structuredContent).toMatchObject({ status: "not_available", items: [], pending: null });
  const forged = await one.client.callTool({ name: "approve_request", arguments: { request_id: pending.request_id, decision: "allow_once" } });
  expect(forged.isError).toBe(true);
  app.owner.decide(pending.request_id, "allow_once");
  const allowed = await one.client.callTool({ name: "check_request", arguments: { request_id: pending.request_id } });
  expect(allowed.structuredContent).toMatchObject({ items: [{ resource: "person/dob", value: "1980-02-29" }], pending: null });
  const again = await one.client.callTool({ name: "check_request", arguments: { request_id: pending.request_id } });
  expect(again.structuredContent).toMatchObject({ status: "not_available", items: [], pending: null });
  expect(app.audit.tail(20).map(row => row.entry.agent)).toContain("claude-code");
  expect(app.audit.tail(1)[0]!.entry.agent).toBe("grok-bot");
  expect(app.audit.verify()).toEqual({ ok: true });
});

it("rotates one public token without affecting another client or shared access", async () => {
  const first = app.agents.add("grok-bot");
  const second = app.agents.add("claude-code");
  const one = await connectNative(first.token);
  const two = await connectNative(second.token);
  const next = app.agents.rotate(first.agent.id);
  for (const revoked of [first.token, `wdn_${"x".repeat(43)}`]) {
    expect((await fetch(url, { headers: { Authorization: `Bearer ${revoked}` } })).status).toBe(401);
  }
  // A new credential cannot adopt an old session, even for the same agent.
  expect((await fetch(url, { method: "DELETE", headers: {
    Authorization: `Bearer ${next}`, "Mcp-Session-Id": one.transport.sessionId!,
  } })).status).toBe(403);
  expect((await two.client.listTools()).tools.length).toBe(9 + GOOGLE_TOOLS.length);
  await connectNative(next);
  await connectNative(token);
  app.agents.remove(first.agent.id);
  expect((await fetch(url, { headers: { Authorization: `Bearer ${next}` } })).status).toBe(401);
  expect((await two.client.listTools()).tools.length).toBe(9 + GOOGLE_TOOLS.length);
});

it("revokes a replaced shared token while native credentials remain valid", async () => {
  const native = app.agents.add("native-client");
  const backend = app.agents.rotate("funnel");
  const old = token;
  token = randomBytes(32).toString("hex");
  const port = proxy.port;
  await proxy.close();
  proxy = await startFunnelProxy({ port, upstreamPort: upstream.ports[0]!, publicOrigin: "https://warden.example:10000", token, upstreamToken: backend });
  expect((await fetch(url, { headers: { Authorization: `Bearer ${old}` } })).status).toBe(401);
  await connectNative(token);
  await connectNative(native.token);
});

// beforeEach builds a new app, upstream and proxy for each test, so a restart here does not leak into other tests.
async function restartProxy(legacyToken?: boolean, withToken = true) {
  const port = proxy.port;
  await proxy.close();
  proxy = await startFunnelProxy({
    port, upstreamPort: upstream.ports[0]!, publicOrigin: "https://warden.example:10000",
    token: withToken ? token : undefined, legacyToken, upstreamToken: app.agents.rotate("funnel"),
  });
}

it("accepts the shared token by default (legacy)", async () => {
  const { client } = await connectNative(token);
  await client.callTool({ name: "request_data", arguments: { resource: "vault://absent", purpose: "Test legacy" } });
  expect(app.audit.tail(1)[0]!.entry.agent).toBe("funnel");
});

it("rejects the shared token with 401 when legacyToken is false", async () => {
  await restartProxy(false);
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "unauthorized" });
  expect(app.audit.tail(1)).toHaveLength(0);
});

it("starts without a shared token when legacyToken is false", async () => {
  await restartProxy(false, false);
  expect((await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
  await expect(startFunnelProxy({ port: 0, upstreamPort: upstream.ports[0]!, publicOrigin: "https://warden.example:10000", upstreamToken: "wdn_" + "a".repeat(43) }))
    .rejects.toThrow("Invalid proxy token format.");
});

// main() maps funnel.json through legacyEnabled(); only the JSON value false retires the shared token.
for (const legacyToken of ["false", 0, null]) {
  it(`keeps the shared token for a malformed legacyToken (${JSON.stringify(legacyToken)})`, async () => {
    expect(legacyEnabled({ legacyToken })).toBe(true);
    await restartProxy(legacyEnabled({ legacyToken }));
    const { client } = await connectNative(token);
    await client.callTool({ name: "request_data", arguments: { resource: "vault://absent", purpose: "Test malformed" } });
    expect(app.audit.tail(1)[0]!.entry.agent).toBe("funnel");
  });
}

for (const config of [{}, { legacyToken: true }]) {
  it(`accepts the shared token again after rollback to ${JSON.stringify(config)}`, async () => {
    await restartProxy(legacyEnabled({ legacyToken: false }));
    expect((await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    await restartProxy(legacyEnabled(config));
    const { client } = await connectNative(token);
    await client.callTool({ name: "request_data", arguments: { resource: "vault://absent", purpose: "Test rollback" } });
    expect(app.audit.tail(1)[0]!.entry.agent).toBe("funnel");
  });
}

for (const legacyToken of [undefined, false]) {
  it(`attributes a per-agent token to grok-bot (legacyToken ${legacyToken})`, async () => {
    if (legacyToken === false) await restartProxy(false);
    const grok = app.agents.add("grok-bot");
    const { client } = await connectNative(grok.token);
    await client.callTool({ name: "request_data", arguments: { resource: "vault://absent", purpose: "Test attribution" } });
    expect(app.audit.tail(1)[0]!.entry.agent).toBe("grok-bot");
  });
}
