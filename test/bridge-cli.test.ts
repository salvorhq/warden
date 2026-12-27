import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeFiles, loadDevice, processStart, readRevocation, runningDaemon, saveDevice, takeLock, takePairLock, type BridgeFiles } from "../src/bridge/local/device.js";
import { isPaused, setDisconnecting, setPaused } from "../src/bridge/local/policy.js";
import { runDaemon } from "../src/bridge/local/daemon.js";
import { readStatus, saveStatus, type SavedStatus } from "../src/bridge/local/status.js";
import { bridgeCommand, type BridgeCommandDeps } from "../src/cli/bridge.js";
import type { InStream } from "../src/cli/prompts.js";
import type { IO } from "../src/cli/shared.js";
import { createUi } from "../src/cli/ui.js";
import { ARGS, CHAT, DEVICE, fakeWhatsApp, messageIn, SECRET, tempHome, TOKEN } from "./helpers/bridge.js";
import type { WhatsAppOperation } from "../src/bridge/whatsapp-contract.js";
import { bridgeServer } from "./helpers/bridge-server.js";
import { fakeLaunchd } from "./helpers/launchd.js";

/** Runs right before or right after each private write, so a test can put another command between two steps of a command. */
const writes = vi.hoisted(() => ({ before: undefined as ((path: string) => void) | undefined, after: undefined as ((path: string) => void) | undefined }));
vi.mock("../src/token-files.js", async (original) => {
  const actual = await original<typeof import("../src/token-files.js")>();
  const watched = (write: typeof actual.privateWrite) => (path: string, content: string) => { writes.before?.(path); write(path, content); writes.after?.(path); };
  return { ...actual, privateWrite: watched(actual.privateWrite), privateWriteKept: watched(actual.privateWriteKept) };
});

