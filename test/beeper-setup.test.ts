import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountNames } from "../src/beeper/account-names.js";
import { BeeperClient, loopbackOrigin, supportsDrafts } from "../src/beeper/api.js";
import { BeeperVault, type BeeperConnection } from "../src/beeper/credentials.js";
import { BeeperSetupError } from "../src/beeper/errors.js";
import { beeperAccounts, connectBeeper } from "../src/beeper/manage.js";
import { openSends } from "../src/beeper/records.js";
import { ALL_BEEPER, beeperAccountUri } from "../src/beeper/uri.js";
import { initHome, runCli } from "../src/cli.js";
import type { InStream } from "../src/cli/prompts.js";
import { openDb } from "../src/db.js";
import { startHttp } from "../src/http.js";
import { localBeeper } from "../src/runtime/beeper.js";
import { allowRefusal, connectionMark } from "../src/runtime/disconnect.js";
import { memoryLogger, silentLogger } from "../src/ports/logger.js";
import { createTenantContext } from "../src/hosted-entry.js";
import { FakeBeeper, KIM, onCleanup, P, SAM, setup, tempDir, TOKEN } from "./helpers/fake-beeper.js";
import { makeApp, testConfig } from "./helpers.js";
import { hostedApp, hostedPorts } from "./helpers/hosted-app.js";

/**
 * close: the next closeSync closes the file and then reports an error, as a disk with a fault can. sync: each fsyncSync fails.
 * open: openSync of this path fails. chmod: chmodSync of this path fails, as for a file of another user.
 * denied: the access number `deniedAt` to this path fails, and the ones before and after it work. existsSync then says false, as the real one does.
 */
