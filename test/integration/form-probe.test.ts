import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHttp } from "../../src/http.js";
import { makeApp, testConfig } from "../helpers.js";

const clients: Client[] = [];
const servers: Awaited<ReturnType<typeof startHttp>>[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const s of servers.splice(0)) await s.close();
  vi.restoreAllMocks();
});

async function fixture(options: { until?: string; wait?: number; forms?: boolean } = {}) {
  const app = makeApp();
  const { token } = app.agents.add("probe", { approvalMode: "owner" });
  const until = options.until ?? new Date(Date.now() + 60_000).toISOString();
  const http = await startHttp(app, testConfig(
    `form_probe_until: "${until}"\nprompt_wait_seconds: ${options.wait ?? 1}`,
  ), { port: 0 });
  servers.push(http);
  const client = new Client({ name: "form-probe-test", version: "1" }, {
    capabilities: options.forms === false ? {} : { elicitation: { form: {} } },
  });
  const transport = new StreamableHTTPClientTransport(new URL(http.urls[0]!), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  clients.push(client);
  await client.connect(transport);
  const call = async (variant = "boolean") => {
    const result = await client.callTool({ name: "test_approval_form", arguments: { variant } });
    expect(result.isError).not.toBe(true);
    return result.structuredContent!;
  };
  return { app, client, call, until };
}

describe("fictional form probe", () => {
  it("compares three schemas over HTTP without changing owner state or calling the resolver", async () => {
    const { app, client, call } = await fixture();
    const before = app.db.serialize();
    const properties: unknown[] = [];
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      if (req.params.mode === "url") throw new Error("Unexpected URL form");
      const field = req.params.requestedSchema.properties.decision!;
      properties.push(field);
      return { action: "accept", content: { decision: field.type === "boolean" ? false : "allow_once" } };
    });
    for (const variant of ["boolean", "enum", "oneof"]) {
      expect(await call(variant)).toMatchObject({ variant, status: "response", action: "accept",
        valid_answer: true, declared_form_support: true, answer: variant === "boolean" ? false : "allow_once" });
    }
    expect(properties[0]).toMatchObject({ type: "boolean" });
    expect(properties[1]).toMatchObject({ enum: ["allow_once", "deny"] });
    expect(properties[2]).toMatchObject({ oneOf: [{ const: "allow_once" }, { const: "deny" }] });
    expect(app.db.serialize()).toEqual(before);
    expect(app.resolver.calls).toBe(0);
    expect(app.agents.get("probe")?.approval_mode).toBe("owner");
  });

  it.each(["decline", "cancel"] as const)("reports %s without changing it to a timeout", async (action) => {
    const { client, call } = await fixture();
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action }));
    expect(await call()).toMatchObject({ status: "response", action });
  });

  it("reports protocol errors without error text or response content", async () => {
    const { client, call } = await fixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    client.setRequestHandler(ElicitRequestSchema, async () => { throw new McpError(-32602, "secret-error-text"); });
    const result = await call();
    expect(result).toMatchObject({ status: "error", stage: "form", code: -32602 });
    expect(JSON.stringify([result, log.mock.calls])).not.toContain("secret-error-text");
  });

  it("does not echo fields outside the fixed answer choices", async () => {
    const { client, call } = await fixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    client.setRequestHandler(ElicitRequestSchema, async () => ({
      action: "accept", content: { decision: true, unexpected: "secret-response-text" },
    }));
    const result = await call();
    expect(result).toMatchObject({ action: "accept", answer: true });
    expect(JSON.stringify([result, log.mock.calls])).not.toContain("secret-response-text");
  });

  it("reports a timeout and cancels the form", async () => {
    const { client, call } = await fixture({ wait: 0.1 });
    let cancelled = false;
    client.setRequestHandler(ElicitRequestSchema, async (_req, extra) => new Promise(resolve => {
      extra.signal.addEventListener("abort", () => { cancelled = true; resolve({ action: "cancel" }); }, { once: true });
    }));
    expect(await call()).toMatchObject({ status: "timeout", stage: "form" });
    await vi.waitFor(() => expect(cancelled).toBe(true));
  });

  it("reports absent form support without a prompt", async () => {
    const { call } = await fixture({ forms: false });
    expect(await call()).toMatchObject({ status: "unsupported", declared_form_support: false });
  });

  it("does not advertise an expired probe", async () => {
    const { client } = await fixture({ until: new Date(Date.now() - 1000).toISOString() });
    expect((await client.listTools()).tools.map(t => t.name)).not.toContain("test_approval_form");
  });

  it("checks expiry again on a session that already listed the probe", async () => {
    const { client, call, until } = await fixture();
    expect((await client.listTools()).tools.map(t => t.name)).toContain("test_approval_form");
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(until) + 1);
    expect(await call()).toMatchObject({ status: "disabled" });
  });

  it("rejects an answer after session authority changes", async () => {
    const { app, client, call } = await fixture();
    client.setRequestHandler(ElicitRequestSchema, async () => {
      app.agents.setApprovalMode("probe", "client");
      return { action: "accept", content: { decision: true } };
    });
    expect(await call()).toMatchObject({ status: "unauthorized" });
  });
});
