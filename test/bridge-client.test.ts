import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import type { ClientOptions } from "ws";
import { backoffMs, BridgeClient, MAX_REQUEST_IDS, retryAfterMs, socketOptions, socketUrl, type LinkState } from "../src/bridge/local/client.js";
import { bridgeOrigin, type BridgeDevice } from "../src/bridge/local/device.js";
import { BEEPER_CAPABILITY, BEEPER_WRITE_CAPABILITY, beeperWriteContentHash } from "../src/bridge/beeper-contract.js";
import { BRIDGE_PROVIDERS_HEADER, NEGOTIATED_LIMITS, PING, PONG, type BridgeErrorCode, type ProviderCapability } from "../src/bridge/protocol.js";
import { BRIDGE_PROVIDERS, parseBeeperOperation } from "../src/bridge/validate.js";
import { WHATSAPP_CAPABILITY } from "../src/bridge/whatsapp-contract.js";
import { ARGS, DEVICE, DEVICE_ID, requestOf, TENANT, TOKEN } from "./helpers/bridge.js";

/** A socket that the test drives. It has the parts of ws that the client uses. */
class FakeSocket extends EventEmitter {
  readyState = 0;
  sent: string[] = [];
  closed: number | "terminated" | null = null;
  /** The close code of the server, when it crosses with a close of the client. */
  crossing: number | null = null;
  constructor(readonly url: string, readonly options: ClientOptions) { super(); }
  send(text: string) { this.sent.push(text); }
  close(code: number) { this.closed = code; this.end(this.crossing ?? code); }
  terminate() { this.closed ??= "terminated"; this.end(1006); }
  end(code: number) { if (this.readyState === 3) return; this.readyState = 3; this.emit("close", code, Buffer.alloc(0)); }
  open() { this.readyState = 1; this.emit("open"); }
  message(value: unknown, isBinary = false) { this.emit("message", Buffer.from(typeof value === "string" ? value : JSON.stringify(value)), isBinary); }
  ack(change: object = {}) { this.message({ v: 1, type: "hello_ack", tenantId: TENANT, deviceId: DEVICE_ID, connectionId: DEVICE_ID, limits: NEGOTIATED_LIMITS, ...change }); }
  online() { this.open(); this.ack(); }
  status(statusCode: number, headers: Record<string, string> = {}) { this.emit("unexpected-response", { destroy() {} }, { statusCode, headers, resume() {} }); }
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup(options: { device?: BridgeDevice; staging?: boolean; random?: () => number; paused?: () => boolean; generation?: () => string | null; capabilities?: () => readonly ProviderCapability[]; handle?: (id: string, stop: AbortSignal, limits?: { maxAttachmentBytes: number; maxMessageBytes: number }) => Promise<string> } = {}) {
  const sockets: FakeSocket[] = [];
  const states: Array<[LinkState, BridgeErrorCode | null]> = [];
  const handled: string[] = [];
  const stop = new AbortController();
  const client = new BridgeClient({
    device: options.device ?? DEVICE, staging: options.staging, bridgeVersion: "0.1.0", access: { paused: options.paused ?? (() => false), generation: options.generation ?? (() => "") }, random: options.random ?? (() => 0.5),
    dispatcher: { get capabilities() { return options.capabilities?.() ?? [WHATSAPP_CAPABILITY]; }, handle: async (request, signal, limits) => { handled.push(request.id); return options.handle ? options.handle(request.id, signal, limits) : `answer ${request.id}`; } },
    connect: (url, socketOptions) => { const socket = new FakeSocket(url, socketOptions); sockets.push(socket); return socket as unknown as WebSocket; },
    onState: (state, error) => states.push([state, error]),
  });
  const last = () => sockets.at(-1)!;
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  return { client, sockets, states, handled, stop, last, tick, run: () => client.run(stop.signal) };
}
/** For a pair that must fail before it saves. */
const noSave = () => { throw new Error("The pair must not save."); };
const rpc = () => { const { id, provider, tool, args, deadlineMs } = requestOf("get_messages", ARGS.read); return { v: 1, type: "rpc_request", id, provider, tool, args, deadlineMs }; };

describe("the server origin", () => {
  it("accepts production, and staging only with the explicit setting", () => {
    expect(bridgeOrigin("https://app.salvorsecurity.com", false)).toBe("https://app.salvorsecurity.com");
    expect(bridgeOrigin("https://app.salvorsecurity.com/", false)).toBe("https://app.salvorsecurity.com");
    expect(() => bridgeOrigin("https://staging.salvorsecurity.com", false)).toThrow("The bridge connects only to");
    expect(bridgeOrigin("https://staging.salvorsecurity.com", true)).toBe("https://staging.salvorsecurity.com");
  });
  it.each(["http://app.salvorsecurity.com", "https://app.salvorsecurity.com:8443", "https://app.salvorsecurity.com:443", "https://user:pw@app.salvorsecurity.com", "https://app.salvorsecurity.com/x", "https://app.salvorsecurity.com?x=1",
    "https://app.salvorsecurity.com#x", "https://app.salvorsecurity.com.example.com", "https://127.0.0.1", "https://[::1]", "https://localhost", "wss://app.salvorsecurity.com", "https://example.com", "app.salvorsecurity.com", ""])("refuses %j", (value) => {
    expect(() => bridgeOrigin(value, true)).toThrow("The bridge connects only to");
  });
});

describe("the bridge connection", () => {
  it("puts the token in the header only, with the strict options", async () => {
    const t = setup();
    void t.run();
    expect(t.last().url).toBe("wss://app.salvorsecurity.com/bridge/v1/ws");
    expect(t.last().url).not.toContain("wdb_");
    expect(t.last().options).toEqual({ headers: { Authorization: `Bearer ${TOKEN}` }, followRedirects: false, rejectUnauthorized: true, perMessageDeflate: false, handshakeTimeout: 10_000, maxPayload: 1_048_576 });
    expect(t.last().options).toEqual(socketOptions(TOKEN));
    expect(socketUrl(DEVICE.origin)).toBe(t.last().url);
    t.stop.abort();
  });

  it("sends hello, waits for hello_ack and closes with 1000 at a stop", async () => {
    const t = setup();
    const done = t.run();
    t.last().open();
    expect(JSON.parse(t.last().sent[0]!)).toEqual({ v: 1, type: "hello", bridgeVersion: "0.1.0", deviceLabel: "Test Mac", mode: "start", capabilities: [WHATSAPP_CAPABILITY] });
    expect(t.states).toEqual([["connecting", null]]);
    t.last().ack();
    expect(t.states.at(-1)).toEqual(["online", null]);
    t.stop.abort();
    expect(await done).toEqual({ state: "offline", error: null });
    expect(t.last().closed).toBe(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("pairs with its own mode, takes no request and closes with 1000", async () => {
    const t = setup();
    // The credentials are safe before the connection closes (specification 4.2).
    const save = vi.fn(() => { expect(t.last().closed).toBeNull(); });
    const done = t.client.pair(t.stop.signal, save);
    t.last().open();
    expect(JSON.parse(t.last().sent[0]!)).toMatchObject({ type: "hello", mode: "pair" });
    expect(save).not.toHaveBeenCalled();
    t.last().ack();
    expect(save).toHaveBeenCalledOnce();
    await done;
    expect(t.last().closed).toBe(1000);
    t.last().message(rpc());
    expect(t.handled).toEqual([]);
  });

  it("a pair that cannot save fails with the error of the save, and closes with 1000", async () => {
    const t = setup();
    const done = expect(t.client.pair(t.stop.signal, () => { throw new Error("disk full"); })).rejects.toThrow("disk full");
    t.last().online();
    await done;
    expect(t.last().closed).toBe(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a stop or a lost connection after the save does not undo the pair", async () => {
    const t = setup();
    const done = t.client.pair(t.stop.signal, () => { t.last().crossing = 1006; t.stop.abort(); });
    t.last().online();
    await expect(done).resolves.toBeUndefined();
  });

  it.each([[4001, "BRIDGE_REVOKED"], [4000, "BRIDGE_REPLACED"]])("a pair fails when the server closes it with %i after the save", async (code, error) => {
    const t = setup();
    const save = vi.fn(() => { t.last().crossing = code; });
    const done = expect(t.client.pair(t.stop.signal, save)).rejects.toThrow(error);
    t.last().online();
    await done;
    expect(save).toHaveBeenCalledOnce();
  });

  it("a pause stops a pair before the connection, before the hello and before the acknowledgment counts", async () => {
    let paused = true;
    const early = setup({ paused: () => paused });
    await expect(early.client.pair(early.stop.signal, noSave)).rejects.toThrow("BRIDGE_PAUSED");
    expect(early.sockets).toHaveLength(0);
    for (const step of ["hello", "ack"]) {
      paused = false;
      const t = setup({ paused: () => paused });
      const done = expect(t.client.pair(t.stop.signal, noSave)).rejects.toThrow("BRIDGE_PAUSED");
      if (step === "ack") t.last().open();
      paused = true;
      if (step === "ack") t.last().ack(); else t.last().open();
      await done;
      expect(t.last().closed).toBe(4003);
      expect(t.last().sent).toHaveLength(step === "ack" ? 1 : 0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("does not report a pair that the owner stopped", async () => {
    const t = setup();
    const done = t.client.pair(t.stop.signal, noSave);
    t.stop.abort();
    await expect(done).rejects.toThrow("BRIDGE_OFFLINE");
  });

  it("refuses a request before hello_ack, another identity and a second hello_ack", async () => {
    for (const act of [(s: FakeSocket) => s.message(rpc()), (s: FakeSocket) => s.ack({ deviceId: "f".repeat(32) }), (s: FakeSocket) => s.ack({ tenantId: `t_${"b".repeat(26)}` }), (s: FakeSocket) => { s.ack(); s.ack(); },
      (s: FakeSocket) => s.message("{"), (s: FakeSocket) => s.message(PONG, true)]) {
      const t = setup();
      const done = t.run();
      t.last().open();
      act(t.last());
      expect(await done).toEqual({ state: "offline", error: "PROTOCOL_ERROR" });
      expect(t.last().closed).toBe(1002);
      expect(t.handled).toEqual([]);
      expect(t.sockets).toHaveLength(1);
    }
  });

  it("stops at an unsupported version with 4002", async () => {
    const t = setup();
    const done = t.run();
    t.last().open();
    t.last().ack({ v: 2 });
    expect(await done).toEqual({ state: "offline", error: "UNSUPPORTED_VERSION" });
    expect(t.last().closed).toBe(4002);
  });

  it("ends a connection without hello_ack after five seconds", async () => {
    const t = setup();
    void t.run();
    t.last().open();
    await t.tick(4_999);
    expect(t.last().closed).toBeNull();
    await t.tick(1);
    expect(t.last().closed).toBe("terminated");
    t.stop.abort();
  });

  it("sends the exact ping every 30 seconds and ends a silent connection after 90", async () => {
    const t = setup();
    void t.run();
    t.last().online();
    await t.tick(30_000);
    expect(t.last().sent.slice(1)).toEqual([PING]);
    t.last().message(PONG);
    await t.tick(89_999);
    expect(t.last().closed).toBeNull();
    await t.tick(1);
    expect(t.last().closed).toBe("terminated");
    expect(t.states.at(-1)).toEqual(["offline", "BRIDGE_OFFLINE"]);
    t.stop.abort();
  });

  it("answers requests, takes four at a time and refuses a repeated ID", async () => {
    const release: Array<() => void> = [];
    const t = setup({ handle: (id) => new Promise((resolve) => release.push(() => resolve(`answer ${id}`))) });
    const done = t.run();
    t.last().online();
    const requests = Array.from({ length: 5 }, rpc);
    for (const request of requests) t.last().message(request);
    expect(t.handled).toEqual(requests.slice(0, 4).map((r) => r.id));
    expect(JSON.parse(t.last().sent.at(-1)!)).toMatchObject({ id: requests[4]!.id, ok: false, error: { code: "BRIDGE_BUSY", retryable: true } });
    release[0]!();
    await t.tick();
    expect(t.last().sent.at(-1)).toBe(`answer ${requests[0]!.id}`);
    t.last().message(requests[1]);
    expect(await done).toEqual({ state: "offline", error: "PROTOCOL_ERROR" });
  });

  it("refuses a repeated ID after its answer, also with a new deadline", async () => {
    const t = setup();
    const done = t.run();
    t.last().online();
    const request = rpc();
    t.last().message(request);
    await t.tick();
    expect(t.last().sent.at(-1)).toBe(`answer ${request.id}`);
    t.last().message({ ...request, deadlineMs: request.deadlineMs + 1_000 });
    expect(t.last().closed).toBe(1002);
    expect(await done).toEqual({ state: "offline", error: "PROTOCOL_ERROR" });
    expect(t.handled).toEqual([request.id]);
  });

  it("refuses on a new connection an ID that an earlier connection had", async () => {
    const t = setup();
    const done = t.run();
    t.last().online();
    const request = rpc();
    t.last().message(request);
    await t.tick();
    t.last().end(1011);
    await t.tick(500);
    expect(t.sockets).toHaveLength(2);
    t.last().online();
    t.last().message(request);
    expect(await done).toEqual({ state: "offline", error: "PROTOCOL_ERROR" });
    expect(t.handled).toEqual([request.id]);
  });

  it("refuses a repeated ID whose first request was refused as busy", async () => {
    const t = setup({ handle: () => new Promise(() => {}) });
    const done = t.run();
    t.last().online();
    const requests = Array.from({ length: 5 }, rpc);
    for (const request of requests) t.last().message(request);
    t.last().message(requests[4]);
    expect(await done).toEqual({ state: "offline", error: "PROTOCOL_ERROR" });
    expect(t.handled).toHaveLength(4);
  });

  it("a full list of IDs closes the connection, and takes no request until a refused one is past its deadline", async () => {
    const t = setup({ handle: () => new Promise(() => {}) });
    const done = t.run();
    t.last().online();
    const first = rpc();
    t.last().message(first);
    for (let i = 1; i < MAX_REQUEST_IDS; i++) t.last().message({ ...first, id: i.toString(16).padStart(32, "0") });
    // The first ID can go 2 ms after this. The refused ID must not become new at that time.
    await t.tick(20_000);
    for (let i = 0; i < 5; i++) { await t.tick(23_999); t.last().message(PONG); }
    const next = { ...rpc(), deadlineMs: Date.now() + 140_000 };
    t.last().message(next);
    expect(JSON.parse(t.last().sent.at(-1)!)).toMatchObject({ id: next.id, ok: false, error: { code: "BRIDGE_BUSY" } });
    expect(t.last().closed).toBe(1011);
    t.last().message(next);
    await t.tick();
    expect(t.states.at(-1)).toEqual(["offline", "BRIDGE_BUSY"]);
    // A wake of the client does not open a connection sooner.
    for (let i = 0; i < 139; i++) { await t.tick(1_000); t.client.poke(); }
    await t.tick(900);
    expect(t.sockets).toHaveLength(1);
    expect(t.handled).not.toContain(next.id);
    await t.tick(1_000);
    expect(t.sockets).toHaveLength(2);
    // The dispatcher refuses the original request now, because its deadline is over.
    expect(Date.now()).toBeGreaterThan(next.deadlineMs);
    t.last().online();
    const later = rpc();
    t.last().message(later);
    expect(t.handled).toContain(later.id);
    // Only the oldest ID left the list.
    t.last().message({ ...first, id: (2).toString(16).padStart(32, "0") });
    expect(await done).toEqual({ state: "offline", error: "PROTOCOL_ERROR" });
  });

  it("drops the answers of a closed connection and never repeats a request", async () => {
    let release!: () => void;
    let signal!: AbortSignal;
    const t = setup({ handle: (id, stop) => { signal = stop; return new Promise((resolve) => { release = () => resolve(`answer ${id}`); }); } });
    void t.run();
    const first = t.last();
    first.online();
    first.message(rpc());
    first.end(1011);
    expect(signal.aborted).toBe(true);
    const sent = first.sent.length;
    release();
    await t.tick(500);
    expect(t.sockets).toHaveLength(2);
    t.last().online();
    await t.tick(1_000);
    expect(first.sent).toHaveLength(sent);
    expect(t.handled).toHaveLength(1);
    t.stop.abort();
  });

  it("sends a fixed error when an answer is over the limit of the server", async () => {
    const t = setup({ handle: async () => "x".repeat(5_000) });
    void t.run();
    t.last().open();
    t.last().ack({ limits: { ...NEGOTIATED_LIMITS, maxMessageBytes: 4_000, maxRequestBytes: 1_000, maxAttachmentBytes: 900 } });
    t.last().message(rpc());
    await t.tick();
    expect(JSON.parse(t.last().sent.at(-1)!)).toMatchObject({ ok: false, error: { code: "PAYLOAD_TOO_LARGE" } });
    t.stop.abort();
  });
});

describe("a Beeper connection that changes between two checks of the owner's files", () => {
  const [OLD, NEW] = ["a".repeat(32), "b".repeat(32)];
  const beeperRpc = () => ({ ...rpc(), provider: "beeper", tool: "beeper_list_chats", args: { op: "listAccounts" } });
  /** One client that is online with the connection OLD. The test changes the connection without a tick of the clock, so the poll does not see it. */
  const online = (handle?: (id: string) => Promise<string>, capability: ProviderCapability = BEEPER_CAPABILITY) => {
    const mac: { connection: string | null } = { connection: OLD };
    const t = setup({ handle, capabilities: () => [WHATSAPP_CAPABILITY, ...(mac.connection === null ? [] : [{ ...capability, connection: mac.connection }])] });
    const open = () => { t.last().emit("upgrade", { headers: { [BRIDGE_PROVIDERS_HEADER]: BRIDGE_PROVIDERS } }); t.last().online(); };
    /** The Beeper connection in the hello of the last socket. */
    const announced = () => (JSON.parse(t.last().sent[0]!) as { capabilities: ProviderCapability[] }).capabilities.find((c) => c.provider === "beeper")?.connection;
    void t.run();
    open();
    expect(announced()).toBe(OLD);
    return { ...t, mac, open, announced };
  };

  it.each([["another connection", NEW], ["no connection", null]])("refuses a request when Beeper has %s now, and tells the server in a new hello", async (_name, now) => {
    const t = online();
    const first = t.last();
    t.mac.connection = now;
    const request = beeperRpc();
    first.message(request);
    await t.tick();
    expect(t.handled).toEqual([]);
    expect(first.sent.slice(1).map((text) => JSON.parse(text))).toEqual([{ v: 1, type: "rpc_response", id: request.id, ok: false, error: { code: "SOURCE_UNAVAILABLE", retryable: true } }]);
    expect(first.closed).toBe(1000);
    await t.tick(500);
    expect(t.sockets).toHaveLength(2);
    t.open();
    expect(t.announced()).toBe(now ?? undefined);
    t.stop.abort();
  });

  it("drops an answer when the connection changed during the request", async () => {
    let release!: () => void;
    const t = online((id) => new Promise((resolve) => { release = () => resolve(`answer ${id}`); }));
    const request = beeperRpc();
    t.last().message(request);
    expect(t.handled).toEqual([request.id]);
    t.mac.connection = NEW;
    release();
    await t.tick();
    expect(t.last().sent.slice(1).map((text) => text.startsWith("answer") ? text : JSON.parse(text))).toEqual([{ v: 1, type: "rpc_response", id: request.id, ok: false, error: { code: "SOURCE_UNAVAILABLE", retryable: true } }]);
    expect(t.last().closed).toBe(1000);
    t.stop.abort();
  });

  const chat = "beeper:chat:telegram:%21sam%3Alocal";
  const send = { op: "sendMessage", chat, text: "Lunch?", participantsHash: "a".repeat(64) } as const;
  const SEND = { ...send, requestId: "req-1", authorization: { kind: "owner_approved", approvalId: "apr-1", contentHash: beeperWriteContentHash(send), expiresAt: "2099-01-01T00:00:00.000Z" } };

  it.each<[string, boolean, Record<string, unknown>]>([["sendMessage", true, SEND], ["getChat", false, { op: "getChat", chat }]])("after a change of the connection during %s with a write tool, the answer goes out: %s", async (_op, goes, args) => {
    expect(parseBeeperOperation("beeper_send_message", args).args).toEqual(args);
    let release!: () => void;
    const t = online((id) => new Promise((resolve) => { release = () => resolve(`answer ${id}`); }), BEEPER_WRITE_CAPABILITY);
    const request = { ...beeperRpc(), tool: "beeper_send_message", args };
    t.last().message(request);
    t.mac.connection = NEW;
    release();
    await t.tick();
    // "Try again" after a send could send it two times. The facts of a chat stay on the Mac.
    if (goes) expect(t.last().sent.slice(1)).toEqual([`answer ${request.id}`]);
    else expect(JSON.parse(t.last().sent[1]!)).toMatchObject({ ok: false, error: { code: "SOURCE_UNAVAILABLE" } });
    expect(t.last().closed).toBe(1000);
    t.stop.abort();
  });

  it("answers a Beeper request on the announced connection, and a WhatsApp request also after a change of Beeper", async () => {
    const t = online();
    const beeper = beeperRpc();
    t.last().message(beeper);
    await t.tick();
    t.mac.connection = NEW;
    const whatsapp = rpc();
    t.last().message(whatsapp);
    await t.tick();
    expect(t.last().sent.slice(1)).toEqual([`answer ${beeper.id}`, `answer ${whatsapp.id}`]);
    expect(t.last().closed).toBeNull();
    t.stop.abort();
  });
});

describe("reconnect", () => {
  it.each([[4000, "replaced", "BRIDGE_REPLACED"], [4001, "revoked", "BRIDGE_REVOKED"], [4002, "offline", "UNSUPPORTED_VERSION"], [1002, "offline", "PROTOCOL_ERROR"]] as const)("stops at close code %i", async (code, state, error) => {
    const t = setup();
    const done = t.run();
    t.last().online();
    t.last().end(code);
    expect(await done).toEqual({ state, error });
    await t.tick(600_000);
    expect(t.sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([401, 403])("stops at HTTP %i", async (status) => {
    const t = setup();
    const done = t.run();
    t.last().status(status);
    expect(await done).toEqual({ state: "revoked", error: "BRIDGE_REVOKED" });
  });

  it.each([301, 302, 307, 404])("never follows HTTP %i", async (status) => {
    const t = setup();
    const done = t.run();
    t.last().status(status, { location: "https://example.com/" });
    expect(await done).toEqual({ state: "offline", error: "PROTOCOL_ERROR" });
    expect(t.sockets).toHaveLength(1);
  });

  it("doubles the wait up to one minute, with full jitter", async () => {
    expect([0, 1, 2, 5, 6, 40, 5_000].map((n) => backoffMs(n, () => 1))).toEqual([1_000, 2_000, 4_000, 32_000, 60_000, 60_000, 60_000]);
    expect(backoffMs(9, () => 0)).toBe(0);
    const t = setup();
    void t.run();
    for (const [i, wait] of [500, 1_000, 2_000, 4_000].entries()) {
      t.last().end(1006);
      await t.tick(wait - 1);
      expect(t.sockets).toHaveLength(i + 1);
      await t.tick(1);
      expect(t.sockets).toHaveLength(i + 2);
    }
    t.stop.abort();
  });

  it("starts the count again after 60 stable seconds only", async () => {
    const t = setup();
    void t.run();
    t.last().end(1006);
    await t.tick(500);
    t.last().online();
    await t.tick(59_000);
    t.last().end(1011);
    await t.tick(999);
    expect(t.sockets).toHaveLength(2);
    await t.tick(1);
    t.last().online();
    await t.tick(60_000);
    t.last().end(1011);
    await t.tick(500);
    expect(t.sockets).toHaveLength(4);
    t.stop.abort();
  });

  it("respects a bounded Retry-After", async () => {
    expect(["5", "99999", "-1", "x", undefined].map((v) => retryAfterMs(v))).toEqual([5_000, 300_000, 0, 0, 0]);
    expect(retryAfterMs(new Date(1_000_000 + 7_000).toUTCString(), 1_000_000)).toBe(7_000);
    for (const status of [429, 503]) {
      const t = setup();
      void t.run();
      t.last().status(status, { "retry-after": "20" });
      await t.tick(19_999);
      expect(t.sockets).toHaveLength(1);
      await t.tick(1);
      expect(t.sockets).toHaveLength(2);
      t.stop.abort();
    }
  });

  it("a wake signal does not shorten Retry-After", async () => {
    const t = setup();
    void t.run();
    t.last().status(429, { "retry-after": "20" });
    for (let i = 0; i < 199; i++) { await t.tick(100); t.client.poke(); }
    await t.tick(99);
    expect(t.sockets).toHaveLength(1);
    await t.tick(10);
    expect(t.sockets).toHaveLength(2);
    // The deadline is over, so a wake signal ends an ordinary wait as before.
    t.last().end(1006);
    await t.tick();
    t.client.poke();
    await t.tick();
    expect(t.sockets).toHaveLength(3);
    t.stop.abort();
    await t.tick();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["during the wait", "before the answer of the server"])("a pause and a resume keep Retry-After: a pause %s", async (when) => {
    let paused = false;
    const t = setup({ paused: () => paused });
    void t.run();
    if (when === "before the answer of the server") paused = true;
    t.last().status(503, { "retry-after": "20" });
    await t.tick();
    paused = true;
    t.client.poke();
    await t.tick(100);
    expect(t.states.at(-1)).toEqual(["paused", "BRIDGE_PAUSED"]);
    paused = false;
    t.client.poke();
    await t.tick(100);
    // The owner resumed, so the state is not "paused" during the rest of the wait.
    expect(t.states.at(-1)).toEqual(["offline", null]);
    await t.tick(19_799);
    expect(t.sockets).toHaveLength(1);
    await t.tick(10);
    expect(t.sockets).toHaveLength(2);
    t.stop.abort();
  });
});

describe("pause", () => {
  it("does not connect while paused, closes with 4003 and waits for resume", async () => {
    let paused = true;
    const t = setup({ paused: () => paused, handle: () => new Promise(() => {}) });
    void t.run();
    await t.tick(5_000);
    expect(t.sockets).toHaveLength(0);
    expect(t.states).toEqual([["paused", "BRIDGE_PAUSED"]]);
    paused = false;
    t.client.poke();
    await t.tick();
    t.last().online();
    paused = true;
    t.client.poke();
    expect(t.last().closed).toBe(4003);
    await t.tick(120_000);
    expect(t.sockets).toHaveLength(1);
    expect(t.states.at(-1)).toEqual(["paused", "BRIDGE_PAUSED"]);
    paused = false;
    await t.tick(1_000);
    expect(t.sockets).toHaveLength(2);
    t.stop.abort();
  });

  it("sees the flag without a signal, before a request and before an answer", async () => {
    let paused = false;
    const quiet = setup({ paused: () => paused });
    void quiet.run();
    quiet.last().online();
    paused = true;
    await quiet.tick(1_000);
    expect(quiet.last().closed).toBe(4003);
    quiet.stop.abort();

    paused = false;
    const before = setup({ paused: () => paused });
    void before.run();
    before.last().online();
    paused = true;
    before.last().message(rpc());
    expect(before.last().closed).toBe(4003);
    expect(before.handled).toEqual([]);
    before.stop.abort();

    paused = false;
    const after = setup({ paused: () => paused, handle: async (id) => { paused = true; return `answer ${id}`; } });
    void after.run();
    after.last().online();
    after.last().message(rpc());
    await after.tick();
    expect(after.last().closed).toBe(4003);
    expect(after.last().sent.some((text) => text.startsWith("answer"))).toBe(false);
    after.stop.abort();
  });
});

describe("a pause that is over before the client looks", () => {
  it.each(["a signal", "the poll", "the next request", "the answer"])("%s ends the connection with 4003, and the client connects again at once", async (what) => {
    let generation = "1";
    let finish!: (text: string) => void;
    const t = setup({ generation: () => generation, handle: () => new Promise((resolve) => { finish = resolve; }) });
    void t.run();
    const first = t.last();
    first.online();
    first.message(rpc());
    expect(t.handled).toHaveLength(1);
    generation = "2";
    if (what === "a signal") t.client.poke();
    if (what === "the poll") await t.tick(1_000);
    if (what === "the next request") first.message(rpc());
    finish("stale answer");
    await t.tick();
    expect(first.closed).toBe(4003);
    expect(first.sent).not.toContain("stale answer");
    expect(t.handled).toHaveLength(1);
    // No backoff, and no error of a pause that is over.
    expect(t.sockets).toHaveLength(2);
    expect(t.states.slice(-2)).toEqual([["online", null], ["connecting", null]]);
    // The new connection has the new generation, so it stays.
    t.last().online();
    await t.tick(5_000);
    expect(t.sockets).toHaveLength(2);
    expect(t.last().closed).toBeNull();
    t.stop.abort();
  });

  it("stops a pair before the acknowledgment counts", async () => {
    let generation = "1";
    const t = setup({ generation: () => generation });
    const done = expect(t.client.pair(t.stop.signal, noSave)).rejects.toThrow("BRIDGE_PAUSED");
    t.last().open();
    generation = "2";
    t.last().ack();
    await done;
    expect(t.last().closed).toBe(4003);
  });
});

describe("a close code of the server that crosses with an error of this side", () => {
  const ERRORS = [["PROTOCOL_ERROR", "not JSON", 1002], ["UNSUPPORTED_VERSION", { v: 2, type: "pong" }, 4002]] as const;
  const ENDS = [[4000, "replaced", "BRIDGE_REPLACED"], [4001, "revoked", "BRIDGE_REVOKED"]] as const;

  it.each(ERRORS.flatMap(([local, message, own]) => ENDS.map(([code, state, error]) => [local, code, message, own, state, error] as const)))("%s and %i: the confirmed end of the server wins", async (_local, code, message, own, state, error) => {
    const t = setup();
    const done = t.run();
    t.last().online();
    t.last().crossing = code;
    t.last().message(message);
    expect(t.last().closed).toBe(own);
    expect(await done).toEqual({ state, error });
    expect(t.states.at(-1)).toEqual([state, error]);
    await t.tick(600_000);
    expect(t.sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([["PROTOCOL_ERROR", "not JSON", 4002], ["UNSUPPORTED_VERSION", { v: 2, type: "pong" }, 1002]] as const)("%s stays when the close code confirms no end of this device", async (error, message, code) => {
    const t = setup();
    const done = t.run();
    t.last().online();
    t.last().crossing = code;
    t.last().message(message);
    expect(await done).toEqual({ state: "offline", error });
  });

  it("4000 never hides a revocation that the server confirmed before", async () => {
    const t = setup();
    const done = t.run();
    const socket = t.last();
    socket.terminate = () => socket.end(4000);
    socket.status(401);
    expect(await done).toEqual({ state: "revoked", error: "BRIDGE_REVOKED" });
  });
});

describe("a terminal close code and a pause at the same time", () => {
  const TERMINAL = [[4000, "replaced", "BRIDGE_REPLACED"], [4001, "revoked", "BRIDGE_REVOKED"], [4002, "offline", "UNSUPPORTED_VERSION"]] as const;

  it.each(TERMINAL)("%i before the client reads the pause flag: one connection, also after a resume", async (code, state, error) => {
    let paused = false;
    const t = setup({ paused: () => paused });
    const done = t.run();
    t.last().online();
    paused = true;
    t.last().end(code);
    await t.tick(5_000);
    paused = false;
    t.client.poke();
    await t.tick(600_000);
    expect(t.sockets).toHaveLength(1);
    expect(await done).toEqual({ state, error });
    expect(t.states.at(-1)).toEqual([state, error]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(TERMINAL)("%i that crosses with the 4003 of the client: one connection, also after a resume", async (code, state, error) => {
    let paused = false;
    const t = setup({ paused: () => paused });
    const done = t.run();
    t.last().online();
    t.last().crossing = code;
    paused = true;
    t.client.poke();
    expect(t.last().closed).toBe(4003);
    paused = false;
    t.client.poke();
    await t.tick(600_000);
    expect(t.sockets).toHaveLength(1);
    expect(await done).toEqual({ state, error });
  });

  it("4003 from the server waits for a resume and never connects by itself", async () => {
    const t = setup();
    void t.run();
    t.last().online();
    t.last().end(4003);
    await t.tick(3_600_000);
    expect(t.sockets).toHaveLength(1);
    expect(t.states.at(-1)).toEqual(["paused", "BRIDGE_PAUSED"]);
    // The resume command wakes the client.
    t.client.poke();
    await t.tick();
    expect(t.sockets).toHaveLength(2);
    t.stop.abort();
  });

  it("4003 from the server has no time limit: 30 days later the client still waits, and a stop ends the wait", async () => {
    const DAYS = 30 * 86_400_000;
    const t = setup();
    void t.run();
    t.last().online();
    t.last().end(4003);
    await t.tick(DAYS);
    expect(t.sockets).toHaveLength(1);
    expect(t.states.at(-1)).toEqual(["paused", "BRIDGE_PAUSED"]);
    t.client.poke();
    await t.tick();
    expect(t.sockets).toHaveLength(2);
    t.stop.abort();

    const stopped = setup();
    const done = stopped.run();
    stopped.last().online();
    stopped.last().end(4003);
    await stopped.tick();
    expect(vi.getTimerCount()).toBe(0);
    stopped.stop.abort();
    expect(await done).toEqual({ state: "offline", error: null });
    expect(stopped.sockets).toHaveLength(1);
  });
});

describe("the server origin at each connection", () => {
  it("refuses another origin before any connection", async () => {
    for (const origin of ["https://example.com", "http://app.salvorsecurity.com", "https://staging.salvorsecurity.com"]) {
      const t = setup({ device: { ...DEVICE, origin } });
      await expect(t.run()).rejects.toThrow("The bridge connects only to");
      await expect(t.client.pair(t.stop.signal, noSave)).rejects.toThrow("The bridge connects only to");
      expect(t.sockets).toHaveLength(0);
    }
  });

  it("checks again before a new attempt", async () => {
    const device = { ...DEVICE };
    const t = setup({ device });
    const done = expect(t.run()).rejects.toThrow("The bridge connects only to");
    device.origin = "https://example.com";
    t.last().end(1006);
    await t.tick(60_000);
    await done;
    expect(t.sockets).toHaveLength(1);
  });

  it("keeps staging with the explicit setting", () => {
    const t = setup({ staging: true, device: { ...DEVICE, origin: "https://staging.salvorsecurity.com" } });
    void t.run();
    expect(t.last().url).toBe("wss://staging.salvorsecurity.com/bridge/v1/ws");
    t.stop.abort();
  });
});

describe("the limits of the handshake", () => {
  it("refuses a request over the lower request limit, and does not run it", async () => {
    const t = setup();
    void t.run();
    t.last().open();
    t.last().ack({ limits: { ...NEGOTIATED_LIMITS, maxRequestBytes: 200 } });
    const request = rpc();
    expect(JSON.stringify(request).length).toBeGreaterThan(200);
    t.last().message(request);
    expect(t.last().closed).toBe(1009);
    expect(t.handled).toEqual([]);
    t.stop.abort();
  });

  it("gives the message and attachment limits to the dispatcher", async () => {
    const seen: unknown[] = [];
    const t = setup({ handle: async (id, _stop, limits) => { seen.push([limits?.maxMessageBytes, limits?.maxAttachmentBytes]); return id; } });
    void t.run();
    t.last().open();
    t.last().ack({ limits: { ...NEGOTIATED_LIMITS, maxMessageBytes: 300_000, maxAttachmentBytes: 2 } });
    t.last().message(rpc());
    await t.tick();
    expect(seen).toEqual([[300_000, 2]]);
    t.stop.abort();
  });

  it.each([
    ["a request larger than a message", { maxMessageBytes: 200_000, maxAttachmentBytes: 1_000 }],
    ["an attachment larger than a message", { maxMessageBytes: 699_052 }],
    ["a dead peer check before the heartbeat", { deadPeerMs: 30_000 }],
  ])("refuses %s", async (_name, change) => {
    const t = setup();
    const done = t.run();
    t.last().open();
    t.last().ack({ limits: { ...NEGOTIATED_LIMITS, ...change } });
    expect(await done).toEqual({ state: "offline", error: "PROTOCOL_ERROR" });
    expect(t.last().closed).toBe(1002);
    expect(t.sockets).toHaveLength(1);
  });
});
