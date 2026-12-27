import { describe, expect, it, vi } from "vitest";
import { Dispatcher } from "../src/bridge/local/dispatch.js";
import type { ChatPolicy } from "../src/bridge/local/policy.js";
import { BridgeError } from "../src/bridge/protocol.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { ARGS, CALLS, CHAT, chatRef, fakeWhatsApp, GROUP, messageIn, requestOf } from "./helpers/bridge.js";

const OPEN: ChatPolicy = { allow: null, deny: new Set() };
const never = new AbortController().signal;

function setup(options: { policy?: () => ChatPolicy; paused?: () => boolean; generation?: () => string | null } = {}) {
  const fake = fakeWhatsApp();
  const dispatcher = new Dispatcher({ whatsapp: fake.local, access: { policy: options.policy ?? (() => OPEN), paused: options.paused ?? (() => false), generation: options.generation ?? (() => "") } });
  const call = async (tool: string, args: Record<string, unknown>, change: object = {}, stop = never) =>
    JSON.parse(await dispatcher.handle({ ...requestOf(tool, args), ...change }, stop)) as { ok: boolean; result?: unknown; error?: { code: string; retryable: boolean } };
  return { ...fake, dispatcher, call };
}

describe("the read-only dispatcher", () => {
  it("serves the five operations of the four tools", async () => {
    const t = setup();
    for (const [tool, args] of CALLS) expect(await t.call(tool, args), tool).toMatchObject({ v: 1, type: "rpc_response", ok: true });
    expect(t.source.search).toHaveBeenCalledWith({ terms: ["example"], chats: [CHAT, GROUP], limit: 10 });
    expect(t.source.read).toHaveBeenCalledWith(CHAT, { limit: 10 });
    expect(t.source.since).toHaveBeenCalledWith("2026-12-26T00:00:00Z", { includeArchived: true, perChat: 5, chats: [CHAT, GROUP] });
    expect(t.source.attachment).toHaveBeenCalledWith(`${CHAT}/msg/A1`, 4, 524_288);
  });

  it.each([
    ["a send", { tool: "send_message", args: { op: "send", chat: CHAT, text: "x" } }],
    ["a delete", { tool: "delete_message", args: { op: "delete", message: `${CHAT}/msg/A1` } }],
    ["a send below a read tool", { tool: "get_messages", args: { op: "send", chat: CHAT, text: "x" } }],
    ["another reader operation", { tool: "get_messages", args: { op: "resolveChat", nameOrUri: "Robin" } }],
    ["a count", { tool: "search_messages", args: { op: "countMatches", terms: ["a"] } }],
    ["the reader check", { tool: "get_messages", args: { op: "check" } }],
    ["a file read", { tool: "read_file", args: { op: "file", path: "/etc/passwd" } }],
    ["a network request", { tool: "fetch", args: { op: "fetch", url: "https://example.com" } }],
    ["SQL", { tool: "get_messages", args: { op: "sql", query: "SELECT 1" } }],
    ["a method name", { tool: "get_messages", args: { op: "constructor" } }],
    ["a wrong pair", { tool: "get_attachment", args: ARGS.read }],
    ["another provider", { provider: "local_files", tool: "get_messages", args: ARGS.read }],
  ])("forbids %s and touches no reader", async (_name, change) => {
    const t = setup();
    expect(await t.call("get_messages", {}, change)).toMatchObject({ ok: false, error: { code: "FORBIDDEN_OPERATION", retryable: false } });
    expect(t.touched()).toBe(0);
  });

  it("refuses bad arguments and bad deadlines and touches no reader", async () => {
    const t = setup();
    expect(await t.call("get_messages", { ...ARGS.read, path: "/tmp/x" })).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    expect(await t.call("get_messages", ARGS.read, { deadlineMs: Date.now() - 1 })).toMatchObject({ error: { code: "DEADLINE_EXCEEDED" } });
    expect(await t.call("get_messages", ARGS.read, { deadlineMs: Date.now() + 60_000 })).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    expect(t.touched()).toBe(0);
  });

  it("refuses everything while paused and touches no reader", async () => {
    const t = setup({ paused: () => true });
    for (const [tool, args] of CALLS) expect(await t.call(tool, args)).toMatchObject({ ok: false, error: { code: "BRIDGE_PAUSED" } });
    expect(t.touched()).toBe(0);
  });

  it("refuses everything with a broken policy", async () => {
    const t = setup({ policy: () => { throw new BridgeError("LOCAL_POLICY_DENIED"); } });
    for (const [tool, args] of CALLS) expect(await t.call(tool, args)).toMatchObject({ ok: false, error: { code: "LOCAL_POLICY_DENIED" } });
    expect(t.touched()).toBe(0);
  });

  it("applies the policy to the scope, the inventory and direct reads", async () => {
    const t = setup({ policy: () => ({ allow: null, deny: new Set([CHAT]) }) });
    const list = await t.call("get_messages", ARGS.listChats);
    expect(list.result).toEqual([chatRef(GROUP, "Garden club")]);
    expect((await t.call("search_messages", ARGS.search)).result).toEqual([messageIn(GROUP)]);
    expect(t.source.search).toHaveBeenCalledWith(expect.objectContaining({ chats: [GROUP] }));
    expect((await t.call("message_digest", ARGS.since)).result).toHaveLength(1);
    expect(t.source.since).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ chats: [GROUP] }));
    expect(await t.call("get_messages", ARGS.read)).toMatchObject({ error: { code: "LOCAL_POLICY_DENIED" } });
    expect(await t.call("get_attachment", ARGS.attachment)).toMatchObject({ error: { code: "LOCAL_POLICY_DENIED" } });
    expect(t.source.read).not.toHaveBeenCalled();
    expect(t.source.attachment).not.toHaveBeenCalled();
  });

  it("gives an empty result for an empty scope with no reader call", async () => {
    const t = setup({ policy: () => ({ allow: new Set(), deny: new Set() }) });
    for (const chats of [[], [CHAT]]) {
      expect((await t.call("search_messages", { op: "search", filter: { ...ARGS.search.filter, chats } })).result).toEqual([]);
      expect((await t.call("message_digest", { ...ARGS.since, chats })).result).toEqual([]);
    }
    expect(t.touched()).toBe(0);
  });

  it("discards the results that the policy forbids after the read started", async () => {
    let policy = OPEN;
    const t = setup({ policy: () => policy });
    const change = () => { policy = { allow: null, deny: new Set([CHAT]) }; };
    t.source.listChats.mockImplementation(async () => { change(); return [chatRef(CHAT, "Robin"), chatRef(GROUP, "Garden club")]; });
    t.source.search.mockImplementation(async () => { change(); return [messageIn(CHAT), messageIn(GROUP)]; });
    t.source.read.mockImplementation(async () => { change(); return [messageIn(CHAT)]; });
    t.source.attachment.mockImplementation(async () => { change(); return { name: "a.pdf", type: "", size: 1, data: Buffer.from("a") }; });
    for (const [tool, args, result] of [["get_messages", ARGS.listChats, [chatRef(GROUP, "Garden club")]], ["search_messages", ARGS.search, [messageIn(GROUP)]]] as const) {
      policy = OPEN;
      expect((await t.call(tool, args)).result).toEqual(result);
    }
    for (const [tool, args] of [["get_messages", ARGS.read], ["get_attachment", ARGS.attachment]] as const) {
      policy = OPEN;
      const answer = await t.call(tool, args);
      expect(answer).toMatchObject({ ok: false, error: { code: "LOCAL_POLICY_DENIED" } });
      expect(answer).not.toHaveProperty("result");
    }
  });

  it("discards a result when the owner pauses during the read", async () => {
    let paused = false;
    const t = setup({ paused: () => paused });
    t.source.read.mockImplementation(async () => { paused = true; return [messageIn(CHAT)]; });
    expect(await t.call("get_messages", ARGS.read)).toMatchObject({ ok: false, error: { code: "BRIDGE_PAUSED" } });
  });

  it("discards a result when a pause began and ended during the read", async () => {
    let generation: string | null = "1";
    const t = setup({ generation: () => generation });
    for (const next of ["2", null]) {
      t.source.read.mockImplementationOnce(async () => { generation = next; return [messageIn(CHAT)]; });
      expect(await t.call("get_messages", ARGS.read)).toMatchObject({ ok: false, error: { code: "BRIDGE_PAUSED" } });
    }
    generation = "3";
    expect(await t.call("get_messages", ARGS.read)).toMatchObject({ ok: true });
  });

  it("never sends the text of a reader error, and refuses a result outside the request", async () => {
    const t = setup();
    t.source.read.mockRejectedValueOnce(new SourceUnavailableError("The WhatsApp reader failed: no such table /Users/robin/ChatStorage.sqlite"));
    const failed = await t.call("get_messages", ARGS.read);
    expect(failed).toEqual({ v: 1, type: "rpc_response", id: expect.any(String), ok: false, error: { code: "SOURCE_UNAVAILABLE", retryable: true } });
    t.source.read.mockResolvedValueOnce([messageIn(GROUP)]);
    expect(await t.call("get_messages", ARGS.read)).toMatchObject({ error: { code: "SOURCE_UNAVAILABLE" } });
    t.source.available.mockResolvedValueOnce(false);
    expect(await t.call("get_messages", ARGS.read)).toMatchObject({ error: { code: "SOURCE_UNAVAILABLE" } });
  });

  it("refuses a result over the byte limit and never cuts it", async () => {
    const t = setup();
    t.source.read.mockResolvedValueOnce([messageIn(CHAT, "A1", "\u20ac".repeat(160_000))]);
    expect(await t.call("get_messages", ARGS.read)).toMatchObject({ ok: false, error: { code: "PAYLOAD_TOO_LARGE" } });
  });

  it("answers at the deadline and at a stop, although the reader still works", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      t.source.read.mockImplementation(() => new Promise(() => {}));
      const late = t.call("get_messages", ARGS.read, { deadlineMs: Date.now() + 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await late).toMatchObject({ error: { code: "DEADLINE_EXCEEDED" } });
      const stop = new AbortController();
      const stopped = t.call("get_messages", ARGS.read, {}, stop.signal);
      stop.abort(new BridgeError("BRIDGE_PAUSED"));
      expect(await stopped).toMatchObject({ error: { code: "BRIDGE_PAUSED" } });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe("a change during the availability check", () => {
  const READER = ["listChats", "search", "read", "since", "attachment"] as const;

  it("a pause stops each operation before the reader", async () => {
    for (const [tool, args] of CALLS) {
      let paused = false;
      const t = setup({ paused: () => paused });
      t.source.available.mockImplementation(async () => { paused = true; return true; });
      expect(await t.call(tool, args), tool).toMatchObject({ ok: false, error: { code: "BRIDGE_PAUSED" } });
      for (const name of READER) expect(t.source[name], name).not.toHaveBeenCalled();
    }
  });

  it("a pause that is over stops each operation before the reader", async () => {
    for (const [tool, args] of CALLS) {
      let generation = "1";
      const t = setup({ generation: () => generation });
      t.source.available.mockImplementation(async () => { generation = "2"; return true; });
      expect(await t.call(tool, args), tool).toMatchObject({ ok: false, error: { code: "BRIDGE_PAUSED" } });
      for (const name of READER) expect(t.source[name], name).not.toHaveBeenCalled();
    }
  });

  it("a new deny rule narrows the scope of a list and stops a direct read", async () => {
    let policy = OPEN;
    const t = setup({ policy: () => policy });
    t.source.available.mockImplementation(async () => { policy = { allow: null, deny: new Set([CHAT]) }; return true; });
    const call = (tool: string, args: Record<string, unknown>) => { policy = OPEN; return t.call(tool, args); };
    expect((await call("search_messages", ARGS.search)).result).toEqual([messageIn(GROUP)]);
    expect(t.source.search).toHaveBeenCalledWith(expect.objectContaining({ chats: [GROUP] }));
    expect((await call("message_digest", ARGS.since)).result).toHaveLength(1);
    expect(t.source.since).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ chats: [GROUP] }));
    expect(await call("get_messages", ARGS.read)).toMatchObject({ error: { code: "LOCAL_POLICY_DENIED" } });
    expect(await call("get_attachment", ARGS.attachment)).toMatchObject({ error: { code: "LOCAL_POLICY_DENIED" } });
    expect(t.source.read).not.toHaveBeenCalled();
    expect(t.source.attachment).not.toHaveBeenCalled();
  });

  it("a scope that becomes empty makes no reader call", async () => {
    let policy = OPEN;
    const t = setup({ policy: () => policy });
    t.source.available.mockImplementation(async () => { policy = { allow: new Set(), deny: new Set() }; return true; });
    for (const [tool, args] of [["search_messages", ARGS.search], ["message_digest", ARGS.since]] as const) {
      policy = OPEN;
      expect((await t.call(tool, args)).result).toEqual([]);
    }
    expect(t.source.search).not.toHaveBeenCalled();
    expect(t.source.since).not.toHaveBeenCalled();
  });
});

