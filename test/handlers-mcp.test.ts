import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, watch, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalBearerAuthenticator } from "../src/adapters/auth/local-bearer.js";
import { buildApp, type App, type AppOptions } from "../src/app.js";
import { createMcpFetchHandler, type McpFetchDeps } from "../src/handlers/mcp.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { ToolSet, type ToolSource } from "../src/mcp/tool-set.js";
import { LOCAL_TENANT, NotCurrentError, type Authenticator, type Principal } from "../src/ports/auth.js";
import { HOSTED } from "../src/ports/profile.js";
import { McpOriginPolicy } from "../src/transports/origin.js";
import { FICTIONAL, makeApp, noGoogleFetch, StubResolver, tempDb, testConfig } from "./helpers.js";
import { MemoryNotionSource, ROADMAP } from "./helpers/fake-notion.js";

const HOST = "warden.example";
const BASE = `https://${HOST}`;
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const LIST = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const ASK = (id: number, question = "When was Alex born?") =>
  ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "ask", arguments: { question, purpose: "A fictional test" } } });

// fs.watch passes through to the real one. The V24 test replaces one call with a controlled watcher.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, watch: vi.fn(real.watch) };
});

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

/** A tenant: its own in-memory database, agents and tokens, and a handler that serves only this context. */
function tenantOf(tenant: string, table: StubResolver["table"] = {}, extra: Partial<McpFetchDeps> = {}, options: AppOptions = {}) {
  const app = makeApp(table, undefined, options);
  const tokens = new Map<string, string>();
  // The local adapter proves the token. This wrapper gives the principal the tenant of this context, as a hosted
  // assertion does. assertCurrent also checks the tenant.
  const local = new LocalBearerAuthenticator(app.agents);
  const authenticator: Authenticator = {
    challenge: "Bearer realm=\"warden\"",
    authenticate: async (credential) => {
      const principal = await local.authenticate(credential);
      return principal && { ...principal, tenant };
    },
    assertCurrent: (principal) => {
      if (principal.tenant !== tenant) throw new NotCurrentError();
      local.assertCurrent({ ...principal, tenant: LOCAL_TENANT });
    },
  };
  const handler = createMcpFetchHandler({ app, config: testConfig(), tenant, authenticator,
    originPolicy: new McpOriginPolicy(new Set([HOST]), { scheme: "https" }), ...extra });
  const agent = (id: string, opts?: Parameters<App["agents"]["add"]>[1]) => { const { token } = app.agents.add(id, opts); tokens.set(id, token); return token; };
  return { app, handler, agent, tokens, authenticator };
}

