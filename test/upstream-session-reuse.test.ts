import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { GranolaBlockedError, GranolaMcpSource } from "../src/granola/source.js";
import { GRANOLA_ALLOWLIST } from "../src/granola/types.js";
import { NOTION_ALLOWLIST } from "../src/notion/mapping.js";
import { NotionBlockedError, NotionMcpSource, NotionToolCheckError } from "../src/notion/source.js";
import { UpstreamError, UpstreamMcp, type Fingerprint } from "../src/upstream/mcp.js";
import { startFakeGranola } from "./helpers/fake-granola.js";
import { startFakeMcp } from "./helpers/fake-mcp.js";
import { ROADMAP, startFakeNotion, WIKI } from "./helpers/fake-notion.js";

type Step = "initialize" | "tools/list" | "tools/call";
const STEPS: readonly string[] = ["initialize", "tools/list", "tools/call"];

/** Stops one request until the test opens it. `reached` settles when the request, or the answer to it, is held at the gate. */
function gate() {
  let open = () => {};
  let reach = () => {};
  const wait = new Promise<void>((resolve) => { open = resolve; });
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  return { open, wait, reach, reached };
}
type Gate = ReturnType<typeof gate>;

/** The MCP requests in order, and the HTTP statuses that the next requests of one method get instead of an answer. */
function wire() {
  const seen: Step[] = [];
  const fail: Partial<Record<Step, number[]>> = {};
  /** onFail runs before a request gets a fictional failure, so a test can change the server between two attempts. */
  const hooks: { onFail: () => void | Promise<void>; holdList: Gate | null; delayList: Gate | null } = { onFail: () => {}, holdList: null, delayList: null };
  const fetchImpl: typeof fetch = async (input, init) => {
    const method = typeof init?.body === "string" ? (JSON.parse(init.body) as { method?: string }).method : undefined;
    if (method && STEPS.includes(method)) {
      seen.push(method as Step);
      const status = fail[method as Step]?.shift();
      if (status) { await hooks.onFail(); return new Response("fictional failure", { status, headers: { "retry-after": "0" } }); }
    }
    if (method === "tools/list" && hooks.delayList) {
      // The request arrives late, so the server answers with its tools of that later time.
      const delayed = hooks.delayList;
      hooks.delayList = null;
      delayed.reach();
      await delayed.wait;
      return fetch(input, init);
    }
    if (method === "tools/list" && hooks.holdList) {
      // The server answers now, and the answer arrives late.
      const held = hooks.holdList;
      hooks.holdList = null;
      const response = await fetch(input, init);
      const body = await response.text();
      held.reach();
      await held.wait;
      return new Response(body, { status: response.status, headers: { "content-type": response.headers.get("content-type")! } });
    }
    return fetch(input, init);
  };
  return { seen, fail, hooks, fetchImpl };
}

const closers: Array<() => Promise<void>> = [];
/** Every client that connected, and every client that closed. */
const opened = new Set<unknown>();
const closed = new Set<unknown>();
beforeEach(() => {
  opened.clear();
  closed.clear();
  const { connect, close } = Client.prototype;
  vi.spyOn(Client.prototype, "connect").mockImplementation(function (this: Client, ...args) { opened.add(this); return connect.apply(this, args); });
  vi.spyOn(Client.prototype, "close").mockImplementation(function (this: Client) { closed.add(this); return close.call(this); });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) await close();
});
/** `sessions` clients opened, and each of them is closed and has no transport left. */
function expectClosed(sessions: number) {
  expect(opened.size).toBe(sessions);
  expect(closed).toEqual(opened);
  for (const client of opened) expect((client as Client).transport).toBeUndefined();
}