describe("a deadline whose timer is late", () => {
  /** Keeps the process busy, so no timer can run. */
  const block = (ms: number) => { for (const end = performance.now() + ms; performance.now() < end;); };

  it("no reader call after an availability check that took too long", async () => {
    for (const [tool, args] of CALLS) {
      const t = setup();
      t.source.available.mockImplementation(async () => { block(60); return true; });
      expect(await t.call(tool, args, { deadlineMs: Date.now() + 30 }), tool).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED" } });
      expect(t.touched()).toBe(1);
    }
  });

  it("no reader call after a policy check that took too long", async () => {
    for (const [tool, args] of CALLS) {
      let slow = false;
      const t = setup({ policy: () => { if (slow) block(60); return OPEN; } });
      // The policy is slow only after the availability check, so it is the last step before the reader.
      t.source.available.mockImplementation(async () => { slow = true; return true; });
      expect(await t.call(tool, args, { deadlineMs: Date.now() + 40 }), tool).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED" } });
      for (const name of ["listChats", "search", "read", "since", "attachment"] as const) expect(t.source[name], `${tool} ${name}`).not.toHaveBeenCalled();
    }
  });

  it("no result after a read that took too long", async () => {
    const t = setup();
    t.source.read.mockImplementation(async () => { block(60); return [messageIn(CHAT)]; });
    const answer = await t.call("get_messages", ARGS.read, { deadlineMs: Date.now() + 30 });
    expect(answer).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED" } });
    expect(answer).not.toHaveProperty("result");
  });
});
