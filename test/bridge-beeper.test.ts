/** Beeper on the Mac side of the bridge: the local policy, the three reads, the daemon and the commands. The Beeper API is a fake one on 127.0.0.1. */
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BEEPER_CAPABILITY, BEEPER_WRITE_CAPABILITY, beeperWriteContentHash, draftFingerprint, participantsHash, type BeeperChatDetails, type BeeperOperation, type BeeperResults, type BeeperTool, type BeeperWriteOperation, type BeeperWritePayload } from "../src/bridge/beeper-contract.js";
import { BeeperClient } from "../src/bridge/local/beeper-api.js";
import { BeeperWrites, MAX_WRITE_ENTRIES } from "../src/bridge/local/beeper-writes.js";
import { localBeeper, loopbackOrigin } from "../src/bridge/local/beeper.js";
import { loadBeeperConnection } from "../src/bridge/local/beeper-credentials.js";
import { runDaemon } from "../src/bridge/local/daemon.js";
import { bridgeFiles, isBridgeFile, saveDevice, type BridgeFiles } from "../src/bridge/local/device.js";
import { Dispatcher } from "../src/bridge/local/dispatch.js";
import { beeperWritesOn, loadBeeperPolicy, loadPolicy, localAccess, permitsBeeper, setBeeperWrites, setPaused } from "../src/bridge/local/policy.js";
import { validateBeeperResult } from "../src/bridge/validate.js";
import { WHATSAPP_CAPABILITY } from "../src/bridge/whatsapp-contract.js";
import { bridgeCommand, type BridgeCommandDeps } from "../src/cli/bridge.js";
import { ARGS, CHAT, DEVICE, fakeWhatsApp, JID, requestOf, tempHome, TOKEN } from "./helpers/bridge.js";
import { bridgeServer } from "./helpers/bridge-server.js";
import { BEEPER_TOKEN, BRIDGE_KIM as KIM, bridgeChat as fakeChat, FakeBridgeBeeper as FakeBeeper, fakeMessage, MERGED, people, SAM, SECRET, TEAM } from "./helpers/fake-beeper.js";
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
const TOOL: Record<BeeperOperation["op"], BeeperTool> = { listAccounts: "beeper_list_chats", listChats: "beeper_list_chats", getChat: "beeper_read_messages", search: "beeper_search_messages", read: "beeper_read_messages",
  createDraft: "beeper_create_draft", sendDraft: "beeper_send_draft", sendMessage: "beeper_send_message" };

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
/** The switch for the writes, as the owner uses it. */
const writes = async (...words: string[]) => { const t = command(); return { code: await t.run("beeper", "writes", ...words), text: t.text() }; };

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

  it("makes GET requests only for reads, and forbids each unknown write before Beeper gets a call", async () => {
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
      await client.messages("!sam:local", null);
      await client.draft("!team:local", "TEXT-CANARY");
      await client.send("!team:local", "TEXT-CANARY");`;
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, NODE_DEBUG: "net,http", TEST_MODULE: new URL("../src/bridge/local/beeper-api.ts", import.meta.url).href, TEST_URL: beeper.url, TEST_TOKEN: BEEPER_TOKEN } });
    let log = "";
    child.stderr.setEncoding("utf8").on("data", (part: string) => { log += part; });
    expect((await once(child, "close"))[0], log.replaceAll(BEEPER_TOKEN, "TOKEN")).toBe(0);
    expect(beeper.calls.map((c) => [c.path, c.query.get("query"), c.auth])).toEqual([["/v1/messages/search", "QUERY-CANARY", `Bearer ${BEEPER_TOKEN}`], ["/v1/chats/!sam:local/messages", null, `Bearer ${BEEPER_TOKEN}`],
      ["/v1/chats/!team:local", null, `Bearer ${BEEPER_TOKEN}`], ["/v1/chats/!team:local/messages", null, `Bearer ${BEEPER_TOKEN}`]]);
    // The logs were on for the connection to Beeper.
    expect(log).toMatch(/^NET \d+: /m);
    expect(log).toMatch(/^HTTP \d+: /m);
    expect(log).toContain(new URL(beeper.url).port);
    // Only the number, so a failure message does not show the log.
    expect([BEEPER_TOKEN, "QUERY-CANARY", "TEXT-CANARY", "sam:local", "team:local"].filter((secret) => log.includes(secret)).length).toBe(0);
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

/* ---------- The writes ---------- */

let serial = 0;
const SAM_PEOPLE = participantsHash([{ id: "@me", self: true }, { id: "@sam", self: false }]);
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
/** A write as Warden Cloud makes it after the owner approved it. `change`: other content, which the approval also covers. `auth`: another authorization. */
function approved<P extends BeeperWritePayload>(payload: P, auth: object = {}): BeeperWriteOperation & { op: P["op"] } {
  serial++;
  return { ...payload, requestId: `req-${serial}`, authorization: { kind: "owner_approved", approvalId: `apr-${serial}`, contentHash: beeperWriteContentHash(payload), expiresAt: inMs(60_000), ...auth } } as never;
}
const draft = (change: object = {}, auth?: object) => approved({ op: "createDraft", chat: SAM, text: "See you at noon", ...change }, auth);
const sendDraft = (change: object = {}, auth?: object) => approved({ op: "sendDraft", chat: SAM, text: "See you at noon", participantsHash: SAM_PEOPLE, draftFingerprint: draftFingerprint("See you at noon"), ...change }, auth);
const message = (change: object = {}, auth?: object) => approved({ op: "sendMessage", chat: SAM, text: "See you at noon", participantsHash: SAM_PEOPLE, ...change }, auth);

describe("the Beeper writes", () => {
  /** A new dispatcher has only what is on the disk, as after a restart of the bridge. */
  const mac = (now?: () => number, stop: AbortSignal = never, limits?: Parameters<Dispatcher["handle"]>[2], local = localBeeper(files)) => {
    const dispatcher = new Dispatcher({ whatsapp: fakeWhatsApp().local, beeper: local, access: localAccess(files), now });
    const ask = async <A extends BeeperOperation>(args: A, ms = 10_000, version = 3): Promise<BeeperResults[A["op"]]> => {
      const text = await dispatcher.handle({ ...requestOf(TOOL[args.op], args as unknown as Record<string, unknown>, ms), provider: "beeper" }, stop, limits, version);
      for (const secret of [BEEPER_TOKEN, "CANARY", "127.0.0.1", "failed for"]) expect(text).not.toContain(secret);
      const answer = JSON.parse(text) as { ok: boolean; result?: unknown; error?: { code: string; retryable: boolean } };
      if (!answer.ok) throw new Error(answer.error!.code);
      return validateBeeperResult(args, answer.result);
    };
    return { dispatcher, ask };
  };
  const chat = () => beeper.chat("!sam:local");
  const ledger = () => JSON.parse(readFileSync(files.beeperWrites, "utf8")) as { version: 1; entries: Array<{ ids: string[]; at: number; until: number; open: boolean }> };
  beforeEach(async () => { await connect("telegram"); await writes("on"); chat().draft = null; });

  describe("the local switch", () => {
    const each = (): BeeperWriteOperation[] => [draft(), message(), sendDraft()];
    /** Each refusal comes before any call to Beeper, and no approval counts as used. */
    const refuseAll = async (args = each()) => {
      beeper.calls.length = 0;
      for (const write of args) await expect(mac().ask(write), write.op).rejects.toThrow("LOCAL_POLICY_DENIED");
      expect(beeper.calls).toEqual([]);
      expect(existsSync(files.beeperWrites)).toBe(false);
    };

    it("refuses each write without the setting, permits it when it is on, and refuses it again when it is off", async () => {
      rmSync(files.beeperLocalWrites);
      await refuseAll();
      await writes("on");
      // The order of `each` writes the draft before it sends it.
      for (const args of each()) expect(await mac().ask(args), args.op).toBeTruthy();
      expect(beeper.writes()).toHaveLength(3);
      await writes("off");
      rmSync(files.beeperWrites);
      await refuseAll();
    });

    it("sends nothing later: after a refusal, only a new request of the server can write", async () => {
      await writes("off");
      const args = message();
      await refuseAll([args]);
      await writes("on");
      const t = mac();
      await t.ask(read());
      expect(beeper.writes()).toEqual([]);
      // The approval is not used and has not ended, so the same checks decide about the new request.
      await expect(t.ask({ ...args, text: "Other" })).rejects.toThrow("CONTENT_HASH_MISMATCH");
      expect(await t.ask(args)).toMatchObject({ sent: true });
      await expect(t.ask(args)).rejects.toThrow("REPLAY_DETECTED");
    });

    it("does not replace the other checks when it is on", async () => {
      await expect(mac().ask(message({}, { expiresAt: inMs(-1_000) }))).rejects.toThrow("APPROVAL_EXPIRED");
      limit({ denyChats: [SAM] });
      await expect(mac().ask(message())).rejects.toThrow("LOCAL_POLICY_DENIED");
      expect(beeper.writes()).toEqual([]);
    });

    it("refuses a write when the owner turns it off during the checks, and leaves the approval unused", async () => {
      beeper.before = (call) => { if (call.path === "/v1/chats/!sam:local") setBeeperWrites(files, false); };
      await expect(mac().ask(message())).rejects.toThrow("LOCAL_POLICY_DENIED");
      expect([beeper.writes(), existsSync(files.beeperWrites)]).toEqual([[], false]);
    });

    it("closes the used approval without a call to Beeper when the owner turns it off while the claim goes to the disk", async () => {
      class OffDuringClaim extends BeeperWrites {
        override claim(...given: Parameters<BeeperWrites["claim"]>): void { super.claim(...given); setBeeperWrites(files, false); }
      }
      const args = message();
      await expect(mac(undefined, never, undefined, { ...localBeeper(files), writes: new OffDuringClaim(files) }).ask(args)).rejects.toThrow("LOCAL_POLICY_DENIED");
      expect(beeper.writes()).toEqual([]);
      expect(ledger().entries).toMatchObject([{ open: false }]);
      await writes("on");
      await expect(mac().ask(args)).rejects.toThrow("REPLAY_DETECTED");
    });

    it("reads as before while the writes are off", async () => {
      await writes("off");
      const t = dispatch();
      expect((await t.ask(list())).chats.map((c) => c.uri)).toEqual([SAM, TEAM]);
      expect((await t.ask(search())).messages).toHaveLength(2);
      expect((await t.ask(read())).messages).toHaveLength(1);
      expect(await mac().ask({ op: "getChat", chat: SAM })).toMatchObject({ uri: SAM });
    });

    it.each(["", "{", "{}", '{"version":1,"writes":"off"}', '{"version":1,"writes":true}', '{"version":2,"writes":"on"}', '{"version":1,"writes":"on","x":1}'])("is off with the content %j", async (content) => {
      writeFileSync(files.beeperLocalWrites, content, { mode: 0o600 });
      await refuseAll();
    });

    it("is off when others can open its file", async () => {
      chmodSync(files.beeperLocalWrites, 0o644);
      await refuseAll();
    });

    it("has its own private file, so policy.json stays as an earlier version knows it", async () => {
      await writes("off");
      const before = readFileSync(files.policy, "utf8");
      // This policy has no word about the writes, and it stays readable.
      expect(JSON.parse(before)).toEqual({ version: 1, beeper: { accounts: [{ id: "telegram", user: "@me" }] } });
      expect(permitsBeeper(loadBeeperPolicy(files), SAM)).toBe(true);
      await writes("on");
      expect(readFileSync(files.policy, "utf8")).toBe(before);
      expect(statSync(files.beeperLocalWrites).mode & 0o777).toBe(0o600);
      // An uninstall knows the file.
      expect(isBridgeFile("beeper-local-writes.json")).toBe(true);
    });
  });

  describe("getChat with beeper/3", () => {
    it("gives the facts for an approval, and never the text of the draft", async () => {
      const details = await mac().ask({ op: "getChat", chat: SAM }) as BeeperChatDetails;
      expect(details).toMatchObject({ uri: SAM, participantsComplete: true, participantsHash: SAM_PEOPLE, hasDraft: false, draftFingerprint: null, isMerged: false, isReadOnly: false, maxTextChars: null,
        people: [{ id: "@me", name: "Alex Example", named: true, handles: [], self: true }, { id: "@sam", name: "Sam", named: true, handles: [], self: false }] });
      chat().draft = { text: "DRAFT-CANARY" };
      Object.assign(chat(), { isReadOnly: true, capabilities: { maxTextLength: 50 }, mergedIntoChatID: "!merged:local" });
      expect(await mac().ask({ op: "getChat", chat: SAM })).toMatchObject({ hasDraft: true, draftFingerprint: draftFingerprint("DRAFT-CANARY"), isMerged: true, isReadOnly: true, maxTextChars: 50 });
      chat().draft = { text: "DRAFT-CANARY", attachments: [{ id: "a" }] };
      expect(await mac().ask({ op: "getChat", chat: SAM })).toMatchObject({ hasDraft: true, draftFingerprint: null });
    });

    describe("sameName", () => {
      const sameName = async () => (await mac().ask({ op: "getChat", chat: SAM }) as BeeperChatDetails).sameName;
      const add = (over: Parameters<typeof fakeChat>[3] = {}, title = "Sam", account = "telegram") => beeper.chats.push(fakeChat("!other:local", account, title, { participants: people("Sam"), ...over }));

      it("is null when no other chat of the account has the name", async () => {
        add({}, "Sam Smith");
        beeper.chats.push(fakeChat("!slack:local", "slack", "Sam"));
        expect(await sameName()).toBeNull();
        const calls = beeper.calls.filter((c) => c.path === "/v1/chats/search");
        expect(calls.map((c) => Object.fromEntries(c.query))).toEqual([{ query: "Sam", scope: "titles", accountIDs: "telegram", limit: "200" }]);
      });

      it.each<[string, object]>([["the type", { type: "group" }], ["the number of people", { participants: people("Sam", "Kim") }], ["the last activity", { lastActivity: "2026-12-20T09:01:00Z" }],
        ["the people", { participants: people("Kim") }], ["a phone number", { participants: { ...people("Sam"), items: [{ id: "@me", isSelf: true }, { id: "@sam", fullName: "Sam", phoneNumber: "+15550101" }] } }]])("is distinct when the other chat differs in %s", async (_name, over) => {
        add(over);
        expect(await sameName()).toBe("distinct");
      });

      it.each<[string, object, string?]>([["has the same details", {}], ["has a name that looks the same", {}, " \uff33AM\u200b "], ["differs only in seconds", { lastActivity: "2026-12-20T09:00:59Z" }], ["has no last activity", { lastActivity: "" }],
        ["has other people in a list that is not complete", { participants: { ...people("Kim"), hasMore: true } }], ["has only an ID for the person", { participants: { ...people("Sam"), items: [{ id: "@me", isSelf: true }, { id: "@x" }] } }]])("is alike when the other chat %s", async (name, over, title) => {
        if (name === "has only an ID for the person") chat().participants = { ...people("Sam"), items: [{ id: "@me", isSelf: true }, { id: "@sam" }] };
        beeper.foundChats = () => beeper.chats.filter((c) => c.accountID === "telegram" && ["!sam:local", "!other:local"].includes(c.id));
        add(over, title);
        expect(await sameName()).toBe("alike");
      });

      // As in self-hosted Warden: it joins the white space first, and then it compares 200 characters, with a mark for a longer name.
      it.each<[string, string, string, string]>([["differ after much white space", `Sam${" ".repeat(250)}A`, `Sam${" ".repeat(250)}B`, "distinct"], ["have 200 and 201 characters", "x".repeat(200), "x".repeat(201), "distinct"],
        ["differ only after 200 characters", `${"x".repeat(250)}A`, `${"x".repeat(250)}B`, "alike"]])("compares long names of people that %s", async (_name, mine, other, expected) => {
        const named = (fullName: string) => ({ ...people("Sam"), items: [{ id: "@me", isSelf: true }, { id: "@sam", fullName }] });
        chat().participants = named(mine);
        add({ participants: named(other) });
        expect(await sameName()).toBe(expected);
      });

      it("is alike when one of two other chats can be the same", async () => {
        add({ type: "group" });
        beeper.chats.push(fakeChat("!third:local", "telegram", "Sam"));
        expect(await sameName()).toBe("alike");
      });

      it("is alike when the Mac cannot tell", async () => {
        beeper.searchFault = 500;
        expect(await sameName()).toBe("alike");
        beeper.searchFault = undefined;
        // The search does not find the chat itself, so it proves nothing.
        beeper.foundChats = () => [];
        expect(await sameName()).toBe("alike");
        beeper.foundChats = undefined;
        beeper.moreChats = true;
        expect(await sameName()).toBe("alike");
        beeper.moreChats = false;
        for (const title of ["", " ", "no name"]) { chat().title = title; expect(await sameName(), title).toBe("alike"); }
      });

      it("gives no answer after a pause during the search", async () => {
        beeper.before = (call) => { if (call.path === "/v1/chats/search") setPaused(files, true); };
        await expect(sameName()).rejects.toThrow("BRIDGE_PAUSED");
      });

      it("changes nothing for beeper/2, which also makes no search", async () => {
        add();
        const plain = await mac().ask({ op: "getChat", chat: SAM }, 10_000, 2);
        expect(plain).toEqual({ uri: SAM, network: "Telegram", title: "Sam", kind: "person", participants: ["Sam"], participantCount: 2, lastActivityAt: "2026-12-20T09:00:00.000Z" });
        expect(beeper.calls.some((c) => c.path === "/v1/chats/search")).toBe(false);
      });
    });

    it("gives no people and no hash when the list is not complete or too large", async () => {
      const start = chat().participants;
      const many = Array.from({ length: 5_000 }, (_, i) => ({ id: `@p${i}`, fullName: "x".repeat(100) }));
      for (const participants of [{ ...start, hasMore: true }, { ...start, total: 3 }, { ...start, items: [{ fullName: "No ID" }, ...start.items.slice(1)] }, { total: 5_000, hasMore: false, items: many }]) {
        chat().participants = participants;
        expect(await mac().ask({ op: "getChat", chat: SAM })).toMatchObject({ people: [], participantsComplete: false, participantsHash: null });
        await expect(mac().ask(message())).rejects.toThrow("PARTICIPANTS_INCOMPLETE");
        await expect(mac().ask(sendDraft())).rejects.toThrow("PARTICIPANTS_INCOMPLETE");
      }
      expect(beeper.writes()).toEqual([]);
    });
  });

  describe("createDraft", () => {
    it("writes only the draft field of an empty chat, and gives a short receipt", async () => {
      const made = await mac().ask(draft());
      expect(made).toEqual({ chat: SAM, accountId: "telegram", hasDraft: true, draftFingerprint: draftFingerprint("See you at noon"), participantsHash: SAM_PEOPLE });
      expect(beeper.writes().map((c) => [c.method, c.path, c.body])).toEqual([["PATCH", "/v1/chats/!sam:local", { draft: { text: "See you at noon" } }]]);
      expect(beeper.sent).toEqual([]);
    });

    it("accepts a grant of the draft policy with the same request ID, and no other grant", async () => {
      const grant = draft();
      const policy = (change: object = {}) => ({ ...grant, authorization: { kind: "draft_policy", requestId: grant.requestId, contentHash: grant.authorization.contentHash, expiresAt: inMs(60_000), ...change } }) as typeof grant;
      await expect(mac().ask(policy({ requestId: "another" }))).rejects.toThrow("INVALID_REQUEST");
      await expect(mac().ask(policy({ expiresAt: inMs(-60_000) }))).rejects.toThrow("APPROVAL_EXPIRED");
      await expect(mac().ask(policy({ contentHash: "0".repeat(64) }))).rejects.toThrow("CONTENT_HASH_MISMATCH");
      expect(await mac().ask(policy())).toMatchObject({ hasDraft: true });
      await expect(mac().ask(policy())).rejects.toThrow("REPLAY_DETECTED");
    });

    it("never overwrites a draft, also one with only an attachment, and leaves the approval unused", async () => {
      const args = draft();
      for (const there of [{ text: "DRAFT-CANARY" }, { text: "", attachments: [{ id: "a" }] }]) {
        chat().draft = there;
        await expect(mac().ask(args)).rejects.toThrow("DRAFT_EXISTS");
        expect(chat().draft).toEqual(there);
      }
      expect(beeper.writes()).toEqual([]);
      chat().draft = null;
      expect(await mac().ask(args)).toMatchObject({ hasDraft: true });
    });

    it("writes one of two drafts that arrive at the same time", async () => {
      const t = mac();
      const results = await Promise.allSettled([t.ask(draft({ text: "one" })), t.ask(draft({ text: "two" }))]);
      expect(results.map((r) => r.status === "fulfilled" ? "ok" : (r.reason as Error).message)).toEqual(["ok", "DRAFT_EXISTS"]);
      expect(chat().draft).toEqual({ text: "one" });
    });

    it("gives the fingerprint of what Beeper keeps, or null when the text does not come back", async () => {
      beeper.storeDraft = (text) => `<p>${text}</p>`;
      const made = await mac().ask(draft());
      expect(made.draftFingerprint).toBe(draftFingerprint("<p>See you at noon</p>"));
      await mac().ask(sendDraft({ draftFingerprint: made.draftFingerprint! }));
      expect(beeper.sent).toEqual([{ chat: "!sam:local", text: "See you at noon" }]);
      chat().draft = null;
      beeper.storeDraft = () => "other";
      expect(await mac().ask(draft())).toMatchObject({ hasDraft: true, draftFingerprint: null });
    });

    /** Runs `change` right before Beeper answers the read that follows the write. */
    const afterWrite = (change: () => void) => { beeper.before = (call) => { if (call.method === "GET" && call.path === "/v1/chats/!sam:local" && beeper.writes().length) change(); }; };

    it("gives the newest facts of the chat after the write", async () => {
      afterWrite(() => { chat().participants = people("Sam", "Kim"); });
      const now = participantsHash([{ id: "@me", self: true }, { id: "@sam", self: false }, { id: "@kim", self: false }]);
      expect(await mac().ask(draft())).toMatchObject({ hasDraft: true, draftFingerprint: draftFingerprint("See you at noon"), participantsHash: now });
    });

    it("gives an unknown result when Beeper has no draft after the write, and the approval stays used", async () => {
      afterWrite(() => { chat().draft = null; });
      const args = draft();
      await expect(mac().ask(args)).rejects.toThrow("DRAFT_OUTCOME_UNKNOWN");
      expect(ledger().entries).toMatchObject([{ open: true }]);
      await expect(mac().ask(args)).rejects.toThrow("REPLAY_DETECTED");
      expect(beeper.writes()).toHaveLength(1);
    });

    it("gives the facts from before the write, without a fingerprint, when the read after it fails", async () => {
      afterWrite(() => { beeper.fault = 500; });
      expect(await mac().ask(draft())).toEqual({ chat: SAM, accountId: "telegram", hasDraft: true, draftFingerprint: null, participantsHash: SAM_PEOPLE });
      expect(ledger().entries).toMatchObject([{ open: false }]);
    });

    it("answers in a small message limit also for a chat with many people", async () => {
      const limits = { maxMessageBytes: 4_096, maxAttachmentBytes: 900 };
      chat().participants = people(...Array.from({ length: 49 }, (_, i) => `Person ${i} ${"x".repeat(100)}`));
      // The facts of this chat are over the limit, so the test would see a list of people in the receipt.
      await expect(mac(undefined, never, limits).ask({ op: "getChat", chat: SAM })).rejects.toThrow("PAYLOAD_TOO_LARGE");
      const made = await mac(undefined, never, limits).ask(draft());
      expect(made).toMatchObject({ chat: SAM, hasDraft: true, draftFingerprint: draftFingerprint("See you at noon"), participantsHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(beeper.writes()).toHaveLength(1);
    });

    it("tells apart a refusal of Beeper and an unknown result", async () => {
      for (const [fault, code] of [[400, "WRITE_REFUSED"], [403, "WRITE_REFUSED"], [409, "DRAFT_EXISTS"], [500, "DRAFT_OUTCOME_UNKNOWN"], ["drop", "DRAFT_OUTCOME_UNKNOWN"]] as const) {
        beeper.patchFault = fault;
        const args = draft();
        await expect(mac().ask(args)).rejects.toThrow(code);
        beeper.patchFault = undefined;
        await expect(mac().ask(args)).rejects.toThrow("REPLAY_DETECTED");
      }
      expect(beeper.writes()).toHaveLength(5);
    });
  });

  describe("the checks of every write", () => {
    const each = (): Array<BeeperWriteOperation> => [draft(), sendDraft(), message()];
    const refuseAll = async (code: string, writes = each()) => {
      for (const args of writes) await expect(mac().ask(args), args.op).rejects.toThrow(code);
      expect(beeper.writes()).toEqual([]);
    };
    const other = (uri: string) => [draft({ chat: uri }), sendDraft({ chat: uri }), message({ chat: uri })];

    it("refuses a merged chat and a part of one", async () => {
      await refuseAll("LOCAL_POLICY_DENIED", other(MERGED));
      chat().mergedIntoChatID = "!merged:local";
      await refuseAll("CHAT_NOT_WRITABLE");
    });

    it("refuses a chat where nobody can write, and a text that is too long for it", async () => {
      chat().isReadOnly = true;
      await refuseAll("CHAT_NOT_WRITABLE");
      chat().isReadOnly = false;
      chat().capabilities = { maxTextLength: 5 };
      await refuseAll("INVALID_REQUEST");
    });

    it("refuses a chat that the local policy closes, without a call to Beeper", async () => {
      limit({ denyChats: [SAM] });
      await refuseAll("LOCAL_POLICY_DENIED", [...each(), ...other(KIM), ...other(SECRET)]);
      limit({ denyChats: [], allowChats: [TEAM] });
      await refuseAll("LOCAL_POLICY_DENIED");
      expect(beeper.calls).toEqual([]);
    });

    it("refuses an account with another person, also when the person changes while Beeper gives the chat", async () => {
      beeper.before = (call) => { if (call.path === "/v1/chats/!sam:local") beeper.accounts[0]!.user = { id: "@other" }; };
      await expect(mac().ask(message())).rejects.toThrow("SOURCE_UNAVAILABLE");
      beeper.before = undefined;
      await refuseAll("LOCAL_POLICY_DENIED");
    });

    it("refuses after a change of the local policy or a pause during the checks", async () => {
      beeper.before = (call) => { if (call.path === "/v1/chats/!sam:local") limit({ denyChats: [SAM] }); };
      await expect(mac().ask(message())).rejects.toThrow("SOURCE_UNAVAILABLE");
      limit({ denyChats: [] });
      beeper.before = (call) => { if (call.path === "/v1/chats/!sam:local") { setPaused(files, true); setPaused(files, false); } };
      await expect(mac().ask(message())).rejects.toThrow("BRIDGE_PAUSED");
      expect(beeper.writes()).toEqual([]);
    });

    it("refuses a write whose answer could be over the message limit before it calls Beeper, and leaves the approval unused", async () => {
      const args = each();
      for (const write of args) await expect(mac(undefined, never, { maxMessageBytes: 300, maxAttachmentBytes: 1 }).ask(write), write.op).rejects.toThrow("PAYLOAD_TOO_LARGE");
      expect(beeper.calls).toEqual([]);
      expect(await mac(undefined, never, { maxMessageBytes: 4_096, maxAttachmentBytes: 1 }).ask(args[2]!)).toMatchObject({ sent: true });
    });

    it("refuses each write on a connection with beeper/2", async () => {
      for (const args of each()) await expect(mac().ask(args, 10_000, 2)).rejects.toThrow("FORBIDDEN_OPERATION");
      expect(beeper.calls).toEqual([]);
    });
  });

  describe("the authorization", () => {
    const refused = async (args: BeeperWriteOperation, code: string, now?: () => number) => {
      await expect(mac(now).ask(args)).rejects.toThrow(code);
      expect(beeper.calls).toEqual([]);
    };
    const without = (args: object, field: string) => Object.fromEntries(Object.entries(args).filter(([key]) => key !== field)) as unknown as BeeperWriteOperation;

    it("needs an approval of the owner for each send", async () => {
      for (const args of [sendDraft(), message()]) {
        const { contentHash, expiresAt } = args.authorization;
        await refused(without(args, "authorization"), "APPROVAL_REQUIRED");
        for (const authorization of [null, {}, { kind: "draft_policy", requestId: args.requestId, contentHash, expiresAt }, { kind: "owner_approved", contentHash, expiresAt }, { ...args.authorization, approvalId: "" }, { ...args.authorization, approvalId: 1 }])
          await refused({ ...args, authorization } as never, "APPROVAL_REQUIRED");
        await refused({ ...args, authorization: { ...args.authorization, approvalId: "a b" } } as never, "INVALID_REQUEST");
        for (const requestId of ["", undefined]) await refused({ ...args, requestId } as never, "INVALID_REQUEST");
      }
      await refused(without(draft(), "authorization"), "APPROVAL_REQUIRED");
    });

    it("refuses other content than the owner approved", async () => {
      const hash = "f".repeat(64);
      for (const change of [{ text: "Other" }, { chat: TEAM }, { participantsHash: hash }, { draftFingerprint: hash }]) await refused({ ...sendDraft(), ...change } as never, "CONTENT_HASH_MISMATCH");
      for (const change of [{ text: "Other" }, { chat: TEAM }, { participantsHash: hash }]) await refused({ ...message(), ...change }, "CONTENT_HASH_MISMATCH");
      await refused({ ...draft(), text: "Other" }, "CONTENT_HASH_MISMATCH");
      // An approval of one operation is none for another.
      await refused({ ...message(), authorization: draft().authorization } as never, "CONTENT_HASH_MISMATCH");
    });

    it("refuses an approval from its end on, without a clock tolerance, also when it ends during the checks", async () => {
      for (const ms of [-6_000, -1_000]) await refused(message({}, { expiresAt: inMs(ms) }), "APPROVAL_EXPIRED");
      const end = Date.now() + 5_000;
      await refused(message({}, { expiresAt: new Date(end).toISOString() }), "APPROVAL_EXPIRED", () => end);
      await refused(message({}, { expiresAt: "later" }), "INVALID_REQUEST");
      let late = 0;
      beeper.before = (call) => { if (call.path === "/v1/chats/!sam:local") late = 8_000; };
      await expect(mac(() => Date.now() + late).ask(message({}, { expiresAt: inMs(5_000) }))).rejects.toThrow("APPROVAL_EXPIRED");
      expect(beeper.sent).toEqual([]);
    });

    describe.each([["createDraft", draft], ["sendDraft", sendDraft], ["sendMessage", message]] as const)("%s at the exact end of its approval", (op, make) => {
      let end: number;
      const args = () => make({}, { expiresAt: new Date(end).toISOString() }) as BeeperWriteOperation;
      beforeEach(() => { end = Date.now(); if (op === "sendDraft") chat().draft = { text: "See you at noon" }; });

      it("leaves the approval unused when it ends after the checks and before the claim", async () => {
        let now = end - 1;
        class SlowBeforeClaim extends BeeperWrites {
          override claim(...given: Parameters<BeeperWrites["claim"]>): void { now = end; super.claim(...given); }
        }
        const write = args();
        await expect(mac(() => now, never, undefined, { ...localBeeper(files), writes: new SlowBeforeClaim(files) }).ask(write)).rejects.toThrow("APPROVAL_EXPIRED");
        expect(beeper.writes()).toEqual([]);
        expect(existsSync(files.beeperWrites)).toBe(false);
        // Nothing used it: with a clock before the end, the same approval works.
        await mac(() => end - 1).ask(write);
        expect(beeper.writes()).toHaveLength(1);
      });

      it("closes the used approval without a call to Beeper when it ends while the claim goes to the disk", async () => {
        const write = args();
        await expect(mac(() => existsSync(files.beeperWrites) ? end : end - 1).ask(write)).rejects.toThrow("APPROVAL_EXPIRED");
        expect(beeper.writes()).toEqual([]);
        expect(ledger().entries).toMatchObject([{ at: end - 1, until: end, open: false }]);
        await expect(mac(() => end - 1).ask(write)).rejects.toThrow("REPLAY_DETECTED");
        expect(beeper.writes()).toEqual([]);
      });

      it("closes the used approval without a call to Beeper when it ends during the last hash of the content", async () => {
        let now = end - 1;
        let hashed = false;
        class SlowHash extends BeeperWrites {
          override claim(...given: Parameters<BeeperWrites["claim"]>): void {
            super.claim(...given);
            // After the claim, the content hash is the first to read the text. The clock gets to the end at that moment.
            const [write] = given;
            const { text } = write;
            Object.defineProperty(write, "text", { get: () => { hashed = true; now = end; return text; } });
          }
        }
        const write = args();
        await expect(mac(() => now, never, undefined, { ...localBeeper(files), writes: new SlowHash(files) }).ask(write)).rejects.toThrow("APPROVAL_EXPIRED");
        expect(hashed).toBe(true);
        expect(beeper.writes()).toEqual([]);
        expect(ledger().entries).toMatchObject([{ at: end - 1, until: end, open: false }]);
      });
    });
  });

  describe("sendDraft", () => {
    it("sends the approved text, never the text of Beeper, and leaves the draft", async () => {
      chat().draft = { text: "<b>See you</b> at noon" };
      expect(await mac().ask(sendDraft({ draftFingerprint: draftFingerprint("<b>See you</b> at noon") }))).toEqual({ sent: true, chat: SAM, messageId: "p1" });
      expect(beeper.writes().map((c) => [c.method, c.path, c.body])).toEqual([["POST", "/v1/chats/!sam:local/messages", { text: "See you at noon" }]]);
      expect(chat().draft).toEqual({ text: "<b>See you</b> at noon" });
      expect(beeper.calls.find((c) => c.path === "/v1/chats/!sam:local")!.query.get("maxParticipantCount")).toBe("-1");
    });

    it.each<[string, unknown]>([["changed", { text: "See you at ten" }], ["deleted", null], ["empty", { text: "" }], ["with a new attachment", { text: "See you at noon", attachments: [{ id: "a" }] }]])("refuses a draft that is %s", async (_name, now) => {
      chat().draft = now;
      await expect(mac().ask(sendDraft())).rejects.toThrow("DRAFT_CHANGED");
      expect(beeper.writes()).toEqual([]);
    });
  });

  it("refuses a send after a change of the people, and sends when only a name changed", async () => {
    chat().draft = { text: "See you at noon" };
    const start = structuredClone(chat().participants);
    const [me, sam] = start.items as [Record<string, unknown>, Record<string, unknown>];
    for (const items of [[me, sam, { id: "@kim", fullName: "Kim" }], [me, { ...sam, id: "@kim" }], [{ ...me, isSelf: false }, { ...sam, isSelf: true }]]) {
      chat().participants = { total: items.length, hasMore: false, items };
      for (const args of [sendDraft(), message()]) await expect(mac().ask(args)).rejects.toThrow("PARTICIPANTS_CHANGED");
    }
    expect(beeper.writes()).toEqual([]);
    chat().participants = { ...start, items: [{ ...sam, fullName: "Samuel" }, me] };
    for (const args of [sendDraft(), message()]) expect(await mac().ask(args)).toMatchObject({ sent: true });
  });

  describe.each([["sendDraft", sendDraft], ["sendMessage", message]] as const)("%s with another chat of the same name", (_op, make) => {
    /** The other chat has the same name, people and draft, so only its ID is different. */
    const other = () => beeper.chat("!other:local");
    beforeEach(async () => {
      // Both accounts are on, so the choice of accounts is no reason to refuse the other one.
      expect(await command().run("beeper", "accounts", "telegram", "whatsapp")).toBe(0);
      chat().draft = { text: "See you at noon" };
      beeper.chats.push({ ...structuredClone(chat()), id: "!other:local" });
      beeper.calls.length = 0;
    });

    it.each([["that other chat", () => ({ ...other() })], ["the chat under another account", () => ({ ...chat(), accountID: "whatsapp" })]])("refuses when Beeper gives %s before the send, and leaves the approval unused", async (_name, wrong) => {
      const given = wrong();
      // The fake finds the approved chat by its ID, and its answer is the wrong one.
      const approvedChat = Object.assign(chat(), { toJSON: (): object => given });
      const args = make();
      await expect(mac().ask(args)).rejects.toThrow("LOCAL_POLICY_DENIED");
      // Beeper got the question about the approved chat, so the refusal comes from its answer.
      expect(beeper.calls.filter((c) => c.path.startsWith("/v1/chats")).map((c) => [c.method, c.path])).toEqual([["GET", "/v1/chats/!sam:local"]]);
      expect([beeper.writes(), beeper.sent, existsSync(files.beeperWrites)]).toEqual([[], [], false]);
      // With the right answer, the same approval works. So nothing else was wrong with it.
      Reflect.deleteProperty(approvedChat, "toJSON");
      expect(await mac().ask(args)).toMatchObject({ sent: true, chat: SAM });
    });

    it("sends only to the approved chat", async () => {
      expect(await mac().ask(make())).toEqual({ sent: true, chat: SAM, messageId: "p1" });
      expect(beeper.writes().map((c) => [c.method, c.path, c.body])).toEqual([["POST", "/v1/chats/!sam:local/messages", { text: "See you at noon" }]]);
      expect(beeper.sent).toEqual([{ chat: "!sam:local", text: "See you at noon" }]);
    });
  });

  describe("the used approvals", () => {
    it("takes an approval ID and a request ID once, also after a restart, and asks Beeper nothing for a repeat", async () => {
      const t = mac();
      const args = message();
      expect(await t.ask(args)).toEqual({ sent: true, chat: SAM, messageId: "p1" });
      beeper.calls.length = 0;
      const sameApproval = { ...args, requestId: "new" };
      const sameRequest = { ...args, authorization: { ...args.authorization, approvalId: "new" } } as typeof args;
      // The approval also stays used with a later end and for another write.
      const later = message({ text: "Other" }, { approvalId: (args.authorization as { approvalId: string }).approvalId, expiresAt: inMs(600_000) });
      for (const again of [args, sameApproval, sameRequest, later]) {
        await expect(t.ask(again)).rejects.toThrow("REPLAY_DETECTED");
        await expect(mac().ask(again)).rejects.toThrow("REPLAY_DETECTED");
      }
      expect(beeper.calls).toEqual([]);
      expect(beeper.sent).toHaveLength(1);
      expect(statSync(files.beeperWrites).mode & 0o777).toBe(0o600);
      expect(isBridgeFile("beeper-writes.json")).toBe(true);
      const text = readFileSync(files.beeperWrites, "utf8");
      for (const secret of ["noon", "sam", args.requestId, BEEPER_TOKEN]) expect(text).not.toContain(secret);
    });

    it("sends once when the same write arrives two times at once", async () => {
      const t = mac();
      const args = message();
      const results = await Promise.allSettled([t.ask(args), t.ask(args)]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(beeper.sent).toHaveLength(1);
    });

    it("has the ID on the disk before Beeper gets the message", async () => {
      let seen: ReturnType<typeof ledger> | undefined;
      beeper.before = (call) => { if (call.method === "POST") seen = ledger(); };
      await mac().ask(message());
      expect(seen!.entries).toMatchObject([{ open: true }]);
      expect(ledger().entries).toMatchObject([{ open: false }]);
    });

    it("writes nothing when the record is damaged, open to others or full", async () => {
      const entry = (i: number) => ({ ids: [i.toString(16).padStart(64, "0")], at: 0, until: 0, open: true });
      for (const content of ["{", JSON.stringify({ version: 2, entries: [] }), JSON.stringify({ version: 1, entries: Array.from({ length: MAX_WRITE_ENTRIES }, (_, i) => entry(i)) })]) {
        writeFileSync(files.beeperWrites, content, { mode: 0o600 });
        await expect(mac().ask(message())).rejects.toThrow("SOURCE_UNAVAILABLE");
        expect(readFileSync(files.beeperWrites, "utf8")).toBe(content);
      }
      writeFileSync(files.beeperWrites, JSON.stringify({ version: 1, entries: [] }));
      chmodSync(files.beeperWrites, 0o644);
      await expect(mac().ask(message())).rejects.toThrow("SOURCE_UNAVAILABLE");
      expect(beeper.writes()).toEqual([]);
    });

    it("drops an old entry only with a known result and after the end of its approval", async () => {
      const day = 24 * 60 * 60_000;
      const now = Date.now();
      const id = (c: string) => [c.repeat(64)];
      writeFileSync(files.beeperWrites, JSON.stringify({ version: 1, entries: [{ ids: id("a"), at: now - 31 * day, until: now - 30 * day, open: false }, { ids: id("b"), at: now - 31 * day, until: now - 30 * day, open: true },
        { ids: id("c"), at: now - 31 * day, until: now + day, open: false }, { ids: id("d"), at: now - 29 * day, until: now - 29 * day, open: false }] }), { mode: 0o600 });
      await mac().ask(message());
      expect(ledger().entries.map((e) => e.ids[0]![0]).slice(0, 3)).toEqual(["b", "c", "d"]);
      expect(ledger().entries).toHaveLength(4);
    });
  });

  describe("a send without a known result", () => {
    const unknown = async (args: BeeperWriteOperation, ms?: number, stop?: AbortSignal) => {
      await expect(mac(undefined, stop).ask(args, ms)).rejects.toThrow("SEND_OUTCOME_UNKNOWN");
      expect(beeper.writes()).toHaveLength(1);
      expect(ledger().entries.at(-1)).toMatchObject({ open: true });
      beeper.sendFault = undefined;
      beeper.before = undefined;
      await expect(mac().ask(args)).rejects.toThrow("REPLAY_DETECTED");
      expect(beeper.writes()).toHaveLength(1);
    };

    it.each<[string, () => void]>([["the connection stops", () => { beeper.sendFault = "drop"; }], ["Beeper has an error", () => { beeper.sendFault = 500; }], ["Beeper answers 400", () => { beeper.sendFault = 400; }],
      ["Beeper gives no message ID", () => { beeper.receipt = {}; }], ["Beeper names another chat", () => { beeper.receipt = { pendingMessageID: "p1", chatID: "!team:local" }; }]])("never tries again when %s", async (_name, fault) => {
      fault();
      await unknown(message());
    });

    it("says so at the deadline and at the end of the connection, not that the caller can try again", async () => {
      const slow = () => { beeper.before = (call) => call.method === "POST" ? new Promise((resolve) => setTimeout(resolve, 900)) : undefined; };
      slow();
      await unknown(message(), 500);
      beeper.calls.length = 0;
      const stop = new AbortController();
      beeper.before = async (call) => { if (call.method === "POST") { stop.abort(new Error("the socket closed")); await new Promise((resolve) => setTimeout(resolve, 100)); } };
      await unknown(message(), undefined, stop.signal);
    });

    it("gives the result when the owner pauses the bridge after the send began", async () => {
      beeper.before = (call) => { if (call.method === "POST") setPaused(files, true); };
      expect(await mac().ask(message())).toMatchObject({ sent: true });
    });

    it("knows that a refused message was not sent, and the approval stays used", async () => {
      for (const fault of [401, 403, 404, 429]) {
        beeper.sendFault = fault;
        const args = message();
        await expect(mac().ask(args)).rejects.toThrow("WRITE_REFUSED");
        await expect(mac().ask(args)).rejects.toThrow("REPLAY_DETECTED");
      }
      expect(ledger().entries.every((e) => !e.open)).toBe(true);
    });

    it("leaves the approval unused when Beeper is off before the send", async () => {
      const args = message();
      beeper.fault = 500;
      await expect(mac().ask(args)).rejects.toThrow("SOURCE_UNAVAILABLE");
      beeper.fault = undefined;
      expect(await mac().ask(args)).toMatchObject({ sent: true });
    });
  });
});

describe("the announcement to the server", () => {
  const online = async (options: { old?: boolean; providers?: string; whatsapp?: boolean } = {}) => {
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
    await writes("on");
    const { server } = await online();
    await server.until(() => server.peers.length === 1);
    expect(server.peers[0]!.hello.capabilities).toEqual([WHATSAPP_CAPABILITY, { ...BEEPER_WRITE_CAPABILITY, connection: loadBeeperConnection(files)!.id }]);
    expect((await server.beeper("beeper_list_chats", list())).chats.map((c) => c.uri)).toEqual([SAM, TEAM]);
    expect((await server.beeper("beeper_search_messages", search())).messages).toHaveLength(2);
    expect((await server.beeper("beeper_read_messages", read())).messages).toHaveLength(1);
    expect(await server.call("get_messages", { op: "read", chat: CHAT, range: { limit: 1 } })).toHaveLength(1);
    // Nothing that the Mac sent before the messages holds the token.
    expect(JSON.stringify([server.peers[0]!.hello, server.upgrades.map((u) => u.headers)])).not.toContain(BEEPER_TOKEN);
  });

  it("serves a server that knows only beeper/2 as before, and refuses its writes", async () => {
    await connect("telegram");
    await writes("on");
    const { server, states } = await online({ providers: "whatsapp/1,beeper/2" });
    await server.until(() => server.peers.length === 1);
    expect(server.peers[0]!.hello.capabilities).toEqual([WHATSAPP_CAPABILITY, { ...BEEPER_CAPABILITY, connection: loadBeeperConnection(files)!.id }]);
    expect(Object.keys(await server.beeper("beeper_read_messages", { op: "getChat", chat: SAM })).sort()).toEqual(["kind", "lastActivityAt", "network", "participantCount", "participants", "title", "uri"]);
    beeper.calls.length = 0;
    await expect(server.beeper("beeper_send_message", message())).rejects.toThrow("FORBIDDEN_OPERATION");
    expect(beeper.calls).toEqual([]);
    // The poll of the owner's files sees no change, so the connection stays.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect([server.peers.length, server.closes, states.at(-1)]).toEqual([1, [], "online null"]);
  });

  it("writes over one connection to a server that knows beeper/3", async () => {
    await connect("telegram");
    await writes("on");
    beeper.chat("!sam:local").draft = null;
    const { server } = await online();
    await server.until(() => server.peers.length === 1);
    const made = await server.beeper("beeper_create_draft", draft());
    expect(await server.beeper("beeper_send_draft", sendDraft({ draftFingerprint: made.draftFingerprint! }))).toEqual({ sent: true, chat: SAM, messageId: "p1" });
    expect(await server.beeper("beeper_send_message", message({ text: "Second" }))).toMatchObject({ sent: true });
    expect(beeper.sent.map((m) => m.text)).toEqual(["See you at noon", "Second"]);
  });

  it("offers only the reads while the writes are off, and connects again after each change of the switch", async () => {
    await connect("telegram");
    beeper.chat("!sam:local").draft = null;
    const { server } = await online();
    const connection = loadBeeperConnection(files)!.id;
    await server.until(() => server.peers.length === 1);
    expect(server.peers[0]!.hello.capabilities).toEqual([WHATSAPP_CAPABILITY, { ...BEEPER_CAPABILITY, connection }]);
    expect((await server.beeper("beeper_read_messages", read())).messages).toHaveLength(1);
    beeper.calls.length = 0;
    for (const args of [draft(), sendDraft(), message()]) await expect(server.beeper(TOOL[args.op], args)).rejects.toThrow("FORBIDDEN_OPERATION");
    expect(beeper.calls).toEqual([]);
    await writes("on");
    await server.until(() => server.peers.length === 2);
    // The connection is the same one, so the rules of the server stay.
    expect(server.peers[1]!.hello.capabilities).toEqual([WHATSAPP_CAPABILITY, { ...BEEPER_WRITE_CAPABILITY, connection }]);
    expect(await server.beeper("beeper_create_draft", draft())).toMatchObject({ hasDraft: true });
    await writes("off");
    await server.until(() => server.peers.length === 3);
    expect(server.peers[2]!.hello.capabilities).toEqual([WHATSAPP_CAPABILITY, { ...BEEPER_CAPABILITY, connection }]);
    expect((await server.beeper("beeper_read_messages", read())).messages).toHaveLength(1);
  });

  it.each([["beeper/2 and beeper/3", undefined], ["only beeper/3", "whatsapp/1,beeper/3"]])("gives the result of a write that began when the owner turns the writes off during it, and only then connects again, to a server with %s", async (_name, offer) => {
    await connect("telegram");
    await writes("on");
    const { server } = await online({ providers: offer });
    await server.until(() => server.peers.length === 1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanups.push(() => release());
    beeper.before = async (call) => { if (call.method === "POST") await held; };
    const posts = () => beeper.calls.filter((c) => c.method === "POST").length;
    const first = server.sendBeeper("beeper_send_message", message()).answer;
    await vi.waitFor(() => expect(posts()).toBe(1));
    // This one waits for the first one, because it is in the same chat.
    const inOrder = vi.spyOn(BeeperWrites.prototype, "inOrder");
    cleanups.push(() => inOrder.mockRestore());
    const queued = server.sendBeeper("beeper_send_message", message({ text: "Second" })).answer;
    await vi.waitFor(() => expect(inOrder).toHaveBeenCalledTimes(1));
    const before = beeper.calls.length;
    await writes("off");
    // The poll sees the switch in this time, while Beeper still has the first message.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect([server.peers.length, server.closes]).toEqual([1, []]);
    expect(await server.sendBeeper("beeper_send_message", message({ text: "Third" })).answer).toMatchObject({ ok: false, error: { code: "LOCAL_POLICY_DENIED" } });
    expect([server.peers.length, server.closes]).toEqual([1, []]);
    release();
    expect(await first).toMatchObject({ ok: true, result: { sent: true, messageId: "p1" } });
    expect(await queued).toMatchObject({ ok: false, error: { code: "LOCAL_POLICY_DENIED" } });
    await server.until(() => server.peers.length === 2);
    // A server with only beeper/3 does not know the read-only version.
    expect(server.peers[1]!.hello.capabilities).toEqual([WHATSAPP_CAPABILITY, ...(offer ? [] : [{ ...BEEPER_CAPABILITY, connection: loadBeeperConnection(files)!.id }])]);
    // The two refused writes made no call to Beeper, not even a read.
    expect(beeper.calls).toHaveLength(before);
    expect(posts()).toBe(1);
    expect(beeper.sent.map((m) => m.text)).toEqual(["See you at noon"]);
  });

  it("says that the result is not known when a write has no answer at its deadline after the owner turned the writes off, and never sends it again", async () => {
    await connect("telegram");
    await writes("on");
    const { server } = await online({ providers: "whatsapp/1,beeper/3" });
    await server.until(() => server.peers.length === 1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanups.push(() => release());
    beeper.before = async (call) => { if (call.method === "POST") await held; };
    const posts = () => beeper.calls.filter((c) => c.method === "POST").length;
    const args = message();
    // The poll sees the switch before this deadline.
    const first = server.sendBeeper("beeper_send_message", args, 2_500).answer;
    await vi.waitFor(() => expect(posts()).toBe(1));
    await writes("off");
    expect(await first).toMatchObject({ ok: false, error: { code: "SEND_OUTCOME_UNKNOWN", retryable: false } });
    await server.until(() => server.peers.length === 2);
    await writes("on");
    await server.until(() => server.peers.length === 3);
    await expect(server.beeper("beeper_send_message", args)).rejects.toThrow("REPLAY_DETECTED");
    expect(posts()).toBe(1);
  });

  it("gives the result of a send, not an error to try again, when the owner disconnects Beeper during it", async () => {
    await connect("telegram");
    await writes("on");
    const { server } = await online();
    await server.until(() => server.peers.length === 1);
    beeper.before = async (call) => { if (call.method === "POST") await command().run("beeper", "disconnect"); };
    // The poll can also end the connection first. Then no answer comes, and never a wrong one.
    const answer = await Promise.race([server.sendBeeper("beeper_send_message", message()).answer, server.until(() => server.peers.length === 2).then(() => null)]);
    if (answer) expect(answer).toMatchObject({ ok: true, result: { sent: true } });
    expect(beeper.sent).toHaveLength(1);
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

  it("turns the writes on and off, and shows the switch", async () => {
    await expect(writes("on")).rejects.toThrow("Beeper is not connected.");
    expect(beeperWritesOn(files)).toBe(false);
    await connect("telegram");
    const shown = async () => { const t = command(); await t.run("status"); const json = command(); await json.run("status", "--json"); return [/Beeper: +(.*)/.exec(t.text())![1], (JSON.parse(json.text()) as { beeper: object }).beeper]; };
    expect((await writes("status")).text).toBe("Beeper writes on this Mac: off");
    expect(await shown()).toEqual(["available, 1 account chosen, writes off", { state: "available", accounts: 1, writes: false }]);
    expect(await writes("on")).toMatchObject({ code: 0, text: expect.stringContaining("Beeper writes are on.") });
    expect((await writes("status")).text).toBe("Beeper writes on this Mac: on");
    expect(await shown()).toEqual(["available, 1 account chosen, writes on", { state: "available", accounts: 1, writes: true }]);
    for (let i = 0; i < 2; i++) expect(await writes("off")).toMatchObject({ code: 0, text: expect.stringContaining("Beeper writes are off.") });
    expect(beeperWritesOn(files)).toBe(false);
    for (const words of [[], ["maybe"], ["on", "off"]]) expect(typeof (await writes(...words)).code).toBe("symbol");
  });

  it("turns the writes off with a disconnect and with a new connection", async () => {
    await connect("telegram");
    await writes("on");
    await command().run("beeper", "disconnect");
    expect(beeperWritesOn(files)).toBe(false);
    // An earlier version removes the connection and does not know the switch.
    await connect("telegram");
    await writes("on");
    rmSync(files.beeper);
    await connect("telegram");
    expect(beeperWritesOn(files)).toBe(false);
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