async function setup(kind: "granola" | "notion", retainToolCheck: boolean) {
  const fake = kind === "granola" ? await startFakeGranola() : await startFakeNotion();
  closers.push(() => fake.close());
  fake.accessTokens.add("fictional-access");
  const net = wire();
  const refresh = vi.fn(async () => undefined);
  const upstream = new UpstreamMcp({ url: fake.mcpUrl, allowlist: kind === "granola" ? GRANOLA_ALLOWLIST : NOTION_ALLOWLIST, textResult: true,
    fetchImpl: net.fetchImpl, bearer: async () => "fictional-access", refresh });
  const pin: { fingerprint: Fingerprint | null } = { fingerprint: await upstream.fingerprint() };
  net.seen.length = 0;
  opened.clear();
  closed.clear();
  const o = { upstream, vault: { load: () => pin, acceptTools: async () => undefined } as never, cacheMs: 0, retainToolCheck };
  return { fake, net, refresh, pin, o };
}
async function granola(retain = false) {
  const s = await setup("granola", retain);
  const source = new GranolaMcpSource(s.o);
  return { ...s, source, read: () => source.folders() as Promise<unknown>, Blocked: GranolaBlockedError };
}
async function notion(retain = false) {
  const s = await setup("notion", retain);
  const source = new NotionMcpSource(s.o);
  return { ...s, source, read: () => source.fetch(WIKI) as Promise<unknown>, Blocked: NotionBlockedError };
}