let home: string;
let files: BridgeFiles;
let server: Awaited<ReturnType<typeof bridgeServer>>;
/** One launchd for all commands of a test, as on a real Mac. */
let mac: ReturnType<typeof fakeLaunchd>;
beforeEach(async () => { home = tempHome(); files = bridgeFiles(home); mac = fakeLaunchd(home); vi.stubEnv("WARDEN_HOME", home); server = await bridgeServer(); });
afterEach(async () => { writes.before = writes.after = undefined; await server.close(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

function piped(text: string): InStream {
  const input = new PassThrough();
  input.end(text);
  return input;
}

function setup(o: Partial<IO> = {}, deps: BridgeCommandDeps = {}) {
  const fake = fakeWhatsApp();
  const lines: string[] = [];
  const io: IO = { out: (s) => lines.push(s), err: (s) => lines.push(s), fetch: server.fetch, in: piped(`${TOKEN}\n`), ...o };
  const command = bridgeCommand({ platform: () => "darwin", connect: server.connect, whatsapp: () => fake.local, signals: new EventEmitter(), launchd: mac.host, ...deps });
  const run = async (...argv: string[]) => {
    try { return await command(argv[0], argv.slice(1), { io, apps: [], openManaged: () => { throw new Error("The bridge opens no database."); } }); }
    finally { expect(lines.join("\n")).not.toContain(SECRET); }
  };
  return { ...fake, run, text: () => lines.join("\n") };
}
/** The files after a pair: the background service runs, so it has its lock, its status and its record. */
const PAIRED = ["daemon.lock", "device.json", "service.json", "status.json"];
const status = (change: Partial<SavedStatus> = {}): SavedStatus =>
  ({ deviceId: DEVICE.deviceId, pid: process.pid, state: "online", lastConnectedAt: "2026-12-26T19:00:00.000Z", lastError: null, updatedAt: new Date().toISOString(), pause: "", ...change });

describe("warden bridge pair", () => {
  it("checks the server, then saves the credentials with private modes", async () => {
    const t = setup();
    expect(await t.run("pair", "--label", "Desk Mac")).toBe(0);
    expect(server.upgrades[0]!.headers).toMatchObject({ authorization: `Bearer ${TOKEN}` });
    for (const header of ["origin", "cookie", "sec-websocket-protocol", "sec-websocket-extensions"]) expect(server.upgrades[0]!.headers).not.toHaveProperty(header);
    await server.until(() => server.closes.length === 1);
    expect(server.closes).toEqual([1000]);
    expect(loadDevice(files, false)).toEqual({ ...DEVICE, label: "Desk Mac", pairId: expect.stringMatching(/^[a-f0-9]{24}$/) });
    expect(statSync(files.dir).mode & 0o777).toBe(0o700);
    expect(statSync(files.device).mode & 0o777).toBe(0o600);
    expect(readdirSync(files.dir).sort()).toEqual(PAIRED);
    expect(t.touched()).toBe(1);
  });

  it("hides the token in a terminal", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
    let screen = "";
    const ui = createUi({ stream: { isTTY: true, write: (s: string) => { screen += s; } }, env: { TERM: "xterm-256color" } });
    const t = setup({ in: input, ui });
    const done = t.run("pair");
    await vi.waitFor(() => expect(screen).toContain("Device token"));
    input.write(TOKEN);
    input.write("\r");
    expect(await done).toBe(0);
    expect(input.setRawMode).toHaveBeenCalledWith(true);
    expect(screen).not.toContain("wdb_");
    expect(screen).not.toContain(SECRET);
    expect(loadDevice(files, false)!.label).toBe("Mac Studio");
  });

  it("saves nothing when the server refuses the token", async () => {
    server.revoke();
    await expect(setup().run("pair")).rejects.toThrow("Hosted Warden does not accept this token.");
    expect(existsSync(files.device)).toBe(false);
  });

  it("refuses a bad token without a connection and without an echo", async () => {
    const bad = `${TOKEN}extra`;
    await expect(setup({ in: piped(bad) }).run("pair")).rejects.toThrow(/^This is not a device token\. Copy the token from Integrations in Hosted Warden\.$/);
    expect(server.upgrades).toHaveLength(0);
  });

  it("shows the reader commands when the reader is not available", async () => {
    const t = setup();
    t.source.available.mockResolvedValue(false);
    expect(await t.run("pair")).toBe(1);
    expect(t.text()).toContain("warden whatsapp enable\n  warden whatsapp check");
    expect(server.upgrades).toHaveLength(0);
  });

  it("refuses another system, a second pair, a bad server, a bad label and a pause", async () => {
    await expect(setup({}, { platform: () => "linux" }).run("pair")).rejects.toThrow("requires macOS");
    await expect(setup().run("pair", "--url", "https://example.com")).rejects.toThrow("The bridge connects only to https://app.salvorsecurity.com.");
    await expect(setup().run("pair", "--url", "https://staging.salvorsecurity.com")).rejects.toThrow("The bridge connects only to");
    for (const label of ["", "a\nb", "x".repeat(65)]) await expect(setup().run("pair", "--label", label)).rejects.toThrow("The label must have");
    setPaused(files, true);
    await expect(setup().run("pair")).rejects.toThrow("paused");
    setPaused(files, false);
    saveDevice(files, DEVICE);
    await expect(setup().run("pair")).rejects.toThrow("Run warden bridge disconnect first.");
    expect(server.upgrades).toHaveLength(0);
  });

  it("a pause during the token prompt stops the pair with no connection and no saved file", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
    let screen = "";
    const ui = createUi({ stream: { isTTY: true, write: (s: string) => { screen += s; } }, env: { TERM: "xterm-256color" } });
    const done = expect(setup({ in: input, ui }).run("pair")).rejects.toThrow("The bridge is paused. Run warden bridge resume.");
    await vi.waitFor(() => expect(screen).toContain("Device token"));
    setPaused(files, true);
    input.write(TOKEN);
    input.write("\r");
    await done;
    expect(server.upgrades).toHaveLength(0);
    expect(existsSync(files.device)).toBe(false);
    // The pair lock is free, so the next pair works.
    setPaused(files, false);
    expect(await setup().run("pair")).toBe(0);
  });

  it("a pause during the pair connection saves nothing", async () => {
    const connect: BridgeCommandDeps["connect"] = (url, options) => { setPaused(files, true); return server.connect(url, options); };
    await expect(setup({}, { connect }).run("pair")).rejects.toThrow("The bridge is paused.");
    expect(existsSync(files.device)).toBe(false);
  });

  it("accepts staging only with the explicit setting", async () => {
    vi.stubEnv("WARDEN_BRIDGE_ENV", "staging");
    expect(await setup().run("pair", "--url", "https://staging.salvorsecurity.com")).toBe(0);
    expect(loadDevice(files, true)!.origin).toBe("https://staging.salvorsecurity.com");
    vi.stubEnv("WARDEN_BRIDGE_ENV", "");
    await expect(setup().run("start")).rejects.toThrow("The bridge connects only to");
  });

  it("uses the default folder without WARDEN_HOME", async () => {
    vi.stubEnv("WARDEN_HOME", undefined);
    expect(await setup().run("pair")).toBe(0);
    const files = bridgeFiles(join(process.env["HOME"]!, ".config", "warden"));
    try { expect(loadDevice(files, false)).toEqual({ ...DEVICE, label: "Mac Studio", pairId: expect.stringMatching(/^[a-f0-9]{24}$/) }); } finally { rmSync(files.dir, { recursive: true, force: true }); }
  });
});

describe("private files", () => {
  it("refuses a link, open modes and a changed device file, and never repeats the content", () => {
    saveDevice(files, DEVICE);
    chmodSync(files.device, 0o640);
    expect(() => loadDevice(files, false)).toThrow("mode 0600");
    chmodSync(files.device, 0o600);
    chmodSync(files.dir, 0o750);
    expect(() => loadDevice(files, false)).toThrow("mode 0700");
    chmodSync(files.dir, 0o700);
    const saved = readFileSync(files.device, "utf8");
    for (const change of [{ version: 2 }, { deviceId: "f".repeat(32) }, { origin: "https://example.com" }, { token: SECRET }, { label: "" }]) {
      writeFileSync(files.device, JSON.stringify({ ...JSON.parse(saved), ...change }));
      try { loadDevice(files, false); expect.unreachable(); } catch (error) { expect((error as Error).message).toMatch(/bridge/); expect((error as Error).message).not.toContain(SECRET); }
    }
    const target = join(home, "target.json");
    writeFileSync(target, saved, { mode: 0o600 });
    rmSync(files.device);
    symlinkSync(target, files.device);
    expect(() => loadDevice(files, false)).toThrow("must be a real file");
    rmSync(files.dir, { recursive: true });
    mkdirSync(join(home, "real"), { mode: 0o700 });
    symlinkSync(join(home, "real"), files.dir);
    expect(() => saveDevice(files, DEVICE)).toThrow("real folder");
    expect(readdirSync(join(home, "real"))).toEqual([]);
  });

  it("refuses a file of another user", () => {
    saveDevice(files, DEVICE);
    const uid = vi.spyOn(process, "getuid").mockReturnValue(12_345);
    try { expect(() => loadDevice(files, false)).toThrow("of this user"); } finally { uid.mockRestore(); }
  });

  it("gives the lock to one process, and takes a stale lock only", async () => {
    const lock = takeLock(files);
    expect(statSync(files.lock).mode & 0o777).toBe(0o600);
    expect(runningDaemon(files)).toBe(process.pid);
    expect(() => takeLock(files)).toThrow("runs already");
    lock.release();
    expect(runningDaemon(files)).toBeNull();
    // A reused process ID has another start time.
    writeFileSync(files.lock, JSON.stringify({ pid: process.pid, started: "Thu Jan  1 00:00:00 1970", nonce: "old" }), { mode: 0o600 });
    expect(runningDaemon(files)).toBeNull();
    const second = takeLock(files);
    expect(second.check().state).toBe("held");
    // The first holder cannot remove the lock of the second one.
    lock.release();
    expect(second.check().state).toBe("held");
    second.release();
    expect(readdirSync(files.dir)).toEqual([]);
    const child = spawn(process.execPath, ["-e", ""]);
    await once(child, "exit");
    expect(processStart(child.pid!)).toBeNull();
    writeFileSync(files.lock, "{", { mode: 0o600 });
    expect(() => takeLock(files)).toThrow("not valid");
  });
});

describe("warden bridge start, pause and resume", () => {
  it("needs a pair", async () => {
    await expect(setup().run("start")).rejects.toThrow("Run warden bridge pair first.");
  });

  it("goes online, pauses at the signal, resumes, and ends cleanly at SIGTERM", async () => {
    saveDevice(files, DEVICE);
    const signals = new EventEmitter();
    const t = setup({}, { signals });
    const done = t.run("start");
    await server.until(() => server.peers.length === 1);
    await vi.waitFor(() => expect(t.text()).toMatch(/\d:\d\d [AP]M {2}online/));
    const shown = setup();
    expect(await shown.run("status", "--json")).toBe(0);
    expect(JSON.parse(shown.text())).toMatchObject({ paired: true, device: "Test Mac", state: "online", reader: "available", lastError: null });
    await expect(setup().run("start")).rejects.toThrow("runs already");
    const kill = vi.spyOn(process, "kill").mockImplementation((_pid, name) => { signals.emit(String(name)); return true; });
    try {
      expect(await setup().run("pause")).toBe(0);
      expect(kill).toHaveBeenCalledWith(process.pid, "SIGUSR2");
      await server.until(() => server.closes.includes(4003));
      expect(await setup().run("resume")).toBe(0);
      await server.until(() => server.peers.length === 2);
      signals.emit("SIGTERM");
    } finally { kill.mockRestore(); }
    expect(await done).toBe(0);
    expect(existsSync(files.lock)).toBe(false);
    await server.until(() => server.closes.at(-1) === 1000);
    expect(signals.eventNames()).toEqual([]);
    expect(readFileSync(files.status, "utf8")).not.toContain("wdb_");
    const after = setup();
    await after.run("status", "--json");
    expect(JSON.parse(after.text())).toMatchObject({ state: "offline" });
  });

  it("ends when the server revokes the device", async () => {
    saveDevice(files, DEVICE);
    const t = setup();
    const done = t.run("start");
    await server.until(() => server.peers.length === 1);
    server.revoke();
    expect(await done).toBe(1);
    expect(t.text()).toContain("Hosted Warden does not accept this token.");
    const shown = setup();
    await shown.run("status", "--json");
    expect(JSON.parse(shown.text())).toMatchObject({ state: "revoked", lastError: "BRIDGE_REVOKED" });
  });

  it("saves the revocation while it still has the daemon lock", async () => {
    saveDevice(files, DEVICE);
    server.revoke();
    const held: (number | null)[] = [];
    writes.after = (path) => { if (path === files.revoked) held.push(runningDaemon(files)); };
    expect(await setup().run("start")).toBe(1);
    expect(held).toEqual([process.pid]);
    expect(readRevocation(files, DEVICE).state).toBe("revoked");
  });

  /** What stops the removal of the token after the record could not be saved. */
  const failures: [string, () => void, () => void][] = [
    ["removes the token", () => {}, () => expect(existsSync(files.device)).toBe(false)],
    ["empties the token file in a folder that refuses a removal", () => chmodSync(files.dir, 0o500), () => expect(readFileSync(files.device, "utf8")).toBe("")],
  ];
  it.each(failures)("when it cannot save the revocation, it %s", async (_name, block, check) => {
    saveDevice(files, DEVICE);
    server.revoke();
    writes.before = (path) => { if (path === files.revoked) { block(); throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); } };
    const said: string[] = [];
    // The daemon removes its lock after this message, so the folder must be writable again.
    const t = setup({ err: (line) => { said.push(line); if (existsSync(files.dir)) chmodSync(files.dir, 0o700); } });
    expect(await t.run("start")).toBe(1);
    expect(existsSync(files.revoked)).toBe(false);
    check();
    expect(said.join("\n").includes("so it removed the token from this Mac")).toBe(true);
    expect(said.join("\n")).not.toContain("A later start can try to connect again.");
    // The next start does not connect, also when the server accepts the token again.
    server.restore();
    const count = server.upgrades.length;
    await expect(setup().run("start")).rejects.toThrow();
    expect(server.upgrades).toHaveLength(count);
  });

  it("warns when it can neither save the revocation nor remove a valid token, and a disconnect repairs it", async () => {
    saveDevice(files, DEVICE);
    server.revoke();
    // No removal in the folder, and no write in the file. Both stay private and valid.
    writes.before = (path) => { if (path === files.revoked) { chmodSync(files.device, 0o400); chmodSync(files.dir, 0o500); throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); } };
    const said: string[] = [];
    let kept: unknown;
    // The daemon removes its lock after this message, so the folder must be writable again.
    const t = setup({ err: (line) => { said.push(line); kept ??= loadDevice(files, false); chmodSync(files.dir, 0o700); } });
    expect(await t.run("start")).toBe(1);
    expect(said[0]).toContain("Caution: Warden could not save the revocation of this device, and it could not remove the token. A later start can try to connect again.");
    expect(said[0]).toContain(`Make sure that you can write in ${files.dir} and that the disk is not full. Then run warden bridge disconnect.`);
    expect([kept, loadDevice(files, false), existsSync(files.revoked)]).toEqual([DEVICE, DEVICE, false]);
    // The later start of the caution: Hosted Warden refuses it, and now the record can be saved.
    writes.before = undefined;
    const count = server.upgrades.length;
    expect(await setup().run("start")).toBe(1);
    expect([server.upgrades.length, server.peers.length, readRevocation(files, DEVICE).state]).toEqual([count + 1, 0, "revoked"]);
    // The procedure of the caution.
    expect(await setup().run("disconnect")).toBe(0);
    expect([existsSync(files.device), existsSync(files.revoked), isPaused(files)]).toEqual([false, false, false]);
  });

  it("does not connect with WARDEN_BRIDGE_DISABLED=1", async () => {
    saveDevice(files, DEVICE);
    vi.stubEnv("WARDEN_BRIDGE_DISABLED", "1");
    const stop = new AbortController();
    const t = setup({}, { stop: stop.signal });
    const done = t.run("start");
    await vi.waitFor(() => expect(t.text()).toContain("paused"));
    stop.abort();
    expect(await done).toBe(0);
    expect(server.upgrades).toHaveLength(0);
  });
});

