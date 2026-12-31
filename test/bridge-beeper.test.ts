/** Beeper on the Mac side of the bridge: the local policy, the three reads, the daemon and the commands. The Beeper API is a fake one on 127.0.0.1. */
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BEEPER_CAPABILITY, type BeeperOperation, type BeeperResults, type BeeperTool } from "../src/bridge/beeper-contract.js";
import { BeeperClient } from "../src/bridge/local/beeper-api.js";
import { localBeeper, loopbackOrigin } from "../src/bridge/local/beeper.js";
import { loadBeeperConnection } from "../src/bridge/local/beeper-credentials.js";
import { runDaemon } from "../src/bridge/local/daemon.js";
import { bridgeFiles, saveDevice, type BridgeFiles } from "../src/bridge/local/device.js";
import { Dispatcher } from "../src/bridge/local/dispatch.js";
import { loadBeeperPolicy, loadPolicy, localAccess, permitsBeeper, setPaused } from "../src/bridge/local/policy.js";
import { validateBeeperResult } from "../src/bridge/validate.js";
import { WHATSAPP_CAPABILITY } from "../src/bridge/whatsapp-contract.js";
import { bridgeCommand, type BridgeCommandDeps } from "../src/cli/bridge.js";
import { ARGS, CHAT, DEVICE, fakeWhatsApp, JID, requestOf, tempHome, TOKEN } from "./helpers/bridge.js";
import { bridgeServer } from "./helpers/bridge-server.js";
import { BEEPER_TOKEN, BRIDGE_KIM as KIM, bridgeChat as fakeChat, FakeBridgeBeeper as FakeBeeper, fakeMessage, MERGED, SAM, SECRET, TEAM } from "./helpers/fake-beeper.js";
import { fakeLaunchd } from "./helpers/launchd.js";