const NO_FAULT = vi.hoisted(() => ({ close: false, sync: false, open: "", chmod: "", denied: "", deniedAt: 0 }));
const fault = vi.hoisted(() => ({ close: false, sync: false, open: "", chmod: "", denied: "", deniedAt: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const failed = (code: string, call: string) => Object.assign(new Error(`${code}: ${call}`), { code });
  const denied = (path: unknown) => path === fault.denied && --fault.deniedAt === 0;
  const checked = <T extends (...args: never[]) => unknown>(call: T, name: string): T => ((...args: Parameters<T>) => {
    if (denied(args[0])) throw failed("EACCES", name);
    return call(...args);
  }) as T;
  return { ...fs,
    existsSync: (path: string) => !denied(path) && fs.existsSync(path),
    statSync: checked(fs.statSync as never, "stat"),
    readFileSync: checked(fs.readFileSync as never, "read"),
    closeSync: (fd: number) => {
      fs.closeSync(fd);
      if (fault.close) { fault.close = false; throw failed("EIO", "close"); }
    },
    fsyncSync: (fd: number) => { if (fault.sync) throw failed("EIO", "fsync"); fs.fsyncSync(fd); },
    openSync: (...args: Parameters<typeof fs.openSync>) => { if (args[0] === fault.open) throw failed("EMFILE", "open"); return fs.openSync(...args); },
    chmodSync: (...args: Parameters<typeof fs.chmodSync>) => { if (args[0] === fault.chmod) throw failed("EPERM", "chmod"); fs.chmodSync(...args); },
  };
});

const BEEPER_TOOLS = ["beeper_create_draft", "beeper_list_chats", "beeper_read_messages", "beeper_search_messages", "beeper_send_draft", "beeper_send_message"];
const TEXT = "A text that nobody else may see";

afterEach(() => { Object.assign(fault, NO_FAULT); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("the address", () => {
  it("takes only a loopback address", () => {
    expect(loopbackOrigin("http://127.0.0.1:23373")).toBe("http://127.0.0.1:23373");
    expect(loopbackOrigin("http://localhost:4000/")).toBe("http://127.0.0.1:4000");
    expect(loopbackOrigin("http://[::1]:4000")).toBe("http://[::1]:4000");
    expect(loopbackOrigin("http://[::1]")).toBe("http://[::1]:23373");
    expect(loopbackOrigin("http://localhost")).toBe("http://127.0.0.1:23373");
    // An explicit port 80 stays, also when the result is read again.
    for (const [given, origin] of [["http://127.0.0.1:80", "http://127.0.0.1:80"], ["http://localhost:80/", "http://127.0.0.1:80"], ["http://[::1]:80", "http://[::1]:80"], ["http://127.0.0.1:0080", "http://127.0.0.1:80"], ["http://127.0.0.1", "http://127.0.0.1:23373"]]) {
      expect(loopbackOrigin(given!)).toBe(origin);
      expect(loopbackOrigin(origin!)).toBe(origin);
    }
    for (const bad of ["", "127.0.0.1:23373", "https://127.0.0.1:23373", "http://0.0.0.0:23373", "http://127.0.0.2:1", "http://127.1:1", "http://2130706433:1", "http://192.168.1.4:23373", "http://100.64.0.1:1",
      "http://beeper.example", "http://127.0.0.1.example:1", "http://localhost.example", "http://127.0.0.1@evil.example", "http://user:pass@127.0.0.1:1", "http://127.0.0.1:1/path", "http://127.0.0.1:1?x=1",
      "http://127.0.0.1:1#x", "http://[::]:1", "http://[::ffff:127.0.0.1]:1", "http://127.0.0.1:0", "http://127.0.0.1:99999", "file:///tmp/x"]) expect(() => loopbackOrigin(bad), bad).toThrow("only on this Mac");
  });

  it("refuses another host before a call, also from a stored file", async () => {
    const s = await setup({ connect: false });
    await expect(s.app.beeper!.admin.connect({ url: "http://beeper.example:23373", token: TOKEN })).rejects.toThrow("only on this Mac");
    expect(() => new BeeperClient("http://10.0.0.1:23373", TOKEN, fetch)).toThrow("only on this Mac");
    expect(s.app.beeper!.status().state).toBe("not_connected");
    const vault = new BeeperVault(tempDir());
    expect(() => vault.save({ ...connection, url: "http://10.0.0.1:23373" })).toThrow();
  });

  it("keeps an explicit port 80 in each call and in the stored connection", async () => {
    const hosts: string[] = [];
    const answer = (async (input: string | URL) => {
      hosts.push(/^http:\/\/[^/]+/.exec(String(input))![0]);
      return new Response(String(input).endsWith("/v1/info") ? "{}" : "[]");
    }) as typeof fetch;
    const dir = tempDir();
    const vault = new BeeperVault(dir);
    await connectBeeper(vault, { url: "http://127.0.0.1:80", token: TOKEN }, answer, new Date());
    await beeperAccounts(new BeeperVault(dir), answer);
    expect(new Set(hosts)).toEqual(new Set(["http://127.0.0.1:80"]));
    expect(hosts).toHaveLength(3);
    expect(new BeeperVault(dir).load()!.url).toBe("http://127.0.0.1:80");
  });

  it("does not follow a redirect with the token", async () => {
    let hits = 0;
    const other = createServer((_req, res) => { hits++; res.end("{}"); });
    const first = createServer((_req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/v1/info` }).end(); });
    for (const server of [other, first]) { await new Promise<void>((done) => server.listen(0, "127.0.0.1", done)); onCleanup(() => { server.closeAllConnections(); server.close(); }); }
    const client = new BeeperClient(`http://127.0.0.1:${(first.address() as AddressInfo).port}`, TOKEN, fetch);
    await expect(client.info()).rejects.toMatchObject({ kind: "offline", unsent: false });
    expect(hits).toBe(0);
  });
});

const connection: BeeperConnection = { connection: "c1", url: "http://127.0.0.1:23373", token: TOKEN, accounts: [], app: "Beeper Desktop", version: null, connected_at: "2026-10-15T12:00:00.000Z" };

describe("the API client", () => {
  it("encodes an ID in the path, and repeats a list key", async () => {
    const beeper = await new FakeBeeper().start();
    onCleanup(() => beeper.stop());
    const client = new BeeperClient(beeper.url, TOKEN, fetch);
    await client.chat("!x/../../info?:local").catch(() => undefined);
    await client.chats({ accounts: ["telegram", "signal"], limit: 5 });
    expect(beeper.calls[0]!.path).toBe("/v1/chats/!x/../../info?:local");
    expect(beeper.calls[1]!.query.getAll("accountIDs")).toEqual(["telegram", "signal"]);
  });

  it("knows the first version with drafts, and lets an unknown version pass", () => {
    expect(["4.2.807", "4.1.999", "3.9.9"].map(supportsDrafts)).toEqual([false, false, false]);
    expect(["4.2.808", "4.3.0", "5.0.0", "server-build", null].map(supportsDrafts)).toEqual([true, true, true, true, true]);
  });
});

describe("the token", () => {
  it("is encrypted, in files that only the owner can read", async () => {
    const s = await setup();
    const files = readdirSync(s.home);
    expect(files.sort()).toEqual(["credentials.enc", "key"]);
    for (const file of files) {
      expect(statSync(join(s.home, file)).mode & 0o777, file).toBe(0o600);
      expect(readFileSync(join(s.home, file), "utf8")).not.toContain(TOKEN);
    }
    expect(new BeeperVault(s.home).load()!.token).toBe(TOKEN);
  });

  it("does not show in a status, an error or the audit log", async () => {
    const s = await setup();
    // Each error answer of the fake server repeats the token.
    s.beeper.sendFault = 500;
    const { response } = await s.approved(s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Hi", ...P }));
    const wrong = await setup({ connect: false });
    const failed = await wrong.app.beeper!.admin.connect({ url: wrong.beeper.url, token: `${TOKEN}-wrong` }).catch((e: Error) => e);
    expect(failed).toBeInstanceOf(Error);
    expect(String((failed as Error).stack)).toContain("Beeper refused the token");
    writeFileSync(join(s.home, "credentials.enc"), TOKEN);
    const unreadable = await s.app.beeper!.admin.accounts().catch((e: Error) => e);
    for (const text of [JSON.stringify(response), JSON.stringify(s.app.beeper!.status()), String((failed as Error).stack), String((unreadable as Error).stack), s.stored(), wrong.stored()]) expect(text).not.toContain(TOKEN);
    expect(s.app.beeper!.status().state).toBe("unreadable");
  });

  it("saves nothing when Beeper refuses it or does not answer", async () => {
    const s = await setup({ connect: false });
    await expect(s.app.beeper!.admin.connect({ url: s.beeper.url, token: "wrong-token-123" })).rejects.toThrow("refused the token");
    await expect(s.app.beeper!.admin.connect({ url: s.beeper.url, token: "two words here" })).rejects.toThrow("not a Beeper token");
    await s.beeper.stop();
    await expect(s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN })).rejects.toThrow("does not answer");
    expect(readdirSync(s.home)).toEqual([]);
  });
});

describe("the accounts", () => {
  it("starts with none, for Beeper Desktop and for Beeper Server", async () => {
    for (const [app, version] of [["Beeper Desktop", "4.2.900"], ["Beeper Server", null]] as const) {
      const s = await setup({ connect: false });
      s.beeper.appName = app;
      s.beeper.version = version;
      const accounts = await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
      expect(accounts.map((a) => [a.id, a.selected])).toEqual([["telegram", false], ["signal", false], ["slack", false]]);
      expect(s.app.beeper!.status()).toMatchObject({ state: "ok", accounts: [], app, version, drafts: true });
    }
  });

  it("refuses an account that Beeper does not have, and can take all away while Beeper is off", async () => {
    const s = await setup();
    await expect(s.app.beeper!.admin.select(["telegram", "whatsapp"])).rejects.toThrow("Nothing changed");
    expect(s.app.beeper!.status().accounts.map((a) => a.id)).toEqual(["telegram", "signal"]);
    await s.beeper.stop();
    expect(await s.app.beeper!.admin.select([])).toBe(0);
    expect((await s.flow.listChats(s.ctx(), P)).status).toBe("not_available");
  });
});

describe("two connections", () => {
  it("does not use a choice for an earlier connection", async () => {
    const s = await setup({ select: null });
    const [old] = await s.app.beeper!.admin.accounts();
    await s.app.beeper!.admin.disconnect();
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    for (const ids of [["telegram"], []]) await expect(s.app.beeper!.admin.select(ids, old!.connection)).rejects.toThrow("connection changed");
    expect(s.app.beeper!.status().accounts).toEqual([]);
    const [now] = await s.app.beeper!.admin.accounts();
    expect(await s.app.beeper!.admin.select(["telegram"], now!.connection)).toBe(1);
  });

  it("does not use a choice from a list with another person, and needs a person for each account", async () => {
    const s = await setup({ select: null });
    const [old] = await s.app.beeper!.admin.accounts();
    s.beeper.accounts[0]!.user = { id: "@other", fullName: "Alex Example" };
    await expect(s.app.beeper!.admin.select(["telegram"], old!.connection)).rejects.toThrow("accounts in Beeper changed");
    delete s.beeper.accounts[0]!.user;
    await expect(s.app.beeper!.admin.select(["telegram"])).rejects.toThrow("does not say who uses");
    expect(s.app.beeper!.status().accounts).toEqual([]);
    await s.app.beeper!.admin.select(["signal"]);
    expect(JSON.stringify([s.app.beeper!.status(), await s.app.beeper!.admin.accounts()])).not.toContain("@me");
  });

  it("shows the ID of accounts with the same name", () => {
    const accounts = [{ id: "matrix", network: "Matrix", user: "Alex" }, { id: "matrix2", network: "Matrix", user: "Alex" }, { id: "signal", network: "Signal", user: null }];
    expect([...accountNames(accounts).values()]).toEqual(["Matrix (Alex, matrix)", "Matrix (Alex, matrix2)", "Signal"]);
  });
});

/** Another Warden process on the same database and the same files, as the CLI is next to the daemon. It does not wait for a lock. */
function otherProcess(s: Awaited<ReturnType<typeof setup>>) {
  const db = openDb(s.app.db.name);
  db.pragma("busy_timeout = 0");
  const app = makeApp({}, () => s.clock.now, { beeperHome: s.home }, "", db);
  onCleanup(() => app.close());
  return app.beeper!.admin;
}

describe("two commands at the same time", () => {
  it("refuses a connect that finishes after a newer connection, and keeps that connection and its rules", async () => {
    const s = await setup({ connect: false, file: true });
    // Both commands see no connection. Beeper answers the slow one only after the fast one saved its connection and the owner added a rule.
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    const slowFetch = (async (...args: Parameters<typeof fetch>) => { await held; return fetch(...args); }) as typeof fetch;
    const slowApp = makeApp({}, () => s.clock.now, { beeperHome: s.home, beeperFetch: slowFetch }, "", openDb(s.app.db.name));
    onCleanup(() => slowApp.close());
    const slow = slowApp.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.select(["telegram"]);
    s.rule(SAM, "allow");
    const before = new BeeperVault(s.home).load()!;
    const entries = s.audits().length;
    release();
    await expect(slow).rejects.toThrow("Another command changed the Beeper connection first");
    expect(new BeeperVault(s.home).load()).toEqual(before);
    expect(s.app.rules.list().map((r) => [r.resource, r.decision])).toEqual([[SAM, "allow"]]);
    expect(s.audits()).toHaveLength(entries);
  });

  it.each([1, 2, 3, 4, 5, 6])("a slow connect keeps a newer connection, its rules and the counter when access %i to the token file fails", async (at) => {
    const s = await setup({ connect: false, file: true });
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    const slowFetch = (async (...args: Parameters<typeof fetch>) => { await held; return fetch(...args); }) as typeof fetch;
    const slowApp = makeApp({}, () => s.clock.now, { beeperHome: s.home, beeperFetch: slowFetch }, "", openDb(s.app.db.name));
    onCleanup(() => slowApp.close());
    const slow = slowApp.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.select(["telegram"]);
    s.rule(SAM, "allow");
    const before = new BeeperVault(s.home).load()!;
    const mark = connectionMark(s.app.db);
    const entries = s.audits().length;
    Object.assign(fault, { denied: join(s.home, "credentials.enc"), deniedAt: at });
    release();
    await expect(slow).rejects.toThrow(BeeperSetupError);
    Object.assign(fault, NO_FAULT);
    expect(new BeeperVault(s.home).load()).toEqual(before);
    expect(s.app.beeper!.status()).toMatchObject({ state: "ok", accounts: [{ id: "telegram" }] });
    expect(s.app.rules.list().map((r) => [r.resource, r.decision])).toEqual([[SAM, "allow"]]);
    expect(connectionMark(s.app.db)).toBe(mark);
    expect(s.audits()).toHaveLength(entries);
  });

  it("does not bring a connection back when another process disconnects during an account selection", async () => {
    const s = await setup({ select: null, file: true });
    const other = otherProcess(s);
    // The other process disconnects at the worst moment: after the last check of the connection, and before the save.
    const save = BeeperVault.prototype.save;
    let disconnected: Promise<unknown> | undefined;
    const spy = vi.spyOn(BeeperVault.prototype, "save").mockImplementation(function (this: BeeperVault, value) {
      disconnected = other.disconnect().catch((error: unknown) => error);
      save.call(this, value);
    });
    onCleanup(() => spy.mockRestore());
    expect(await s.app.beeper!.admin.select(["telegram"])).toBe(1);
    // The lock of the selection stops the disconnect. It runs after the selection, and it removes the connection then.
    expect(await disconnected).toMatchObject({ code: "SQLITE_BUSY" });
    expect(await other.disconnect()).toEqual({ rules: 0 });
    expect(s.app.beeper!.status().state).toBe("not_connected");
  });

  it("saves no selection when another process disconnected before the last check", async () => {
    const s = await setup({ select: null, file: true });
    const other = otherProcess(s);
    let disconnected: Promise<unknown> | undefined;
    s.beeper.before = (call) => { if (call.path === "/v1/accounts") disconnected = other.disconnect(); };
    await expect(s.app.beeper!.admin.select(["telegram"])).rejects.toThrow("Beeper is not connected");
    expect(await disconnected).toEqual({ rules: 0 });
    expect(s.app.beeper!.status().state).toBe("not_connected");
  });
});

describe("disconnect", () => {
  it("deletes each Allow rule from every source, and keeps Deny and Ask rules", async () => {
    const s = await setup();
    s.rule(SAM, "allow");
    s.rule(SAM, "allow", "create");
    s.rule(ALL_BEEPER, "allow", "read");
    s.rule(KIM, "ask");
    s.rule(beeperAccountUri("slack"), "deny");
    // The approval card writes the source "grant". The iOS app, the web app and the API write "owner".
    s.app.db.prepare("INSERT INTO rules (agent, resource, operation, decision, source, created_at) VALUES ('*', ?, '*', 'allow', 'grant', ?)").run(KIM, "2026-10-15T12:00:00Z");
    s.app.rules.setOwnerRule("claude-code", "whatsapp://chat/1", "allow");
    expect(await s.app.beeper!.admin.disconnect()).toEqual({ rules: 4 });
    expect(s.app.rules.list().map((r) => [r.resource, r.decision]).sort()).toEqual([[beeperAccountUri("slack"), "deny"], [KIM, "ask"], ["whatsapp://chat/1", "allow"]].sort());
    expect(s.audits().filter((e) => e.status === "rule_deleted")).toHaveLength(4);
    expect(readdirSync(s.home)).toEqual([]);
    expect(s.app.toolSet.available("beeper")).toBe(false);
  });

  it("changes nothing when the token file cannot be deleted, so the owner can try again", async () => {
    const s = await setup();
    s.rule(SAM, "allow");
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    const before = s.audits().length;
    const remove = vi.spyOn(BeeperVault.prototype, "remove").mockImplementation(() => { throw new Error("no access"); });
    await expect(s.app.beeper!.admin.disconnect()).rejects.toThrow("no access");
    remove.mockRestore();
    expect(s.app.rules.list()).toHaveLength(1);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("pending");
    expect(s.audits()).toHaveLength(before);
    expect(s.app.beeper!.status().state).toBe("ok");
    expect(await s.app.beeper!.admin.disconnect()).toEqual({ rules: 1 });
  });

  it("finishes when the token file is deleted and the key file is not", async () => {
    const s = await setup();
    s.rule(SAM, "allow");
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    // A folder in the place of the key file: the deletion of the token file works, and the deletion of the key file fails.
    rmSync(join(s.home, "key"));
    mkdirSync(join(s.home, "key"));
    expect(await s.app.beeper!.admin.disconnect()).toEqual({ rules: 1 });
    expect(readdirSync(s.home)).toEqual(["key"]);
    expect(s.app.beeper!.status().state).toBe("not_connected");
    expect(s.app.rules.list()).toEqual([]);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expect(s.stored()).not.toContain(TEXT);
  });

  it("finishes when the token file is deleted and the folder reports an error after it", async () => {
    const s = await setup();
    s.rule(SAM, "allow");
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    fault.close = true;
    expect(await s.app.beeper!.admin.disconnect()).toEqual({ rules: 1 });
    expect(fault.close).toBe(false);
    expect(readdirSync(s.home)).toEqual([]);
    expect(s.app.beeper!.status().state).toBe("not_connected");
    expect(s.app.rules.list()).toEqual([]);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expect(s.stored()).not.toContain(TEXT);
  });

  it.each([
    ["sync the folder", (_home: string) => { fault.sync = true; }, "EIO"],
    ["open the folder to sync it", (home: string) => { fault.open = home; }, "EMFILE"],
  ])("finishes and writes a log line when it cannot %s after the token file is deleted", async (_name, breakIt, code) => {
    const s = await setup();
    s.rule(SAM, "allow");
    const lines = vi.spyOn(console, "error").mockImplementation(() => {});
    onCleanup(() => lines.mockRestore());
    breakIt(s.home);
    expect(await s.app.beeper!.admin.disconnect()).toEqual({ rules: 1 });
    expect(lines.mock.calls.flat().filter((line) => String(line).includes("beeper_"))).toEqual([`[warden] beeper_removal_not_synced code="${code}"`]);
    expect(readdirSync(s.home)).toEqual([]);
    expect(s.app.beeper!.status().state).toBe("not_connected");
    expect(s.app.rules.list()).toEqual([]);
  });

  it("writes no log line for a disconnect that has no error, or that has no folder", () => {
    const logger = memoryLogger();
    const home = tempDir();
    writeFileSync(join(home, "credentials.enc"), "{}", { mode: 0o600 });
    new BeeperVault(home, logger).remove();
    new BeeperVault(join(home, "absent"), logger).remove();
    expect(readdirSync(home)).toEqual([]);
    expect(logger.events).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("a folder that Warden cannot access stops a new connection, and keeps the old one and its rules", async () => {
    const s = await setup();
    s.rule(SAM, "allow");
    const before = new BeeperVault(s.home).load();
    const entries = s.audits().length;
    chmodSync(s.home, 0o000);
    try {
      await expect(s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN })).rejects.toThrow("Warden cannot access its Beeper files (EACCES). The connection did not change.");
    } finally { chmodSync(s.home, 0o700); }
    expect(s.app.rules.list().map((r) => [r.resource, r.decision])).toEqual([[SAM, "allow"]]);
    expect(s.audits()).toHaveLength(entries);
    expect(new BeeperVault(s.home).load()).toEqual(before);
  });

  it.each([
    ["uses a valid key file", (key: string) => writeFileSync(key, `${"ab".repeat(32)}\n`, { mode: 0o600 }), true],
    ["replaces a damaged key file", (key: string) => writeFileSync(key, "not a key", { mode: 0o600 }), false],
    ["replaces a key file that it cannot read", (key: string) => writeFileSync(key, `${"ab".repeat(32)}\n`, { mode: 0o000 }), process.getuid?.() === 0],
  ])("a new connection %s that an earlier one left", async (_name, leave, kept) => {
    const s = await setup({ connect: false });
    const key = join(s.home, "key");
    leave(key);
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    expect(new BeeperVault(s.home).load()!.token).toBe(TOKEN);
    expect(readFileSync(key, "utf8").trim() === "ab".repeat(32)).toBe(kept);
    expect(statSync(key).mode & 0o777).toBe(0o600);
  });

  it("a new connection replaces an old key file that Warden can read but cannot make private", async () => {
    const s = await setup({ connect: false });
    const key = join(s.home, "key");
    writeFileSync(key, `${"ab".repeat(32)}\n`);
    chmodSync(key, 0o644);
    fault.chmod = key;
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    expect(new BeeperVault(s.home).load()!.token).toBe(TOKEN);
    expect(readFileSync(key, "utf8").trim()).not.toBe("ab".repeat(32));
    expect(statSync(key).mode & 0o777).toBe(0o600);
  });

  it("does not save with, or replace, the key of a stored connection that Warden cannot make private", async () => {
    const s = await setup();
    const key = join(s.home, "key");
    const vault = new BeeperVault(s.home);
    const before = vault.load()!;
    const files = () => ["key", "credentials.enc"].map((name) => readFileSync(join(s.home, name), "utf8"));
    const old = files();
    chmodSync(key, 0o644);
    fault.chmod = key;
    expect(() => vault.save({ ...before, accounts: [] })).toThrow("Warden cannot read its Beeper connection.");
    expect(files()).toEqual(old);
    fault.chmod = "";
    expect(new BeeperVault(s.home).load()).toEqual(before);
  });

  it("tells the owner how to connect again when the key file that stayed cannot be replaced", async () => {
    const s = await setup();
    const key = join(s.home, "key");
    rmSync(key);
    mkdirSync(key);
    await s.app.beeper!.admin.disconnect();
    const failed = await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN }).catch((e: Error) => e);
    expect(failed).toBeInstanceOf(BeeperSetupError);
    expect((failed as Error).message).toBe(`Warden cannot use or replace its old Beeper key at ${key}. Delete it, then connect Beeper again.`);
    expect(readdirSync(s.home)).toEqual(["key"]);
    rmSync(key, { recursive: true });
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    expect(s.app.beeper!.status().state).toBe("ok");
  });

  it("deletes the Allow rules that an earlier connection left before a new connection starts, and keeps Deny and Ask rules", async () => {
    const s = await setup({ connect: false });
    s.rule(SAM, "allow");
    s.rule(KIM, "ask");
    s.rule(ALL_BEEPER, "deny", "read");
    s.app.rules.setOwnerRule("claude-code", "whatsapp://chat/1", "allow");
    // A connection that does not start deletes nothing.
    await expect(s.app.beeper!.admin.connect({ url: s.beeper.url, token: "wrong-token-123" })).rejects.toThrow("refused the token");
    expect(s.app.rules.list()).toHaveLength(4);
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    expect(s.app.rules.list().map((r) => [r.resource, r.decision]).sort()).toEqual([[ALL_BEEPER, "deny"], [KIM, "ask"], ["whatsapp://chat/1", "allow"]].sort());
    expect(s.audits().filter((e) => e.status === "rule_deleted").map((e) => e.note)).toEqual(["Left from an earlier connection to Beeper"]);
  });

  it("ends each open request, clears its content, and leaves no form for it", async () => {
    const s = await setup();
    const ask = async (text: string) => (await s.flow.sendMessage(s.ctx(), { chat: SAM, text, ...P })).pending!.request_id;
    const [waiting, approved] = [await ask(`${TEXT} 1`), await ask(`${TEXT} 2`)];
    s.app.owner.decide(approved, "allow_once");
    const search = (await s.flow.search(s.ctx(), { query: "zebra", ...P })).pending!.request_id;
    expect(s.stored()).toMatch(/nobody else.*zebra/s);
    await s.app.beeper!.admin.disconnect();
    expect(s.stored()).not.toMatch(/nobody else|zebra|Alex Example/);
    for (const id of [waiting, approved, search]) expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expect(s.app.owner.list()).toEqual([]);
    expect(s.audits().filter((e) => e.note === "beeper_disconnected").map((e) => e.request_id)).toEqual([waiting, approved, search]);
    const approver = s.allow();
    await s.app.warden.checkRequest(s.ctx(approver), waiting);
    expect(approver.prompts).toEqual([]);
    expect(s.app.audit.verify().ok).toBe(true);
  });

  it("does not end the request of another connector", async () => {
    const s = await setup();
    const other = s.app.pending.create({ agent: "claude-code", question: null, purpose: "Test", taskId: null, items: [{ uri: "vault://x", description: "x", reason: "x" }] }, 1);
    await s.app.beeper!.admin.disconnect();
    expect(s.app.pending.get(other.id)!.items[0]!.state).toBe("pending");
  });

  it("stops an open request, also after a new connection", async () => {
    const s = await setup();
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    await s.app.beeper!.admin.disconnect();
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.select(["telegram"]);
    await s.app.warden.checkRequest(s.ctx(), id);
    expect(s.beeper.sent).toEqual([]);
  });
});

describe("the files of an ended connection that come back", () => {
  const NAMES = ["credentials.enc", "key"];
  type Files = Array<[string, string]>;
  const copy = (home: string): Files => NAMES.map((name) => [name, readFileSync(join(home, name), "utf8")]);
  const restore = (home: string, files: Files) => { for (const [name, text] of files) writeFileSync(join(home, name), text, { mode: 0o600 }); };
  /** Warden after a restart: a new process on the same database file and the same folder. */
  const restarted = (s: Awaited<ReturnType<typeof setup>>) => {
    const app = makeApp({}, () => s.clock.now, { beeperHome: s.home }, "", openDb(s.app.db.name));
    onCleanup(() => app.close());
    return app;
  };
  const expectEnded = async (s: Awaited<ReturnType<typeof setup>>, app: typeof s.app) => {
    const beeper = app.beeper!;
    const refused = { status: "not_available", message: expect.stringContaining("Beeper is not connected") };
    s.beeper.calls.length = 0;
    expect(beeper.status()).toMatchObject({ state: "not_connected", accounts: [], url: null });
    expect(await beeper.flow.listChats(s.ctx(), { ...P })).toMatchObject(refused);
    expect(await beeper.flow.read(s.ctx(), { chat: SAM, ...P })).toMatchObject(refused);
    expect(await beeper.flow.sendMessage(s.ctx(s.allow()), { chat: SAM, text: "Hi", ...P })).toMatchObject(refused);
    expect(app.toolSet.available("beeper")).toBe(false);
    expect(allowRefusal(app, ALL_BEEPER, connectionMark(app.db))).toContain("Beeper is not connected");
    await expect(beeper.admin.accounts()).rejects.toThrow("Beeper is not connected");
    for (const ids of [["telegram"], []]) await expect(beeper.admin.select(ids)).rejects.toThrow("Beeper is not connected");
    expect(s.beeper.calls).toEqual([]);
  };
  const expectConnects = async (s: Awaited<ReturnType<typeof setup>>, app: typeof s.app) => {
    await app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    expect(await app.beeper!.admin.select(["telegram"])).toBe(1);
    // Also after one more restart.
    for (const each of [app, restarted(s)]) {
      expect(each.beeper!.status()).toMatchObject({ state: "ok", accounts: [{ id: "telegram" }] });
      expect(each.toolSet.available("beeper")).toBe(true);
      expect(allowRefusal(each, ALL_BEEPER, connectionMark(each.db))).toBeUndefined();
      expect((await each.beeper!.flow.listChats(s.ctx(s.allow()), { ...P })).beeper.chats.map((c) => c.chat)).toContain(SAM);
    }
  };

  it.each([
    ["EIO", (_home: string) => { fault.sync = true; }],
    ["EMFILE", (home: string) => { fault.open = home; }],
  ])("stay not connected after a disconnect whose sync failed with %s, and Beeper connects again", async (code, breakIt) => {
    const s = await setup({ file: true });
    s.rule(SAM, "allow");
    s.rule(KIM, "deny");
    const files = copy(s.home);
    const lines = vi.spyOn(console, "error").mockImplementation(() => {});
    onCleanup(() => lines.mockRestore());
    breakIt(s.home);
    expect(await s.app.beeper!.admin.disconnect()).toEqual({ rules: 1 });
    expect(lines.mock.calls.flat()).toContain(`[warden] beeper_removal_not_synced code="${code}"`);
    Object.assign(fault, { sync: false, open: "" });
    restore(s.home, files);
    const app = restarted(s);
    for (const each of [s.app, app]) await expectEnded(s, each);
    expect(app.rules.list().map((r) => [r.resource, r.decision])).toEqual([[KIM, "deny"]]);
    await expectConnects(s, app);
  });

  it("stay not connected when only the token file comes back, and Beeper connects again with a new key", async () => {
    const s = await setup({ file: true });
    const files = copy(s.home);
    await s.app.beeper!.admin.disconnect();
    restore(s.home, files.slice(0, 1));
    const app = restarted(s);
    await expectEnded(s, app);
    await expectConnects(s, app);
  });

  it("stay not connected when Warden could not read the connection at the disconnect", async () => {
    const s = await setup({ file: true });
    const files = copy(s.home);
    writeFileSync(join(s.home, "key"), "not a key", { mode: 0o600 });
    const app = restarted(s);
    expect(app.beeper!.status().state).toBe("unreadable");
    await app.beeper!.admin.disconnect();
    restore(s.home, files);
    await expectEnded(s, restarted(s));
  });

  it("stay not connected when they replace the files of a later connection", async () => {
    const s = await setup({ file: true });
    const files = copy(s.home);
    await s.app.beeper!.admin.disconnect();
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.select(["telegram"]);
    restore(s.home, files);
    await expectEnded(s, restarted(s));
    await expectConnects(s, s.app);
  });

  it("go with the next disconnect", async () => {
    const s = await setup({ file: true });
    const files = copy(s.home);
    await s.app.beeper!.admin.disconnect();
    restore(s.home, files);
    await restarted(s).beeper!.admin.disconnect();
    expect(readdirSync(s.home)).toEqual([]);
  });

  it("do not end a connection when the disconnect did not finish", async () => {
    const s = await setup({ file: true });
    s.rule(SAM, "allow");
    const files = copy(s.home);
    // The files go, and then the database takes nothing. The rules stay, so the connection may come back with them.
    const remove = BeeperVault.prototype.remove;
    const spy = vi.spyOn(BeeperVault.prototype, "remove").mockImplementation(function (this: BeeperVault) { remove.call(this); throw new Error("database full"); });
    await expect(s.app.beeper!.admin.disconnect()).rejects.toThrow("database full");
    spy.mockRestore();
    restore(s.home, files);
    const app = restarted(s);
    expect(app.beeper!.status().state).toBe("ok");
    expect(app.rules.list()).toHaveLength(1);
  });
});

describe("two databases with the same Beeper files", () => {
  const OTHER = "Warden has no record of the stored Beeper connection in this database";
  const files = (home: string) => ["credentials.enc", "key"].map((name) => [name, readFileSync(join(home, name), "utf8")] as const);
  const restore = (home: string, old: ReturnType<typeof files>) => { for (const [name, text] of old) writeFileSync(join(home, name), text, { mode: 0o600 }); };
  /** Warden with the same files and another database, as with a relative db_path and another working folder. */
  const elsewhere = (s: Awaited<ReturnType<typeof setup>>) => {
    const app = makeApp({}, () => s.clock.now, { beeperHome: s.home }, "", openDb(join(tempDir(), "warden.db")));
    onCleanup(() => app.close());
    return app;
  };
  /** The other database also had a connection of its own, and it ended. */
  const withHistory = async (s: Awaited<ReturnType<typeof setup>>, app: typeof s.app) => {
    await app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await app.beeper!.admin.disconnect();
  };
  const expectRefused = async (s: Awaited<ReturnType<typeof setup>>, app: typeof s.app) => {
    const before = files(s.home);
    const mark = connectionMark(app.db);
    const rules = app.rules.list();
    s.beeper.calls.length = 0;
    expect(app.beeper!.status()).toMatchObject({ state: "unreadable", accounts: [], problem: { detail: OTHER } });
    expect(app.toolSet.available("beeper")).toBe(false);
    expect((await app.beeper!.flow.listChats(s.ctx(s.allow()), { ...P }))).toMatchObject({ status: "not_available" });
    await expect(app.beeper!.admin.accounts()).rejects.toThrow(OTHER);
    await expect(app.beeper!.admin.select([])).rejects.toThrow(OTHER);
    expect(s.beeper.calls).toEqual([]);
    await expect(app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN })).rejects.toThrow(OTHER);
    await expect(app.beeper!.admin.disconnect()).rejects.toThrow(OTHER);
    expect(files(s.home)).toEqual(before);
    expect(connectionMark(app.db)).toBe(mark);
    expect(app.rules.list()).toEqual(rules);
  };

  it.each([["a new database", false], ["a database with an ended connection of its own", true]])("%s does not accept, replace or end the connection", async (_name, history) => {
    const s = await setup({ connect: false, file: true });
    const other = elsewhere(s);
    if (history) await withHistory(s, other);
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.select(["telegram"]);
    s.rule(SAM, "allow");
    other.rules.setOwnerRule("*", KIM, "deny");
    await expectRefused(s, other);
    expect(s.app.beeper!.status()).toMatchObject({ state: "ok", accounts: [{ id: "telegram" }] });
    expect(s.app.rules.list()).toHaveLength(1);
  });

  it.each([["a new database", false], ["a database with an ended connection of its own", true]])("%s does not accept an ended connection whose files come back", async (_name, history) => {
    const s = await setup({ connect: false, file: true });
    const other = elsewhere(s);
    if (history) await withHistory(s, other);
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.select(["telegram"]);
    const old = files(s.home);
    await s.app.beeper!.admin.disconnect();
    restore(s.home, old);
    await expectRefused(s, other);
    expect(s.app.beeper!.status().state).toBe("not_connected");
  });

  it("does not replace or end the connection of the other database when the key is damaged", async () => {
    const s = await setup({ connect: false, file: true });
    const other = elsewhere(s);
    await withHistory(s, other);
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    writeFileSync(join(s.home, "key"), "not a key", { mode: 0o600 });
    await expectRefused(s, other);
    // The database that started it can still end it.
    await s.app.beeper!.admin.disconnect();
    expect(readdirSync(s.home)).toEqual([]);
  });

  it("finds the other database also for a token file without the ID outside the encrypted part", async () => {
    const s = await setup({ connect: false, file: true });
    const other = elsewhere(s);
    await withHistory(s, other);
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    const token = join(s.home, "credentials.enc");
    const { connection: id, ...old } = JSON.parse(readFileSync(token, "utf8")) as Record<string, unknown>;
    expect(id).toBe(new BeeperVault(s.home).load()!.connection);
    writeFileSync(token, JSON.stringify(old), { mode: 0o600 });
    await expectRefused(s, other);
    expect(s.app.beeper!.status().state).toBe("ok");
  });

  it("a connection whose start failed after the save is not one of another database", async () => {
    const s = await setup({ connect: false, file: true });
    const save = BeeperVault.prototype.save;
    const spy = vi.spyOn(BeeperVault.prototype, "save").mockImplementation(function (this: BeeperVault, value) { save.call(this, value); throw new Error("database full"); });
    await expect(s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN })).rejects.toThrow("database full");
    spy.mockRestore();
    expect(files(s.home)).toHaveLength(2);
    expect(s.app.beeper!.status().state).toBe("not_connected");
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    expect(s.app.beeper!.status().state).toBe("ok");
  });

  it("connects again after the owner deletes the files of a database that is gone", async () => {
    const s = await setup({ file: true });
    const other = elsewhere(s);
    rmSync(s.home, { recursive: true });
    await other.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    expect(other.beeper!.status().state).toBe("ok");
    await expectRefused(s, s.app);
  });
});