describe("a pause that ends before the daemon gets its signal", () => {
  /** A daemon with one active read. The signals of the commands wait in `late` until the test delivers them. */
  async function activeRead() {
    saveDevice(files, DEVICE);
    const signals = new EventEmitter();
    const t = setup({}, { signals });
    let finish!: () => void;
    t.source.read.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve([messageIn(CHAT, "A1", "stale secret")]); }));
    const done = t.run("start");
    await server.until(() => server.peers.length === 1);
    const received: string[] = [];
    server.peers[0]!.socket.on("message", (data) => received.push(String(data)));
    void server.send("get_messages", ARGS.read as WhatsAppOperation);
    await vi.waitFor(() => expect(t.source.read).toHaveBeenCalledOnce());
    const late: string[] = [];
    const kill = vi.spyOn(process, "kill").mockImplementation((_pid, name) => { late.push(String(name)); return true; });
    const deliver = () => { for (const name of late.splice(0)) signals.emit(name); };
    return { ...t, signals, done, finish, received, late, kill, deliver };
  }

  it.each(["the result", "the signals"])("discards the active request and connects again when %s come first", async (first) => {
    const t = await activeRead();
    try {
      expect(await setup().run("pause")).toBe(0);
      expect(await setup().run("resume")).toBe(0);
      expect(isPaused(files)).toBe(false);
      expect(t.late).toEqual(["SIGUSR2", "SIGUSR2"]);
      if (first === "the signals") t.deliver();
      t.finish();
      await server.until(() => server.closes.length === 1);
      expect(server.closes).toEqual([4003]);
      expect(t.received.join("")).not.toContain("rpc_response");
      t.deliver();
      // The resume permits a new connection, and a new request gets its answer.
      await server.until(() => server.peers.length === 2);
      expect(await server.call("get_messages", ARGS.read as WhatsAppOperation)).toHaveLength(1);
      t.late.push("SIGTERM");
      t.deliver();
      expect(await t.done).toBe(0);
    } finally { t.kill.mockRestore(); }
  });

  it("a resume during a disconnect command gives no access, also before SIGTERM arrives", async () => {
    const t = await activeRead();
    try {
      const disconnecting = setup().run("disconnect");
      // The pause comes at once, before the command asks launchd about the service.
      expect(isPaused(files)).toBe(true);
      await vi.waitFor(() => expect(t.late).toEqual(["SIGTERM"]));
      const resumed = setup();
      expect(await resumed.run("resume")).toBe(0);
      expect(resumed.text()).toContain("The bridge stays paused");
      expect(isPaused(files)).toBe(true);
      t.finish();
      await server.until(() => server.closes.length === 1);
      expect(server.closes).toEqual([4003]);
      // The wake signal of the resume comes before the stop signal. The daemon then opens no new connection.
      t.signals.emit("SIGUSR2");
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(server.upgrades).toHaveLength(1);
      expect(t.received.join("")).not.toContain("rpc_response");
      t.deliver();
      expect(await t.done).toBe(0);
      expect(await disconnecting).toBe(0);
      expect(existsSync(files.device)).toBe(false);
      expect(isPaused(files)).toBe(false);
    } finally { t.kill.mockRestore(); }
  });
});