let home: string;
let files: BridgeFiles;
let beeper: FakeBeeper;
const cleanups: Array<() => unknown> = [];
beforeEach(async () => { home = tempHome(); files = bridgeFiles(home); vi.stubEnv("WARDEN_HOME", home); beeper = await new FakeBeeper().start(); });
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); await beeper.stop(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

const never = new AbortController().signal;
const ACCOUNTS = ["telegram", "whatsapp", "slack"];
const list = (change: object = {}) => ({ op: "listChats", accounts: ACCOUNTS, denyChats: [], limit: 50, ...change }) as BeeperOperation & { op: "listChats" };
const search = (change: object = {}) => ({ op: "search", accounts: ACCOUNTS, denyChats: [], query: "lunch", limit: 50, ...change }) as BeeperOperation & { op: "search" };
const read = (chat = SAM, change: object = {}) => ({ op: "read", chat, limit: 50, ...change }) as BeeperOperation & { op: "read" };
const TOOL: Record<BeeperOperation["op"], BeeperTool> = { listAccounts: "beeper_list_chats", listChats: "beeper_list_chats", getChat: "beeper_read_messages", search: "beeper_search_messages", read: "beeper_read_messages" };

const policyFile = () => JSON.parse(readFileSync(files.policy, "utf8")) as { version: 1; whatsapp?: object; beeper?: { accounts?: Array<{ id: string; user: string }>; allowChats?: string[]; denyChats?: string[] } };
const setPolicy = (change: (policy: ReturnType<typeof policyFile>) => object) => writeFileSync(files.policy, JSON.stringify(change(policyFile())), { mode: 0o600 });
/** Changes only the Beeper part of the policy. */
const limit = (change: object) => setPolicy((p) => ({ ...p, beeper: { ...p.beeper, ...change } }));

function command(deps: BridgeCommandDeps = {}, input = `${BEEPER_TOKEN}\n`, fetchImpl?: typeof fetch) {
  const lines: string[] = [];
  const stream = new PassThrough();
  stream.end(input);
  const whatsapp = fakeWhatsApp();
  const run = async (...argv: string[]) => {
    const work = bridgeCommand({ platform: () => "darwin", whatsapp: () => whatsapp.local, signals: new EventEmitter(), launchd: fakeLaunchd(home).host, ...deps });
    try { return await work(argv[0], argv.slice(1), { io: { out: (s) => lines.push(s), err: (s) => lines.push(s), in: stream, ...(fetchImpl ? { fetch: fetchImpl } : {}) }, apps: [], openManaged: () => { throw new Error("The bridge opens no database."); } }); }
    finally { expect(lines.join("\n")).not.toContain(BEEPER_TOKEN); }
  };
  return { run, whatsapp, text: () => lines.join("\n") };
}
/** Connects the fake Beeper and chooses accounts, as the owner does. */
async function connect(...accounts: string[]) {
  expect(await command().run("beeper", "connect", "--url", beeper.url)).toBe(0);
  if (accounts.length) expect(await command().run("beeper", "accounts", ...accounts)).toBe(0);
  beeper.calls.length = 0;
}

function dispatch() {
  const whatsapp = fakeWhatsApp();
  const dispatcher = new Dispatcher({ whatsapp: whatsapp.local, beeper: localBeeper(files), access: localAccess(files) });
  const raw = async (tool: string, args: object, provider = "beeper", ms = 10_000) =>
    await dispatcher.handle({ ...requestOf(tool, args as Record<string, unknown>, ms), provider }, never);
  /** One read as Warden Cloud makes it, with its check of the result. */
  const ask = async <A extends BeeperOperation>(args: A, tool = TOOL[args.op]): Promise<BeeperResults[A["op"]]> => {
    const text = await raw(tool, args);
    for (const secret of [BEEPER_TOKEN, "CANARY", "127.0.0.1"]) expect(text).not.toContain(secret);
    const answer = JSON.parse(text) as { ok: boolean; result?: unknown; error?: { code: string } };
    if (!answer.ok) throw new Error(answer.error!.code);
    return validateBeeperResult(args, answer.result);
  };
  return { ...whatsapp, dispatcher, raw, ask };
}

describe("the Beeper part of the local policy", () => {
  it("selects no account without a file, without a Beeper part and with an empty one", async () => {
    expect(permitsBeeper(loadBeeperPolicy(files), SAM)).toBe(false);
    await connect();
    for (const policy of [{ version: 1 }, { version: 1, whatsapp: { denyChats: [JID] } }, { version: 1, beeper: {} }, { version: 1, beeper: { allowChats: [SAM] } }]) {
      setPolicy(() => policy);
      expect(permitsBeeper(loadBeeperPolicy(files), SAM)).toBe(false);
    }
  });

  it("limits the chats of the chosen accounts, and a deny wins", async () => {
    await connect("telegram");
    const which = () => [SAM, TEAM, KIM].map((chat) => permitsBeeper(loadBeeperPolicy(files), chat));
    expect(which()).toEqual([true, true, false]);
    limit({ allowChats: [SAM, KIM] });
    expect(which()).toEqual([true, false, false]);
    limit({ denyChats: [SAM] });
    expect(which()).toEqual([false, false, false]);
    limit({ allowChats: [], denyChats: [] });
    expect(which()).toEqual([false, false, false]);
    expect(permitsBeeper(loadBeeperPolicy(files), "beeper:account:telegram")).toBe(false);
  });

  it.each<[string, object]>([
    ["a chat name", { denyChats: ["Sam"] }], ["a WhatsApp chat", { denyChats: [JID] }], ["an unknown field", { allow: [] }], ["an account without its person", { accounts: [{ id: "telegram" }] }],
    ["the same account two times", { accounts: [{ id: "telegram", user: "@me" }, { id: "telegram", user: "@other" }] }],
  ])("reads nothing with %s", async (_name, change) => {
    await connect("telegram");
    limit(change);
    const t = dispatch();
    for (const args of [{ op: "listAccounts" } as const, list(), search(), read()]) await expect(t.ask(args)).rejects.toThrow("LOCAL_POLICY_DENIED");
    expect(beeper.calls).toEqual([]);
  });

  it("keeps the WhatsApp and the Beeper limits apart", async () => {
    await connect("telegram", "whatsapp");
    setPolicy((p) => ({ ...p, whatsapp: { allowChats: [] } }));
    const t = dispatch();
    // WhatsApp is closed. The WhatsApp account in Beeper is not.
    expect((await t.ask(read(KIM))).messages).toHaveLength(1);
    expect(JSON.parse(await t.raw("get_messages", ARGS.read, "whatsapp"))).toMatchObject({ error: { code: "LOCAL_POLICY_DENIED" } });
    setPolicy((p) => ({ version: 1, beeper: { ...p.beeper, denyChats: [KIM, SAM, TEAM] } }));
    expect(JSON.parse(await t.raw("get_messages", ARGS.read, "whatsapp"))).toMatchObject({ ok: true });
    await expect(t.ask(read(KIM))).rejects.toThrow("LOCAL_POLICY_DENIED");
    expect(loadPolicy(files)).toEqual({ allow: null, deny: new Set() });
    // An allow for WhatsApp selects no Beeper account.
    setPolicy(() => ({ version: 1, whatsapp: { allowChats: [JID] } }));
    await expect(t.ask(read(KIM))).rejects.toThrow("LOCAL_POLICY_DENIED");
  });
});

describe("the three Beeper reads", () => {
  it("lists the accounts and the chats of the chosen accounts, without a draft, a preview or a merged chat", async () => {
    await connect("telegram");
    const t = dispatch();
    expect(await t.ask({ op: "listAccounts" })).toEqual([{ account: "telegram", network: "Telegram" }]);
    const { chats, next } = await t.ask(list());
    expect(next).toBeNull();
    expect(chats).toEqual([
      { uri: SAM, network: "Telegram", title: "Sam", kind: "person", participants: ["Sam"], participantCount: 2, lastActivityAt: "2026-12-20T09:00:00.000Z" },
      { uri: TEAM, network: "Telegram", title: "Team lunch", kind: "group", participants: ["Sam", "Kim"], participantCount: 3, lastActivityAt: "2026-12-20T09:00:00.000Z" },
    ]);
    expect((await t.ask(list({ query: "LUNCH" }))).chats.map((c) => c.uri)).toEqual([TEAM]);
    expect(await t.ask({ op: "getChat", chat: SAM })).toEqual(chats[0]);
  });

  it("searches the chosen accounts only, also when Beeper returns more, and gives the number of attachments only", async () => {
    await connect("telegram");
    const t = dispatch();
    const { messages, next } = await t.ask(search());
    expect(messages.map((m) => m.chat)).toEqual([SAM, TEAM]);
    expect(messages[0]).toEqual({ chat: SAM, chatTitle: "Sam", from: "Sam", fromOwner: false, at: "2026-12-20T09:00:00.000Z", text: "Lunch at noon?", textTruncated: false, type: "TEXT", attachments: 0 });
    expect(messages[1]!.attachments).toBe(1);
    expect(next).toBeNull();
    expect((await t.ask(search({ accounts: ["telegram"], chat: TEAM }))).messages.map((m) => m.chat)).toEqual([TEAM]);
    const call = beeper.calls.find((c) => c.path === "/v1/messages/search")!;
    expect(call.query.getAll("accountIDs")).toEqual(["telegram"]);
  });

  it("reads one chat, and hides deleted and hidden messages", async () => {
    await connect("telegram");
    beeper.messages.push(fakeMessage("m6", "!sam:local", "telegram", "gone", { isDeleted: true }), fakeMessage("m7", "!sam:local", "telegram", "hidden", { isHidden: true }),
      fakeMessage("m8", "!sam:local", "slack", "other account"), fakeMessage("m9", "!sam:local", "telegram", "x".repeat(5_000), { isSender: true, timestamp: "bad" }));
    const { messages } = await dispatch().ask(read());
    expect(messages.map((m) => [m.text?.length, m.textTruncated, m.fromOwner, m.at])).toEqual([[14, false, false, "2026-12-20T09:00:00.000Z"], [4_000, true, true, null]]);
  });

  it("gives one code for a chat that is not chosen, denied, merged or unknown, and asks Beeper only when the policy permits the chat", async () => {
    await connect("telegram");
    limit({ denyChats: [TEAM] });
    const t = dispatch();
    for (const chat of [SECRET, KIM, TEAM]) for (const args of [read(chat), { op: "getChat", chat } as const]) await expect(t.ask(args)).rejects.toThrow("LOCAL_POLICY_DENIED");
    await expect(t.ask(search({ accounts: ["slack"], chat: SECRET }))).rejects.toThrow("LOCAL_POLICY_DENIED");
    expect(beeper.calls).toEqual([]);
    // The third one is a chat of Slack below the name of a chosen account.
    for (const chat of [MERGED, "beeper:chat:telegram:%21none%3Alocal", "beeper:chat:telegram:%21secret%3Alocal"]) await expect(t.ask(read(chat)), chat).rejects.toThrow("LOCAL_POLICY_DENIED");
    expect(beeper.calls.some((c) => c.path.endsWith("/messages"))).toBe(false);
  });

  it("applies the limits of Warden Cloud with the local ones", async () => {
    await connect("telegram", "whatsapp");
    const t = dispatch();
    expect((await t.ask(list({ accounts: ["telegram"], denyChats: [SAM] }))).chats.map((c) => c.uri)).toEqual([TEAM]);
    limit({ denyChats: [TEAM] });
    expect((await t.ask(search({ denyChats: [SAM] }))).messages.map((m) => m.chat)).toEqual([KIM]);
    beeper.calls.length = 0;
    expect(await t.ask(list({ accounts: ["slack"] }))).toEqual({ chats: [], next: null });
    expect(await t.ask(search({ accounts: [] }))).toEqual({ messages: [], next: null });
    expect(beeper.calls).toEqual([]);
  });

  it("pages with an encrypted cursor that shows no hidden result and fits only its own request", async () => {
    await connect("telegram");
    beeper.messages = [fakeMessage("a1", "!sam:local", "telegram", "one"), fakeMessage("s1", "!secret:local", "slack", "secret"), fakeMessage("a2", "!team:local", "telegram", "two"), fakeMessage("s2", "!secret:local", "slack", "secret")];
    const t = dispatch();
    const first = await t.ask(search({ limit: 1 }));
    expect(first.messages.map((m) => m.text)).toEqual(["one"]);
    expect(first.next).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(first.next!, "base64url").toString("latin1")).not.toContain("at-");
    const second = await t.ask(search({ limit: 1, cursor: first.next! }));
    // The hidden result after the last one gives no cursor.
    expect([second.messages.map((m) => m.text), second.next]).toEqual([["two"], null]);
    for (const other of [search({ query: "other", cursor: first.next! }), search({ denyChats: [TEAM], cursor: first.next! }), list({ cursor: first.next! }), read(SAM, { cursor: first.next! }), search({ cursor: `${first.next!.slice(0, -4)}AAAA` })])
      await expect(t.ask(other)).rejects.toThrow("INVALID_REQUEST");
  });

  it.each([1, 25])("goes on at the same result after %i new or removed results of a hidden chat", async (count) => {
    await connect("telegram");
    const hidden = Array.from({ length: count }, (_, i) => fakeMessage(`s${i}`, "!secret:local", "slack", "secret"));
    const shown = ["one", "two", "three"].map((text, i) => fakeMessage(`a${i}`, i === 1 ? "!team:local" : "!sam:local", "telegram", text));
    const t = dispatch();
    for (const [before, after] of [[shown, [...hidden, ...shown]], [[...hidden, ...shown], shown], [shown, [shown[0]!, ...hidden, ...shown.slice(1)]]]) {
      beeper.messages = before!;
      const first = await t.ask(search({ limit: 1 }));
      beeper.messages = after!;
      const second = await t.ask(search({ limit: 1, cursor: first.next! }));
      const third = await t.ask(search({ limit: 1, cursor: second.next! }));
      expect([first, second, third].map((page) => page.messages.map((m) => m.text))).toEqual([["one"], ["two"], ["three"]]);
      expect(third.next).toBeNull();
    }
  });

  // The cursor of Beeper is 13, 303 or 3003 characters. The last one is too long to keep, so the search for the result starts again.
  it.each([10, 300, 3_000])("gives cursors of one length when a hidden result moves the next one to another page of Beeper (%i)", async (length) => {
    await connect("telegram");
    const shown = Array.from({ length: 20 }, (_, i) => fakeMessage(`${i}`.padEnd(length, "x"), "!sam:local", "telegram", `${i}`));
    const t = dispatch();
    beeper.messages = shown;
    const one = await t.ask(search({ limit: 19 }));
    beeper.messages = [fakeMessage("s", "!secret:local", "slack", "secret"), ...shown];
    const two = await t.ask(search({ limit: 19 }));
    expect(two.messages).toEqual(one.messages);
    expect(two.next!.length).toBe(one.next!.length);
    expect((await t.ask(read(SAM, { limit: 1 }))).next!.length).toBe(one.next!.length);
    for (const { next } of [one, two]) {
      const last = await t.ask(search({ limit: 19, cursor: next! }));
      expect([last.messages.map((m) => m.text), last.next]).toEqual([["19"], null]);
    }
  });

  it("goes on at the same chat of a list, also when a hidden chat got a message or the owner denied that chat", async () => {
    await connect("telegram");
    beeper.chats = ["a", "b", "c"].map((name) => fakeChat(`!${name}:local`, "telegram", name));
    const t = dispatch();
    const { next } = await t.ask(list({ limit: 1 }));
    beeper.chats.unshift(...Array.from({ length: 60 }, (_, i) => fakeChat(`!s${i}:local`, "slack", "secret")));
    const second = await t.ask(list({ limit: 1, cursor: next! }));
    expect(second.chats.map((c) => c.title)).toEqual(["b"]);
    limit({ denyChats: ["beeper:chat:telegram:%21b%3Alocal"] });
    expect((await t.ask(list({ limit: 1, cursor: next! }))).chats.map((c) => c.title)).toEqual(["c"]);
  });

  it("refuses a cursor when its result is gone, and does not guess another place", async () => {
    await connect("telegram");
    beeper.messages = ["one", "two", "three"].map((text, i) => fakeMessage(`a${i}`, "!sam:local", "telegram", text));
    const t = dispatch();
    const pages = [await t.ask(search({ limit: 1 })), await t.ask(read(SAM, { limit: 1 }))];
    beeper.messages.splice(1, 1);
    await expect(t.ask(search({ limit: 1, cursor: pages[0]!.next! }))).rejects.toThrow("INVALID_REQUEST");
    await expect(t.ask(read(SAM, { limit: 1, cursor: pages[1]!.next! }))).rejects.toThrow("INVALID_REQUEST");
  });

  it("follows the pages of Beeper, and stops before the byte limit with a cursor", async () => {
    await connect("telegram");
    beeper.messages = Array.from({ length: 45 }, (_, i) => fakeMessage(`n${i}`, "!sam:local", "telegram", `${i}`.padEnd(4_000, "\u4e2d")));
    const t = dispatch();
    const seen: string[] = [];
    let cursor: string | null = null;
    let answers = 0;
    do {
      const page: BeeperResults["read"] = await t.ask(read(SAM, cursor ? { cursor } : {}));
      seen.push(...page.messages.map((m) => m.text!.replaceAll("\u4e2d", "")));
      cursor = page.next;
      answers++;
    } while (cursor);
    expect(seen).toEqual(Array.from({ length: 45 }, (_, i) => `${i}`));
    expect(answers).toBeGreaterThan(1);
  });

  it("makes GET requests only, and forbids each write before Beeper gets a call", async () => {
    await connect("telegram");
    const t = dispatch();
    for (const args of [{ op: "listAccounts" } as const, list(), search(), read(), { op: "getChat", chat: SAM } as const]) await t.ask(args);
    expect(new Set(beeper.calls.map((c) => c.method))).toEqual(new Set(["GET"]));
    beeper.calls.length = 0;
    for (const [tool, args] of [["beeper_send_message", { op: "send", chat: SAM, text: "x" }], ["beeper_create_draft", { op: "draft", chat: SAM, text: "x" }], ["beeper_read_messages", { op: "send", chat: SAM, text: "x" }],
      ["beeper_list_chats", { op: "createChat", account: "telegram" }], ["beeper_read_messages", { op: "attachment", chat: SAM }]] as const)
      expect(JSON.parse(await t.raw(tool, args))).toMatchObject({ ok: false, error: { code: "FORBIDDEN_OPERATION" } });
    expect(beeper.calls).toEqual([]);
  });

  it("gives one fixed code when Beeper fails, refuses the token or is not connected", async () => {
    const t = dispatch();
    await expect(t.ask({ op: "listAccounts" })).rejects.toThrow("SOURCE_UNAVAILABLE");
    await connect("telegram");
    for (const fault of [401, 500]) { beeper.fault = fault; await expect(t.ask(read())).rejects.toThrow("SOURCE_UNAVAILABLE"); }
    await beeper.stop();
    await expect(t.ask(read())).rejects.toThrow("SOURCE_UNAVAILABLE");
    await beeper.start();
  });

  it("reads nothing of an account that has another person now", async () => {
    await connect("telegram", "slack");
    beeper.accounts[0]!.user = { id: "@other", fullName: "Someone Else" };
    const t = dispatch();
    expect(await t.ask({ op: "listAccounts" })).toEqual([{ account: "slack", network: "Slack" }]);
    expect((await t.ask(list())).chats.map((c) => c.uri)).toEqual([SECRET]);
    await expect(t.ask(read())).rejects.toThrow("LOCAL_POLICY_DENIED");
  });
});

