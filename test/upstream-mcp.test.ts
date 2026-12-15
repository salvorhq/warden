import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { compareFingerprint, fingerprintTools, UpstreamError, UpstreamMcp, UpstreamToolNotFoundError } from "../src/upstream/mcp.js";
import { startFakeMcp } from "./helpers/fake-mcp.js";

let fake: Awaited<ReturnType<typeof startFakeMcp>> | undefined;
afterEach(async () => { await fake?.close(); fake = undefined; });

const tools = (extraArg = false) => (server: import("@modelcontextprotocol/sdk/server/mcp.js").McpServer, calls: string[]) => {
  server.registerTool("read_it", { inputSchema: { id: z.string(), ...(extraArg ? { more: z.string().optional() } : {}) }, outputSchema: { value: z.string() } },
    async ({ id }) => { calls.push(`read_it:${id}`); return { content: [{ type: "text", text: "" }], structuredContent: { value: `v-${id}` } }; });
  server.registerTool("delete_it", { inputSchema: { id: z.string() } }, async ({ id }) => { calls.push(`delete_it:${id}`); return { content: [] }; });
};

describe("UpstreamMcp", () => {
  it("calls an allowlisted tool with the bearer token", async () => {
    fake = await startFakeMcp(tools(), { token: "tok-1" });
    const up = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "tok-1", refresh: async () => {} });
    expect(await up.call("read_it", { id: "a" })).toEqual({ value: "v-a" });
    expect(fake.tokens.every((t) => t === "tok-1")).toBe(true);
  });

  it("never calls a tool outside the allowlist", async () => {
    fake = await startFakeMcp(tools());
    const up = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "t", refresh: async () => {} });
    await expect(up.call("delete_it", { id: "a" })).rejects.toBeInstanceOf(UpstreamError);
    expect(fake.calls).toEqual([]);
  });

  it("refreshes once after a 401", async () => {
    let current = "old";
    fake = await startFakeMcp(tools(), { token: (t) => t === "new" });
    const up = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => current, refresh: async () => { current = "new"; } });
    expect(await up.call("read_it", { id: "b" })).toEqual({ value: "v-b" });
  });

  it("fingerprints names and schemas, not descriptions", async () => {
    fake = await startFakeMcp(tools());
    const up = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "t", refresh: async () => {} });
    const first = await up.fingerprint();
    expect(Object.keys(first.tools).sort()).toEqual(["delete_it", "read_it"]);
    expect(compareFingerprint(first, first, ["read_it"])).toEqual({ changed: false, blocked: [] });
    await fake.close();
    fake = await startFakeMcp(tools(true));
    const second = await new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "t", refresh: async () => {} }).fingerprint();
    expect(compareFingerprint(first, second, ["read_it"])).toEqual({ changed: true, blocked: ["read_it"] });
    const onlyOther = fingerprintTools([{ name: "read_it", inputSchema: {} }, { name: "new_tool", inputSchema: {} }]);
    const base = fingerprintTools([{ name: "read_it", inputSchema: {} }]);
    expect(compareFingerprint(base, onlyOther, ["read_it"])).toEqual({ changed: true, blocked: [] });
  });
});

it("rejects malformed result text instead of returning an empty object", async () => {
  fake = await startFakeMcp((server) => {
    server.registerTool("read_it", { inputSchema: {} }, async () => ({ content: [{ type: "text", text: "not JSON" }] }));
  });
  const upstream = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "fake", refresh: async () => {} });
  await expect(upstream.call("read_it", {})).rejects.toBeInstanceOf(UpstreamError);
});

it("does not expose upstream error text as the public error message", async () => {
  fake = await startFakeMcp((server) => {
    server.registerTool("read_it", { inputSchema: {} }, async () => ({ isError: true, content: [{ type: "text", text: "503 fictional confidential content" }] }));
  });
  const upstream = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "fake", refresh: async () => {} });
  await expect(upstream.call("read_it", {})).rejects.toMatchObject({ status: undefined, message: "The upstream tool failed." });
});

it("retries a quota error once and follows the bounded retry delay", async () => {
  fake = await startFakeMcp(tools());
  let intercepted = false;
  const upstream = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "fake", refresh: async () => {},
    fetchImpl: async (input, init) => {
      if (!intercepted) { intercepted = true; return new Response("quota", { status: 429, headers: { "retry-after": "0" } }); }
      return fetch(input, init);
    } });
  expect(await upstream.call("read_it", { id: "a" })).toEqual({ value: "v-a" });
  const { retryAfterMillis } = await import("../src/upstream/mcp.js");
  expect(retryAfterMillis("99")).toBe(2000);
  expect(retryAfterMillis("0")).toBe(0);
  expect(retryAfterMillis("invalid")).toBe(1000);
  expect(retryAfterMillis(new Date(Date.now() + 60_000).toUTCString())).toBe(2000);
});

it("keeps initialization and tool transport 404 separate from a typed tool error", async () => {
  fake = await startFakeMcp(tools());
  for (const stage of ["initialize", "tools/call"]) {
    const upstream = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "fake", refresh: async () => {},
      fetchImpl: async (input, init) => {
        const method = typeof init?.body === "string" ? JSON.parse(init.body).method : undefined;
        if (method === stage) return new Response("Missing endpoint or session", { status: 404 });
        return fetch(input, init);
      } });
    const error = await upstream.call("read_it", { id: "a" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(error).not.toBeInstanceOf(UpstreamToolNotFoundError);
    expect(error).toMatchObject({ status: 404, message: "Upstream request failed." });
  }
});

it("does not infer a tool status from prose or JSON inside text", async () => {
  let text = "";
  fake = await startFakeMcp((server) => {
    server.registerTool("read_it", { inputSchema: {} }, async () => ({ isError: true, content: [{ type: "text", text }] }));
  });
  const upstream = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "fake", refresh: async () => {} });
  for (const value of ["Request 404 failed: HTTP 503 service unavailable", "404 NOT_FOUND", '{"error":{"code":404,"status":"NOT_FOUND"}}']) {
    text = value;
    const error = await upstream.call("read_it", {}).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(UpstreamToolNotFoundError);
    expect(error).toMatchObject({ status: undefined, message: "The upstream tool failed." });
  }
});

it("recognizes only an explicit structured not-found result from this tool", async () => {
  let structuredContent: Record<string, unknown> = { error: { code: 404, status: "NOT_FOUND" } };
  fake = await startFakeMcp((server) => {
    server.registerTool("read_it", { inputSchema: {} }, async () => ({ isError: true, content: [{ type: "text", text: "private error detail" }], structuredContent }));
  });
  const upstream = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "fake", refresh: async () => {} });
  await expect(upstream.call("read_it", {})).rejects.toMatchObject({ tool: "read_it", status: undefined, name: "UpstreamToolNotFoundError" });
  for (const error of [{ code: 404, status: "UNAVAILABLE" }, { code: "404", status: "NOT_FOUND" },
    { code: 404, status: "NOT_FOUND", details: [{ "@type": "type.googleapis.com/google.rpc.ResourceInfo", resourceName: "x" }] }]) {
    structuredContent = { error };
    const result = await upstream.call("read_it", {}).catch((e: unknown) => e);
    expect(result).not.toBeInstanceOf(UpstreamToolNotFoundError);
    expect(result).toMatchObject({ message: "The upstream tool failed." });
  }
});