describe("warden bridge status", () => {
  const read = async () => { const t = setup(); await t.run("status", "--json"); return JSON.parse(t.text()) as { state: string }; };

  it("shows an unpaired Mac", async () => {
    expect(await read()).toEqual({ paired: false, device: null, origin: null, state: "unpaired", reader: "available", lastConnectedAt: null, lastError: null });
    const t = setup();
    await t.run("status");
    expect(t.text()).toContain("Run warden bridge pair");
  });

  it("never says online from a stale file, another process or no process", async () => {
    saveDevice(files, DEVICE);
    saveStatus(files, status());
    expect((await read()).state).toBe("offline");
    const lock = takeLock(files);
    try {
      // A status without the nonce of the lock can be the one of an earlier daemon.
      expect((await read()).state).toBe("unknown");
      const mine = (change: Partial<SavedStatus> = {}) => saveStatus(files, status({ lock: lock.nonce, ...change }));
      mine();
      expect((await read()).state).toBe("online");
      for (const change of [{ pid: 1 }, { lock: "earlier" }, { updatedAt: new Date(Date.now() - 91_000).toISOString() }]) {
        mine(change);
        expect((await read()).state).toBe("unknown");
      }
      mine({ deviceId: "f".repeat(32) });
      expect(await read()).toMatchObject({ state: "unknown", lastConnectedAt: null });
      mine();
      setPaused(files, true);
      expect((await read()).state).toBe("paused");
    } finally { lock.release(); }
  });

  it("shows local AM/PM time as text", async () => {
    saveDevice(files, DEVICE);
    saveStatus(files, status({ lastError: "BRIDGE_OFFLINE" }));
    const t = setup();
    await t.run("status");
    expect(t.text()).toMatch(/Last connected: +Dec 2\d, 2026, \d{1,2}:\d\d [AP]M\n/);
    expect(t.text()).toContain("The bridge cannot connect to Hosted Warden.");
  });
});