describe("the connection to Beeper", () => {
  const serve = async (answer: http.RequestListener) => {
    const server = http.createServer(answer);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    cleanups.push(() => { server.closeAllConnections(); return new Promise((done) => server.close(done)); });
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const accounts = (url: string, stop?: AbortSignal) => new BeeperClient({ url, token: BEEPER_TOKEN }, stop).accounts();

  // Node has setGlobalProxyFromEnv only since 24.14.0.
  it.skipIf(typeof http.setGlobalProxyFromEnv !== "function")("never uses the proxy of the environment", async () => {
    const seen: string[] = [];
    const proxy = await serve((req, res) => { seen.push(req.url!); res.end("[]"); });
    proxy.server.on("connect", (req, socket) => { seen.push(req.url!); socket.destroy(); });
    cleanups.push(http.setGlobalProxyFromEnv({ http_proxy: proxy.url, HTTP_PROXY: proxy.url }));
    // The proxy is on for every other request, also to this Mac.
    await new Promise<void>((done, fail) => { http.get(`${beeper.url}/probe`, (res) => { res.resume().on("end", done); }).on("error", fail); });
    expect(seen).toEqual([`${beeper.url}/probe`]);
    expect(await accounts(beeper.url)).toHaveLength(3);
    expect(seen).toHaveLength(1);
    expect(beeper.calls.map((c) => c.path)).toEqual(["/v1/accounts"]);
  });

  it("shows no token, query or chat in the debug logs of Node", async () => {
    // Node reads NODE_DEBUG only at its start, so this needs a new process.
    const script = `
      const { BeeperClient } = await import(process.env.TEST_MODULE);
      const client = new BeeperClient({ url: process.env.TEST_URL, token: process.env.TEST_TOKEN });
      await client.search({ accounts: ["telegram"], query: "QUERY-CANARY", limit: 20, cursor: null });
      await client.messages("!sam:local", null);`;
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, NODE_DEBUG: "net,http", TEST_MODULE: new URL("../src/bridge/local/beeper-api.ts", import.meta.url).href, TEST_URL: beeper.url, TEST_TOKEN: BEEPER_TOKEN } });
    let log = "";
    child.stderr.setEncoding("utf8").on("data", (part: string) => { log += part; });
    expect((await once(child, "close"))[0], log.replaceAll(BEEPER_TOKEN, "TOKEN")).toBe(0);
    expect(beeper.calls.map((c) => [c.path, c.query.get("query"), c.auth])).toEqual([["/v1/messages/search", "QUERY-CANARY", `Bearer ${BEEPER_TOKEN}`], ["/v1/chats/!sam:local/messages", null, `Bearer ${BEEPER_TOKEN}`]]);
    // The logs were on for the connection to Beeper.
    expect(log).toMatch(/^NET \d+: /m);
    expect(log).toMatch(/^HTTP \d+: /m);
    expect(log).toContain(new URL(beeper.url).port);
    // Only the number, so a failure message does not show the log.
    expect([BEEPER_TOKEN, "QUERY-CANARY", "sam:local"].filter((secret) => log.includes(secret)).length).toBe(0);
  });

  it("follows no redirect", async () => {
    const { url } = await serve((_req, res) => { res.writeHead(302, { location: `${beeper.url}/v1/accounts` }).end(); });
    await expect(accounts(url)).rejects.toMatchObject({ kind: "failed" });
    expect(beeper.calls).toEqual([]);
  });

  it("stops an answer that is too large, without its end", async () => {
    const closed = vi.fn();
    const { url } = await serve((_req, res) => { res.on("close", closed); res.write(Buffer.alloc(9 * 1024 * 1024, " ")); });
    await expect(accounts(url)).rejects.toMatchObject({ kind: "invalid" });
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  });

  it("stops at the signal before and during an answer", async () => {
    const { url } = await serve((_req, res) => { res.write("["); });
    await expect(accounts(url, AbortSignal.abort())).rejects.toMatchObject({ kind: "offline" });
    await expect(accounts(url, AbortSignal.timeout(100))).rejects.toMatchObject({ kind: "offline" });
  });
});