describe.each([["Granola", granola], ["Notion", notion]] as const)("%s: one MCP session for the tool check and the tool call", (_name, make) => {
  it.each([true, false])("a read sends one initialize, then tools/list, then tools/call (retainToolCheck %s)", async (retain) => {
    const { net, read } = await make(retain);
    await read();
    expect(net.seen).toEqual(["initialize", "tools/list", "tools/call"]);
    expectClosed(1);
  });

  it("a kept tool check needs one initialize and no tools/list", async () => {
    const { net, read } = await make(true);
    await read();
    net.seen.length = 0;
    await read();
    expect(net.seen).toEqual(["initialize", "tools/call"]);
    expectClosed(2);
  });

  it("a changed tool: tools/call is never sent, the call fails closed, and the session closes", async () => {
    const { fake, net, read, Blocked } = await make();
    fake.state.schema = "v2";
    const error = await read().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Blocked);
    expect((error as Error).message).toMatch(/^A (Granola|Notion) tool changed\. Run warden (granola|notion) check, then --accept\.$/);
    expect(net.seen).toEqual(["initialize", "tools/list"]);
    expect(fake.mcpCalls).toEqual([]);
    expectClosed(1);
  });

  it("without a pin nothing is sent", async () => {
    const { net, pin, read, Blocked } = await make();
    pin.fingerprint = null;
    await expect(read()).rejects.toBeInstanceOf(Blocked);
    expect(net.seen).toEqual([]);
    expectClosed(0);
  });

  it("a failed tools/list: tools/call is never sent, and the session closes", async () => {
    const { net, read } = await make();
    net.fail["tools/list"] = [500];
    await expect(read()).rejects.toMatchObject({ name: "UpstreamError", status: 500, message: "Upstream request failed." });
    expect(net.seen).toEqual(["initialize", "tools/list"]);
    expectClosed(1);
  });

  it("a failed initialize closes the client", async () => {
    const { net, read } = await make();
    net.fail.initialize = [500];
    await expect(read()).rejects.toMatchObject({ name: "UpstreamError", status: 500 });
    expect(net.seen).toEqual(["initialize"]);
    expectClosed(1);
  });

  it("a failed tools/call closes the session and keeps its error", async () => {
    const { net, read } = await make();
    net.fail["tools/call"] = [500];
    await expect(read()).rejects.toMatchObject({ name: "UpstreamError", status: 500, message: "Upstream request failed." });
    expect(net.seen).toEqual(["initialize", "tools/list", "tools/call"]);
    expectClosed(1);
  });

  it("a 401 on tools/call refreshes the token once and checks the tools of the new session before it retries the call", async () => {
    const { net, refresh, read } = await make();
    net.fail["tools/call"] = [401];
    await read();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(net.seen).toEqual(["initialize", "tools/list", "tools/call", "initialize", "tools/list", "tools/call"]);
    expectClosed(2);
  });

  it("the tool check and the call each keep their own retry", async () => {
    const { net, refresh, read } = await make();
    net.fail["tools/list"] = [401];
    net.fail["tools/call"] = [429];
    await read();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(net.seen).toEqual(["initialize", "tools/list", "initialize", "tools/list", "tools/call", "initialize", "tools/list", "tools/call"]);
    expectClosed(3);
  });

  it.each([[401, false], [429, false], [401, true], [429, true]])("a tool that changes before the retry of a %i: no tools/call on the new session (retainToolCheck %s)", async (status, retain) => {
    const { fake, net, read, Blocked } = await make(retain);
    // The retained mode starts from a kept check, so the first session lists no tools.
    if (retain) { await read(); net.seen.length = 0; }
    const before = fake.mcpCalls.length;
    net.fail["tools/call"] = [status];
    net.hooks.onFail = () => { fake.state.schema = "v2"; };
    const error = await read().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Blocked);
    expect((error as Error).message).toMatch(/^A (Granola|Notion) tool changed\./);
    expect(net.seen).toEqual(["initialize", ...(retain ? [] : ["tools/list"]), "tools/call", "initialize", "tools/list"]);
    expect(fake.mcpCalls).toHaveLength(before);
    // The failed check also ends a kept result: the next read does not trust it.
    net.seen.length = 0;
    await expect(read()).rejects.toBeInstanceOf(Blocked);
    expect(net.seen).toEqual(["initialize", "tools/list"]);
    expectClosed(retain ? 4 : 3);
  });

  it("the check on the new session gets no retry of its own, so one call refreshes the token once", async () => {
    const { net, refresh, read } = await make();
    net.fail["tools/call"] = [401];
    net.hooks.onFail = () => { net.fail["tools/list"] = [401]; net.hooks.onFail = () => {}; };
    await expect(read()).rejects.toMatchObject({ name: "UpstreamError", status: 401 });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(net.seen).toEqual(["initialize", "tools/list", "tools/call", "initialize", "tools/list"]);
    expectClosed(2);
  });

  it.each(["initialize", "tools/list"] as const)("a kept tool check ends when %s of the replacement session fails", async (step) => {
    const { net, read } = await make(true);
    await read();
    net.seen.length = 0;
    net.fail["tools/call"] = [429];
    net.hooks.onFail = () => { net.fail[step] = [500]; net.hooks.onFail = () => {}; };
    await expect(read()).rejects.toMatchObject({ name: "UpstreamError", status: 500 });
    expect(net.seen).toEqual(["initialize", "tools/call", "initialize", ...(step === "tools/list" ? ["tools/list"] : [])]);
    net.seen.length = 0;
    await read();
    expect(net.seen).toEqual(["initialize", "tools/list", "tools/call"]);
    expectClosed(4);
  });

  it.each(["first check", "check on a replacement session"])("a slow old tool list does not replace a newer accepted pin (%s)", async (when) => {
    const { fake, net, pin, o, Blocked } = await make();
    const accepted: Fingerprint[] = [];
    const audit = { append: vi.fn() };
    const trusting = { ...o, trusted: () => true, audit: audit as never, publisher: new URL(o.upstream.url).origin,
      vault: { load: () => pin, acceptTools: async ({ fingerprint }: { fingerprint: Fingerprint }) => { accepted.push(fingerprint); pin.fingerprint = fingerprint; } } as never };
    const read = _name === "Granola"
      ? ((source) => () => source.folders() as Promise<unknown>)(new GranolaMcpSource(trusting))
      : ((source) => () => source.fetch(WIKI) as Promise<unknown>)(new NotionMcpSource(trusting));
    const old = pin.fingerprint;
    const held = gate();
    const hold = () => { net.hooks.holdList = held; };
    if (when === "first check") hold();
    else {
      net.fail["tools/call"] = [429];
      net.hooks.onFail = () => { hold(); net.hooks.onFail = () => {}; };
    }
    const lists = when === "first check" ? 1 : 2;
    const slow = read().catch((e: unknown) => e);
    // The server made the held answer with the old schema.
    await held.reached;
    expect(net.seen.filter((m) => m === "tools/list")).toHaveLength(lists);
    expect(fake.state.schema).toBe("v1");
    fake.state.schema = "v2";
    await read();
    const newer = pin.fingerprint;
    expect(newer).not.toEqual(old);
    const before = fake.mcpCalls.length;
    held.open();
    const error = await slow;
    expect(error).toBeInstanceOf(Blocked);
    expect((error as Error).message).toMatch(/changed during the check/);
    expect(pin.fingerprint).toBe(newer);
    expect(accepted).toEqual([newer]);
    expect(audit.append).toHaveBeenCalledTimes(1);
    expect(fake.mcpCalls).toHaveLength(before);
  });

  it.each(["older", "newer"])("the %s of two checks passes late with an old tool list after the other one failed: no result is kept", async (late) => {
    const { fake, net, source, read, Blocked } = await make(true);
    const [older, newer] = [gate(), gate()];
    await read();
    net.seen.length = 0;
    // The older check belongs to a replacement session, so the next operation does not share it.
    net.fail["tools/call"] = [429];
    net.hooks.onFail = () => { net.hooks[late === "older" ? "holdList" : "delayList"] = older; net.hooks.onFail = () => {}; };
    const first = read().catch((e: unknown) => e);
    // A held answer holds the old schema, and a delayed request did not reach the server yet.
    await older.reached;
    if (late === "newer") net.hooks.holdList = newer;
    const change = () => { fake.state.schema = "v2"; };
    if (late === "older") change();
    const second = read().catch((e: unknown) => e);
    if (late === "newer") { await newer.reached; change(); older.open(); }
    expect(await (late === "older" ? second : first)).toBeInstanceOf(Blocked);
    if (source instanceof NotionMcpSource) expect(source.blocked).toBe(true);
    (late === "older" ? older : newer).open();
    // The late check itself passes: its tool list agrees with the pin.
    expect(await (late === "older" ? first : second)).not.toBeInstanceOf(Error);
    if (source instanceof NotionMcpSource) expect(source.blocked).toBe(true);
    net.seen.length = 0;
    await expect(read()).rejects.toBeInstanceOf(Blocked);
    expect(net.seen).toEqual(["initialize", "tools/list"]);
    if (source instanceof NotionMcpSource) expect(source.blocked).toBe(true);
    expectClosed(5);
  });

  it("a request that starts after a replacement check failed does not join an older shared check", async () => {
    const { fake, net, o, Blocked } = await make(true);
    let clock = Date.now();
    const timed = { ...o, now: () => clock };
    const read = _name === "Granola"
      ? ((source) => () => source.folders() as Promise<unknown>)(new GranolaMcpSource(timed))
      : ((source) => () => source.fetch(WIKI) as Promise<unknown>)(new NotionMcpSource(timed));
    const settled = () => read().catch((e: unknown) => e);
    const lists = () => net.seen.filter((m) => m === "tools/list").length;
    const [shared, fresh] = [gate(), gate()];
    await read();
    net.seen.length = 0;
    // Request 1 passes with the kept result. While its tools/call fails, that result expires and request 2 starts the
    // shared check. The tools change after the server answered request 2, so the replacement check of request 1 blocks.
    let second: Promise<unknown> | undefined;
    net.fail["tools/call"] = [429];
    net.hooks.onFail = async () => {
      net.hooks.onFail = () => {};
      clock += 3_600_000;
      net.hooks.holdList = shared;
      second = settled();
      await shared.reached;
      fake.state.schema = "v2";
    };
    expect(await settled()).toBeInstanceOf(Blocked);
    expect(lists()).toBe(2);
    const before = fake.mcpCalls.length;
    // Request 3 lists the tools itself. Its answer is held, so its check is in flight when the older one settles.
    net.hooks.holdList = fresh;
    const third = settled();
    await vi.waitFor(() => expect(lists()).toBe(3));
    await fresh.reached;
    shared.open();
    expect(await second).not.toBeInstanceOf(Error);
    expect(fake.mcpCalls).toHaveLength(before + 1);
    // The older check cleared only its own promise: request 4 still shares the check of request 3.
    const fourth = settled();
    fresh.open();
    expect(await third).toBeInstanceOf(Blocked);
    expect(await fourth).toBeInstanceOf(Blocked);
    expect(lists()).toBe(3);
    expect(fake.mcpCalls).toHaveLength(before + 1);
  });

  it("a late check that passes does not end the kept result of a newer check", async () => {
    const { net, read } = await make(true);
    const older = gate();
    await read();
    net.fail["tools/call"] = [429];
    net.hooks.onFail = () => { net.hooks.holdList = older; net.hooks.onFail = () => {}; };
    const first = read();
    await older.reached;
    await read();
    older.open();
    await first;
    net.seen.length = 0;
    await read();
    expect(net.seen).toEqual(["initialize", "tools/call"]);
  });

  it.each([false, true])("concurrent operations (retainToolCheck %s)", async (retain) => {
    const { net, o } = await make(retain);
    // Give each session an ID, and record the steps of each session apart.
    const steps = new Map<string, string[]>();
    const upstream = new UpstreamMcp({ url: o.upstream.url, allowlist: [...GRANOLA_ALLOWLIST, ...NOTION_ALLOWLIST], textResult: true,
      bearer: async () => "fictional-access", refresh: async () => undefined,
      fetchImpl: async (input, init) => {
        if (init?.method === "DELETE") return new Response(null, { status: 200 });
        const { method } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { method?: string };
        const id = method === "initialize" ? `s-${steps.size + 1}` : new Headers(init?.headers).get("mcp-session-id")!;
        if (method === "initialize") steps.set(id, []);
        if (method && STEPS.includes(method)) steps.get(id)!.push(method);
        const response = await net.fetchImpl(input, init);
        if (method !== "initialize") return response;
        return new Response(await response.text(), { status: response.status, headers: { "content-type": response.headers.get("content-type")!, "mcp-session-id": id } });
      } });
    const read = _name === "Granola"
      ? ((source) => () => source.folders() as Promise<unknown>)(new GranolaMcpSource({ ...o, upstream }))
      : ((source) => () => source.fetch(WIKI) as Promise<unknown>)(new NotionMcpSource({ ...o, upstream }));
    await Promise.all([read(), read(), read()]);
    const full = ["initialize", "tools/list", "tools/call"];
    // Hosted: each session checks its own tools. Retained: the operations share one check, as before.
    expect([...steps.values()].sort((a, b) => b.length - a.length))
      .toEqual(retain ? [full, ["initialize", "tools/call"], ["initialize", "tools/call"]] : [full, full, full]);
    expectClosed(3);
  });
});