describe("warden bridge disconnect", () => {
  it("revokes the device, then removes the credentials and the status", async () => {
    saveDevice(files, DEVICE);
    saveStatus(files, status());
    expect(await setup().run("disconnect")).toBe(0);
    expect(readdirSync(files.dir).sort()).toEqual(["pause-generation"]);
    expect(await setup().run("disconnect")).toBe(0);
  });

  it("keeps the credentials with access stopped when the server gives no answer", async () => {
    saveDevice(files, DEVICE);
    server.refuse = { status: 503 };
    const t = setup();
    expect(await t.run("disconnect")).toBe(1);
    expect(t.text()).toContain("The token can still be valid.");
    expect(loadDevice(files, false)).toEqual(DEVICE);
    expect(isPaused(files)).toBe(true);
    server.refuse = null;
    expect(await setup().run("disconnect")).toBe(0);
    expect(existsSync(files.device)).toBe(false);
  });

  it.each([["pause", true, ["pause-generation", "paused"]], ["resume", false, ["pause-generation"]]] as const)("a %s of the owner during a disconnect decides the pause after it", async (command, paused, left) => {
    saveDevice(files, DEVICE);
    const owner = setup();
    const fetch = (async (url: string, init?: RequestInit) => {
      expect(isPaused(files)).toBe(true);
      const response = await server.fetch(url, init);
      expect(await owner.run(command)).toBe(0);
      expect(isPaused(files)).toBe(true);
      return response;
    }) as typeof globalThis.fetch;
    expect(await setup({ fetch }).run("disconnect")).toBe(0);
    expect(isPaused(files)).toBe(paused);
    expect(readdirSync(files.dir).sort()).toEqual(left);
  });

  it("keeps a pause from before the disconnect, and stays paused after a failure although the owner resumed", async () => {
    saveDevice(files, DEVICE);
    setPaused(files, true);
    expect(await setup().run("disconnect")).toBe(0);
    expect(readdirSync(files.dir).sort()).toEqual(["pause-generation", "paused"]);
    setPaused(files, false);
    saveDevice(files, DEVICE);
    const fetch = (async () => { await setup().run("resume"); throw new Error("offline"); }) as typeof globalThis.fetch;
    expect(await setup({ fetch }).run("disconnect")).toBe(1);
    expect(isPaused(files)).toBe(true);
    expect(readdirSync(files.dir).sort()).toEqual(["device.json", "disconnecting", "pause-generation"]);
  });

  const failures: Array<[string, () => Partial<IO>, () => void]> = [
    ["no answer of the server", () => ({ fetch: (async () => { throw new Error("offline"); }) as typeof globalThis.fetch }), () => {}],
    ["a device file that is not valid", () => ({}), () => writeFileSync(files.device, "{", { mode: 0o600 })],
    ["a daemon lock that is not valid", () => ({}), () => writeFileSync(files.lock, "{", { mode: 0o600 })],
    ["a status that Warden cannot remove", () => ({}), () => mkdirSync(files.status)],
    ["a pause generation that Warden cannot save", () => ({}), () => mkdirSync(files.generation)],
  ];
  it.each(failures)("a resume after any write of a disconnect that fails with %s never ends the pause, and a later resume does", async (_name, io, damage) => {
    saveDevice(files, DEVICE);
    setPaused(files, true);
    rmSync(files.generation);
    damage();
    let inside = false;
    let resumes = 0;
    const resume = () => {
      // Only while the disconnect command holds the lock and its pause is on. The writes of the resume itself do not count.
      if (inside || !existsSync(files.pairLock) || !existsSync(files.disconnecting)) return;
      inside = true;
      try { setPaused(files, false); } catch { /* A resume that fails keeps the pause. */ } finally { inside = false; }
      resumes++;
      expect(isPaused(files)).toBe(true);
    };
    writes.after = resume;
    const [end] = await Promise.allSettled([setup({ ...io(), err: resume }).run("disconnect")]);
    writes.after = undefined;
    expect(end).not.toEqual({ status: "fulfilled", value: 0 });
    expect(resumes).toBeGreaterThan(0);
    expect(existsSync(files.pairLock)).toBe(false);
    expect(isPaused(files)).toBe(true);
    // The owner repairs the files that the errors name.
    for (const path of [files.generation, files.lock]) rmSync(path, { recursive: true, force: true });
    expect(await setup().run("resume")).toBe(0);
    expect(isPaused(files)).toBe(false);
  });

  it("a resume says that the bridge stays paused while another command holds the lock, and a later one ends the pause", async () => {
    saveDevice(files, DEVICE);
    server.refuse = { status: 503 };
    expect(await setup().run("disconnect")).toBe(1);
    const lock = takePairLock(files);
    const early = setup();
    try { expect(await early.run("resume")).toBe(0); } finally { lock.release(); }
    expect(early.text()).toContain("The bridge stays paused, because another warden bridge command did not end.");
    expect(isPaused(files)).toBe(true);
    const later = setup();
    expect(await later.run("resume")).toBe(0);
    expect(later.text()).toBe("The bridge can connect again.");
    expect(readdirSync(files.dir).sort()).toEqual(["device.json", "pause-generation"]);
  });

  it("a resume removes the pause that a killed disconnect command left", async () => {
    saveDevice(files, DEVICE);
    setDisconnecting(files, true);
    writeFileSync(files.pairLock, JSON.stringify({ pid: process.pid, started: "Thu Jan  1 00:00:00 1970", nonce: "stopped" }), { mode: 0o600 });
    const t = setup();
    expect(await t.run("resume")).toBe(0);
    expect(t.text()).toBe("The bridge can connect again.");
    expect(readdirSync(files.dir).sort()).toEqual(["device.json", "pause-generation"]);
  });

  it("a resume keeps the pause when nobody can tell whether a disconnect command runs", async () => {
    saveDevice(files, DEVICE);
    setDisconnecting(files, true);
    writeFileSync(files.pairLock, "{", { mode: 0o600 });
    await expect(setup().run("resume")).rejects.toThrow("delete bridge/pair.lock");
    expect(isPaused(files)).toBe(true);
  });

  it("treats a token that the server no longer knows as revoked", async () => {
    saveDevice(files, DEVICE);
    server.revoke();
    expect(await setup().run("disconnect")).toBe(0);
    expect(existsSync(files.device)).toBe(false);
  });

  it("removes only the local credentials with --local-only, also when the file is broken", async () => {
    mkdirSync(files.dir, { mode: 0o700 });
    writeFileSync(files.policy, "{}", { mode: 0o600 });
    writeFileSync(files.device, "{", { mode: 0o600 });
    const fetch = vi.fn();
    const t = setup({ fetch });
    expect(await t.run("disconnect", "--local-only")).toBe(0);
    expect(t.text()).toContain("the token is still valid in Hosted Warden");
    expect(fetch).not.toHaveBeenCalled();
    // The chat policy belongs to the owner, so it stays.
    expect(readdirSync(files.dir).sort()).toEqual(["pause-generation", "policy.json"]);
  });

  it("stops the daemon first", async () => {
    saveDevice(files, DEVICE);
    const signals = new EventEmitter();
    const done = setup({}, { signals }).run("start");
    await server.until(() => server.peers.length === 1);
    const kill = vi.spyOn(process, "kill").mockImplementation((_pid, name) => { signals.emit(String(name)); return true; });
    try { expect(await setup().run("disconnect")).toBe(0); } finally { kill.mockRestore(); }
    expect(await done).toBe(0);
    expect(readdirSync(files.dir)).toEqual(["pause-generation"]);
  });
});