describe("a change by the owner during a read", () => {
  const during = async (path: string, change: () => unknown, args: BeeperOperation) => {
    let done = false;
    beeper.before = async (call) => { if (!done && call.path.endsWith(path)) { done = true; await change(); } };
    const result = dispatch().ask(args);
    await expect(result).rejects.toThrow();
    expect(done).toBe(true);
    return await result.catch((error: Error) => error.message);
  };

  it("gives no data after a new limit, another choice, a disconnect, a new person or a broken file", async () => {
    await connect("telegram");
    const start = policyFile();
    const reset = async () => { beeper.before = undefined; beeper.accounts[0]!.user = { id: "@me", fullName: "Alex Example" }; writeFileSync(files.policy, JSON.stringify(start), { mode: 0o600 }); };
    expect(await during("/messages", () => limit({ denyChats: [SAM] }), read())).toBe("SOURCE_UNAVAILABLE");
    await reset();
    expect(await during("/search", () => limit({ accounts: [] }), search())).toBe("SOURCE_UNAVAILABLE");
    await reset();
    expect(await during("/chats", () => { beeper.accounts[0]!.user = { id: "@other" }; }, list())).toBe("SOURCE_UNAVAILABLE");
    await reset();
    expect(await during("/chats", () => writeFileSync(files.policy, "{"), list())).toBe("LOCAL_POLICY_DENIED");
    await reset();
    expect(await during("/messages", () => command().run("beeper", "disconnect"), read())).toBe("SOURCE_UNAVAILABLE");
  });

  it("gives no data after a pause, also when the owner resumed since", async () => {
    await connect("telegram");
    expect(await during("/messages", () => { setPaused(files, true); setPaused(files, false); }, read())).toBe("BRIDGE_PAUSED");
    setPaused(files, true);
    beeper.calls.length = 0;
    await expect(dispatch().ask(list())).rejects.toThrow("BRIDGE_PAUSED");
    expect(beeper.calls).toEqual([]);
  });

  it("a change of the WhatsApp limits does not stop a Beeper read", async () => {
    await connect("telegram");
    beeper.before = (call) => { if (call.path.endsWith("/messages")) setPolicy((p) => ({ ...p, whatsapp: { denyChats: [JID] } })); };
    expect((await dispatch().ask(read())).messages).toHaveLength(1);
  });

  it("answers at the deadline, and stops the call to Beeper", async () => {
    await connect("telegram");
    beeper.before = () => new Promise((resolve) => setTimeout(resolve, 400));
    expect(JSON.parse(await dispatch().raw("beeper_read_messages", read(), "beeper", 100))).toMatchObject({ error: { code: "DEADLINE_EXCEEDED" } });
    expect(beeper.calls).toHaveLength(1);
  });
});