it("Granola: the pages of one operation share the session", async () => {
  const { fake, net, source } = await granola();
  (fake.state as { transcriptPage: number | null }).transcriptPage = 5;
  expect(await source.transcript("m-board-3")).toBe("Cy: Slides first.");
  expect(net.seen).toEqual(["initialize", "tools/list", "tools/call", "tools/call", "tools/call", "tools/call"]);
  expectClosed(1);
});

describe("Notion write", () => {
  const update = { tool: "notion_update_page", id: ROADMAP, command: "replace_content", properties: null, new_str: "New fictional text.", selection: null } as const;

  it("checks and writes on one session", async () => {
    const { net, source } = await notion();
    await source.write(update);
    expect(net.seen).toEqual(["initialize", "tools/list", "tools/call"]);
    expectClosed(1);
  });

  it("keeps a failure before the send apart from a failure of the write itself", async () => {
    const { net, source } = await notion();
    net.fail["tools/list"] = [500];
    await expect(source.write(update)).rejects.toBeInstanceOf(NotionToolCheckError);
    expect(net.seen).not.toContain("tools/call");
    net.fail["tools/call"] = [500];
    await expect(source.write(update)).rejects.toBeInstanceOf(UpstreamError);
    expectClosed(2);
  });

  it.each([
    ["initialize", 429, false], ["tools/list", 429, false], ["tools/list", 401, false], ["tools/list", 429, true],
  ] as const)("a failed %s of the replacement session after a %i is a failure before the send (retainToolCheck %s)", async (step, status, retain) => {
    const { net, source } = await notion(retain);
    if (retain) await source.prepare(update.tool);
    net.fail["tools/call"] = [status];
    net.hooks.onFail = () => { net.fail[step] = [500]; net.hooks.onFail = () => {}; };
    const error = await source.write(update).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotionToolCheckError);
    expect((error as Error).cause).toMatchObject({ name: "UpstreamError", status: 500 });
    expect(net.seen.filter((m) => m === "tools/call")).toHaveLength(1);
  });

  it("a changed tool on the replacement session is a failure before the send", async () => {
    const { fake, net, source } = await notion();
    net.fail["tools/call"] = [429];
    net.hooks.onFail = () => { fake.state.schema = "v2"; };
    const error = await source.write(update).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotionToolCheckError);
    expect((error as Error).cause).toBeInstanceOf(NotionBlockedError);
    expect(net.seen.filter((m) => m === "tools/call")).toHaveLength(1);
  });

  it("a failure of the second write itself stays an unknown outcome", async () => {
    const { net, source } = await notion();
    net.fail["tools/call"] = [429, 500];
    await expect(source.write(update)).rejects.toMatchObject({ name: "UpstreamError", status: 500 });
    expect(net.seen.filter((m) => m === "tools/call")).toHaveLength(2);
  });
});