describe("the locks with several processes", () => {
  const STALE = { pid: process.pid, started: "Thu Jan  1 00:00:00 1970" };
  const writeStale = (nonce: string) => writeFileSync(files.lock, JSON.stringify({ ...STALE, nonce }), { mode: 0o600 });

  it("gives a stale lock to exactly one of six processes, ten times", async () => {
    mkdirSync(files.dir, { mode: 0o700 });
    const script = join(home, "take.mts");
    writeFileSync(script, `
      import { createInterface } from "node:readline";
      import { bridgeFiles, takeLock } from ${JSON.stringify(new URL("../src/bridge/local/device.ts", import.meta.url).href)};
      const files = bridgeFiles(process.argv[2]);
      let lock;
      console.log("ready");
      for await (const line of createInterface({ input: process.stdin })) {
        if (line === "take") { try { lock = takeLock(files); console.log("held"); } catch (error) { console.log(error.message); } }
        else { const still = lock ? lock.check().state === "held" : true; lock?.release(); lock = undefined; console.log(still ? "released" : "lost"); }
      }
    `);
    const children = Array.from({ length: 6 }, () => spawn(process.execPath, ["--import", import.meta.resolve("tsx"), script, home], { stdio: ["pipe", "pipe", "ignore"] }));
    try {
      const next = children.map((child) => { const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator](); return async () => (await lines.next()).value as string; });
      const all = (line?: string) => { if (line) for (const child of children) child.stdin.write(`${line}\n`); return Promise.all(next.map((read) => read())); };
      expect(await all()).toEqual(Array(6).fill("ready"));
      for (let round = 0; round < 10; round++) {
        writeStale(`stale-${round}`);
        const taken = await all("take");
        expect(taken.filter((line) => line === "held"), taken.join("; ")).toHaveLength(1);
        expect(taken.filter((line) => line.includes("runs already"))).toHaveLength(5);
        expect(await all("release")).toEqual(Array(6).fill("released"));
      }
      expect(readdirSync(files.dir)).toEqual([]);
    } finally { for (const child of children) child.kill("SIGKILL"); }
  }, 60_000);

  it("never moves the lock of a process that recovered it first", () => {
    mkdirSync(files.dir, { mode: 0o700 });
    writeStale("old");
    let other: ReturnType<typeof takeLock> | undefined;
    // The other process takes the stale lock while this one checks the dead owner.
    let checks = 0;
    const startOf = (pid: number) => { if (++checks === 2) other = takeLock(files); return processStart(pid); };
    expect(() => takeLock(files, startOf)).toThrow("runs already");
    expect(other!.check().state).toBe("held");
    other!.release();
    expect(readdirSync(files.dir)).toEqual([]);
  });

  it("fails closed when a recovery file stays, and names it", () => {
    mkdirSync(files.dir, { mode: 0o700 });
    writeStale("old");
    writeFileSync(`${files.lock}.recovery`, "{}", { mode: 0o600 });
    expect(() => takeLock(files, (pid) => pid === process.pid ? "now" : null)).toThrow("delete bridge/daemon.lock.recovery");
    expect(readFileSync(files.lock, "utf8")).toContain("old");
  });

  it("the daemon stops when it loses the lock, and leaves the files of the new owner", async () => {
    saveDevice(files, DEVICE);
    const done = runDaemon({ files, device: DEVICE, bridgeVersion: "0.1.0", whatsapp: fakeWhatsApp().local, disabled: false, connect: server.connect, signals: new EventEmitter() });
    await server.until(() => server.peers.length === 1);
    await vi.waitFor(() => expect(readStatus(files)?.state).toBe("online"));
    const owner = JSON.stringify({ pid: process.pid, started: processStart(process.pid), nonce: "another" });
    rmSync(files.lock);
    writeFileSync(files.lock, owner, { mode: 0o600 });
    const theirs = status({ pid: 1 });
    saveStatus(files, theirs);
    expect(await done).toEqual({ state: "replaced", error: "BRIDGE_REPLACED" });
    expect(readFileSync(files.lock, "utf8")).toBe(owner);
    expect(readStatus(files)).toEqual(theirs);
    await server.until(() => server.closes.length === 1);
    expect(server.upgrades).toHaveLength(1);
  });
});