function post(body: unknown, headers: Record<string, string> = {}, init: RequestInit & { path?: string } = {}): Request {
  const request = new Request(`${BASE}${init.path ?? "/mcp"}`, {
    method: init.method ?? "POST",
    headers: { host: HOST, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: init.body !== undefined ? init.body : body === undefined ? undefined : JSON.stringify(body),
    ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);
  // The signal goes on the Request itself: undici follows a given init signal only through a WeakRef, which a GC can drop.
  if (init.signal) Object.defineProperty(request, "signal", { value: init.signal });
  return request;
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const errorOf = async (response: Response) => ((await response.json()) as { error: { message: string } }).error.message;
const toolNames = async (response: Response) => ((await response.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
const askText = async (response: Response) => ((await response.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;

describe("createMcpFetchHandler: the stateless MCP endpoint (hosted plan S4, S5)", () => {
  it("answers initialize, tools/list and tools/call, each on its own, with no Mcp-Session-Id", async () => {
    const t = tenantOf("t1", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    const token = t.agent("codex", { approvalMode: "owner" });
    const init = await t.handler(post(INIT, bearer(token)));
    expect(init.status).toBe(200);
    expect(init.headers.get("content-type")).toBe("application/json");
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("warden");
    // No initialize before: stateless accepts it.
    const list = await t.handler(post(LIST, bearer(token)));
    expect(list.status).toBe(200);
    expect(list.headers.get("mcp-session-id")).toBeNull();
    expect(await toolNames(list)).toContain("ask");
    const call = await t.handler(post(ASK(3), { ...bearer(token), "mcp-protocol-version": "2025-06-18" }));
    expect(call.status).toBe(200);
    expect(await askText(call)).toContain("status");
    // A notification has no answer: 202 and no body.
    const note = await t.handler(post({ jsonrpc: "2.0", method: "notifications/initialized" }, bearer(token)));
    expect(note.status).toBe(202);
  });

  it("ignores an incoming Mcp-Session-Id: no table exists, and the answer is the same with any value", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    for (const sid of ["unknown-session", "", "a".repeat(300)]) {
      const r = await t.handler(post(LIST, { ...bearer(token), "mcp-session-id": sid }));
      expect(r.status).toBe(200);
      expect(r.headers.get("mcp-session-id")).toBeNull();
      expect(await toolNames(r)).toContain("ask");
    }
  });

  it("works with the SDK client: connect, list and call, with GET refused as the client expects", async () => {
    const t = tenantOf("t1", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    const token = t.agent("codex", { approvalMode: "owner" });
    const seen: string[] = [];
    const fetchLike = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set("host", HOST);
      seen.push(request.method);
      return t.handler(new Request(request.url, { method: request.method, headers, body: request.body, signal: request.signal, duplex: "half" } as RequestInit));
    };
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { fetch: fetchLike, requestInit: { headers: bearer(token) } });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain("ask");
    const result = await client.callTool({ name: "ask", arguments: { question: "When was Alex born?", purpose: "A fictional test" } });
    expect(JSON.stringify(result)).toContain("status");
    expect(transport.sessionId).toBeUndefined();
    await client.close();
    expect(seen.every((method) => method === "POST" || method === "GET" || method === "DELETE")).toBe(true);
  });

  it("two sequential requests are independent, and a request after a failed request works", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    expect((await t.handler(post(undefined, bearer(token), { body: "{not json" }))).status).toBe(400);
    const a = await t.handler(post(LIST, bearer(token)));
    const b = await t.handler(post({ ...LIST, id: 2 }, bearer(token)));
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await toolNames(a)).toEqual(await toolNames(b));
  });

  it("GET and DELETE get 405 with an Allow header and a JSON-RPC error body", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    for (const method of ["GET", "DELETE", "PUT"]) {
      const r = await t.handler(post(undefined, { ...bearer(token), accept: "text/event-stream" }, { method }));
      expect(r.status).toBe(405);
      expect(r.headers.get("allow")).toBe("POST");
      expect(await r.json()).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: "method not allowed" }, id: null });
    }
  });

  it("a wrong path gets 404, and /warden is an exact alias of /mcp", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    for (const path of ["/", "/mcp/", "/MCP", "/wardens", "/mcp/x", "/oauth/google/callback"]) {
      const r = await t.handler(post(LIST, bearer(token), { path }));
      expect([path, r.status, await errorOf(r)]).toEqual([path, 404, "not found"]);
    }
    expect((await t.handler(post(LIST, bearer(token), { path: "/warden" }))).status).toBe(200);
  });

  it("refuses a bad Host and a bad Origin before the Authenticator runs", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    const spy = vi.spyOn(t.authenticator, "authenticate");
    for (const [headers, message] of [
      [{ host: "evil.example" }, "host not allowed"],
      [{ host: `${HOST}:444` }, "host not allowed"],
      [{ origin: "https://evil.example" }, "origin not allowed"],
      [{ origin: `http://${HOST}` }, "origin not allowed"],
      [{ origin: "null" }, "origin not allowed"],
    ] as Array<[Record<string, string>, string]>) {
      const r = await t.handler(post(INIT, { ...bearer(token), ...headers }));
      expect([r.status, await errorOf(r)]).toEqual([403, message]);
    }
    expect(spy).not.toHaveBeenCalled();
    expect((await t.handler(post(INIT, { ...bearer(token), origin: BASE }))).status).toBe(200);
  });

  it("a missing, malformed or wrong credential gets 401 with the challenge and no reason", async () => {
    const t = tenantOf("t1");
    t.agent("codex");
    const wrong = `wdn_${"A".repeat(43)}`;
    for (const headers of [{}, { authorization: "" }, { authorization: "Basic abc" }, { authorization: "Bearer " }, { authorization: "Bearer nope" },
      { authorization: `Bearer ${wrong}` }, { authorization: `bearer ${wrong}` }] as Array<Record<string, string>>) {
      const r = await t.handler(post(INIT, headers));
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toBe("Bearer realm=\"warden\"");
      expect(await r.json()).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: "unauthorized" }, id: null });
    }
  });

  it("a principal that is no longer current at delivery gets no data", async () => {
    const t = tenantOf("t1", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    const token = t.agent("codex", { approvalMode: "owner" });
    t.app.rules.setOwnerRule("codex", "vault://person/dob", "allow");
    const ok = await t.handler(post(ASK(1), bearer(token)));
    expect(await askText(ok)).toContain(FICTIONAL.person_dob as string);
    // The token is rotated while the request runs: the resolver call is the window.
    const score = t.app.resolver.score.bind(t.app.resolver);
    vi.spyOn(t.app.resolver, "score").mockImplementation(async (...args) => { t.app.agents.rotate("codex"); return score(...args); });
    const late = await t.handler(post(ASK(2), bearer(token)));
    const text = late.status === 200 ? await askText(late) : await late.text();
    expect(text).not.toContain(FICTIONAL.person_dob as string);
    // The next request with the old token gets 401.
    expect((await t.handler(post(ASK(3), bearer(token)))).status).toBe(401);
  });

  it("a change of the agent's approval settings during a request also stops the delivery", async () => {
    const t = tenantOf("t1", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    const token = t.agent("codex", { approvalMode: "owner" });
    t.app.rules.setOwnerRule("codex", "vault://person/dob", "allow");
    const score = t.app.resolver.score.bind(t.app.resolver);
    vi.spyOn(t.app.resolver, "score").mockImplementation(async (...args) => { t.app.agents.setApprovalMode("codex", "client"); return score(...args); });
    const r = await t.handler(post(ASK(1), bearer(token)));
    expect(await r.text()).not.toContain(FICTIONAL.person_dob as string);
  });

  it("an oversize body gets 413: a large Content-Length, and a streamed body with no Content-Length", async () => {
    const t = tenantOf("t1", {}, { limits: { maxBodyBytes: 1000, maxFeedbackBodyBytes: 1000 } });
    const token = t.agent("codex");
    const big = JSON.stringify({ ...LIST, pad: "x".repeat(2000) });
    const declared = await t.handler(post(undefined, { ...bearer(token), "content-length": String(big.length) }, { body: big }));
    expect([declared.status, await errorOf(declared)]).toEqual([413, "body too large"]);
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; controller.enqueue(new TextEncoder().encode("x".repeat(400))); },
      cancel() { cancelled = true; },
    });
    const streamed = await t.handler(post(undefined, bearer(token), { body: stream }));
    expect([streamed.status, await errorOf(streamed)]).toEqual([413, "body too large"]);
    // The read stopped at the limit: it did not pull the whole (endless) stream.
    expect(pulled).toBeLessThan(10);
    expect(cancelled).toBe(true);
  });

  it("keeps the submit_feedback exception of src/http.ts: a larger body only for that one tool", async () => {
    const t = tenantOf("t1", {}, { limits: { maxBodyBytes: 1000, maxFeedbackBodyBytes: 5000 } });
    const token = t.agent("codex");
    const pad = "x".repeat(2000);
    const other = await t.handler(post({ ...ASK(1), pad }, bearer(token)));
    expect(other.status).toBe(413);
    const feedback = await t.handler(post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "submit_feedback", arguments: { message: pad } } }, bearer(token)));
    expect(feedback.status).toBe(200);
    expect((await t.handler(post({ ...LIST, pad: "x".repeat(6000) }, bearer(token)))).status).toBe(413);
  });

  it("the hosted profile has no submit_feedback, so the body limit is the one limit", async () => {
    const app = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { ports: { profile: HOSTED }, googleFetch: noGoogleFetch });
    const { token } = app.agents.add("codex");
    const handler = createMcpFetchHandler({ app, config: testConfig(), tenant: LOCAL_TENANT, authenticator: new LocalBearerAuthenticator(app.agents),
      originPolicy: new McpOriginPolicy(new Set([HOST])), limits: { maxBodyBytes: 1000 } });
    const pad = "x".repeat(2000);
    const r = await handler(post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "submit_feedback", arguments: { message: pad } } }, bearer(token)));
    expect(r.status).toBe(413);
    const list = await handler(post(LIST, bearer(token)));
    expect(await toolNames(list)).not.toContain("submit_feedback");
    app.close();
  });

  it("invalid JSON gets 400, and a batch gets 400", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    const bad = await t.handler(post(undefined, bearer(token), { body: "{\"jsonrpc\":" }));
    expect([bad.status, await errorOf(bad)]).toEqual([400, "invalid JSON"]);
    const batch = await t.handler(post([LIST, { ...LIST, id: 3 }], bearer(token)));
    expect(batch.status).toBe(400);
    expect(await batch.json()).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "batch not supported" }, id: null });
    // A batch with initialize is a batch too.
    expect((await t.handler(post([INIT], bearer(token)))).status).toBe(400);
  });

  it("the SDK checks stay: no Accept for both types gets 406, a wrong Content-Type gets 415", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    expect((await t.handler(post(LIST, { ...bearer(token), accept: "application/json" }))).status).toBe(406);
    expect((await t.handler(post(LIST, { ...bearer(token), "content-type": "text/plain" }))).status).toBe(415);
  });

  it("closes the server and the transport after each request: after success, after an exception and after an abort", async () => {
    const t = tenantOf("t1", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    const token = t.agent("codex", { approvalMode: "owner" });
    // Every transport that the handler builds, and each handleRequest call on each one, for every request of this test.
    const built: WebStandardStreamableHTTPServerTransport[] = [];
    const handled = new Map<WebStandardStreamableHTTPServerTransport, number>();
    // The close of each built transport, kept for all requests (the spies below are restored in the middle).
    const closed = new Map<WebStandardStreamableHTTPServerTransport, number>();
    const recorded = createMcpFetchHandler({ app: t.app, config: testConfig(), tenant: "t1", authenticator: t.authenticator,
      originPolicy: new McpOriginPolicy(new Set([HOST]), { scheme: "https" }) }, {
      server: buildMcpServer,
      transport: (options) => {
        const transport = new WebStandardStreamableHTTPServerTransport(options);
        built.push(transport);
        const handle = transport.handleRequest.bind(transport);
        transport.handleRequest = (...args) => { handled.set(transport, (handled.get(transport) ?? 0) + 1); return handle(...args); };
        const close = transport.close.bind(transport);
        transport.close = () => { closed.set(transport, (closed.get(transport) ?? 0) + 1); return close(); };
        return transport;
      },
    });
    t.handler = recorded;
    const serverClose = vi.spyOn(McpServer.prototype, "close");
    const transportClose = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "close");
    expect((await t.handler(post(LIST, bearer(token)))).status).toBe(200);
    expect(serverClose).toHaveBeenCalledTimes(1);
    expect(transportClose.mock.calls.length).toBeGreaterThanOrEqual(1);
    // An exception inside the request: the answer is 500 with no detail, and both still close.
    vi.spyOn(t.app.agents, "get").mockImplementationOnce(() => { throw new Error("secret detail from the store"); });
    const failed = await t.handler(post(LIST, bearer(token)));
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("secret");
    vi.restoreAllMocks();
    const serverClose2 = vi.spyOn(McpServer.prototype, "close");
    const thrown = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest").mockRejectedValueOnce(new Error("boom inside"));
    const r500 = await t.handler(post(LIST, bearer(token)));
    expect([r500.status, await errorOf(r500)]).toEqual([500, "internal error"]);
    expect(serverClose2).toHaveBeenCalledTimes(1);
    thrown.mockRestore();
    // An abort while a tool call waits: the handler answers and closes, and the tool sees the abort.
    const controller = new AbortController();
    let toolSignal: AbortSignal | undefined;
    let toolDone = false;
    vi.spyOn(t.app.warden, "ask").mockImplementation(async (ctx) => {
      toolSignal = ctx.signal;
      // The listener first, then the abort: the tool waits for the abort that it sees.
      const ended = new Promise<void>((resolve) => {
        if (ctx.signal!.aborted) return resolve();
        ctx.signal!.addEventListener("abort", () => resolve(), { once: true });
      });
      controller.abort();
      await ended;
      toolDone = true;
      return { status: "not_available", items: [], pending: null, message: null } as never;
    });
    const aborted = await t.handler(post(ASK(5), bearer(token), { signal: controller.signal }));
    expect(aborted.status).toBe(400);
    expect(serverClose2).toHaveBeenCalledTimes(2);
    expect(toolSignal?.aborted).toBe(true);
    // The mock saw the abort and returned: the abort reached the tool, not only the handler.
    expect(toolDone).toBe(true);
    // A request that is aborted before it starts never reaches a tool.
    const early = new AbortController();
    early.abort();
    const ask = vi.spyOn(t.app.warden, "ask");
    ask.mockClear();
    expect((await t.handler(post(ASK(6), bearer(token), { signal: early.signal }))).status).toBe(400);
    expect(ask).not.toHaveBeenCalled();
    // A transport is never used for two requests: each request that reached the SDK built its own transport, and
    // each transport handled at most one request.
    // Three requests reached the SDK: the list, the one with the failed handleRequest and the aborted tool call.
    expect(built.length).toBe(3);
    expect(new Set(built).size).toBe(3);
    expect(handled.size).toBe(3);
    expect([...handled.values()]).toEqual([1, 1, 1]);
    // Every built transport closed, also after the exception and the abort.
    expect(built.every((transport) => (closed.get(transport) ?? 0) >= 1)).toBe(true);
  });

  it("creates no timer that outlives the request", async () => {
    // watch: false, as in the hosted profile. With the self-hosted watch on, the context's own tool-set poll runs
    // while a server listens. That poll belongs to the context, and the close of each server stops it.
    const t = tenantOf("t1", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } }, {}, { watch: false });
    const token = t.agent("codex", { approvalMode: "owner" });
    t.app.rules.setOwnerRule("codex", "vault://person/dob", "allow");
    // Warm the schema cache first, so the count is for the request path only.
    await t.handler(post(LIST, bearer(token)));
    const live = new Set<unknown>();
    const realSetTimeout = globalThis.setTimeout;
    const realSetInterval = globalThis.setInterval;
    const realClearTimeout = globalThis.clearTimeout;
    const realClearInterval = globalThis.clearInterval;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
      const id = realSetTimeout(() => { live.delete(id); fn(); }, ms, ...args);
      live.add(id);
      return id;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
      const id = realSetInterval(fn, ms, ...args);
      live.add(id);
      return id;
    }) as typeof setInterval);
    vi.spyOn(globalThis, "clearTimeout").mockImplementation(((id: Parameters<typeof clearTimeout>[0]) => { live.delete(id); realClearTimeout(id); }) as typeof clearTimeout);
    vi.spyOn(globalThis, "clearInterval").mockImplementation(((id: Parameters<typeof clearInterval>[0]) => { live.delete(id); realClearInterval(id); }) as typeof clearInterval);
    for (const body of [INIT, LIST, ASK(3)]) expect((await t.handler(post(body, bearer(token)))).status).toBe(200);
    expect((await t.handler(post({ jsonrpc: "2.0", method: "notifications/initialized" }, bearer(token)))).status).toBe(202);
    expect(live.size).toBe(0);
    expect(vi.mocked(globalThis.setInterval)).not.toHaveBeenCalled();
  });

  it("serves the Google sign-in callback only when the caller names its hosts", async () => {
    const t = tenantOf("t1", {}, { googleCallbackHosts: new Set([HOST]) });
    const r = await t.handler(new Request(`${BASE}/oauth/google/callback?state=${"a".repeat(20)}&code=c`, { headers: { host: HOST } }));
    expect(r.status).toBe(400);
    expect(await r.text()).toBe("Unknown or used sign-in.");
    expect(r.headers.get("cache-control")).toBe("no-store");
    const foreign = await t.handler(new Request(`${BASE}/oauth/google/callback`, { headers: { host: "evil.example" } }));
    expect([foreign.status, await foreign.text()]).toEqual([403, "Host not allowed."]);
    expect((await t.handler(new Request(`${BASE}/oauth/google/callback`, { method: "POST", headers: { host: HOST } }))).status).toBe(405);
  });

  it("refuses a handler with no Authenticator, no OriginPolicy or no tenant", () => {
    const app = makeApp();
    const base = { app, config: testConfig(), tenant: "t1", authenticator: new LocalBearerAuthenticator(app.agents), originPolicy: new McpOriginPolicy(new Set([HOST])) };
    expect(() => createMcpFetchHandler({ ...base, authenticator: undefined as never })).toThrow("Authenticator");
    expect(() => createMcpFetchHandler({ ...base, originPolicy: undefined as never })).toThrow("OriginPolicy");
    expect(() => createMcpFetchHandler({ ...base, tenant: "" })).toThrow("tenant");
    expect(() => createMcpFetchHandler({ ...base, limits: { maxBodyBytes: 0 } })).toThrow("positive integer");
  });
});