it("tools/list on the session does not make the tool call stricter: a result without structured content still parses", async () => {
  const fake = await startFakeMcp((server) => {
    server.registerTool("read_it", { inputSchema: { id: z.string() }, outputSchema: { value: z.string() } },
      // The fake server must not refuse its own result, so the output schema is broken on the wire below.
      async ({ id }) => ({ content: [{ type: "text", text: JSON.stringify({ value: id }) }], structuredContent: { value: id } }));
  });
  closers.push(() => fake.close());
  const net = wire();
  const upstream = new UpstreamMcp({ url: fake.url, allowlist: ["read_it"], bearer: async () => "fictional", refresh: async () => undefined,
    fetchImpl: async (input, init) => {
      const response = await net.fetchImpl(input, init);
      if (net.seen.at(-1) !== "tools/call" || response.status !== 200) return response;
      const body = await response.json() as { result: { structuredContent?: unknown } };
      delete body.result.structuredContent;
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    } });
  const result = await upstream.session(async (session) => {
    await session.fingerprint();
    return session.call("read_it", { id: "a" }, () => () => undefined);
  });
  expect(result).toEqual({ value: "a" });
  expect(net.seen).toEqual(["initialize", "tools/list", "tools/call"]);
  // The allowlist also holds inside a session.
  await expect(upstream.session((session) => session.call("delete_it", {}, () => () => undefined))).rejects.toBeInstanceOf(UpstreamError);
  expectClosed(1);
});