describe("two commands that change the credentials", () => {
  it("two pair commands at the same time save one device", async () => {
    const ends = await Promise.allSettled([setup().run("pair", "--label", "First"), setup().run("pair", "--label", "Second")]);
    expect(ends.filter((end) => end.status === "fulfilled")).toHaveLength(1);
    const failed = ends.find((end) => end.status === "rejected") as PromiseRejectedResult;
    expect((failed.reason as Error).message).toMatch(/Another warden bridge pair, start or disconnect command runs|paired already/);
    expect(loadDevice(files, false)!.label).toBe(ends[0]!.status === "fulfilled" ? "First" : "Second");
    expect(server.upgrades).toHaveLength(1);
    expect(readdirSync(files.dir).sort()).toEqual(PAIRED);
  });

  it("a pair never replaces a device that another program saved during the connection", async () => {
    const connect: BridgeCommandDeps["connect"] = (url, options) => { saveDevice(files, { ...DEVICE, label: "First" }); return server.connect(url, options); };
    await expect(setup({}, { connect }).run("pair", "--label", "Second")).rejects.toThrow("paired already");
    expect(loadDevice(files, false)!.label).toBe("First");
    expect(() => saveDevice(files, DEVICE)).toThrow("paired already");
    expect(readdirSync(files.dir)).toEqual(["device.json"]);
  });

  it.each([[["disconnect"]], [["disconnect", "--local-only"]]])("a first pair that closes its connection has saved the device, and %j never says that the Mac is not paired", async (argv) => {
    const during: Array<{ saved: boolean; end: PromiseSettledResult<unknown>; text: string }> = [];
    let checks: Promise<void> | undefined;
    const check = async () => { const saved = existsSync(files.device); const t = setup(); const [end] = await Promise.allSettled([t.run(...argv)]); during.push({ saved, end: end!, text: t.text() }); };
    const connect: BridgeCommandDeps["connect"] = (url, options) => {
      const socket = server.connect(url, options);
      const close = socket.close.bind(socket);
      // The first command runs before the hello, and the second one runs while the connection closes.
      checks = check();
      socket.close = (code) => { socket.close = close; checks = Promise.all([checks, check()]).then(() => undefined); close(code); };
      return socket;
    };
    const t = setup({}, { connect });
    expect(await t.run("pair")).toBe(0);
    await checks;
    expect(during.map((d) => d.saved)).toEqual([false, true]);
    for (const { end, text } of during) {
      expect(end).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("Another warden bridge pair, start or disconnect command runs") } });
      expect(text).toBe("");
    }
    expect(loadDevice(files, false)!.token).toBe(TOKEN);
    expect(isPaused(files)).toBe(false);
    expect(readdirSync(files.dir).sort()).toEqual(PAIRED);
    // The pair is complete, so the next command disconnects this Mac.
    expect(await setup().run(...argv)).toBe(0);
    expect(readdirSync(files.dir)).toEqual(["pause-generation"]);
  });

  it("a pause during the close of a pair keeps the pair and the pause", async () => {
    const connect: BridgeCommandDeps["connect"] = (url, options) => {
      const socket = server.connect(url, options);
      const close = socket.close.bind(socket);
      socket.close = (code) => { setPaused(files, true); close(code); };
      return socket;
    };
    expect(await setup({}, { connect }).run("pair")).toBe(0);
    expect(readdirSync(files.dir).sort()).toEqual([...PAIRED, "pause-generation", "paused"].sort());
  });

  it("a disconnect waits for no pair: it changes nothing while one runs", async () => {
    saveDevice(files, DEVICE);
    const lock = takePairLock(files);
    await expect(setup().run("disconnect")).rejects.toThrow("Another warden bridge pair, start or disconnect command runs.");
    expect(loadDevice(files, false)).toEqual(DEVICE);
    expect(isPaused(files)).toBe(false);
    lock.release();
    expect(await setup().run("disconnect")).toBe(0);
  });

  it("a disconnect in the middle of a start is refused, and the next one stops the daemon", async () => {
    saveDevice(files, DEVICE);
    const signals = new EventEmitter();
    const fake = fakeWhatsApp();
    let disconnecting: Promise<PromiseSettledResult<unknown>[]> | undefined;
    // The start command has the device in memory here, and it does not have the daemon lock yet.
    const whatsapp = () => { disconnecting ??= Promise.allSettled([setup().run("disconnect")]); return fake.local; };
    const done = setup({}, { signals, whatsapp }).run("start");
    const [refused] = await disconnecting!;
    expect(refused).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("Another warden bridge pair, start or disconnect command runs") } });
    expect(loadDevice(files, false)).toEqual(DEVICE);
    await server.until(() => server.peers.length === 1);
    // The start command keeps the pair lock only until it has the daemon lock.
    expect(existsSync(files.pairLock)).toBe(false);
    const kill = vi.spyOn(process, "kill").mockImplementation((_pid, name) => { signals.emit(String(name)); return true; });
    try { expect(await setup().run("disconnect")).toBe(0); } finally { kill.mockRestore(); }
    expect(await done).toBe(0);
    expect(server.upgrades).toHaveLength(1);
    expect(readdirSync(files.dir)).toEqual(["pause-generation"]);
  });

  it("a start in the middle of a disconnect is refused and never connects", async () => {
    saveDevice(files, DEVICE);
    let starting: Promise<PromiseSettledResult<unknown>[]> | undefined;
    const stop = new AbortController();
    const fetch = ((url: string, init?: RequestInit) => { starting = Promise.allSettled([setup({}, { stop: stop.signal }).run("start")]); return server.fetch(url, init); }) as typeof globalThis.fetch;
    try {
      expect(await setup({ fetch }).run("disconnect")).toBe(0);
      const ended = await Promise.race([starting!, new Promise<"runs">((resolve) => setTimeout(() => resolve("runs"), 1_500))]);
      expect(ended).toMatchObject([{ status: "rejected", reason: { message: expect.stringContaining("Another warden bridge pair, start or disconnect command runs") } }]);
    } finally { stop.abort(); await starting; }
    expect(server.upgrades).toHaveLength(0);
    expect(readdirSync(files.dir)).toEqual(["pause-generation"]);
    await expect(setup().run("start")).rejects.toThrow("Run warden bridge pair first.");
  });

  it("a start that fails releases the pair lock, and a start without a pair makes no file", async () => {
    await expect(setup().run("start")).rejects.toThrow("Run warden bridge pair first.");
    expect(existsSync(files.dir)).toBe(false);
    saveDevice(files, DEVICE);
    const lock = takeLock(files);
    try { await expect(setup().run("start")).rejects.toThrow("runs already"); } finally { lock.release(); }
    expect(readdirSync(files.dir)).toEqual(["device.json"]);
  });

  it("start keeps the staging server with the explicit setting", async () => {
    vi.stubEnv("WARDEN_BRIDGE_ENV", "staging");
    saveDevice(files, { ...DEVICE, origin: "https://staging.salvorsecurity.com" });
    const stop = new AbortController();
    const done = setup({}, { stop: stop.signal }).run("start");
    await server.until(() => server.peers.length === 1);
    stop.abort();
    expect(await done).toBe(0);
  });
});