describe("the announcement to the server", () => {
  const online = async (options: { old?: boolean; whatsapp?: boolean } = {}) => {
    const server = await bridgeServer(options);
    const stop = new AbortController();
    const whatsapp = { ...fakeWhatsApp().local, setUp: () => options.whatsapp !== false };
    if (!existsSync(files.device)) saveDevice(files, DEVICE);
    const states: string[] = [];
    const daemon = runDaemon({ files, device: DEVICE, bridgeVersion: "0.1.0", whatsapp, beeper: localBeeper(files), disabled: false, connect: server.connect, signals: new EventEmitter(), stop: stop.signal, random: () => 0,
      onState: (state, error) => states.push(`${state} ${error}`) });
    cleanups.push(async () => { stop.abort(); await daemon; await server.close(); });
    return { server, states, daemon };
  };
  const providers = (server: Awaited<ReturnType<typeof bridgeServer>>) => server.peers.at(-1)!.hello.capabilities.map((c) => c.provider);

  it("serves both providers on one connection to a new server", async () => {
    await connect("telegram");
    const { server } = await online();
    await server.until(() => server.peers.length === 1);
    expect(server.peers[0]!.hello.capabilities).toEqual([WHATSAPP_CAPABILITY, { ...BEEPER_CAPABILITY, connection: loadBeeperConnection(files)!.id }]);
    expect((await server.beeper("beeper_list_chats", list())).chats.map((c) => c.uri)).toEqual([SAM, TEAM]);
    expect((await server.beeper("beeper_search_messages", search())).messages).toHaveLength(2);
    expect((await server.beeper("beeper_read_messages", read())).messages).toHaveLength(1);
    expect(await server.call("get_messages", { op: "read", chat: CHAT, range: { limit: 1 } })).toHaveLength(1);
    // Nothing that the Mac sent before the messages holds the token.
    expect(JSON.stringify([server.peers[0]!.hello, server.upgrades.map((u) => u.headers)])).not.toContain(BEEPER_TOKEN);
  });

  it("announces only WhatsApp to an old server, which stays online", async () => {
    await connect("telegram");
    const { server, states } = await online({ old: true });
    await server.until(() => server.peers.length === 1);
    expect(server.peers[0]!.hello.capabilities).toEqual([WHATSAPP_CAPABILITY]);
    await vi.waitFor(() => expect(states.at(-1)).toBe("online null"));
    expect(server.closes).toEqual([]);
  });

  it("refuses a Beeper request on a connection that did not announce Beeper", async () => {
    await connect("telegram");
    const { server } = await online({ old: true });
    await server.until(() => server.peers.length === 1);
    await expect(server.beeper("beeper_read_messages", read())).rejects.toThrow("FORBIDDEN_OPERATION");
    expect(beeper.calls).toEqual([]);
    expect(await server.call("get_messages", { op: "read", chat: CHAT, range: { limit: 1 } })).toHaveLength(1);
  });

  it("does not announce Beeper before the owner connects it and chooses an account, and then connects again with it", async () => {
    const { server } = await online();
    await server.until(() => server.peers.length === 1);
    expect(providers(server)).toEqual(["whatsapp"]);
    await connect();
    expect(localBeeper(files).ready()).toBe(false);
    await command().run("beeper", "accounts", "telegram");
    await server.until(() => server.peers.length === 2);
    expect(providers(server)).toEqual(["whatsapp", "beeper"]);
    await command().run("beeper", "disconnect");
    await server.until(() => server.peers.length === 3);
    expect(providers(server)).toEqual(["whatsapp"]);
  });

  it("a Mac with only Beeper announces only Beeper, and sends no hello to an old server", async () => {
    await connect("telegram");
    const fresh = await online({ whatsapp: false });
    await fresh.server.until(() => fresh.server.peers.length === 1);
    expect(providers(fresh.server)).toEqual(["beeper"]);
    await cleanups.pop()!();
    const old = await online({ old: true, whatsapp: false });
    await vi.waitFor(() => expect(old.states).toContain("offline SOURCE_UNAVAILABLE"));
    expect(old.server.peers).toEqual([]);
    expect(old.server.closes.every((code) => code === 1000)).toBe(true);
  });

  const connectionOf = (server: Awaited<ReturnType<typeof bridgeServer>>) => server.peers.at(-1)!.hello.capabilities.find((c) => c.provider === "beeper")?.connection;
  /** Starts the bridge, waits for its hello, and stops it. Gives the Beeper connection of the hello. */
  const seenBy = async (options: { whatsapp?: boolean } = {}) => {
    const { server } = await online(options);
    await server.until(() => server.peers.length === 1);
    const connection = connectionOf(server);
    await cleanups.pop()!();
    return connection;
  };

  it("a Mac with only Beeper tells the server when every account is off, and comes back as another connection", async () => {
    await connect("telegram");
    const { server, states } = await online({ whatsapp: false });
    await server.until(() => server.peers.length === 1);
    const before = connectionOf(server);
    expect(before).toMatch(/^[0-9a-f]{32}$/);
    await command().run("beeper", "accounts", "--none");
    await server.until(() => server.peers.length === 2);
    expect(server.peers[1]!.hello.capabilities).toEqual([]);
    // The Mac stays connected, and it serves nothing.
    await vi.waitFor(() => expect(states.at(-1)).toBe("online null"));
    await expect(server.beeper("beeper_read_messages", read())).rejects.toThrow("FORBIDDEN_OPERATION");
    await command().run("beeper", "accounts", "telegram");
    await server.until(() => server.peers.length === 3);
    expect(connectionOf(server)).toMatch(/^[0-9a-f]{32}$/);
    expect(connectionOf(server)).not.toBe(before);
  });

  it.each([["with only Beeper", false], ["with WhatsApp too", true]])("a Mac %s shows a removal that began and ended while the bridge was off", async (_name, whatsapp) => {
    await connect("telegram");
    const seen = [await seenBy({ whatsapp })];
    await command().run("beeper", "disconnect");
    await connect("telegram");
    seen.push(await seenBy({ whatsapp }));
    await command().run("beeper", "accounts", "--none");
    await command().run("beeper", "accounts", "telegram");
    seen.push(await seenBy({ whatsapp }));
    // The owner can also empty the list by hand.
    limit({ accounts: [] });
    await command().run("beeper", "accounts", "telegram");
    seen.push(await seenBy({ whatsapp }));
    expect(seen.every((id) => /^[0-9a-f]{32}$/.test(id!))).toBe(true);
    expect(new Set(seen).size).toBe(4);
  });

  it("keeps the connection over a lost socket, a pause, an outage of Beeper, another choice of accounts and a restart", async () => {
    await connect("telegram");
    const { server } = await online({ whatsapp: false });
    await server.until(() => server.peers.length === 1);
    const before = connectionOf(server);
    expect(before).toMatch(/^[0-9a-f]{32}$/);
    server.peers[0]!.socket.terminate();
    await server.until(() => server.peers.length === 2);
    expect(connectionOf(server)).toBe(before);
    setPaused(files, true);
    await server.until(() => server.closes.includes(4003));
    setPaused(files, false);
    await server.until(() => server.peers.length === 3);
    expect(connectionOf(server)).toBe(before);
    await command().run("beeper", "accounts", "telegram", "slack");
    await command().run("beeper", "accounts", "slack");
    await cleanups.pop()!();
    await beeper.stop();
    expect(await seenBy({ whatsapp: false })).toBe(before);
    await beeper.start();
  });

  it("does not announce WhatsApp after a Beeper disconnect on a Mac without the reader", async () => {
    // Without any Beeper, the announcement of WhatsApp is as before.
    const never = await online({ whatsapp: false });
    await never.server.until(() => never.server.peers.length === 1);
    expect(never.server.peers[0]!.hello.capabilities).toEqual([WHATSAPP_CAPABILITY]);
    await cleanups.pop()!();
    await connect("telegram");
    const { server } = await online({ whatsapp: false });
    await server.until(() => server.peers.length === 1);
    await command().run("beeper", "disconnect");
    await server.until(() => server.peers.length === 2);
    expect(server.peers[1]!.hello.capabilities).toEqual([]);
    await cleanups.pop()!();
    // An old server refuses an empty hello, so it gets none.
    const old = await online({ old: true, whatsapp: false });
    await vi.waitFor(() => expect(old.states).toContain("offline SOURCE_UNAVAILABLE"));
    expect(old.server.peers).toEqual([]);
  });
});