describe("a server with MCP sessions", () => {
  interface Sent { http: string; method?: string; id?: number; session: string | null; auth: string | null; signal?: AbortSignal | null }
  /** An in-memory server. `answer` can replace the response of one request, or return undefined for the normal one. */
  function server(opts: { sse?: boolean; ids?: boolean; timeoutMs?: number; answer?: (sent: Sent) => Response | Promise<Response> | undefined } = {}) {
    const sent: Sent[] = [];
    let sessions = 0;
    let token = "token-1";
    const refresh = vi.fn(async () => { token = "token-2"; });
    const upstream = new UpstreamMcp({ url: "https://mcp.example/mcp", allowlist: ["read_it"], bearer: async () => token, refresh,
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      fetchImpl: async (_input, init) => {
        const headers = new Headers(init?.headers);
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { method?: string; id?: number };
        const request: Sent = { http: init?.method ?? "GET", session: headers.get("mcp-session-id"), auth: headers.get("authorization"), signal: init?.signal,
          ...(body.method ? { method: body.method } : {}), ...(body.id === undefined ? {} : { id: body.id }) };
        sent.push(request);
        const special = await opts.answer?.(request);
        if (special) return special;
        if (request.http === "GET") return new Response(null, { status: 405 });
        if (request.http === "DELETE") return new Response(null, { status: 200 });
        if (body.id === undefined) return new Response(null, { status: 202 });
        const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
          : body.method === "tools/list" ? { tools: [{ name: "read_it", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "{\"value\":\"a\"}" }] };
        const id: Record<string, string> = body.method === "initialize" && opts.ids !== false ? { "mcp-session-id": `s-${++sessions}` } : {};
        const message = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
        return opts.sse ? new Response(`event: message\ndata: ${message}\n\n`, { headers: { "content-type": "text/event-stream", ...id } })
          : new Response(message, { headers: { "content-type": "application/json", ...id } });
      } });
    const posts = () => sent.filter((r) => r.http === "POST");
    const methods = () => posts().map((r) => r.method);
    const deletes = () => sent.filter((r) => r.http === "DELETE").map((r) => r.session);
    return { upstream, sent, posts, methods, deletes, refresh };
  }
  const ok = () => () => undefined;
  const checkAndCall = (upstream: UpstreamMcp, calls = 1) => upstream.session(async (session) => {
    await session.fingerprint();
    let result: unknown;
    for (let n = 0; n < calls; n++) result = await session.call("read_it", {}, ok);
    return result;
  });
  /** A response that never comes. It ends only when the request is aborted. */
  const stalled = (sent: Sent) => new Promise<Response>((_, reject) => sent.signal?.addEventListener("abort", () => reject(new Error("aborted"))));

  it.each([false, true])("one session ID, unique request IDs, and one DELETE before the client closes (SSE %s)", async (sse) => {
    const fake = server({ sse });
    expect(await checkAndCall(fake.upstream, 3)).toEqual({ value: "a" });
    expect(fake.methods()).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call", "tools/call", "tools/call"]);
    expect(fake.posts().map((r) => r.session)).toEqual([null, "s-1", "s-1", "s-1", "s-1", "s-1"]);
    const ids = fake.posts().filter((r) => r.id !== undefined).map((r) => r.id);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
    expect(fake.deletes()).toEqual(["s-1"]);
    expect(fake.sent.at(-1)!.http).toBe("DELETE");
    expectClosed(1);
  });

  it("without a session ID no DELETE is sent", async () => {
    const fake = server({ ids: false });
    await checkAndCall(fake.upstream);
    expect(fake.deletes()).toEqual([]);
    expectClosed(1);
  });

  it("a 401 retry uses the refreshed token on a new session, and both sessions end", async () => {
    let refused = false;
    const fake = server({ answer: (r) => {
      if (r.method !== "tools/call" || refused) return undefined;
      refused = true;
      return new Response(null, { status: 401 });
    } });
    await checkAndCall(fake.upstream);
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    expect(fake.posts().filter((r) => r.method !== "notifications/initialized").map((r) => [r.method, r.session, r.auth])).toEqual([
      ["initialize", null, "Bearer token-1"], ["tools/list", "s-1", "Bearer token-1"], ["tools/call", "s-1", "Bearer token-1"],
      ["initialize", null, "Bearer token-2"], ["tools/list", "s-2", "Bearer token-2"], ["tools/call", "s-2", "Bearer token-2"]]);
    expect(fake.deletes()).toEqual(["s-1", "s-2"]);
    expectClosed(2);
  });

  it("a failed DELETE does not hide the result or the original error", async () => {
    const answer = (r: Sent) => (r.http === "DELETE" ? new Response(null, { status: 500 }) : undefined);
    expect(await checkAndCall(server({ answer }).upstream)).toEqual({ value: "a" });
    const original = new Error("fictional original");
    await expect(server({ answer }).upstream.session(async (session) => { await session.fingerprint(); throw original; })).rejects.toBe(original);
    expectClosed(2);
  });

  it("a stalled DELETE is aborted after the time limit, and the client still closes", async () => {
    const fake = server({ answer: (r) => (r.http === "DELETE" ? stalled(r) : undefined) });
    const started = Date.now();
    expect(await checkAndCall(fake.upstream)).toEqual({ value: "a" });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(fake.sent.at(-1)!.signal?.aborted).toBe(true);
    expectClosed(1);
  });

  it.each(["notifications/initialized", "tools/list"])("a changed Mcp-Session-Id on %s: tools/call is not sent", async (method) => {
    const fake = server({ answer: (r) => {
      if (r.method !== method) return undefined;
      const headers = { "mcp-session-id": "s-other", "content-type": "application/json" };
      return r.id === undefined ? new Response(null, { status: 202, headers })
        : new Response(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: { tools: [{ name: "read_it", inputSchema: { type: "object" } }] } }), { headers });
    } });
    await expect(checkAndCall(fake.upstream)).rejects.toMatchObject({ name: "UpstreamError", message: "The upstream server changed the MCP session." });
    expect(fake.methods()).not.toContain("tools/call");
    // Only the session of the initialize response ends. Warden did not open s-other.
    expect(fake.deletes()).toEqual(["s-1"]);
    expectClosed(1);
  });

  it("a session ID that first appears on tools/list is refused too", async () => {
    const fake = server({ ids: false, answer: (r) => (r.method === "tools/list"
      ? new Response(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: { tools: [] } }), { headers: { "mcp-session-id": "s-late", "content-type": "application/json" } }) : undefined) });
    await expect(checkAndCall(fake.upstream)).rejects.toBeInstanceOf(UpstreamError);
    expect(fake.methods()).not.toContain("tools/call");
    expect(fake.deletes()).toEqual([]);
  });

  it("a changed Mcp-Session-Id on tools/call keeps that result, and the next call is not sent", async () => {
    const fake = server({ answer: (r) => (r.method === "tools/call"
      ? new Response(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: { content: [{ type: "text", text: "{\"value\":\"b\"}" }] } }),
        { headers: { "mcp-session-id": "s-other", "content-type": "application/json" } }) : undefined) });
    await fake.upstream.session(async (session) => {
      await session.fingerprint();
      expect(await session.call("read_it", {}, ok)).toEqual({ value: "b" });
      await expect(session.call("read_it", {}, ok)).rejects.toBeInstanceOf(UpstreamError);
    });
    expect(fake.methods().filter((m) => m === "tools/call")).toHaveLength(1);
    expect(fake.deletes()).toEqual(["s-1"]);
  });

  it.each(["initialize", "notifications/initialized", "tools/list", "tools/call"])("a stalled %s ends at the timeout, and the request is aborted", async (method) => {
    const fake = server({ timeoutMs: 100, answer: (r) => (r.method === method ? stalled(r) : undefined) });
    await expect(checkAndCall(fake.upstream)).rejects.toBeInstanceOf(UpstreamError);
    expect(fake.methods().at(-1)).toBe(method === "tools/list" || method === "tools/call" ? "notifications/cancelled" : method);
    expect(fake.posts().find((r) => r.method === method)!.signal?.aborted).toBe(true);
    expect(fake.deletes()).toEqual(method === "initialize" ? [] : ["s-1"]);
    expectClosed(1);
  });

  it("a refused notifications/initialized still ends the remote session", async () => {
    const fake = server({ answer: (r) => (r.method === "notifications/initialized" ? new Response(null, { status: 500 }) : undefined) });
    await expect(checkAndCall(fake.upstream)).rejects.toMatchObject({ name: "UpstreamError", status: 500 });
    expect(fake.deletes()).toEqual(["s-1"]);
    expect(fake.sent.at(-1)!.signal).toBeDefined();
    expectClosed(1);
  });

  it("the session object throws after its operation ends, and opens nothing", async () => {
    const fake = server();
    const kept = await fake.upstream.session(async (session) => { await session.fingerprint(); return session; });
    const count = fake.sent.length;
    await expect(kept.fingerprint()).rejects.toThrow("The upstream session has ended with its operation.");
    await expect(kept.call("read_it", {}, ok)).rejects.toThrow("The upstream session has ended with its operation.");
    expect(fake.sent).toHaveLength(count);
    expectClosed(1);
  });

  it("a request that still waits for its retry when the operation ends opens no new session", async () => {
    const fake = server({ answer: (r) => (r.method === "tools/call" ? new Response(null, { status: 429, headers: { "retry-after": "0.05" } }) : undefined) });
    let late: Promise<unknown> | undefined;
    await fake.upstream.session(async (session) => {
      await session.fingerprint();
      late = session.call("read_it", {}, ok).catch((e: unknown) => e);
      await vi.waitFor(() => expect(fake.deletes()).toEqual(["s-1"]));
    });
    expect(await late).toMatchObject({ name: "SessionEndedError" });
    expect(fake.methods().filter((m) => m === "initialize")).toHaveLength(1);
    expectClosed(1);
  });

  it("concurrent requests in one operation share one connection", async () => {
    const fake = server();
    await fake.upstream.session((session) => Promise.all([session.fingerprint(), session.call("read_it", {}, ok), session.call("read_it", {}, ok)]));
    expect(fake.methods()).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call", "tools/call"]);
    expect(fake.deletes()).toEqual(["s-1"]);
    expectClosed(1);
  });
});
