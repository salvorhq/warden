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

/** The MCP requests in order, and the HTTP statuses that the next requests of one method get instead of an answer. */
function wire() {
  const seen: Step[] = [];
  const fail: Partial<Record<Step, number[]>> = {};
  const fetchImpl: typeof fetch = async (input, init) => {
    const method = typeof init?.body === "string" ? (JSON.parse(init.body) as { method?: string }).method : undefined;
    if (method && STEPS.includes(method)) {
      seen.push(method as Step);
      const status = fail[method as Step]?.shift();
      if (status) return new Response("fictional failure", { status, headers: { "retry-after": "0" } });
    }
    return fetch(input, init);
  };
  return { seen, fail, fetchImpl };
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

  it("a 401 on tools/call refreshes the token once and retries the call on a new session", async () => {
    const { net, refresh, read } = await make();
    net.fail["tools/call"] = [401];
    await read();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(net.seen).toEqual(["initialize", "tools/list", "tools/call", "initialize", "tools/call"]);
    expectClosed(2);
  });

  it("the tool check and the call each keep their own retry", async () => {
    const { net, refresh, read } = await make();
    net.fail["tools/list"] = [401];
    net.fail["tools/call"] = [429];
    await read();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(net.seen).toEqual(["initialize", "tools/list", "initialize", "tools/list", "tools/call", "initialize", "tools/call"]);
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
    return session.call("read_it", { id: "a" });
  });
  expect(result).toEqual({ value: "a" });
  expect(net.seen).toEqual(["initialize", "tools/list", "tools/call"]);
  // The allowlist also holds inside a session.
  await expect(upstream.session((session) => session.call("delete_it", {}))).rejects.toBeInstanceOf(UpstreamError);
  expectClosed(1);
});