describe("the tools over MCP", () => {
  it("shows the six tools only after an account is chosen", async () => {
    const s = await setup({ select: null });
    const token = s.app.agents.add("codex").token;
    const http = await startHttp(s.app, testConfig(), { port: 0 });
    onCleanup(() => http.close());
    const names = async () => {
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const found = (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("beeper_")).sort();
      await client.close();
      return found;
    };
    expect(await names()).toEqual([]);
    await s.app.beeper!.admin.select(["telegram"]);
    expect(await names()).toEqual(BEEPER_TOOLS);
  });

  it("gives hosted Warden no Beeper, also when its host passes the port", () => {
    const hosted = hostedApp();
    expect(hosted.app.beeper).toBeUndefined();
    hosted.app.close();
    const ports = hostedPorts();
    const forced = createTenantContext({ ...ports, beeper: localBeeper({ dir: tempDir(), db: ports.db, now: () => new Date(), logger: silentLogger }) } as never, { googleFetch: fetch, watch: false });
    expect(forced.beeper).toBeUndefined();
    expect(forced.toolSet.available("beeper")).toBe(false);
    forced.close();
  });
});

describe("warden beeper", () => {
  async function cli() {
    const beeper = await new FakeBeeper().start();
    onCleanup(() => beeper.stop());
    const home = join(tempDir(), "warden");
    vi.stubEnv("WARDEN_HOME", home);
    const lines: string[] = [];
    const write = (line: string) => { lines.push(line); };
    initHome({ name: "Alex", aliases: [], noTailscale: true }, { out: () => undefined, err: () => undefined });
    const run = async (argv: string[], stdin = "") => {
      lines.length = 0;
      const code = await runCli(argv, { out: write, err: write, in: Readable.from([stdin]) as unknown as InStream });
      return { code, text: lines.join("\n") };
    };
    return { beeper, home, run };
  }

  it("connects, chooses accounts, shows the state and disconnects", async () => {
    const { beeper, home, run } = await cli();
    const all: string[] = [];
    const step = async (argv: string[], stdin?: string) => { const r = await run(argv, stdin); all.push(r.text); return r; };
    expect((await step(["beeper", "status"])).text).toContain("Beeper is not connected");
    const connected = await step(["connect", "beeper", "--url", beeper.url], `${TOKEN}\n`);
    expect(connected).toMatchObject({ code: 0 });
    expect(connected.text).toContain("No account is on until you choose it.");
    expect(connected.text).toContain("off  telegram  Telegram (Alex Example)");
    expect((await step(["beeper", "status"])).text).toContain("No account is chosen");
    expect((await step(["connect", "beeper", "--url", beeper.url], TOKEN)).code).toBe(1);
    expect((await step(["beeper", "accounts", "telegram", "slack"])).text).toContain("Agents can use 2 Beeper accounts");
    expect(JSON.parse((await step(["beeper", "status", "--json"])).text)).toMatchObject({ state: "ok", accounts: [{ id: "telegram" }, { id: "slack" }], open: [] });
    expect((await step(["doctor", "beeper"])).text).toContain("2 accounts");
    expect((await step(["beeper", "accounts", "--none"])).text).toContain("No Beeper account is chosen");
    expect((await step(["beeper", "disconnect"])).text).toContain("0 Allow rules");
    expect(existsSync(join(home, "beeper", "credentials.enc"))).toBe(false);
    expect(all.join("\n")).not.toContain(TOKEN);
  });

  it("shows Beeper as not connected in status and doctor when the files of an ended connection come back", async () => {
    const { beeper, home, run } = await cli();
    await run(["connect", "beeper", "--url", beeper.url], TOKEN);
    await run(["beeper", "accounts", "telegram"]);
    const files = ["credentials.enc", "key"].map((name) => [join(home, "beeper", name), readFileSync(join(home, "beeper", name))] as const);
    for (const words of [["doctor", "beeper"], ["doctor", "beeper", "--fix"]]) expect((await run(words)).text, words.join(" ")).not.toContain("not connected");
    await run(["beeper", "disconnect"]);
    for (const [path, content] of files) writeFileSync(path, content, { mode: 0o600 });
    for (const words of [["beeper", "status"], ["doctor", "beeper"], ["doctor", "beeper", "--fix"]]) expect((await run(words)).text, words.join(" ")).toContain("not connected");
    expect((await run(["connect", "beeper", "--url", beeper.url], TOKEN)).code).toBe(0);
    expect((await run(["doctor", "beeper"])).text).toContain("no account chosen");
  });

  /** A connected Warden whose database is in a folder of its own, so a test can take the access to it away. */
  async function ownDatabase() {
    const { beeper, home, run } = await cli();
    const folder = tempDir();
    const config = join(home, "config.yaml");
    const text = readFileSync(config, "utf8");
    const use = (db: string) => writeFileSync(config, `${text}\ndb_path: ${JSON.stringify(db)}\n`);
    const db = join(folder, "warden.db");
    use(db);
    expect((await run(["connect", "beeper", "--url", beeper.url], TOKEN)).code).toBe(0);
    await run(["beeper", "accounts", "telegram"]);
    return { beeper, home, run, folder, db, use };
  }
  const DATABASE_FIX = "Check the database path, file permissions and Warden version.";
  const beeperRow = (text: string) => (JSON.parse(text) as { checks: Array<{ source: string; status: string; detail: string; fix?: string }> }).checks.find((c) => c.source === "beeper")!;

  it("doctor reports a database that it cannot read, and does not recommend a disconnect", async () => {
    const { run, db } = await ownDatabase();
    for (const suffix of ["-wal", "-shm"]) rmSync(db + suffix, { force: true });
    writeFileSync(db, "This is not a database. ".repeat(100));
    expect(beeperRow((await run(["doctor", "beeper", "--json"])).text)).toEqual({ source: "beeper", status: "fail", detail: expect.stringContaining("Warden cannot read its database"), fix: DATABASE_FIX });
    for (const words of [["doctor", "beeper"], ["doctor", "beeper", "--fix"]]) expect((await run(words)).text, words.join(" ")).not.toContain("disconnect");
  });

  it.skipIf(process.getuid?.() === 0)("doctor does not take a database without access as absent, and does not accept restored files", async () => {
    const { run, folder, home } = await ownDatabase();
    const old = ["credentials.enc", "key"].map((name) => [join(home, "beeper", name), readFileSync(join(home, "beeper", name))] as const);
    await run(["beeper", "disconnect"]);
    for (const [path, content] of old) writeFileSync(path, content, { mode: 0o600 });
    chmodSync(folder, 0o000);
    try {
      expect(beeperRow((await run(["doctor", "beeper", "--json"])).text)).toEqual({ source: "beeper", status: "fail", detail: "Warden cannot read its database (EACCES)", fix: DATABASE_FIX });
    } finally { chmodSync(folder, 0o700); }
  });

  it("doctor still recommends a disconnect for a token that it cannot read", async () => {
    const { run, home } = await ownDatabase();
    writeFileSync(join(home, "beeper", "key"), "not a key", { mode: 0o600 });
    expect(beeperRow((await run(["doctor", "beeper", "--json"])).text)).toEqual({ source: "beeper", status: "fail", detail: "the stored token cannot be read", fix: "warden beeper disconnect" });
  });

  it("status, connect, disconnect and doctor name the problem when the config has another database", async () => {
    const { beeper, home, run, folder, db, use } = await ownDatabase();
    const token = join(home, "beeper", "credentials.enc");
    const before = readFileSync(token, "utf8");
    use(join(folder, "other.db"));
    // Doctor runs first, so the other database does not exist yet.
    for (const words of [["doctor", "beeper"], ["beeper", "status"], ["connect", "beeper", "--url", beeper.url], ["beeper", "disconnect"], ["doctor", "beeper"]]) {
      const { text } = await run(words, TOKEN);
      expect(text, words.join(" ")).toContain("Warden has no record of the stored Beeper connection in this database");
      expect(text, words.join(" ")).toContain("db_path");
      expect(text, words.join(" ")).not.toContain("Run warden beeper disconnect");
    }
    expect(readFileSync(token, "utf8")).toBe(before);
    use(db);
    expect((await run(["doctor", "beeper"])).text).toContain("1 account");
  });

  it("refuses a remote address and a token in the arguments, and does not repeat the token", async () => {
    const { run } = await cli();
    const remote = await run(["beeper", "connect", "--url", "http://beeper.example:23373"], TOKEN);
    expect(remote).toMatchObject({ code: 1 });
    expect(remote.text).toContain("only on this Mac");
    const typed = await run(["beeper", "connect", TOKEN]);
    expect(typed.code).not.toBe(0);
    expect(typed.text).not.toContain(TOKEN);
  });
});

describe("a send with an unknown result", () => {
  it("stays open until the owner says what happened", async () => {
    const s = await setup();
    s.beeper.sendFault = "drop";
    await s.approved(s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Hi", ...P }));
    expect(openSends(s.app.executions)).toMatchObject([{ state: "outcome_unknown" }]);
    s.beeper.sendFault = undefined;
    const before = s.beeper.writes().length;
    expect((await s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Hi again", ...P })).pending).toBeNull();
    expect(s.beeper.writes()).toHaveLength(before);
    const [open] = openSends(s.app.executions);
    const id = open!.command_id;
    expect(s.app.executions.reconcile(id, "applied")).toBe(true);
    expect((await s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Hi again", ...P })).pending).not.toBeNull();
  });
});