describe("tenant isolation of the fetch handlers (hosted plan section 6.1)", () => {
  it("a principal of tenant A gets 401 from the handler of tenant B, also with the same agent id", async () => {
    const a = tenantOf("tenant-a");
    const b = tenantOf("tenant-b");
    const tokenA = a.agent("codex");
    b.agent("codex");
    const r = await b.handler(post(LIST, bearer(tokenA)));
    expect(r.status).toBe(401);
    expect(await errorOf(r)).toBe("unauthorized");
    // An Authenticator that wrongly returns the principal of another tenant is still refused.
    const leaky: Authenticator = {
      challenge: "Bearer",
      authenticate: async (): Promise<Principal> => ({ tenant: "tenant-a", agentId: "codex", method: "oauth", scopes: [], binding: "grant" }),
      assertCurrent: () => undefined,
    };
    const handler = createMcpFetchHandler({ app: b.app, config: testConfig(), tenant: "tenant-b", authenticator: leaky, originPolicy: new McpOriginPolicy(new Set([HOST])) });
    expect((await handler(post(LIST, bearer("x")))).status).toBe(401);
  });

  it("20+ concurrent and interleaved requests of 3 agents in 2 tenants each get their own answer, tools and audit rows", async () => {
    const a = tenantOf("tenant-a", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    const b = tenantOf("tenant-b", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    // Different data, rules and approval settings in each tenant.
    a.app.vault.set("person_dob", "1971-01-01");
    b.app.vault.set("person_dob", "1992-02-02");
    const a1 = a.agent("alpha", { approvalMode: "owner" });
    const a2 = a.agent("beta", { approvalMode: "client", chatApproval: true });
    const b1 = b.agent("gamma", { approvalMode: "owner" });
    a.app.rules.setOwnerRule("alpha", "vault://person/dob", "allow");
    a.app.rules.setOwnerRule("beta", "vault://person/dob", "deny");
    b.app.rules.setOwnerRule("gamma", "vault://person/dob", "allow");
    // A held resolver in tenant A: every tool call of tenant A waits on one controlled promise. Tenant B starts only
    // after the first resolver of tenant A has entered the wait, and the wait opens only after tenant B has finished.
    const score = a.app.resolver.score.bind(a.app.resolver);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let entered!: () => void;
    const firstHeld = new Promise<void>((resolve) => { entered = resolve; });
    let held = 0;
    let released = false;
    vi.spyOn(a.app.resolver, "score").mockImplementation(async (...args) => {
      held += 1;
      entered();
      await gate;
      return score(...args);
    });
    const order: string[] = [];
    type Job = { who: string; run: () => Promise<Response> };
    const aJobs: Job[] = [];
    const bJobs: Job[] = [];
    for (let n = 0; n < 8; n++) {
      aJobs.push({ who: "alpha", run: () => a.handler(post(ASK(100 + n), bearer(a1))) });
      aJobs.push({ who: "beta", run: () => a.handler(post(ASK(200 + n), bearer(a2))) });
      bJobs.push({ who: "gamma", run: () => b.handler(post(ASK(300 + n), bearer(b1))) });
    }
    aJobs.push({ who: "beta-list", run: () => a.handler(post(LIST, bearer(a2))) });
    bJobs.push({ who: "gamma-list", run: () => b.handler(post(LIST, bearer(b1))) });
    bJobs.push({ who: "cross", run: () => b.handler(post(ASK(999), bearer(a1))) });
    const start = (job: Job) => job.run().then((response) => { order.push(job.who); return { who: job.who, response }; });
    const runningA = aJobs.map(start);
    // Tenant A has reached the controlled wait before tenant B starts.
    await firstHeld;
    expect(held).toBeGreaterThan(0);
    const repliesB = await Promise.all(bJobs.map(start));
    // Tenant B has finished, and every tool call of tenant A still waits.
    expect(released).toBe(false);
    expect(order.filter((who) => who === "alpha" || who === "beta")).toEqual([]);
    released = true;
    open();
    const replies = [...repliesB, ...await Promise.all(runningA)];
    expect(replies.length).toBeGreaterThanOrEqual(20);
    const lastB = Math.max(...order.map((who, i) => (who.startsWith("gamma") || who === "cross" ? i : -1)));
    const firstA = order.findIndex((who) => who === "alpha" || who === "beta");
    expect(lastB).toBeLessThan(firstA);
    for (const { who, response } of replies) {
      if (who === "cross") { expect(response.status).toBe(401); continue; }
      expect(response.status).toBe(200);
      if (who === "beta-list") { expect(await toolNames(response)).toContain("approve_request"); continue; }
      if (who === "gamma-list") { expect(await toolNames(response)).not.toContain("approve_request"); continue; }
      const text = await askText(response);
      if (who === "alpha") { expect(text).toContain("1971-01-01"); expect(text).not.toContain("1992-02-02"); }
      if (who === "beta") { expect(text).not.toContain("1971-01-01"); expect(text).not.toContain("1992-02-02"); }
      if (who === "gamma") { expect(text).toContain("1992-02-02"); expect(text).not.toContain("1971-01-01"); }
    }
    // Each audit log holds only its own agents.
    const agentsOf = (app: App) => new Set(app.audit.tail(1000).map(({ entry }) => entry.agent));
    expect([...agentsOf(a.app)].sort()).toEqual(["alpha", "beta"]);
    expect([...agentsOf(b.app)]).toEqual(["gamma"]);
    expect(a.app.audit.tail(1000).filter(({ entry }) => entry.agent === "alpha")).toHaveLength(8);
    expect(b.app.audit.tail(1000)).toHaveLength(8);
  });

  it("the shared schema cache gives each tenant its own tool list: different config, profile and agent settings", async () => {
    const self = tenantOf("self");
    const tokenSelf = self.agent("codex", { approvalMode: "client", chatApproval: true });
    const hostedApp = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { ports: { profile: HOSTED }, googleFetch: noGoogleFetch });
    const hostedToken = hostedApp.agents.add("codex", { approvalMode: "client", chatApproval: true }).token;
    const hosted = createMcpFetchHandler({ app: hostedApp, config: testConfig(), tenant: LOCAL_TENANT, authenticator: new LocalBearerAuthenticator(hostedApp.agents),
      originPolicy: new McpOriginPolicy(new Set([HOST])) });
    const [one, two, three] = await Promise.all([
      self.handler(post(LIST, bearer(tokenSelf))), hosted(post(LIST, bearer(hostedToken))), self.handler(post(LIST, bearer(tokenSelf))),
    ]);
    const selfTools = await toolNames(one!);
    const hostedTools = await toolNames(two!);
    expect(await toolNames(three!)).toEqual(selfTools);
    expect(selfTools).toEqual(expect.arrayContaining(["approve_request", "submit_feedback"]));
    expect(hostedTools).not.toContain("approve_request");
    expect(hostedTools).not.toContain("submit_feedback");
    hostedApp.close();
  });
});

describe("no upstream data is stored (hosted plan section 2.1, N1)", () => {
  it("an approved Notion read through the stateless handler leaves no page text in any table", async () => {
    const source = new MemoryNotionSource();
    const app = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { notionSource: source });
    const { token } = app.agents.add("codex", { approvalMode: "owner" });
    app.rules.setOwnerRule("codex", `notion:page:${ROADMAP}`, "allow", "read");
    const handler = createMcpFetchHandler({ app, config: testConfig(), tenant: LOCAL_TENANT, authenticator: new LocalBearerAuthenticator(app.agents),
      originPolicy: new McpOriginPolicy(new Set([HOST])) });
    const tables = (app.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
    const dump = () => Object.fromEntries(tables.map((name) => [name, app.db.prepare(`SELECT * FROM "${name}"`).all()]));
    const before = dump();
    const r = await handler(post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "notion_fetch", arguments: { id: ROADMAP, purpose: "A fictional update" } } }, bearer(token)));
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(body).toContain("Ship the fictional widget.");
    const after = dump();
    const text = JSON.stringify(after);
    expect(text).not.toContain("Ship the fictional widget.");
    // Only the audit log grew. Every other table is as before.
    const changed = tables.filter((name) => JSON.stringify(before[name]) !== JSON.stringify(after[name]));
    expect(changed.every((name) => /audit/.test(name))).toBe(true);
    expect(changed.length).toBeGreaterThan(0);
    app.close();
  });
});

