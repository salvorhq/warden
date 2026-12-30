/**
 * HAR-136 review round 1, M1: a Cloudflare Worker refuses code generation from strings. This file refuses it too, before
 * any import, so a library that finds this out one time finds it out here as in a Worker.
 */
import { describe, expect, it, vi } from "vitest";

const codegen = vi.hoisted(() => {
  const attempts: string[] = [];
  const refuse = (_target: unknown, ...rest: unknown[]): never => {
    attempts.push(String((rest.at(-1) as unknown[] | undefined)?.at?.(-1) ?? "").slice(0, 80));
    throw new EvalError("Code generation from strings disallowed for this context");
  };
  globalThis.Function = new Proxy<FunctionConstructor>(Function, { construct: refuse, apply: (target, _self, args) => refuse(target, args) });
  return { attempts };
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { fingerprintTools, UpstreamMcp } from "../src/upstream/mcp.js";

const TOOLS = ["read_it", "other"].map((name) => ({ name, inputSchema: { type: "object" as const },
  outputSchema: { type: "object" as const, properties: { value: { type: "string" } }, required: ["value"] } }));
const server = (tools: unknown[] = TOOLS): typeof fetch => async (_url, init) => {
  if (init?.method !== "POST") return new Response(null, { status: 405 });
  const m = JSON.parse(String(init.body)) as { id?: number; method: string; params?: { protocolVersion?: string; cursor?: string } };
  if (m.id === undefined) return new Response(null, { status: 202 });
  const result = m.method === "initialize" ? { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } }
    // Two pages, one tool on each.
    : m.method === "tools/list" ? m.params?.cursor ? { tools: tools.slice(1) } : { tools: tools.slice(0, 1), nextCursor: "p2" }
    : { content: [], structuredContent: { value: "v" } };
  return Response.json({ jsonrpc: "2.0", id: m.id, result });
};
const upstream = (fetchImpl: typeof fetch) => new UpstreamMcp({ url: "https://mcp.example/mcp", allowlist: ["read_it"], bearer: async () => "t", refresh: async () => {}, fetchImpl });

describe("UpstreamMcp without code generation from strings", () => {
  it("lists tools with an output schema, keeps the output schema in the fingerprint, and calls a tool", async () => {
    codegen.attempts.length = 0;
    const u = upstream(server());
    expect(await u.fingerprint()).toEqual(fingerprintTools(TOOLS));
    const changed = TOOLS.map((t) => ({ ...t, outputSchema: { ...t.outputSchema, required: [] } }));
    expect((await upstream(server(changed)).fingerprint()).tools.read_it).not.toBe(fingerprintTools(TOOLS).tools.read_it);
    // The check and the call on one session, as the connectors do it.
    expect(await u.session(async (s) => { await s.fingerprint(); return s.call("read_it", {}, () => () => {}); })).toEqual({ value: "v" });
    // Zod asks one time if it may generate code, and does not when it may not. Ajv must not ask at all.
    expect(codegen.attempts.filter((a) => a !== "")).toEqual([]);
  });

  it("still refuses a tool list that does not fit the protocol", async () => {
    await expect(upstream(server([{ name: "read_it" }, TOOLS[1]])).fingerprint()).rejects.toThrow("Upstream request failed.");
  });

  it("guard: listTools() of the SDK client fails here", async () => {
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL("https://mcp.example/mcp"), { fetch: server() }));
    await expect(client.listTools()).rejects.toThrow("Code generation from strings");
  });
});