describe("warden bridge beeper", () => {
  it("connects with every account off, and keeps the token encrypted and private", async () => {
    const t = command();
    expect(await t.run("beeper", "connect", "--url", beeper.url)).toBe(0);
    expect(t.text()).toContain("off  telegram");
    expect(policyFile()).toEqual({ version: 1, beeper: { accounts: [] } });
    for (const name of readdirSync(files.dir)) {
      expect(statSync(join(files.dir, name)).mode & 0o777, name).toBe(0o600);
      expect(readFileSync(join(files.dir, name), "utf8"), name).not.toContain(BEEPER_TOKEN);
    }
    expect(loadBeeperConnection(files)).toMatchObject({ url: beeper.url, token: BEEPER_TOKEN });
    chmodSync(files.beeper, 0o644);
    expect(localBeeper(files).ready()).toBe(false);
    await expect(dispatch().ask({ op: "listAccounts" })).rejects.toThrow("SOURCE_UNAVAILABLE");
  });

  it("chooses accounts by ID, keeps the other limits, and refuses an unknown one", async () => {
    await connect("telegram");
    setPolicy((p) => ({ ...p, whatsapp: { denyChats: [JID] }, beeper: { ...p.beeper, denyChats: [TEAM] } }));
    expect(await command().run("beeper", "accounts", "whatsapp", "slack")).toBe(0);
    expect(policyFile()).toEqual({ version: 1, whatsapp: { denyChats: [JID] }, beeper: { accounts: [{ id: "whatsapp", user: "@wa" }, { id: "slack", user: "@me" }], denyChats: [TEAM] } });
    await expect(command().run("beeper", "accounts", "matrix")).rejects.toThrow("Nothing changed.");
    const t = command();
    await t.run("beeper", "accounts");
    expect(t.text()).toMatch(/off +telegram.*\non +whatsapp.*\non +slack/);
    await beeper.stop();
    // The owner can always take the access away.
    expect(await command().run("beeper", "accounts", "--none")).toBe(0);
    expect(policyFile().beeper!.accounts).toEqual([]);
    await beeper.start();
  });

  it("saves at most 200 accounts, and changes nothing for more", async () => {
    await connect("telegram");
    const before = readFileSync(files.policy, "utf8");
    beeper.accounts = Array.from({ length: 201 }, (_, i) => ({ accountID: `a${i}`, network: "Telegram", user: { id: "@me" } }));
    const ids = beeper.accounts.map((a) => String(a.accountID));
    await expect(command().run("beeper", "accounts", ...ids)).rejects.toThrow("at most 200");
    expect(readFileSync(files.policy, "utf8")).toBe(before);
    expect(await command().run("beeper", "accounts", ...ids.slice(1))).toBe(0);
    expect(loadBeeperPolicy(files).accounts.size).toBe(200);
  });

  it("shows the IDs of the chats for the local limits", async () => {
    await connect("telegram");
    limit({ denyChats: [SAM] });
    const t = command();
    expect(await t.run("beeper", "chats", "lunch")).toBe(0);
    expect(t.text()).toContain(TEAM);
    const all = command();
    await all.run("beeper", "chats");
    // The owner also sees a chat that the policy denies, but no chat of an account that is off.
    expect(all.text()).toMatch(new RegExp(`denied +${SAM.replaceAll(".", "\\.")}`));
    for (const hidden of [SECRET, KIM, MERGED, "CANARY"]) expect(all.text()).not.toContain(hidden);
  });

  it("disconnects: the token and the choice go, and the limits of the chats stay", async () => {
    await connect("telegram");
    limit({ denyChats: [TEAM] });
    expect(await command().run("beeper", "disconnect")).toBe(0);
    expect([files.beeper, files.beeperKey].map((path) => existsSync(path))).toEqual([false, false]);
    expect(policyFile()).toEqual({ version: 1, beeper: { accounts: [], denyChats: [TEAM] } });
    await expect(command().run("beeper", "accounts")).rejects.toThrow("warden bridge beeper connect");
  });

  it("removes the token also when the policy is broken, and a new connection needs a good policy", async () => {
    await connect("telegram");
    writeFileSync(files.policy, "{");
    await expect(command().run("beeper", "disconnect")).rejects.toThrow("policy.json");
    expect(existsSync(files.beeper)).toBe(false);
    await expect(command().run("beeper", "connect", "--url", beeper.url)).rejects.toThrow("policy.json");
    expect(existsSync(files.beeper)).toBe(false);
  });

  it("refuses a second connection, a bad token, a wrong token and an address of another machine", async () => {
    await expect(command({}, "short\n").run("beeper", "connect", "--url", beeper.url)).rejects.toThrow("This is not a Beeper token.");
    await expect(command({}, "wrong-token-0001\n").run("beeper", "connect", "--url", beeper.url)).rejects.toThrow("Beeper refused the token.");
    await expect(command().run("beeper", "connect", "--url", "http://192.168.1.5:23373")).rejects.toThrow("only on this Mac");
    expect(existsSync(files.beeper)).toBe(false);
    await connect();
    await expect(command().run("beeper", "connect", "--url", beeper.url)).rejects.toThrow("connected already");
  });

  it("takes loopback addresses only, with the default port 23373", () => {
    expect(loopbackOrigin("http://localhost")).toBe("http://127.0.0.1:23373");
    expect(loopbackOrigin("http://127.0.0.1:80/")).toBe("http://127.0.0.1:80");
    expect(loopbackOrigin("http://[::1]:24000")).toBe("http://[::1]:24000");
    for (const bad of ["https://127.0.0.1", "http://127.1", "http://0.0.0.0:23373", "http://127.0.0.1.example.com", "http://user@127.0.0.1", "http://127.0.0.1/v1", "http://127.0.0.1:0", "http://127.0.0.1:99999", "http://example.com", ""])
      expect(() => loopbackOrigin(bad), bad).toThrow("only on this Mac");
  });

  it("pairs a Mac that has only Beeper, and tells the owner when the server has no Beeper yet", async () => {
    const pair = async (old: boolean) => {
      const server = await bridgeServer({ old });
      cleanups.push(() => server.close());
      const t = command({ connect: server.connect }, `${TOKEN}\n`);
      t.whatsapp.source.available.mockResolvedValue(false);
      t.whatsapp.local.setUp = () => false;
      return { t, done: t.run("pair") };
    };
    const without = await pair(false);
    expect(await without.done).toBe(1);
    expect(without.t.text()).toContain("warden bridge beeper connect");
    await connect("telegram");
    await expect((await pair(true)).done).rejects.toThrow("does not support Beeper yet");
    expect(existsSync(files.device)).toBe(false);
    expect(await (await pair(false)).done).toBe(0);
    expect(existsSync(files.device)).toBe(true);
  });

  it("shows Beeper in the status only after a connection", async () => {
    const status = async () => { const t = command(); await t.run("status", "--json"); return JSON.parse(t.text()) as object; };
    expect(await status()).not.toHaveProperty("beeper");
    await connect("telegram");
    expect(await status()).toMatchObject({ beeper: { state: "available", accounts: 1 } });
    beeper.fault = 500;
    expect(await status()).toMatchObject({ beeper: { state: "unavailable", accounts: 1 } });
    const t = command();
    await t.run("status");
    expect(t.text()).toMatch(/Beeper: +unavailable, 1 account chosen/);
  });

  it("never repeats an argument, which can be a token", async () => {
    for (const argv of [["beeper", BEEPER_TOKEN], ["beeper", "connect", BEEPER_TOKEN], ["beeper", "connect", `--token=${BEEPER_TOKEN}`], ["beeper"]]) {
      const t = command();
      expect(typeof await t.run(...argv)).toBe("symbol");
      expect(t.text()).toBe("");
    }
  });
});