describe("the self-hosted listener keeps its sessions (backward compatibility)", () => {
  it("startHttp still issues a session id and enforces it, while a fetch handler serves the same app statelessly", async () => {
    const { startHttp } = await import("../src/http.js");
    const { request } = await import("node:http");
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const http = await startHttp(app, testConfig(), { port: 0 });
    try {
      const port = http.ports[0]!;
      const send = (body: unknown, headers: Record<string, string> = {}) => new Promise<{ status: number; sid?: string; text: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json",
          Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`, ...headers } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, sid: res.headers["mcp-session-id"] as string | undefined, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
      const init = await send(INIT);
      expect(init.status).toBe(200);
      expect(init.sid).toMatch(/^[0-9a-f-]{36}$/);
      // Without a session, a request that is not initialize is refused, as before.
      const none = await send(LIST);
      expect([none.status, JSON.parse(none.text).error.message]).toEqual([400, "no valid session"]);
      const unknown = await send(LIST, { "Mcp-Session-Id": "not-a-session" });
      expect([unknown.status, JSON.parse(unknown.text).error.message]).toEqual([404, "unknown session"]);
      const ok = await send(LIST, { "Mcp-Session-Id": init.sid!, "Mcp-Protocol-Version": "2025-06-18" });
      expect(ok.status).toBe(200);
      // The fetch handler on the same app: no session at all.
      const handler = createMcpFetchHandler({ app, config: testConfig(), tenant: LOCAL_TENANT, authenticator: new LocalBearerAuthenticator(app.agents),
        originPolicy: new McpOriginPolicy(new Set([HOST])) });
      const stateless = await handler(post(LIST, bearer(token)));
      expect([stateless.status, stateless.headers.get("mcp-session-id")]).toEqual([200, null]);
    } finally {
      await http.close();
    }
  });
});

describe("review fixes of the MCP fetch handler", () => {
  /** A server factory that adds one probe tool, which keeps the extra object of its call. */
  function probing() {
    const seen: { extra?: unknown } = {};
    const server: typeof buildMcpServer = (...args) => {
      const built = buildMcpServer(...args);
      built.registerTool("probe_extra", { description: "test only" }, async (extra) => { seen.extra = extra; return { content: [{ type: "text", text: "ok" }] }; });
      return built;
    };
    return { seen, factories: { server, transport: (o: ConstructorParameters<typeof WebStandardStreamableHTTPServerTransport>[0]) => new WebStandardStreamableHTTPServerTransport(o) } };
  }
  const PROBE = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "probe_extra", arguments: {} } };

  it("M1: the tool callback sees no credential, cookie, assertion header or query of the request", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const { seen, factories } = probing();
    const handler = createMcpFetchHandler({ app, config: testConfig(), tenant: LOCAL_TENANT, authenticator: new LocalBearerAuthenticator(app.agents),
      originPolicy: new McpOriginPolicy(new Set([HOST])) }, factories);
    const r = await handler(new Request(`${BASE}/mcp?q=query-secret-4711`, { method: "POST", body: JSON.stringify(PROBE), headers: {
      host: HOST, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18",
      authorization: `Bearer ${token}`, cookie: "sid=cookie-secret-4711", "x-warden-assertion": "assertion-secret-4711",
    } }));
    expect(r.status).toBe(200);
    const text = JSON.stringify(seen.extra);
    expect(text).toBeTruthy();
    for (const secret of [token, "cookie-secret-4711", "assertion-secret-4711", "query-secret-4711"]) expect(text).not.toContain(secret);
    const info = (seen.extra as { requestInfo: { headers: Record<string, string>; url: URL }; authInfo: { token: string; clientId: string } });
    expect(Object.keys(info.requestInfo.headers).sort()).toEqual(["accept", "content-type", "mcp-protocol-version"]);
    expect(info.requestInfo.url.href).toBe(`${BASE}/mcp`);
    expect(info.authInfo.clientId).toBe("codex");
    expect(info.authInfo.token).not.toBe(token);
    app.close();
  });

  it("M2: an unexpected error logs a fixed word and the class, never the message, also for a thrown null", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(t.app.agents, "get").mockImplementationOnce(() => { throw new TypeError("store-secret-9931"); });
    const failed = await t.handler(post(LIST, bearer(token)));
    expect([failed.status, await errorOf(failed)]).toEqual([500, "internal error"]);
    vi.spyOn(t.app.agents, "get").mockImplementationOnce(() => { throw null; });
    const nulled = await t.handler(post(LIST, bearer(token)));
    expect([nulled.status, await errorOf(nulled)]).toEqual([500, "internal error"]);
    const lines = log.mock.calls.map((call) => call.join(" "));
    expect(lines.join("\n")).not.toContain("store-secret-9931");
    expect(lines).toContain("[warden] request error: TypeError");
    expect(lines).toContain("[warden] request error: unknown");
  });

  it("M2 (documents the current behavior, a proposal in docs): the SDK returns the message of a tool exception as a tool error", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const factories = {
      server: ((...args: Parameters<typeof buildMcpServer>) => {
        const built = buildMcpServer(...args);
        built.registerTool("probe_throw", { description: "test only" }, async () => { throw new Error("tool-message-5150"); });
        return built;
      }) as typeof buildMcpServer,
      transport: (o: ConstructorParameters<typeof WebStandardStreamableHTTPServerTransport>[0]) => new WebStandardStreamableHTTPServerTransport(o),
    };
    const handler = createMcpFetchHandler({ app, config: testConfig(), tenant: LOCAL_TENANT, authenticator: new LocalBearerAuthenticator(app.agents),
      originPolicy: new McpOriginPolicy(new Set([HOST])) }, factories);
    const r = await handler(post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "probe_throw", arguments: {} } }, bearer(token)));
    expect(r.status).toBe(200);
    const body = await r.json() as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]!.text).toContain("tool-message-5150");
    app.close();
  });

  it("M3: a principal that goes stale while the body arrives gets the 401 of no credential, with no tool list", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    let stale = false;
    const inner = t.authenticator;
    const authenticator: Authenticator = { challenge: inner.challenge, authenticate: (c) => inner.authenticate(c),
      assertCurrent: (p) => { if (stale) throw new NotCurrentError(); inner.assertCurrent(p); } };
    const handler = createMcpFetchHandler({ app: t.app, config: testConfig(), tenant: "t1", authenticator, originPolicy: new McpOriginPolicy(new Set([HOST]), { scheme: "https" }) });
    for (const message of [LIST, INIT, ASK(3)]) {
      stale = false;
      let sent = false;
      const body = new ReadableStream<Uint8Array>({ pull(controller) {
        if (sent) return controller.close();
        // The credential loses its authority while the body is on the way.
        stale = true; sent = true;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(message)));
      } });
      const r = await handler(post(undefined, bearer(token), { body }));
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toBe("Bearer realm=\"warden\"");
      const text = await r.text();
      expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: "unauthorized" }, id: null });
      expect(text).not.toContain("ask");
    }
    stale = false;
    expect((await handler(post(LIST, bearer(token)))).status).toBe(200);
  });

  it("M4: a client abort while the body waits ends the request with no tool run, and a deadline gives 408", async () => {
    const t = tenantOf("t1", {}, { limits: { bodyDeadlineMs: 30 } });
    const token = t.agent("codex");
    const ask = vi.spyOn(t.app.warden, "ask");
    const never = () => new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined) }, { highWaterMark: 0 });
    const timedOut = await t.handler(post(undefined, bearer(token), { body: never() }));
    expect([timedOut.status, await errorOf(timedOut)]).toEqual([408, "request timeout"]);
    const plain = tenantOf("t2");
    const token2 = plain.agent("codex");
    // The spy sits on the application of the aborted request.
    const plainAsk = vi.spyOn(plain.app.warden, "ask");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const aborted = await plain.handler(post(undefined, bearer(token2), { body: never(), signal: controller.signal }));
    expect(aborted.status).toBe(400);
    expect(ask).not.toHaveBeenCalled();
    expect(plainAsk).not.toHaveBeenCalled();
  });

  it("M7: a server construction that fails before or after the ToolSet subscription leaves no subscriber and no listener", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    expect(t.app.toolSet.stats.listeners).toBe(0);
    // Direct: buildMcpServer releases its partial subscription when it throws after subscribe().
    const original = McpServer.prototype.registerTool;
    for (const tool of ["ask", "submit_feedback"]) {
      const spy = vi.spyOn(McpServer.prototype, "registerTool").mockImplementation(function (this: McpServer, ...args: unknown[]) {
        if (args[0] === tool) throw new Error(`construction failed at ${tool}`);
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      } as never);
      const lifetime = new AbortController();
      expect(() => buildMcpServer(t.app, testConfig(), t.app.agents.get("codex")!, { signal: lifetime.signal })).toThrow(`construction failed at ${tool}`);
      expect({ tool, listeners: t.app.toolSet.stats.listeners }).toEqual({ tool, listeners: 0 });
      // Through the handler: 500, and the request listener is removed.
      const request = post(LIST, bearer(token));
      const add = vi.spyOn(request.signal, "addEventListener");
      const remove = vi.spyOn(request.signal, "removeEventListener");
      const r = await t.handler(request);
      expect([r.status, await errorOf(r)]).toEqual([500, "internal error"]);
      // Each abort listener of the request (the body read and the request lifetime) is removed again.
      const added = add.mock.calls.filter((call) => call[0] === "abort").map((call) => call[1]);
      expect(added.length).toBeGreaterThanOrEqual(2);
      for (const listener of added) expect(remove.mock.calls.some((call) => call[0] === "abort" && call[1] === listener)).toBe(true);
      expect({ tool, listeners: t.app.toolSet.stats.listeners }).toEqual({ tool, listeners: 0 });
      spy.mockRestore();
    }
    // A transport that fails to build: the server that was built is closed.
    const close = vi.spyOn(McpServer.prototype, "close");
    const handler = createMcpFetchHandler({ app: t.app, config: testConfig(), tenant: "t1", authenticator: t.authenticator,
      originPolicy: new McpOriginPolicy(new Set([HOST]), { scheme: "https" }) },
      { server: buildMcpServer, transport: () => { throw new Error("transport failed"); } });
    const request = post(LIST, bearer(token));
    const remove = vi.spyOn(request.signal, "removeEventListener");
    expect((await handler(request)).status).toBe(500);
    expect(close).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(t.app.toolSet.stats.listeners).toBe(0);
    // The handler still works after the failures.
    expect((await t.handler(post(LIST, bearer(token)))).status).toBe(200);
  });

  it("m4: a JSON body that is null, a number, a string, a boolean or an array gets 400 with code -32600", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    for (const raw of ["null", "5", "\"tools/list\"", "true", "[]"]) {
      const r = await t.handler(post(undefined, bearer(token), { body: raw }));
      const body = await r.json() as { error: { code: number } };
      expect({ raw, status: r.status, code: body.error.code }).toEqual({ raw, status: 400, code: -32600 });
    }
  });

  it("m8: every answer carries Cache-Control: no-store", async () => {
    const t = tenantOf("t1", {}, { limits: { maxBodyBytes: 1000, maxFeedbackBodyBytes: 1000 } });
    const token = t.agent("codex");
    const cases: Array<[string, Request]> = [
      ["success", post(LIST, bearer(token))],
      ["notification", post({ jsonrpc: "2.0", method: "notifications/initialized" }, bearer(token))],
      ["sdk error", post(LIST, { ...bearer(token), accept: "application/json" })],
      ["invalid json", post(undefined, bearer(token), { body: "{" })],
      ["too large", post({ ...LIST, pad: "x".repeat(2000) }, bearer(token))],
      ["auth failure", post(LIST)],
      ["host", post(LIST, { ...bearer(token), host: "evil.example" })],
      ["404", post(LIST, bearer(token), { path: "/nope" })],
      ["405", post(undefined, bearer(token), { method: "GET" })],
    ];
    for (const [name, request] of cases) {
      const r = await t.handler(request);
      expect({ name, cache: r.headers.get("cache-control") }).toEqual({ name, cache: "no-store" });
    }
    vi.spyOn(t.app.agents, "get").mockImplementationOnce(() => { throw new Error("x"); });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failed = await t.handler(post(LIST, bearer(token)));
    expect([failed.status, failed.headers.get("cache-control")]).toEqual([500, "no-store"]);
  });

  it("N3: HEAD gets the status and headers of its refusal and no body", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    const head = await t.handler(post(undefined, bearer(token), { method: "HEAD" }));
    expect([head.status, head.headers.get("allow"), head.headers.get("content-type"), await head.text()]).toEqual([405, "POST", "application/json", ""]);
    const anonymous = await t.handler(post(undefined, {}, { method: "HEAD" }));
    expect([anonymous.status, anonymous.headers.get("www-authenticate"), await anonymous.text()]).toEqual([401, "Bearer realm=\"warden\"", ""]);
  });

  it("N1: a stateless server writes no per-session log line", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await t.handler(post(INIT, bearer(token)))).status).toBe(200);
    expect((await t.handler(post({ jsonrpc: "2.0", method: "notifications/initialized" }, bearer(token)))).status).toBe(202);
    expect(log.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[warden] session:"))).toEqual([]);
  });

  it("m10: the Google callback is off unless the caller names its hosts, and an allowed host with a port needs that port", async () => {
    const off = tenantOf("t1");
    const r = await off.handler(new Request(`${BASE}/oauth/google/callback?state=${"a".repeat(20)}&code=c`, { headers: { host: HOST } }));
    expect([r.status, await errorOf(r)]).toEqual([404, "not found"]);
    const on = tenantOf("t2", {}, { googleCallbackHosts: new Set([`${HOST}:8443`]) });
    const other = await on.handler(new Request(`${BASE}/oauth/google/callback`, { headers: { host: `${HOST}:9999` } }));
    expect([other.status, await other.text()]).toEqual([403, "Host not allowed."]);
    const bare = await on.handler(new Request(`${BASE}/oauth/google/callback`, { headers: { host: HOST } }));
    expect(bare.status).toBe(403);
    const same = await on.handler(new Request(`${BASE}/oauth/google/callback?state=${"a".repeat(20)}&code=c`, { headers: { host: `${HOST}:8443` } }));
    expect([same.status, await same.text()]).toEqual([400, "Unknown or used sign-in."]);
  });

  it("V7: a hosted context refuses to build a handler with googleCallbackHosts, and the callback never runs", async () => {
    const app = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { ports: { profile: HOSTED }, googleFetch: noGoogleFetch });
    const complete = vi.spyOn(app.emailAccounts, "completeSession");
    const deps = { app, config: testConfig(), tenant: "t1", authenticator: new LocalBearerAuthenticator(app.agents),
      originPolicy: new McpOriginPolicy(new Set([HOST]), { scheme: "https", strict: true }) };
    expect(() => createMcpFetchHandler({ ...deps, googleCallbackHosts: new Set([HOST]) }))
      .toThrow("createMcpFetchHandler: the hosted profile cannot serve the Google callback. Leave googleCallbackHosts absent.");
    // Also an empty set: the option itself is refused.
    expect(() => createMcpFetchHandler({ ...deps, googleCallbackHosts: new Set() })).toThrow("cannot serve the Google callback");
    // Without the option the hosted handler builds, and the path is 404.
    const handler = createMcpFetchHandler(deps);
    const r = await handler(new Request(`${BASE}/oauth/google/callback?state=${"a".repeat(20)}&code=c`, { headers: { host: HOST } }));
    expect(r.status).toBe(404);
    expect(complete).not.toHaveBeenCalled();
    app.close();
  });
});

describe("McpOriginPolicy strict mode (review m2)", () => {
  const two = new Set(["a.example", "b.example"]);
  it("strict: an Origin must be scheme://<this Host>, and an empty Origin is refused; a missing Origin passes", () => {
    const strict = new McpOriginPolicy(two, { scheme: "https", strict: true });
    expect(strict.checkOrigin({ host: "a.example", origin: "https://a.example" })).toEqual({ ok: true });
    expect(strict.checkOrigin({ host: "a.example", origin: "https://b.example" })).toEqual({ ok: false, status: 403, message: "origin not allowed" });
    expect(strict.checkOrigin({ host: "a.example", origin: "" })).toEqual({ ok: false, status: 403, message: "origin not allowed" });
    expect(strict.checkOrigin({ host: "a.example", origin: "http://a.example" })).toEqual({ ok: false, status: 403, message: "origin not allowed" });
    expect(strict.checkOrigin({ host: "c.example", origin: "https://c.example" })).toEqual({ ok: false, status: 403, message: "origin not allowed" });
    expect(strict.checkOrigin({ host: "a.example", origin: undefined })).toEqual({ ok: true });
  });

  it("the default (the local listener) is unchanged: any allowed host, and an empty Origin passes", () => {
    const local = new McpOriginPolicy(two, { scheme: "https" });
    expect(local.checkOrigin({ host: "a.example", origin: "https://b.example" })).toEqual({ ok: true });
    expect(local.checkOrigin({ host: "a.example", origin: "" })).toEqual({ ok: true });
    expect(local.checkOrigin({ host: "a.example", origin: "https://evil.example" })).toEqual({ ok: false, status: 403, message: "origin not allowed" });
  });

  it("through the handler: a request to one host with the origin of the other host is refused in strict mode", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const mk = (strict: boolean) => createMcpFetchHandler({ app, config: testConfig(), tenant: LOCAL_TENANT, authenticator: new LocalBearerAuthenticator(app.agents),
      originPolicy: new McpOriginPolicy(new Set([HOST, "other.example"]), { scheme: "https", strict }) });
    const cross = () => post(LIST, { ...bearer(token), origin: "https://other.example" });
    expect((await mk(true)(cross())).status).toBe(403);
    expect((await mk(false)(cross())).status).toBe(200);
    expect((await mk(true)(post(LIST, { ...bearer(token), origin: "" }))).status).toBe(403);
    expect((await mk(true)(post(LIST, bearer(token)))).status).toBe(200);
    app.close();
  });
});

describe("the shared schema caches do not carry one tenant into another (review m7)", () => {
  type Mods = {
    helpers: typeof import("./helpers.js"); app: typeof import("../src/app.js"); mcp: typeof import("../src/handlers/mcp.js");
    origin: typeof import("../src/transports/origin.js"); bearer: typeof import("../src/adapters/auth/local-bearer.js");
    profile: typeof import("../src/ports/profile.js"); notion: typeof import("./helpers/fake-notion.js");
  };
  /** A module graph with empty caches, as in a new process. */
  async function fresh(): Promise<Mods> {
    vi.resetModules();
    return { helpers: await import("./helpers.js"), app: await import("../src/app.js"), mcp: await import("../src/handlers/mcp.js"),
      origin: await import("../src/transports/origin.js"), bearer: await import("../src/adapters/auth/local-bearer.js"),
      profile: await import("../src/ports/profile.js"), notion: await import("./helpers/fake-notion.js") };
  }
  /** Two hosted tenants with different config, sources, rules and agent settings, but the same agent id. */
  const SPEC = {
    a: { config: "prompt_wait_seconds: 15\n", notion: true, mode: "owner" as const, chat: false, rule: "allow" as const },
    b: { config: "prompt_wait_seconds: 90\n", notion: false, mode: "client" as const, chat: true, rule: "deny" as const },
  };
  function tenant(m: Mods, which: "a" | "b") {
    const spec = SPEC[which];
    const config = m.helpers.testConfig(spec.config);
    const app = m.app.buildApp(config, m.helpers.tempDb(), new m.helpers.StubResolver(), undefined,
      { ports: { profile: m.profile.HOSTED }, googleFetch: m.helpers.noGoogleFetch, ...(spec.notion ? { notionSource: new m.notion.MemoryNotionSource() } : {}) });
    const { token } = app.agents.add("codex", { approvalMode: spec.mode, chatApproval: spec.chat });
    app.rules.setOwnerRule("codex", "vault://person/dob", spec.rule);
    const handler = m.mcp.createMcpFetchHandler({ app, config, tenant: LOCAL_TENANT, authenticator: new m.bearer.LocalBearerAuthenticator(app.agents),
      originPolicy: new m.origin.McpOriginPolicy(new Set([HOST])) });
    return { app, run: async (body: unknown) => (await handler(post(body, bearer(token)))).json() };
  }
  const answer = async (t: ReturnType<typeof tenant>) => {
    const init = await t.run(INIT) as { result: { instructions?: string } };
    const list = await t.run(LIST) as { result: unknown };
    return { instructions: init.result.instructions, tools: list.result };
  };

  it("each tenant gets the tool list and JSON Schemas that a fresh process gives it, in any order", async () => {
    const expected: Record<"a" | "b", unknown> = { a: undefined, b: undefined };
    for (const which of ["a", "b"] as const) {
      const t = tenant(await fresh(), which);
      expected[which] = await answer(t);
      t.app.close();
    }
    const toolsOf = (x: unknown) => ((x as { tools: { tools: Array<{ name: string }> } }).tools.tools).map((tool) => tool.name);
    // The two tenants differ, so a bleed would show.
    expect(toolsOf(expected.a)).not.toEqual(toolsOf(expected.b));
    expect(toolsOf(expected.a).some((name) => name.startsWith("notion_"))).toBe(true);
    expect(toolsOf(expected.b).some((name) => name.startsWith("notion_"))).toBe(false);
    for (const order of [["a", "b", "a"], ["b", "a", "b"]] as const) {
      const m = await fresh();
      const live = { a: tenant(m, "a"), b: tenant(m, "b") };
      for (const which of order) expect({ which, ...(await answer(live[which])) }).toEqual({ which, ...(expected[which] as object) });
      // Interleaved and concurrent on the same warm caches.
      const both = await Promise.all([answer(live.b), answer(live.a), answer(live.b), answer(live.a)]);
      expect(both).toEqual([expected.b, expected.a, expected.b, expected.a]);
      live.a.app.close(); live.b.app.close();
    }
  });
});

/**
 * A handler whose authenticator turns stale when `stale.now` is true, with hooks in the server and the transport.
 * `counts` records, for every request, the ToolSet subscriptions, the closes and each cancel of an SDK answer body.
 */
function staleable(hooks: { afterConnect?: () => void; afterHandle?: () => void; serverClose?: () => Promise<void>; transportClose?: () => Promise<void> } = {}) {
  const t = tenantOf("t1", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
  const token = t.agent("codex", { approvalMode: "owner" });
  t.app.rules.setOwnerRule("codex", "vault://person/dob", "allow");
  const stale = { now: false };
  const inner = t.authenticator;
  const authenticator: Authenticator = { challenge: inner.challenge, authenticate: (c) => inner.authenticate(c),
    assertCurrent: (p) => { if (stale.now) throw new NotCurrentError(); inner.assertCurrent(p); } };
  const handled: number[] = [];
  const counts = { subscribed: 0, unsubscribed: 0, serverClose: 0, transportBuilt: 0, transportClosed: new Set<WebStandardStreamableHTTPServerTransport>(), cancelled: 0 };
  const subscribe = t.app.toolSet.subscribe.bind(t.app.toolSet);
  vi.spyOn(t.app.toolSet, "subscribe").mockImplementation((listener) => {
    counts.subscribed += 1;
    const stop = subscribe(listener);
    let once = false;
    return () => { if (!once) { once = true; counts.unsubscribed += 1; } stop(); };
  });
  const handler = createMcpFetchHandler({ app: t.app, config: testConfig(), tenant: "t1", authenticator,
    originPolicy: new McpOriginPolicy(new Set([HOST]), { scheme: "https" }) }, {
    server: (...args) => {
      const built = buildMcpServer(...args);
      const connect = built.connect.bind(built);
      // The connect is the gap: the authority ends while it runs.
      built.connect = async (transport) => { await connect(transport); hooks.afterConnect?.(); };
      const close = built.close.bind(built);
      built.close = async () => { counts.serverClose += 1; await hooks.serverClose?.(); return close(); };
      return built;
    },
    transport: (options) => {
      const transport = new WebStandardStreamableHTTPServerTransport(options);
      counts.transportBuilt += 1;
      const handle = transport.handleRequest.bind(transport);
      // The SDK operation is the gap: the answer is ready, then the authority ends before it leaves. The answer
      // body is a stream that records a cancel.
      transport.handleRequest = async (...args) => {
        const answer = await handle(...args);
        handled.push(answer.status);
        hooks.afterHandle?.();
        if (!answer.body) return answer;
        const text = await answer.text();
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) { if (sent) return controller.close(); sent = true; controller.enqueue(new TextEncoder().encode(text)); },
          cancel() { counts.cancelled += 1; },
        }, { highWaterMark: 0 });
        return new Response(body, { status: answer.status, headers: answer.headers });
      };
      const close = transport.close.bind(transport);
      let first = true;
      // The hook runs on the first close of each transport (server.close() also closes it, through the protocol).
      transport.close = async () => { counts.transportClosed.add(transport); if (first) { first = false; await hooks.transportClose?.(); } return close(); };
      return transport;
    },
  });
  return { t, token, stale, handler, handled, counts };
}
/** Every request that built a server closed it, closed its transport and released its subscription. */
const cleanedUp = (s: ReturnType<typeof staleable>, requests: number) => {
  expect(s.counts.subscribed).toBe(requests);
  expect(s.counts.unsubscribed).toBe(requests);
  expect(s.counts.serverClose).toBe(requests);
  expect(s.counts.transportBuilt).toBe(requests);
  expect(s.counts.transportClosed.size).toBe(requests);
  expect(s.t.app.toolSet.stats.listeners).toBe(0);
};
const refusedClean = async (r: Response) => {
  expect(r.status).toBe(401);
  expect(r.headers.get("www-authenticate")).toBe("Bearer realm=\"warden\"");
  const text = await r.text();
  expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: "unauthorized" }, id: null });
  for (const word of ["serverInfo", "instructions", "\"ask\"", FICTIONAL.person_dob as string]) expect(text).not.toContain(word);
};

describe("review round 2 of the MCP fetch handler", () => {
  it("V3: an authority that ends during server.connect gets 401 for initialize, tools/list and tools/call, and the SDK never runs", async () => {
    const s = staleable({ afterConnect: () => { s.stale.now = true; } });
    for (const message of [INIT, LIST, ASK(9)]) {
      s.stale.now = false;
      await refusedClean(await s.handler(post(message, bearer(s.token))));
    }
    expect(s.handled).toEqual([]);
    cleanedUp(s, 3);
    expect(s.counts.cancelled).toBe(0);
  });

  it("V3: an authority that ends while the SDK builds the answer gets 401, and the ready answer is dropped", async () => {
    const s = staleable({ afterHandle: () => { s.stale.now = true; } });
    for (const message of [INIT, LIST, ASK(9)]) {
      s.stale.now = false;
      await refusedClean(await s.handler(post(message, bearer(s.token))));
    }
    // The SDK built three answers. None left the handler: each body was cancelled unread.
    expect(s.handled).toEqual([200, 200, 200]);
    cleanedUp(s, 3);
    expect(s.counts.cancelled).toBe(3);
    // With the authority intact, the same handler answers.
    const ok = staleable();
    expect((await ok.handler(post(LIST, bearer(ok.token)))).status).toBe(200);
  });

  it("V11: tools/list with an MCP-Protocol-Version that the SDK does not support gets 400", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    const r = await t.handler(post(LIST, { ...bearer(token), "mcp-protocol-version": "1999-01-01" }));
    expect(r.status).toBe(400);
    expect(await r.text()).not.toContain("\"tools\"");
    // A supported version passes.
    expect((await t.handler(post(LIST, { ...bearer(token), "mcp-protocol-version": "2025-06-18" }))).status).toBe(200);
  });

  it("V11: initialize negotiates the version: a supported one comes back, an unknown one gets the latest", async () => {
    const t = tenantOf("t1");
    const token = t.agent("codex");
    const versionOf = async (r: Response) => ((await r.json()) as { result: { protocolVersion: string } }).result.protocolVersion;
    const same = await t.handler(post(INIT, bearer(token)));
    expect([same.status, await versionOf(same)]).toEqual([200, "2025-06-18"]);
    const unknown = await t.handler(post({ ...INIT, params: { ...INIT.params, protocolVersion: "1999-01-01" } }, bearer(token)));
    expect([unknown.status, await versionOf(unknown)]).toEqual([200, LATEST_PROTOCOL_VERSION]);
  });
});

describe("review round 3 of the MCP fetch handler", () => {
  /** A promise that the test opens. */
  const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };

  /** The staleable handler of round 2, with a revocation in the middle of server.close() or transport.close(). */
  function revokeDuring(phase: "serverClose" | "transportClose") {
    const entered = { value: deferred() };
    const proceed = { value: deferred() };
    const hook = async () => { entered.value.resolve(); await proceed.value.promise; };
    const s = staleable(phase === "serverClose" ? { serverClose: hook } : { transportClose: hook });
    return { s, entered, proceed };
  }

  for (const phase of ["serverClose", "transportClose"] as const) {
    it(`V15: an authority that ends during ${phase === "serverClose" ? "server.close()" : "transport.close()"} gets 401 for initialize, tools/list and tools/call`, async () => {
      const { s, entered, proceed } = revokeDuring(phase);
      for (const message of [INIT, LIST, ASK(9)]) {
        s.stale.now = false;
        entered.value = deferred();
        proceed.value = deferred();
        const pending = s.handler(post(message, bearer(s.token)));
        // The SDK answer is ready and the cleanup has started. The authority ends now, then the cleanup goes on.
        await entered.value.promise;
        expect(s.handled.length).toBeGreaterThan(0);
        s.stale.now = true;
        proceed.value.resolve();
        await refusedClean(await pending);
      }
      expect(s.handled).toEqual([200, 200, 200]);
      expect(s.counts.serverClose).toBe(3);
      expect(s.counts.transportClosed.size).toBe(3);
      expect(s.counts.unsubscribed).toBe(3);
      // Each dropped SDK answer was cancelled unread.
      expect(s.counts.cancelled).toBe(3);
      expect(s.t.app.toolSet.stats.listeners).toBe(0);
    });
  }

  it("V15: with the authority intact through the cleanup, the same hooks give the answer", async () => {
    const { s, entered, proceed } = revokeDuring("transportClose");
    const pending = s.handler(post(LIST, bearer(s.token)));
    await entered.value.promise;
    proceed.value.resolve();
    const r = await pending;
    expect(r.status).toBe(200);
    expect(await toolNames(r)).toContain("ask");
    expect(s.counts.cancelled).toBe(0);
  });

  it("V16: a later change to the options object cannot enable the Google callback of a hosted handler", async () => {
    const app = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { ports: { profile: HOSTED }, googleFetch: noGoogleFetch });
    const complete = vi.spyOn(app.emailAccounts, "completeSession");
    const deps: McpFetchDeps = { app, config: testConfig(), tenant: "t1", authenticator: new LocalBearerAuthenticator(app.agents),
      originPolicy: new McpOriginPolicy(new Set([HOST]), { scheme: "https", strict: true }) };
    const handler = createMcpFetchHandler(deps);
    // The owner of the options assigns the hosts after the construction.
    (deps as { googleCallbackHosts?: ReadonlySet<string> }).googleCallbackHosts = new Set([HOST]);
    const r = await handler(new Request(`${BASE}/oauth/google/callback?state=${"a".repeat(20)}&code=c`, { headers: { host: HOST } }));
    expect([r.status, await errorOf(r)]).toEqual([404, "not found"]);
    expect(complete).not.toHaveBeenCalled();
    app.close();
  });

  it("V16: a local handler keeps its own copy of the callback hosts and of the limits", async () => {
    const hosts = new Set([`${HOST}:8443`]);
    const limits = { maxBodyBytes: 64 };
    const t = tenantOf("t1", {}, { googleCallbackHosts: hosts, limits });
    const token = t.agent("codex");
    // A host added to the original set later is not allowed.
    hosts.add(HOST);
    const bare = await t.handler(new Request(`${BASE}/oauth/google/callback`, { headers: { host: HOST } }));
    expect(bare.status).toBe(403);
    // A larger limit assigned later does not apply: the copy of the construction holds.
    limits.maxBodyBytes = 1024 * 1024;
    const big = await t.handler(post({ ...LIST, params: { pad: "x".repeat(200) } }, bearer(token)));
    expect([big.status, await errorOf(big)]).toEqual([413, "body too large"]);
    // A local handler built without the option keeps 404 after a later assignment too.
    const off = tenantOf("t2");
    const deps: McpFetchDeps = { app: off.app, config: testConfig(), tenant: "t2", authenticator: off.authenticator,
      originPolicy: new McpOriginPolicy(new Set([HOST]), { scheme: "https" }) };
    const handler = createMcpFetchHandler(deps);
    (deps as { googleCallbackHosts?: ReadonlySet<string> }).googleCallbackHosts = new Set([HOST]);
    expect((await handler(new Request(`${BASE}/oauth/google/callback`, { headers: { host: HOST } }))).status).toBe(404);
  });

  it("V20: a body that was read in part and released gets 400 before any tool runs; authentication still comes first", async () => {
    const t = tenantOf("t1", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    const token = t.agent("codex", { approvalMode: "owner" });
    const ask = vi.spyOn(t.app.warden, "ask");
    const partly = async (headers: Record<string, string>) => {
      const text = JSON.stringify(ASK(4));
      let step = 0;
      const body = new ReadableStream<Uint8Array>({ pull(controller) {
        // Two chunks: the outer adapter reads the first one, then releases the lock.
        if (step === 0) controller.enqueue(new TextEncoder().encode(text.slice(0, 10)));
        else if (step === 1) controller.enqueue(new TextEncoder().encode(text.slice(10)));
        else controller.close();
        step += 1;
      } }, { highWaterMark: 0 });
      const request = post(undefined, headers, { body });
      const reader = request.body!.getReader();
      await reader.read();
      reader.releaseLock();
      expect([request.bodyUsed, request.body!.locked]).toEqual([true, false]);
      return request;
    };
    const used = await t.handler(await partly(bearer(token)));
    expect([used.status, await errorOf(used)]).toEqual([400, "invalid request"]);
    expect(ask).not.toHaveBeenCalled();
    // No credential: the 401 of authentication, before the body check.
    const anonymous = await t.handler(await partly({}));
    expect(anonymous.status).toBe(401);
    // A fresh request works.
    expect((await t.handler(post(ASK(5), bearer(token)))).status).toBe(200);
  });

  it("V21: the abort of a normal Request signal (given to the Request constructor) reaches the tool", async () => {
    const t = tenantOf("t1", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    const token = t.agent("codex", { approvalMode: "owner" });
    const controller = new AbortController();
    let done = false;
    let seen: AbortSignal | undefined;
    vi.spyOn(t.app.warden, "ask").mockImplementation(async (ctx) => {
      seen = ctx.signal;
      const ended = new Promise<void>((resolve) => {
        if (ctx.signal!.aborted) return resolve();
        ctx.signal!.addEventListener("abort", () => resolve(), { once: true });
      });
      controller.abort();
      await ended;
      done = true;
      return { status: "not_available", items: [], pending: null, message: null } as never;
    });
    const request = new Request(`${BASE}/mcp`, { method: "POST", signal: controller.signal, body: JSON.stringify(ASK(6)),
      headers: { host: HOST, "content-type": "application/json", accept: "application/json, text/event-stream", ...bearer(token) } });
    const r = await t.handler(request);
    expect(r.status).toBe(400);
    expect(seen?.aborted).toBe(true);
    expect(done).toBe(true);
    expect(t.app.toolSet.stats.listeners).toBe(0);
  });
});

describe("review round 4 of the MCP fetch handler", () => {
  /**
   * An adapter that returns the SAME Principal object for each request and changes it in place on a rotation: the
   * old grant ends, and the object gets the new binding. assertCurrent keys on the values, as the local adapter does.
   */
  function rotating(hooks: { serverClose?: () => void } = {}) {
    const t = tenantOf("t1", { "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } });
    t.agent("codex", { approvalMode: "owner" });
    t.agent("other", { approvalMode: "owner" });
    t.app.rules.setOwnerRule("codex", "vault://person/dob", "allow");
    t.app.rules.setOwnerRule("other", "vault://person/dob", "allow");
    const live = { binding: "grant-1", agentId: "codex" };
    const shared = { tenant: "t1", agentId: "codex", method: "oauth" as const, scopes: ["mcp"], binding: "grant-1" };
    const reset = () => { live.binding = shared.binding = "grant-1"; live.agentId = shared.agentId = "codex"; };
    const rotate = () => { live.binding = shared.binding = "grant-2"; };
    const switchAgent = () => { live.agentId = shared.agentId = "other"; };
    const authenticator: Authenticator = {
      challenge: "Bearer realm=\"warden\"",
      authenticate: async (c) => (c.authorization === `Bearer ${live.binding}` ? shared : null),
      assertCurrent: (p) => { if (p.tenant !== "t1" || p.binding !== live.binding || p.agentId !== live.agentId) throw new NotCurrentError(); },
    };
    const counts = { handled: 0, cancelled: 0 };
    const handler = createMcpFetchHandler({ app: t.app, config: testConfig(), tenant: "t1", authenticator,
      originPolicy: new McpOriginPolicy(new Set([HOST]), { scheme: "https" }) }, {
      server: (...args) => {
        const built = buildMcpServer(...args);
        const close = built.close.bind(built);
        built.close = async () => { hooks.serverClose?.(); return close(); };
        return built;
      },
      transport: (options) => {
        const transport = new WebStandardStreamableHTTPServerTransport(options);
        const handle = transport.handleRequest.bind(transport);
        transport.handleRequest = async (...args) => {
          const answer = await handle(...args);
          counts.handled += 1;
          if (!answer.body) return answer;
          const text = await answer.text();
          let sent = false;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) { if (sent) return controller.close(); sent = true; controller.enqueue(new TextEncoder().encode(text)); },
            cancel() { counts.cancelled += 1; },
          }, { highWaterMark: 0 });
          return new Response(body, { status: answer.status, headers: answer.headers });
        };
        return transport;
      },
    });
    /** A request whose body read runs `during` before the bytes arrive. */
    const slow = (message: unknown, during: () => void) => {
      const bytes = new TextEncoder().encode(JSON.stringify(message));
      let step = 0;
      const body = new ReadableStream<Uint8Array>({ pull(controller) {
        if (step === 0) { during(); controller.enqueue(bytes); } else controller.close();
        step += 1;
      } }, { highWaterMark: 0 });
      return post(undefined, bearer("grant-1"), { body });
    };
    return { t, shared, reset, rotate, switchAgent, handler, counts, slow };
  }

  it("V25: a rotation that changes the same Principal object during the body read gets 401, and no tool runs", async () => {
    const r = rotating();
    const ask = vi.spyOn(r.t.app.warden, "ask");
    for (const change of [r.rotate, r.switchAgent]) {
      r.reset();
      await refusedClean(await r.handler(r.slow(ASK(7), change)));
    }
    expect(ask).not.toHaveBeenCalled();
    expect(r.counts.handled).toBe(0);
    // The new credential works for a new request, and the old one is refused.
    r.reset();
    r.rotate();
    expect((await r.handler(post(ASK(8), bearer("grant-2")))).status).toBe(200);
    expect((await r.handler(post(ASK(9), bearer("grant-1")))).status).toBe(401);
    // Without a change, the same adapter answers.
    r.reset();
    expect((await r.handler(r.slow(LIST, () => undefined))).status).toBe(200);
  });

  it("V25: a rotation that changes the same Principal object during server.close() gets 401, and the SDK answer is cancelled", async () => {
    const state = { armed: false };
    const r = rotating({ serverClose: () => { if (state.armed) r.rotate(); } });
    for (const message of [INIT, LIST, ASK(10)]) {
      r.reset();
      state.armed = true;
      await refusedClean(await r.handler(post(message, bearer("grant-1"))));
    }
    expect(r.counts.handled).toBe(3);
    expect(r.counts.cancelled).toBe(3);
    expect(r.t.app.toolSet.stats.listeners).toBe(0);
  });

  it("V25: the handler gives the authenticator and the SDK a frozen copy, not the adapter's object", async () => {
    const t = tenantOf("t1");
    t.agent("codex");
    const returned = { tenant: "t1", agentId: "codex", method: "bearer" as const, scopes: ["a"], binding: "b" };
    const seen: Principal[] = [];
    const authenticator: Authenticator = { challenge: "Bearer", authenticate: async () => returned,
      assertCurrent: (p) => { seen.push(p); } };
    const handler = createMcpFetchHandler({ app: t.app, config: testConfig(), tenant: "t1", authenticator,
      originPolicy: new McpOriginPolicy(new Set([HOST]), { scheme: "https" }) });
    expect((await handler(post(LIST, bearer("x")))).status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    for (const p of seen) {
      expect(p).not.toBe(returned);
      expect(Object.isFrozen(p)).toBe(true);
      expect(Object.isFrozen(p.scopes)).toBe(true);
      expect(p.scopes).not.toBe(returned.scopes);
      expect({ ...p, scopes: [...p.scopes] }).toEqual(returned);
    }
  });

  it("V26: limits from a class with prototype getters hold: 413 over the byte limit and 408 past the deadline", async () => {
    class Limits {
      get maxBodyBytes() { return 32; }
      get bodyDeadlineMs() { return 10; }
    }
    const t = tenantOf("t1", {}, { limits: new Limits() });
    const token = t.agent("codex");
    const big = await t.handler(post({ ...LIST, params: { pad: "x".repeat(100) } }, bearer(token)));
    expect([big.status, await errorOf(big)]).toEqual([413, "body too large"]);
    // A small body that arrives after 60 ms: past the deadline.
    const bytes = new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    let step = 0;
    const late = new ReadableStream<Uint8Array>({ async pull(controller) {
      if (step++ === 0) { await new Promise((resolve) => setTimeout(resolve, 60)); controller.enqueue(bytes); } else controller.close();
    } }, { highWaterMark: 0 });
    const slow = await t.handler(post(undefined, bearer(token), { body: late }));
    expect([slow.status, await errorOf(slow)]).toEqual([408, "request timeout"]);
  });

  it("V26: non-enumerable limits hold", async () => {
    const limits = {};
    Object.defineProperty(limits, "maxBodyBytes", { value: 32, enumerable: false });
    const t = tenantOf("t1", {}, { limits: limits as never });
    const token = t.agent("codex");
    const big = await t.handler(post({ ...LIST, params: { pad: "x".repeat(100) } }, bearer(token)));
    expect([big.status, await errorOf(big)]).toEqual([413, "body too large"]);
  });

  it("V26: an invalid limit, also from a getter, makes the constructor throw a fixed error", () => {
    const t = tenantOf("t1");
    const build = (limits: unknown) => () => createMcpFetchHandler({ app: t.app, config: testConfig(), tenant: "t1",
      authenticator: t.authenticator, originPolicy: new McpOriginPolicy(new Set([HOST])), limits: limits as never });
    class Bad { get maxBodyBytes() { return Number.NaN; } }
    class Negative { get bodyDeadlineMs() { return -5; } }
    class Text { get maxFeedbackBodyBytes() { return "10" as unknown as number; } }
    class Throws { get maxBodyBytes(): number { throw new Error("secret detail"); } }
    expect(build(new Bad())).toThrow("The MCP limit maxBodyBytes must be a positive integer.");
    expect(build(new Negative())).toThrow("The MCP limit bodyDeadlineMs must be a positive integer.");
    expect(build(new Text())).toThrow("The MCP limit maxFeedbackBodyBytes must be a positive integer.");
    expect(build({ maxBodyBytes: Number.POSITIVE_INFINITY })).toThrow("The MCP limit maxBodyBytes must be a positive integer.");
    expect(build(new Throws())).toThrow("The MCP limit maxBodyBytes must be a positive integer.");
    // A getter is read once, at construction.
    let reads = 0;
    class Counted { get maxBodyBytes() { reads += 1; return 64; } }
    build(new Counted())();
    expect(reads).toBe(1);
  });
});

describe("ToolSet.subscribe when start fails (review V8)", () => {
  it("a start that throws leaves no listener, no folder watcher and no poll timer", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-toolset-v8-"));
    try {
      let armed = true;
      const sources: ToolSource[] = [
        // A real folder first: the start attaches its watcher before the next source fails.
        { id: "a", dir, stamp: () => "1", available: () => true },
        { id: "b", get dir(): string { if (armed) throw new Error("dir failed"); return dir; }, stamp: () => "1", available: () => true },
      ];
      const set = new ToolSet(sources, { watch: true, pollMs: 60_000 });
      expect(() => set.subscribe(() => undefined)).toThrow("dir failed");
      expect(set.stats).toEqual({ listeners: 0, watchers: 0, polling: false });
      // The set still works after the failure.
      armed = false;
      const stop = set.subscribe(() => undefined);
      expect(set.stats.listeners).toBe(1);
      expect(set.stats.polling).toBe(true);
      stop();
      expect(set.stats).toEqual({ listeners: 0, watchers: 0, polling: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("V24: the watcher that opened before the failure is closed exactly once", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-toolset-v24-"));
    try {
      // A controlled watcher: the start opens it for the first source, then the second source fails.
      const close = vi.fn();
      const fake = Object.assign(new EventEmitter(), { close }) as unknown as FSWatcher;
      vi.mocked(watch).mockImplementationOnce((() => fake) as never);
      const sources: ToolSource[] = [
        { id: "a", dir, stamp: () => "1", available: () => true },
        { id: "b", get dir(): string { throw new Error("dir failed"); }, stamp: () => "1", available: () => true },
      ];
      const set = new ToolSet(sources, { watch: true, pollMs: 60_000 });
      expect(() => set.subscribe(() => undefined)).toThrow("dir failed");
      // The watcher really opened (the controlled one), and the failure closed it one time.
      expect(vi.mocked(watch)).toHaveBeenCalledWith(dir, { persistent: false }, expect.any(Function));
      expect(close).toHaveBeenCalledTimes(1);
      expect(set.stats).toEqual({ listeners: 0, watchers: 0, polling: false });
      // A later close of the set does not close it again.
      set.close();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
