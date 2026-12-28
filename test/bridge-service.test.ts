/** The background service of the bridge on macOS. launchctl and plutil are fakes, and every plist goes to a temporary home folder. */
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeFiles, BridgeSetupError, clearReplaced, dropRevokedToken, isLasting, loadDevice, loadServiceRecord, markEnd, newPairId, processStart, readRevocation, recordRevoked, removeDevice, runningDaemon, saveDevice, saveReplaced, saveRevoked, saveServiceRecord, takeLock, takePairLock, type BridgeFiles } from "../src/bridge/local/device.js";
import { BRIDGE_CLOSE } from "../src/bridge/protocol.js";
import { isPaused, pauseGeneration, readPause, setDisconnecting, setPaused } from "../src/bridge/local/policy.js";
import { readStatus, saveStatus } from "../src/bridge/local/status.js";
import { bridgeCommand, type BridgeCommandDeps } from "../src/cli/bridge.js";
import type { IO } from "../src/cli/shared.js";
import { loadConfig } from "../src/config.js";
import { stableNodePath } from "../src/node-path.js";
import { holdLock } from "../src/process-lock.js";
import { paths } from "../src/setup/paths.js";
import {
  disarmBridge, finishRetirement, inspectBridge, installBridgeService, launchdJob, removeBridgeService, retireBridgeService, SERVICE_GENERATION, startBridgeService, stopBridgeService, takeFolderLock, takeServiceLock,
} from "../src/setup/bridge-service.js";
import { launchdPlist, launchdPlistPath, systemdUnit, type ServiceSpec } from "../src/setup/services.js";
import { bridgeServer } from "./helpers/bridge-server.js";
import { DEVICE, fakeWhatsApp, SECRET, tempHome, TOKEN } from "./helpers/bridge.js";
import { fakeLaunchd, plistEnv } from "./helpers/launchd.js";

/** Runs right before a rename, a link, an open, a sync or a check of a path, so a test can make it fail as the system does. */
const disk = vi.hoisted(() => ({
  rename: undefined as ((from: string, to: string) => void) | undefined, link: undefined as ((from: string, to: string) => void) | undefined,
  open: undefined as ((path: string) => void) | undefined, lstat: undefined as ((path: string) => void) | undefined,
  read: undefined as ((path: string) => void) | undefined, sync: undefined as (() => void) | undefined,
}));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    renameSync: (from: string, to: string) => { disk.rename?.(from, to); real.renameSync(from, to); },
    fsyncSync: (fd: number) => { disk.sync?.(); real.fsyncSync(fd); },
    linkSync: (from: string, to: string) => { disk.link?.(from, to); real.linkSync(from, to); },
    openSync: ((path: string, ...rest: unknown[]) => { disk.open?.(path); return (real.openSync as (...args: unknown[]) => number)(path, ...rest); }) as typeof real.openSync,
    readFileSync: ((path: string, ...rest: unknown[]) => { disk.read?.(path); return (real.readFileSync as (...args: unknown[]) => unknown)(path, ...rest); }) as typeof real.readFileSync,
    lstatSync: ((path: string, ...rest: unknown[]) => { disk.lstat?.(path); return (real.lstatSync as (...args: unknown[]) => unknown)(path, ...rest); }) as typeof real.lstatSync,
  };
});
/** The failure of each check of a process, as the system gives it to execFileSync. */
const ps = vi.hoisted(() => ({ fails: undefined as (() => Error) | undefined }));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, execFileSync: ((cmd: string, ...rest: unknown[]) => { if (cmd === "/bin/ps" && ps.fails) throw ps.fails(); return (real.execFileSync as (...args: unknown[]) => unknown)(cmd, ...rest); }) as typeof real.execFileSync };
});
const broken = (code: string) => Object.assign(new Error(`${code}: the system says no`), { code });

const LABEL = "dev.warden.bridge";
/** The program that this installation gives to its service. */
const PROGRAM = { node: stableNodePath(), cli: paths.cli() };
/** The program of `installed`: an older installation can name one version of Node. */
const OLDER = { node: process.execPath, cli: paths.cli() };
const STAGING = "https://staging.salvorsecurity.com";

let root: string;
let home: string;
let files: BridgeFiles;
let server: Awaited<ReturnType<typeof bridgeServer>>;
let mac: ReturnType<typeof fakeLaunchd>;
beforeEach(async () => {
  root = tempHome();
  home = join(root, "warden");
  mkdirSync(home, { mode: 0o700 });
  files = bridgeFiles(home);
  mac = fakeLaunchd(join(root, "user"));
  // The default home folder is temporary too, so a missing option cannot reach the real one.
  vi.stubEnv("HOME", join(root, "default-user"));
  vi.stubEnv("WARDEN_HOME", home);
  server = await bridgeServer();
});
/** What a test started: its daemons and its mock of process.kill. They end after each test, also after a failed one, the last one first. */
const cleanups: (() => unknown)[] = [];
async function cleanUp() {
  const errors: unknown[] = [];
  for (const end of cleanups.splice(0).reverse()) try { await end(); } catch (error) { errors.push(error); }
  if (errors.length) throw errors[0];
}
afterEach(async () => {
  disk.rename = disk.link = disk.open = disk.lstat = disk.read = disk.sync = ps.fails = undefined;
  await cleanUp();
  expect(existsSync(join(root, "default-user"))).toBe(false);
  await server.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const spec = (change: Partial<ServiceSpec> = {}): ServiceSpec =>
  ({ label: LABEL, args: [process.execPath, paths.cli(), "bridge", "start"], home, prefix: "", cwd: "/pkg", keepAlive: "on-failure", pathEnv: "/usr/bin", ...change, ...("env" in change && !change.env ? {} : { env: { WARDEN_BRIDGE_SERVICE: "1", [SERVICE_GENERATION]: "new", ...change.env } }) });

/** A job that launchd has in memory. */
const jobOf = (owner: string | null = home, generation = "first") =>
  ({ state: "running", pid: process.pid, args: [process.execPath, paths.cli(), "bridge", "start"], env: { ...(owner === null ? {} : { WARDEN_HOME: owner }), WARDEN_BRIDGE_SERVICE: "1", [SERVICE_GENERATION]: generation } });
/** Writes a plist, and gives launchd its job. */
function installed(owner = home, loaded = true, generation = "first") {
  mkdirSync(dirname(mac.plist()), { recursive: true });
  writeFileSync(mac.plist(), launchdPlist(spec({ home: owner, env: { WARDEN_BRIDGE_SERVICE: "1", [SERVICE_GENERATION]: generation } }), "/log"));
  if (loaded) mac.jobs.set(LABEL, jobOf(owner, generation));
  return mac.text();
}
const folder = () => readdirSync(dirname(mac.plist()));
/** Runs the command that a retired service left behind. */
const runDetached = async () => { for (const [, , , ...argv] of mac.detached.splice(0)) expect(await setup().run(...argv)).toBe(0); };

function setup(o: Partial<IO> = {}, deps: BridgeCommandDeps = {}) {
  const fake = fakeWhatsApp();
  const lines: string[] = [];
  const input = new PassThrough();
  input.end(`${TOKEN}\n`);
  const io: IO = { out: (s) => lines.push(s), err: (s) => lines.push(s), fetch: server.fetch, in: input, ...o };
  const command = bridgeCommand({ platform: () => "darwin", connect: server.connect, whatsapp: () => fake.local, signals: new EventEmitter(), launchd: mac.host, ...deps });
  const run = async (...argv: string[]) => {
    try { return await command(argv[0], argv.slice(1), { io, apps: [], openManaged: () => { throw new Error("The bridge opens no database."); } }); }
    finally { expect(lines.join("\n")).not.toContain(SECRET); }
  };
  return { ...fake, run, text: () => lines.join("\n") };
}
/** `bridge start` as launchd runs it. */
function service(deps: BridgeCommandDeps = {}) {
  // launchd gives the process the environment of the job.
  vi.stubEnv("WARDEN_BRIDGE_SERVICE", "1");
  vi.stubEnv(SERVICE_GENERATION, mac.jobs.get(LABEL)?.env[SERVICE_GENERATION]);
  const signals = new EventEmitter();
  const t = setup({}, { signals, ...deps });
  const done = t.run("start");
  // The test itself checks the result of the process.
  cleanups.push(async () => { signals.emit("SIGTERM"); await done.catch(() => {}); });
  vi.stubEnv("WARDEN_BRIDGE_SERVICE", undefined);
  vi.stubEnv(SERVICE_GENERATION, undefined);
  return { ...t, signals, done };
}
/** The commands of this process reach the daemon in this process. */
function deliver(signals: EventEmitter) {
  const kill = vi.spyOn(process, "kill").mockImplementation((_pid, name) => { signals.emit(String(name)); return true; });
  cleanups.push(() => kill.mockRestore());
  return kill;
}

/** Another program replaces the plist. "generation": a later one of this install, so only the content differs. */
const replacements = [["another install", () => installed("/another/home", false, "theirs")], ["another generation", () => installed(home, false, "later")], ["nothing", () => { rmSync(mac.plist()); return null; }]] as const;
const present = () => existsSync(mac.plist()) ? mac.text() : null;

describe("the launchd helpers", () => {
  it("writes the restart rule and the extra variables, and keeps the format of the other services", () => {
    const plist = launchdPlist(spec({ env: { WARDEN_BRIDGE_SERVICE: "1", EXTRA: "a&b", WARDEN_HOME: "/wrong" } }), "/log");
    expect(plist).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>10</integer>");
    expect(plist).toContain("<key>WARDEN_BRIDGE_SERVICE</key><string>1</string>");
    expect(plist).toContain("<key>EXTRA</key><string>a&amp;b</string>");
    expect(plist).toContain(`<key>WARDEN_HOME</key><string>${home}</string>`);
    expect(plist).not.toContain("/wrong");
    const always = launchdPlist(spec({ keepAlive: true, env: undefined }), "/log");
    expect(always).toContain("<key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>");
    expect(always).toContain(`<key>EnvironmentVariables</key><dict><key>WARDEN_HOME</key><string>${home}</string><key>PATH</key><string>/usr/bin</string></dict>`);
    expect(launchdPlist(spec({ keepAlive: false }), "/log")).not.toContain("KeepAlive");
    expect(systemdUnit(spec(), "/log")).toContain("Restart=on-failure");
    expect(systemdUnit(spec({ keepAlive: true }), "/log")).toContain("Restart=always");
  });

  it("stops the job and keeps the plist, then removes both", async () => {
    installed();
    expect(await stopBridgeService(LABEL, home, mac.host)).toBe(true);
    expect(mac.jobs.size).toBe(0);
    expect(existsSync(mac.plist())).toBe(true);
    mac.jobs.set(LABEL, jobOf());
    expect(await removeBridgeService(LABEL, home, mac.host)).toBe(true);
    expect(mac.jobs.size).toBe(0);
    expect(existsSync(mac.plist())).toBe(false);
    expect(await removeBridgeService(LABEL, home, mac.host)).toBe(false);
  });

  it("does nothing to the service of another install", async () => {
    const theirs = installed("/another/home");
    expect(await stopBridgeService(LABEL, home, mac.host)).toBe(false);
    expect(await removeBridgeService(LABEL, home, mac.host)).toBe(false);
    expect(await retireBridgeService(LABEL, home, "first", ["finish"], mac.host)).toEqual({ plist: false, bootout: "none" });
    expect(await finishRetirement(LABEL, home, "first", mac.host)).toBe(false);
    await expect(installBridgeService(spec(), mac.host)).rejects.toThrow("belongs to another Warden install");
    expect(mac.text()).toBe(theirs);
    expect([mac.changes(), mac.detached]).toEqual([[], []]);
    expect(folder()).toEqual([`${LABEL}.plist`]);
  });

  it("keeps the plist when launchd does not stop the job", async () => {
    installed();
    mac.fail.add("bootout");
    await expect(removeBridgeService(LABEL, home, mac.host)).rejects.toThrow(`launchd could not stop ${LABEL}`);
    expect(existsSync(mac.plist())).toBe(true);
  });

  it("retires a job with a process that does not depend on it", async () => {
    const log = join(root, "finish.log");
    installed();
    const finish = ["/bin/sh", "-c", `echo "$1" > "$2.part"; mv "$2.part" "$2"`, "sh", "finished", log];
    expect(await retireBridgeService(LABEL, home, "first", finish, { ...mac.host, detach: undefined })).toEqual({ plist: true, bootout: "started" });
    expect(existsSync(mac.plist())).toBe(false);
    await vi.waitFor(() => expect(readFileSync(log, "utf8")).toBe("finished\n"), { timeout: 5_000 });
  });

  it("reports a failed bootout apart from the removed plist", async () => {
    installed();
    mac.fail.add("detach");
    expect(await retireBridgeService(LABEL, home, "first", ["finish"], mac.host)).toEqual({ plist: true, bootout: "failed" });
    expect(existsSync(mac.plist())).toBe(false);
  });

  it("a retirement changes only its own generation", async () => {
    installed(home, true, "second");
    expect(await retireBridgeService(LABEL, home, "first", ["finish"], mac.host)).toEqual({ plist: false, bootout: "none" });
    expect(await finishRetirement(LABEL, home, "first", mac.host)).toBe(false);
    expect([mac.state(), mac.changes(), existsSync(mac.plist())]).toEqual(["running", [], true]);
    expect(await finishRetirement(LABEL, home, "second", mac.host)).toBe(true);
    expect([mac.state(), existsSync(mac.plist())]).toEqual([undefined, false]);
  });

  it.each([1, 5, 125, null])("says that a job stopped only when launchd does not know it (print gives %s)", async (status) => {
    installed();
    mac.printStatus = status;
    expect(launchdJob(LABEL, mac.host).state).toBe("unknown");
    await expect(stopBridgeService(LABEL, home, mac.host)).rejects.toThrow("launchd does not say");
    await expect(removeBridgeService(LABEL, home, mac.host)).rejects.toThrow("launchd does not say");
    await expect(installBridgeService(spec(), mac.host)).rejects.toThrow("launchd does not say");
    expect(mac.changes()).toEqual([]);
    expect(existsSync(mac.plist())).toBe(true);
  });

  it("does not take a query that fails after the bootout as a stop", async () => {
    installed();
    mac.onUnload = () => { mac.printStatus = 5; };
    await expect(stopBridgeService(LABEL, home, mac.host)).rejects.toThrow("could not stop");
  });

  it.each([["another folder", "/another/home"], ["no folder", null], ["a relative folder", "warden"]])("refuses a loaded job without a plist that names %s", async (_name, owner) => {
    mac.jobs.set(LABEL, jobOf(owner));
    const other = owner === "/another/home";
    await expect(installBridgeService(spec(), mac.host)).rejects.toThrow(other ? "belongs to another Warden install" : "Warden cannot check which Warden folder owns the loaded job");
    if (other) expect(await removeBridgeService(LABEL, home, mac.host)).toBe(false);
    else await expect(removeBridgeService(LABEL, home, mac.host)).rejects.toThrow("Warden cannot check which Warden folder owns the loaded job");
    expect([mac.state(), mac.changes(), existsSync(mac.plist())]).toEqual(["running", [], false]);
  });

  it("removes its own job that has no plist, and never replaces it", async () => {
    mac.jobs.set(LABEL, jobOf());
    // After a failure, nothing could bring this job back.
    await expect(installBridgeService(spec(), mac.host)).rejects.toThrow(/its file .* is gone\..*Run launchctl bootout gui\/\d+\/dev\.warden\.bridge/);
    expect([mac.state(), mac.changes(), folder()]).toEqual(["running", [], []]);
    expect(await removeBridgeService(LABEL, home, mac.host)).toBe(true);
    expect(mac.state()).toBeUndefined();
  });

  it.each([["ours", "theirs"], ["theirs", "ours"]])("changes nothing when the plist is %s and the loaded job is %s", async (disk) => {
    const [file, job] = disk === "ours" ? [home, "/another/home"] : ["/another/home", home];
    const text = installed(file);
    mac.jobs.set(LABEL, jobOf(job));
    expect(inspectBridge(LABEL, home, mac.host)).toMatchObject({ owner: "conflict", file: disk === "ours" ? "ours" : "other", loaded: disk === "ours" ? "other" : "ours" });
    for (const change of [() => installBridgeService(spec(), mac.host), () => stopBridgeService(LABEL, home, mac.host), () => startBridgeService(LABEL, home, true, mac.host), () => removeBridgeService(LABEL, home, mac.host)]) {
      await expect(change()).rejects.toThrow("belong to different Warden installs");
    }
    expect([mac.text(), mac.state(), mac.changes()]).toEqual([text, "running", []]);
  });

  it.each([["names no Warden folder", () => writeFileSync(mac.plist(), "<plist/>")], ["is not readable", () => chmodSync(mac.plist(), 0)]])("changes nothing when the plist %s", async (_name, damage) => {
    installed();
    damage();
    for (const change of [() => installBridgeService(spec(), mac.host), () => stopBridgeService(LABEL, home, mac.host), () => startBridgeService(LABEL, home, true, mac.host), () => removeBridgeService(LABEL, home, mac.host), () => retireBridgeService(LABEL, home, "first", ["finish"], mac.host)]) {
      await expect(change()).rejects.toThrow(`Warden cannot check which Warden folder owns ${mac.plist()}.`);
    }
    expect([mac.state(), mac.changes(), mac.detached, existsSync(mac.plist())]).toEqual(["running", [], [], true]);
  });

  const replaceIn = (from: string, to: string) => () => { const text = mac.text(); expect(text).toContain(from); writeFileSync(mac.plist(), text.replace(from, to)); };
  const args = "<string>bridge</string><string>start</string></array>";
  it.each<[string, () => void]>([
    ["the plist of the server", () => writeFileSync(mac.plist(), launchdPlist({ label: "dev.warden.server", args: [process.execPath, paths.cli(), "service", "serve"], home, prefix: "", cwd: "/pkg", keepAlive: true }, "/log"))],
    ["the label of the server", replaceIn(`<string>${LABEL}</string>`, "<string>dev.warden.server</string>")],
    ["another command", replaceIn(args, "<string>service</string><string>serve</string></array>")],
    ["one more argument", replaceIn(args, args.replace("</array>", "<string>--more</string></array>"))],
    ["another program", replaceIn("<key>Label</key>", "<key>Program</key><string>/bin/sh</string><key>Label</key>")],
    ["another executable", replaceIn(`<string>${process.execPath}</string>`, "<string>/other/tool</string>")],
    ["another script", replaceIn(`<string>${paths.cli()}</string>`, "<string>/pkg/dist/other.js</string>")],
    ["no marker of the bridge", replaceIn("<key>WARDEN_BRIDGE_SERVICE</key><string>1</string>", "")],
    ["another marker", replaceIn("<key>WARDEN_BRIDGE_SERVICE</key><string>1</string>", "<key>WARDEN_BRIDGE_SERVICE</key><string>0</string>")],
    ["no generation", replaceIn(`<key>${SERVICE_GENERATION}</key><string>first</string>`, "")],
    ["an empty generation", replaceIn(`<key>${SERVICE_GENERATION}</key><string>first</string>`, `<key>${SERVICE_GENERATION}</key><string></string>`)],
    ["a key two times", replaceIn("<key>Label</key>", "<key>Label</key><string>dev.warden.server</string><key>Label</key>")],
    ["the values in a comment", () => writeFileSync(mac.plist(), `<plist version="1.0"><dict><!-- ${mac.text()} --></dict></plist>`)],
    ["a part of the text", replaceIn("</dict></plist>", "")],
  ])("changes nothing when the file of the bridge has %s", async (_name, damage) => {
    installed();
    damage();
    const text = mac.text();
    for (const loaded of [true, false]) {
      if (!loaded) mac.jobs.clear();
      for (const change of [() => installBridgeService(spec(), mac.host), () => stopBridgeService(LABEL, home, mac.host), () => startBridgeService(LABEL, home, false, mac.host), () => startBridgeService(LABEL, home, true, mac.host),
        () => removeBridgeService(LABEL, home, mac.host), () => retireBridgeService(LABEL, home, "first", ["finish"], mac.host), () => finishRetirement(LABEL, home, "first", mac.host)]) {
        await expect(change()).rejects.toThrow(/is not a valid definition of the bridge service|Warden cannot check which Warden folder owns/);
      }
      expect([mac.text(), mac.state(), mac.changes(), mac.detached]).toEqual([text, loaded ? "running" : undefined, [], []]);
    }
    // A disconnect keeps the credentials and the pause.
    saveDevice(files, DEVICE);
    await expect(setup().run("disconnect", "--local-only")).rejects.toThrow("the credentials stay on this Mac");
    expect([mac.text(), existsSync(files.device), isPaused(files)]).toEqual([text, true, true]);
  });

  it.each<[string, (job: ReturnType<typeof jobOf>) => void]>([
    ["another executable", (job) => { job.args[0] = "/other/tool"; }],
    ["another script", (job) => { job.args[1] = "/pkg/dist/other.js"; }],
    ["another command", (job) => { job.args.splice(2, 2, "service", "serve"); }],
    ["one more argument", (job) => { job.args.push("--more"); }],
    ["no arguments", (job) => { job.args = []; }],
    ["no marker of the bridge", (job) => { job.env["WARDEN_BRIDGE_SERVICE"] = "0"; }],
    ["no generation", (job) => { job.env[SERVICE_GENERATION] = ""; }],
  ])("changes nothing when the loaded job has %s", async (_name, damage) => {
    const text = installed();
    damage(mac.jobs.get(LABEL)! as ReturnType<typeof jobOf>);
    for (const file of [true, false]) {
      if (!file) rmSync(mac.plist());
      expect(inspectBridge(LABEL, home, mac.host)).toMatchObject({ loaded: "unknown", owner: "unknown" });
      for (const change of [() => installBridgeService(spec(), mac.host), () => stopBridgeService(LABEL, home, mac.host), () => startBridgeService(LABEL, home, false, mac.host), () => startBridgeService(LABEL, home, true, mac.host), () => removeBridgeService(LABEL, home, mac.host)]) {
        await expect(change()).rejects.toThrow("does not run the bridge service of this Warden installation");
      }
      expect([present(), mac.state(), mac.changes()]).toEqual([file ? text : null, "running", []]);
    }
  });

  it("does not take a job whose program is not its first argument, or that has another label", () => {
    installed();
    const run = mac.host.run!;
    for (const [from, to] of [[`program = ${process.execPath}`, "program = /other/tool"], [`${LABEL} = {`, "dev.warden.server = {"]] as const) {
      const host = { ...mac.host, run: ((...args) => { const answer = run(...args); expect(String(answer.stdout)).toContain(from); return { ...answer, stdout: String(answer.stdout).replace(from, to) }; }) as typeof run };
      expect(inspectBridge(LABEL, home, host)).toMatchObject({ file: "ours", loaded: "unknown", owner: "unknown" });
    }
  });

  it("knows the program that the pair recorded, also after an update of Node", async () => {
    installed();
    const later = { ...mac.host, program: { node: "/later/node", cli: paths.cli() } };
    expect(inspectBridge(LABEL, home, later).owner).toBe("unknown");
    saveServiceRecord(files, { label: "other.bridge", generation: "first", state: "installed", programs: [OLDER] });
    expect(inspectBridge(LABEL, home, later).owner).toBe("unknown");
    saveServiceRecord(files, { label: LABEL, generation: "first", state: "installed", programs: [OLDER] });
    expect(inspectBridge(LABEL, home, later)).toMatchObject({ file: "ours", loaded: "ours", owner: "ours" });
    expect(await removeBridgeService(LABEL, home, later)).toBe(true);
  });

  it("accepts its own plist after plutil wrote it again with other spaces", () => {
    installed();
    writeFileSync(mac.plist(), mac.text().replaceAll("><", ">\n\t<"));
    expect(inspectBridge(LABEL, home, mac.host)).toMatchObject({ owner: "ours", generation: "first" });
  });

  it.each(["start", "restart"].flatMap((command) => replacements.map(([name, replace]) => [command, name, replace] as const)))("a %s never loads a plist that changed to %s between two attempts", async (command, _name, replace) => {
    installed(home, command === "restart");
    const run = mac.host.run!;
    let theirs: string | null | undefined;
    let loads = 0;
    mac.host.run = (cmd, args, options) => {
      if (args[0] === "kickstart") return { status: 5 };
      if (args[0] !== "bootstrap") return run(cmd, args, options);
      loads++;
      theirs = replace();
      return { status: 5 };
    };
    await expect(startBridgeService(LABEL, home, command === "restart", mac.host)).rejects.toThrow("Another program changed");
    expect([loads, mac.jobs.size, present()]).toEqual([1, 0, theirs]);
  });

  it.each(replacements)("a restart loads nothing when the plist changed to %s during the unload", async (_name, replace) => {
    installed();
    const run = mac.host.run!;
    mac.host.run = (cmd, args, options) => args[0] === "kickstart" ? { status: 5 } : run(cmd, args, options);
    let theirs: string | null | undefined;
    mac.onUnload = () => { theirs = replace(); };
    await expect(startBridgeService(LABEL, home, true, mac.host)).rejects.toThrow("Another program changed");
    expect([mac.changes().filter((change) => change.startsWith("bootstrap")), present()]).toEqual([[], theirs]);
  });

  it.each(replacements)("a removal never deletes a plist that changed to %s during the unload", async (_name, replace) => {
    installed();
    let theirs: string | null | undefined;
    mac.onUnload = () => { theirs = replace(); };
    await expect(removeBridgeService(LABEL, home, mac.host)).rejects.toThrow("Another program changed");
    expect([mac.jobs.size, present()]).toEqual([0, theirs]);
  });

  it("refuses to replace a job when its plist has another generation", async () => {
    installed(home, true, "A");
    installed(home, false, "B");
    const before = mac.text();
    await expect(installBridgeService(spec(), mac.host)).rejects.toThrow(/does not come from its present file.*changed nothing\. Run warden bridge disconnect/);
    expect([mac.text(), mac.jobs.get(LABEL)!.env[SERVICE_GENERATION], mac.changes(), folder()]).toEqual([before, "A", [], [`${LABEL}.plist`]]);
    // The advice in the message works.
    expect(await removeBridgeService(LABEL, home, mac.host)).toBe(true);
    await installBridgeService(spec(), mac.host);
    expect(mac.jobs.get(LABEL)!.env[SERVICE_GENERATION]).toBe("new");
  });

  it("each path to one Warden folder has the same owner", async () => {
    const link = join(root, "warden-link");
    symlinkSync(home, link);
    symlinkSync(join(root, "gone"), join(root, "broken"));
    for (const [paired, used] of [[home, link], [link, home]] as const) {
      installed(paired);
      expect(inspectBridge(LABEL, used, mac.host)).toMatchObject({ owner: "ours", file: "ours", loaded: "ours" });
      expect(await removeBridgeService(LABEL, used, mac.host)).toBe(true);
      expect([mac.jobs.size, existsSync(mac.plist())]).toEqual([0, false]);
    }
    installed(join(root, "broken"));
    expect(inspectBridge(LABEL, home, mac.host).owner).toBe("other");
  });

  it("gives the label to one of two installs that run at the same time", async () => {
    const second = join(root, "second");
    const ends = await Promise.allSettled([home, second].map((owner) => installBridgeService(spec({ home: owner }), mac.host)));
    expect(ends.map((end) => end.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((ends.find((end) => end.status === "rejected") as PromiseRejectedResult).reason.message).toContain("belongs to another Warden install");
    const winner = ends[0]!.status === "fulfilled" ? home : second;
    expect([plistEnv(mac.text())["WARDEN_HOME"], mac.jobs.get(LABEL)!.env["WARDEN_HOME"]]).toEqual([winner, winner]);
    expect(mac.changes()).toHaveLength(1);
    expect(folder()).toEqual([`${LABEL}.plist`]);
  });

  it("two installs of one folder run one after the other", async () => {
    const running: string[] = [];
    let slow = true;
    // The first bootstrap fails once, so the first install waits in the middle of its work.
    const host = { ...mac.host, run: ((cmd, args, options) => {
      if (args[0] === "bootstrap") { running.push(readFileSync(args[2]!, "utf8").includes("GEN-A") ? "a" : "b"); if (slow) { slow = false; return { status: 5 }; } }
      return mac.host.run!(cmd, args, options);
    }) as NonNullable<typeof mac.host.run> };
    await Promise.all(["GEN-A", "GEN-B"].map((id) => installBridgeService(spec({ env: { [SERVICE_GENERATION]: id } }), host)));
    expect(running).toEqual(["a", "a", "b"]);
    expect(mac.jobs.get(LABEL)!.env[SERVICE_GENERATION]).toBe("GEN-B");
    expect(mac.text()).toContain("GEN-B");
  });

  it.each(["plutil", "bootstrap", "bootout"])("a failure of %s leaves no part of a new service, and keeps the earlier one", async (command) => {
    mac.fail.add(command);
    if (command !== "bootout") {
      await expect(installBridgeService(spec(), mac.host)).rejects.toThrow();
      expect([folder(), mac.jobs.size]).toEqual([[], 0]);
    }
    const before = installed();
    let failures = 0;
    // Only the new plist fails, so launchd accepts the earlier one again.
    const run = mac.host.run!;
    mac.host.run = (cmd, args, options) => {
      if (args[0] !== "bootstrap" || !readFileSync(args[2]!, "utf8").includes("first")) return run(cmd, args, options);
      mac.fail.delete("bootstrap");
      failures++;
      return run(cmd, args, options);
    };
    await expect(installBridgeService(spec({ env: { [SERVICE_GENERATION]: "next" } }), mac.host)).rejects.toThrow();
    expect([mac.text(), folder(), mac.state(), mac.jobs.get(LABEL)!.env[SERVICE_GENERATION]]).toEqual([before, [`${LABEL}.plist`], "running", "first"]);
    expect(failures).toBe(command === "bootstrap" ? 1 : 0);
  });

  it("a failed start brings the earlier service back, and removes only the job of the failed one", async () => {
    const before = installed();
    const ready = async () => { expect(mac.jobs.get(LABEL)!.env[SERVICE_GENERATION]).toBe("next"); throw new Error("not ready"); };
    const next = spec({ env: { [SERVICE_GENERATION]: "next" } });
    await expect(installBridgeService(next, mac.host, ready)).rejects.toThrow(/^not ready$/);
    expect([mac.text(), mac.state(), mac.jobs.get(LABEL)!.env[SERVICE_GENERATION]]).toEqual([before, "running", "first"]);
    // A program without the lock can install another one in the meantime.
    let later = "";
    await expect(installBridgeService(next, mac.host, async () => { later = installed(home, true, "later"); throw new Error("not ready"); })).rejects.toThrow("not ready");
    expect([mac.text(), mac.jobs.get(LABEL)!.env[SERVICE_GENERATION]]).toEqual([later, "later"]);
  });

  const next = () => spec({ env: { [SERVICE_GENERATION]: "next" } });
  const notReady = async () => { throw new Error("not ready"); };

  it.each(["at once", "between two attempts of launchd"])("a rollback never loads a plist that another program put there (%s)", async (when) => {
    installed();
    const theirs = launchdPlist(spec({ home: "/another/home", env: { [SERVICE_GENERATION]: "theirs" } }), "/log");
    const run = mac.host.run!;
    let foreign = 0;
    mac.host.run = (cmd, args, options) => {
      if (args[0] !== "bootstrap") return run(cmd, args, options);
      const text = readFileSync(args[2]!, "utf8");
      if (text === theirs) foreign++;
      // launchd refuses the restored plist once. Another program replaces it before the next attempt.
      if (when !== "at once" && text.includes("first")) { writeFileSync(mac.plist(), theirs); return { status: 5 }; }
      return run(cmd, args, options);
    };
    const ready = async () => { if (when === "at once") writeFileSync(mac.plist(), theirs); throw new Error("not ready"); };
    await expect(installBridgeService(next(), mac.host, ready)).rejects.toThrow(/^not ready .*The earlier service did not start again\./);
    expect([mac.text(), mac.jobs.size, foreign, folder()]).toEqual([theirs, 0, 0, [`${LABEL}.plist`]]);
  });

  it("a plist that Warden cannot put back never leaves the failed job active", async () => {
    const before = installed();
    const ready = async () => { disk.rename = (_from, to) => { if (to === mac.plist()) throw broken("ENOSPC"); }; throw new Error("not ready"); };
    const failure = await installBridgeService(next(), mac.host, ready).then(() => "", (error: Error) => error.message);
    expect(failure).toMatch(/^not ready Warden could not put back the earlier service file\. ENOSPC/);
    expect(failure).toContain("The earlier service did not start again.");
    // The next login starts nothing, and the owner still has the earlier file.
    expect([mac.jobs.size, existsSync(mac.plist())]).toEqual([0, false]);
    const [copy, ...others] = folder();
    expect([others, failure.includes(copy!), readFileSync(join(dirname(mac.plist()), copy!), "utf8"), copy!.endsWith(".plist")]).toEqual([[], true, before, false]);
  });

  it.each(["the plist", "the service record"])("one read error of %s during a rollback never loses the earlier plist", async (part) => {
    const before = installed();
    const ready = async () => {
      let left = 1;
      if (part === "the plist") disk.read = (path) => { if (path === mac.plist() && left-- > 0) throw broken("EIO"); };
      else disk.open = (path) => { if (path === files.service && left-- > 0) throw broken("EIO"); };
      throw new Error("not ready");
    };
    // The recorded program is not the present one, so a check of the plist needs the record.
    if (part !== "the plist") {
      mac.host.program = { node: "/other/node", cli: "/other/cli.js" };
      saveServiceRecord(files, { label: LABEL, generation: "next", state: "installing", programs: [OLDER] });
    }
    const failure = await installBridgeService(next(), mac.host, ready).then(() => "", (error: Error) => error.message);
    expect(failure).toContain(`Warden cannot check ${mac.plist()}`);
    expect(failure).not.toContain("Another program changed");
    const [copy] = folder();
    expect([mac.jobs.size, existsSync(mac.plist()), folder().length, failure.includes(copy!), readFileSync(join(dirname(mac.plist()), copy!), "utf8")]).toEqual([0, false, 1, true, before]);
  });

  it("reports the plist and the job when neither goes back", async () => {
    installed();
    const ready = async () => { mac.fail.add("bootout"); disk.rename = () => { throw broken("ENOSPC"); }; throw new Error("not ready"); };
    await expect(installBridgeService(next(), mac.host, ready)).rejects.toThrow(/ENOSPC.*The new job can still run\. launchd could not stop/);
  });

  it("does not start an earlier job that was loaded and did not run", async () => {
    const before = installed();
    mac.exit();
    await expect(installBridgeService(next(), mac.host, notReady)).rejects.toThrow(/^not ready$/);
    expect([mac.text(), mac.jobs.size, folder()]).toEqual([before, 0, [`${LABEL}.plist`]]);
  });

  it("loads an earlier job again that launchd is about to start again", async () => {
    installed();
    mac.jobs.get(LABEL)!.state = "spawn scheduled";
    await expect(installBridgeService(next(), mac.host, notReady)).rejects.toThrow(/^not ready$/);
    expect(mac.jobs.get(LABEL)!.env[SERVICE_GENERATION]).toBe("first");
  });

  it("says when launchd does not stop a job that failed at its start", async () => {
    const ready = async () => { mac.fail.add("bootout"); throw new Error("not ready"); };
    await expect(installBridgeService(spec(), mac.host, ready)).rejects.toThrow(/^not ready The new job can still run\. launchd could not stop/);
    expect(folder()).toEqual([]);
  });

  it.each([5, null])("does not know the owner of a foreign plist when launchd gives no answer (%s)", (status) => {
    installed("/another/home");
    expect(inspectBridge(LABEL, home, mac.host).owner).toBe("other");
    mac.printStatus = status;
    expect(inspectBridge(LABEL, home, mac.host).owner).toBe("unknown");
  });

  it("does not start an earlier service that did not run", async () => {
    const before = installed(home, false);
    mac.fail.add("bootstrap");
    await expect(installBridgeService(spec(), mac.host)).rejects.toThrow("could not load");
    expect([mac.text(), mac.jobs.size]).toEqual([before, 0]);
  });

  it("makes an existing log private, and refuses a log that is a link or a folder", async () => {
    const log = join(home, "logs", `${LABEL}.log`);
    mkdirSync(dirname(log), { mode: 0o700 });
    writeFileSync(log, "old line\n");
    chmodSync(log, 0o644);
    await installBridgeService(spec(), mac.host);
    expect([statSync(log).mode & 0o777, readFileSync(log, "utf8")]).toEqual([0o600, "old line\n"]);
    const target = join(root, "target");
    writeFileSync(target, "");
    chmodSync(target, 0o644);
    for (const damage of [() => symlinkSync(target, log), () => mkdirSync(log)]) {
      rmSync(log, { recursive: true });
      damage();
      await expect(installBridgeService(spec(), mac.host)).rejects.toThrow("The log file");
    }
    expect(statSync(target).mode & 0o777).toBe(0o644);
    rmSync(log, { recursive: true });
    writeFileSync(log, "");
    const uid = vi.spyOn(process, "getuid").mockReturnValue(12_345);
    try { await expect(installBridgeService(spec(), mac.host)).rejects.toThrow(); } finally { uid.mockRestore(); }
  });
});

describe("warden bridge pair on macOS", () => {
  it("installs and starts the service after it released the pair lock", async () => {
    const seen: unknown[] = [];
    mac.onLoad = () => { const lock = takePairLock(files); lock.release(); seen.push(loadDevice(files, false)?.token); };
    const t = setup();
    expect(await t.run("pair")).toBe(0);
    expect(seen).toEqual([TOKEN]);
    expect(mac.state()).toBe("running");
    expect(mac.changes()).toEqual([`bootstrap gui/${process.getuid!()} ${mac.plist()}`]);
    const plist = mac.text();
    expect(plist).toContain(`<key>ProgramArguments</key><array><string>${stableNodePath()}</string><string>${paths.cli()}</string><string>bridge</string><string>start</string></array>`);
    expect(plist).toContain(`<key>WorkingDirectory</key><string>${paths.packageRoot()}</string>`);
    expect(plist).toContain("<key>RunAtLoad</key><true/><key>Umask</key><integer>63</integer>");
    expect(plist).toContain("<key>SuccessfulExit</key><false/>");
    expect(plist).toContain("<key>WARDEN_BRIDGE_SERVICE</key><string>1</string>");
    expect(plist).not.toContain("WARDEN_BRIDGE_ENV");
    const log = join(home, "logs", `${LABEL}.log`);
    for (const path of [mac.plist(), log]) expect(statSync(path).mode & 0o777).toBe(0o600);
    for (const text of [plist, readFileSync(log, "utf8"), JSON.stringify(mac.calls)]) { expect(text).not.toContain(SECRET); expect(text).not.toContain("wdb_"); }
    expect(t.text()).toBe("Paired as Mac Studio.\nThe bridge service is installed and running in the background. You can close this terminal.\nRun warden bridge status to check it.");
  });

  it("uses WARDEN_SERVICE_PREFIX", async () => {
    vi.stubEnv("WARDEN_SERVICE_PREFIX", "test.second");
    expect(await setup().run("pair")).toBe(0);
    expect(mac.text("test.second.bridge")).toContain("<key>WARDEN_SERVICE_PREFIX</key><string>test.second</string>");
    expect(existsSync(mac.plist())).toBe(false);
  });

  it("gives the staging setting to the service only when the owner set it", async () => {
    vi.stubEnv("WARDEN_BRIDGE_ENV", "staging");
    expect(await setup().run("pair", "--url", STAGING)).toBe(0);
    expect(mac.text()).toContain("<key>WARDEN_BRIDGE_ENV</key><string>staging</string>");
    expect(await setup().run("disconnect")).toBe(0);
    server.restore();
    vi.stubEnv("WARDEN_BRIDGE_ENV", "other");
    expect(await setup().run("pair")).toBe(0);
    expect(mac.text()).not.toContain("WARDEN_BRIDGE_ENV");
  });

  it("never replaces the service of another install, and keeps the pair", async () => {
    const theirs = installed("/another/home");
    const t = setup();
    expect(await t.run("pair")).toBe(1);
    expect(mac.text()).toBe(theirs);
    expect(mac.changes()).toEqual([]);
    expect(mac.state()).toBe("running");
    expect(loadDevice(files, false)).not.toBeNull();
    expect(t.text()).toContain(`${LABEL} belongs to another Warden install.`);
    expect(t.text()).toContain("You can still run warden bridge start");
    expect(t.text()).not.toContain("installed and running");
  });

  it.each([["plutil", "plutil failed."], ["bootstrap", `launchd could not load ${LABEL}.`]])("reports a failure of %s and keeps the pair", async (command, message) => {
    mac.fail.add(command);
    const t = setup();
    expect(await t.run("pair")).toBe(1);
    expect(t.text()).toContain(message);
    expect(t.text()).toContain("You can still run warden bridge start");
    expect(loadDevice(files, false)).not.toBeNull();
    expect([folder(), mac.jobs.size]).toEqual([[], 0]);
  });

  it.each([["exit", "it does not run"], ["silent", "it is not ready"]] as const)("reports a failure when the process does this at its start: %s", async (startup, message) => {
    mac.startup = startup;
    const t = setup();
    expect(await t.run("pair")).toBe(1);
    expect(t.text()).toContain(message);
    expect(t.text()).toContain(`See ${join(home, "logs", `${LABEL}.log`)}`);
    expect(t.text()).not.toContain("installed and running");
    expect(loadDevice(files, false)).not.toBeNull();
    // Nothing stays that can start at the next login, or run beside a bridge in the terminal.
    expect([folder(), mac.jobs.size, runningDaemon(files)]).toEqual([[], 0, null]);
    expect(mac.changes().map((change) => change.split(" ")[0])).toEqual(["bootstrap", "bootout"]);
  });

  it.each(["bootout", "print"])("does not recommend a second bridge when %s does not confirm the end of the failed one", async (command) => {
    mac.startup = "silent";
    mac.onLoad = () => { if (command === "print") setTimeout(() => { mac.printStatus = 5; }, 5); else mac.fail.add(command); };
    const t = setup();
    expect(await t.run("pair")).toBe(1);
    expect(t.text()).not.toContain("warden bridge start");
    expect(t.text()).toContain(`To inspect the service, run launchctl print gui/${process.getuid!()}/${LABEL}.`);
    expect(loadDevice(files, false)).not.toBeNull();
  });

  it.each([["another device", { deviceId: "f".repeat(32) }], ["another process", { pid: 1 }], ["a state that ended", { state: "revoked" as const }]])("does not take the status of %s as ready", async (_name, change) => {
    mac.onLoad = () => saveStatus(files, { ...readStatus(files)!, ...change });
    const t = setup();
    expect(await t.run("pair")).toBe(1);
    expect(t.text()).toContain("it is not ready");
  });

  it.each(["connecting", "online", "offline", "paused"] as const)("takes a daemon that is %s as ready", async (state) => {
    mac.onLoad = () => saveStatus(files, { ...readStatus(files)!, state });
    expect(await setup().run("pair")).toBe(0);
  });

  it.each([true, false])("a disconnect right after the pair lock is free leaves one consistent result (again after the pair: %s)", async (again) => {
    let during: Promise<PromiseSettledResult<unknown>[]> | undefined;
    const t = setup({ out: (line) => {
      if (!line.startsWith("Paired as")) return;
      expect(existsSync(files.pairLock)).toBe(false);
      during = Promise.allSettled([setup().run("disconnect")]);
    } });
    expect(await t.run("pair")).toBe(0);
    expect((await during!)[0]).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("Another warden bridge pair, start or disconnect command runs") } });
    expect([existsSync(files.device), existsSync(mac.plist()), mac.state(), isPaused(files)]).toEqual([true, true, "running", false]);
    if (!again) return;
    expect(await setup().run("disconnect")).toBe(0);
    expect([existsSync(files.device), existsSync(mac.plist()), mac.state(), isPaused(files)]).toEqual([false, false, undefined, false]);
  });

  it.each(["removed", "replaced"])("installs nothing when the device was %s before the installation", async (change) => {
    const t = setup({ out: (line) => {
      if (!line.startsWith("Paired as")) return;
      rmSync(files.device);
      if (change === "replaced") saveDevice(files, { ...DEVICE, deviceId: "f".repeat(32), token: TOKEN.replace(DEVICE.deviceId, "f".repeat(32)) });
    } });
    expect(await t.run("pair")).toBe(1);
    expect(t.text()).toContain("The pair of this Mac changed");
    expect([mac.changes(), existsSync(mac.plist())]).toEqual([[], false]);
  });

  it("installs nothing when the server refuses the token", async () => {
    server.revoke();
    await expect(setup().run("pair")).rejects.toThrow("does not accept this token");
    expect(mac.calls).toEqual([]);
    expect(existsSync(mac.plist())).toBe(false);
  });
});

describe("the end of a pair", () => {
  /** The server ends the device after the save, while the pair closes its connection. */
  const ending = (code: number): BridgeCommandDeps => ({ connect: (url, options) => {
    const socket = server.connect(url, options);
    // The code of the server crosses with the close of this side.
    socket.close = (() => { expect(existsSync(files.device)).toBe(true); socket.emit("close", code, Buffer.alloc(0)); socket.terminate(); }) as typeof socket.close;
    return socket;
  } });

  it.each([["revoked", BRIDGE_CLOSE.revoked, "does not accept this token"], ["replaced", BRIDGE_CLOSE.replaced, "Another bridge process uses this device now."]] as const)("installs no service when the server ends the device as %s after the save", async (state, code, message) => {
    const t = setup({}, ending(code));
    await expect(t.run("pair")).rejects.toThrow(message);
    expect(t.text()).not.toContain("Paired as");
    expect([mac.changes(), existsSync(mac.plist()), loadServiceRecord(files), readRevocation(files, DEVICE).state]).toEqual([[], false, null, state]);
    expect(await setup().run("disconnect")).toBe(0);
    server.restore();
    expect(await setup().run("pair")).toBe(0);
  });

  it("removes the token when it cannot record the revocation", async () => {
    disk.rename = (_from, to) => { if (to === files.revoked) throw broken("ENOSPC"); };
    await expect(setup({}, ending(BRIDGE_CLOSE.revoked)).run("pair")).rejects.toThrow("so it removed the token from this Mac");
    expect([existsSync(files.device), existsSync(files.revoked), mac.changes()]).toEqual([false, false, []]);
  });

  it("removes the service file of an earlier pair when it cannot record the replacement", async () => {
    installed(home, false);
    disk.open = (path) => { if (path.startsWith(files.replaced)) throw broken("EIO"); };
    await expect(setup({}, ending(BRIDGE_CLOSE.replaced)).run("pair")).rejects.toThrow("Warden removed the file of the bridge service");
    expect([loadDevice(files, false)?.deviceId, folder(), mac.changes()]).toEqual([DEVICE.deviceId, [], []]);
  });

  it.each(["", `.${"b".repeat(16)}.tmp`])("refuses a new pair while an interrupted one left a copy of its token (%j)", async (end) => {
    mkdirSync(files.dir, { mode: 0o700 });
    const copy = `${files.device}.${"a".repeat(32)}${end}`;
    writeFileSync(copy, "earlier", { mode: 0o600 });
    await expect(setup().run("pair")).rejects.toThrow("Run warden bridge disconnect first.");
    expect([server.upgrades.length, readFileSync(copy, "utf8"), existsSync(files.device), mac.changes()]).toEqual([0, "earlier", false, []]);
    const t = setup();
    expect(await t.run("disconnect")).toBe(0);
    expect(t.text()).toContain("Caution: its token can still be valid in Hosted Warden.");
    expect(existsSync(copy)).toBe(false);
    expect(await setup().run("pair")).toBe(0);
  });

  it("refuses a copy that comes while the prompt is open", async () => {
    const input = new PassThrough();
    const done = expect(setup({ in: input }).run("pair")).rejects.toThrow("An earlier pair did not complete");
    await new Promise((resolve) => setTimeout(resolve, 20));
    mkdirSync(files.dir, { mode: 0o700 });
    writeFileSync(`${files.device}.${"a".repeat(32)}`, "earlier", { mode: 0o600 });
    input.end(`${TOKEN}\n`);
    await done;
    expect([server.upgrades.length, existsSync(files.device)]).toEqual([0, false]);
  });
});

describe("the stable path of Node", () => {
  const execPath = process.execPath;
  afterEach(() => { process.execPath = execPath; });
  it("goes into the plist and the record, and the service stays the own one after an update of Homebrew", async () => {
    const brew = join(root, "brew");
    const cellar = (version: string) => join(brew, "Cellar", "node", version);
    const use = (version: string) => {
      mkdirSync(join(cellar(version), "bin"), { recursive: true });
      writeFileSync(join(cellar(version), "bin", "node"), "");
      mkdirSync(join(brew, "opt"), { recursive: true });
      rmSync(join(brew, "opt", "node"), { force: true });
      symlinkSync(cellar(version), join(brew, "opt", "node"));
      process.execPath = join(cellar(version), "bin", "node");
    };
    use("26.1.0");
    const stable = join(brew, "opt", "node", "bin", "node");
    expect(await setup().run("pair")).toBe(0);
    expect(mac.text()).toContain(`<key>ProgramArguments</key><array><string>${stable}</string>`);
    expect(mac.text()).not.toContain("Cellar");
    expect(loadServiceRecord(files)!.programs).toEqual([{ node: stable, cli: paths.cli() }]);
    use("26.2.0");
    rmSync(cellar("26.1.0"), { recursive: true });
    // Also without the record, the stable path is the one of this installation.
    rmSync(files.service);
    expect(inspectBridge(LABEL, home, mac.host).owner).toBe("ours");
    mac.exit();
    expect(await setup().run("disconnect")).toBe(0);
    expect(existsSync(mac.plist())).toBe(false);
  });
});

describe("an uninstall at the same time", () => {
  it("keeps pair and disconnect out", async () => {
    const lock = takeFolderLock(home, mac.userHome);
    try {
      await expect(setup().run("pair")).rejects.toThrow("or warden uninstall runs");
      expect([existsSync(files.dir), server.upgrades.length, mac.changes()]).toEqual([false, 0, []]);
      saveDevice(files, DEVICE);
      await expect(setup().run("disconnect")).rejects.toThrow("or warden uninstall runs");
      expect([loadDevice(files, false), isPaused(files)]).toEqual([DEVICE, false]);
    } finally { lock.release(); }
    expect(await setup().run("disconnect")).toBe(0);
  });

  it("waits for a pair and a disconnect until their last step", async () => {
    const busy: boolean[] = [];
    const probe = () => { try { takeFolderLock(home, mac.userHome).release(); busy.push(false); } catch { busy.push(true); } };
    mac.onLoad = mac.onUnload = probe;
    expect(await setup().run("pair")).toBe(0);
    expect(await setup().run("disconnect")).toBe(0);
    probe();
    expect(busy).toEqual([true, true, false]);
  });

  it("a pair saves nothing when Warden went away while the prompt was open", async () => {
    writeFileSync(join(home, "config.yaml"), "");
    const input = new PassThrough();
    const t = setup({ in: input });
    const done = expect(t.run("pair")).rejects.toThrow("Warden was removed from this Mac while this command ran.");
    await vi.waitFor(() => expect(t.source.available).toHaveBeenCalled());
    rmSync(home, { recursive: true });
    input.end(`${TOKEN}\n`);
    await done;
    expect([existsSync(files.device), server.upgrades.length, mac.changes()]).toEqual([false, 0, []]);
  });

  it("the lock has one name for each path to the parent of the Warden folder", () => {
    symlinkSync(root, join(root, "link"));
    const lock = takeFolderLock(home, mac.userHome);
    try { expect(() => takeFolderLock(join(root, "link", "warden"), mac.userHome)).toThrow("Try again"); } finally { lock.release(); }
  });

  it("the lock has one name for a Warden folder and each link to it", async () => {
    const link = join(root, "warden-link");
    symlinkSync(home, link);
    for (const [first, second] of [[home, link], [link, home]] as const) {
      const lock = takeFolderLock(first, mac.userHome);
      try { expect(() => takeFolderLock(second, mac.userHome)).toThrow("Try again"); } finally { lock.release(); }
    }
    const lock = takeFolderLock(home, mac.userHome);
    vi.stubEnv("WARDEN_HOME", link);
    try { await expect(setup().run("pair")).rejects.toThrow("or warden uninstall runs"); } finally { lock.release(); }
    expect([existsSync(files.dir), mac.changes()]).toEqual([false, []]);
  });

  it("the lock keeps its name when the Warden folder comes into being", () => {
    symlinkSync(root, join(root, "link"));
    const later = join(root, "a", "b");
    const lock = takeFolderLock(join(root, "link", "a", "b"), mac.userHome);
    mkdirSync(later, { recursive: true });
    try { expect(() => takeFolderLock(later, mac.userHome)).toThrow("Try again"); } finally { lock.release(); }
  });
});

describe("warden bridge disconnect on macOS", () => {
  it("stops access, then the service, then the daemon, then removes everything", async () => {
    saveDevice(files, DEVICE);
    installed();
    const { signals, done } = service();
    await server.until(() => server.peers.length === 1);
    const order: string[] = [];
    mac.onUnload = () => { order.push(`bootout, paused ${isPaused(files)}, daemon ${runningDaemon(files) !== null}`); };
    const kill = vi.spyOn(process, "kill").mockImplementation((_pid, name) => { order.push(String(name)); signals.emit(String(name)); return true; });
    const fetch = ((url: string, init?: RequestInit) => { order.push(`revoke, daemon ${runningDaemon(files) !== null}`); return server.fetch(url, init); }) as typeof globalThis.fetch;
    try { expect(await setup({ fetch }).run("disconnect")).toBe(0); } finally { kill.mockRestore(); }
    expect(await done).toBe(0);
    expect(order).toEqual(["bootout, paused true, daemon true", "SIGTERM", "revoke, daemon false"]);
    expect([mac.jobs.size, existsSync(mac.plist()), isPaused(files)]).toEqual([0, false, false]);
    expect(readdirSync(files.dir)).toEqual(["pause-generation"]);
  });

  it("removes the service with --local-only", async () => {
    saveDevice(files, DEVICE);
    installed();
    expect(await setup().run("disconnect", "--local-only")).toBe(0);
    expect([mac.jobs.size, existsSync(mac.plist()), existsSync(files.device)]).toEqual([0, false, false]);
  });

  it("says what --local-only removed", async () => {
    saveDevice(files, DEVICE);
    const t = setup();
    expect(await t.run("disconnect", "--local-only")).toBe(0);
    expect(t.text()).toContain("The credentials and the local status are removed from this Mac.\nCaution: the token is still valid");
    saveDevice(files, DEVICE);
    installed();
    const second = setup();
    expect(await second.run("disconnect", "--local-only")).toBe(0);
    expect(second.text()).toContain("and the bridge service is stopped and removed.\nCaution: the token is still valid");
  });

  it("without a confirmation it leaves no running service, and keeps the credentials and the pause", async () => {
    saveDevice(files, DEVICE);
    installed();
    server.refuse = { status: 503 };
    const t = setup();
    expect(await t.run("disconnect")).toBe(1);
    expect(mac.jobs.size).toBe(0);
    expect(loadDevice(files, false)).toEqual(DEVICE);
    expect(isPaused(files)).toBe(true);
    expect(t.text()).toContain("The bridge service is stopped. To use the bridge again, run warden bridge resume, then warden service start.");
    // The next login starts the job again, and the pause still gives no access.
    const again = service();
    await vi.waitFor(() => expect(again.text()).toContain("paused"));
    again.signals.emit("SIGTERM");
    expect(await again.done).toBe(0);
    expect(server.upgrades).toHaveLength(0);
    server.refuse = null;
    expect(await setup().run("disconnect")).toBe(0);
    expect(existsSync(mac.plist())).toBe(false);
  });

  it("keeps the credentials and the pause when launchd does not stop the service", async () => {
    saveDevice(files, DEVICE);
    installed();
    mac.fail.add("bootout");
    await expect(setup().run("disconnect")).rejects.toThrow("launchd could not stop");
    expect(isPaused(files)).toBe(true);
    expect(existsSync(files.device)).toBe(true);
    expect(existsSync(files.pairLock)).toBe(false);
  });

  it.each([true, false])("leaves the service of another install alone (paired: %s)", async (paired) => {
    if (paired) saveDevice(files, DEVICE);
    const theirs = installed("/another/home");
    expect(await setup().run("disconnect")).toBe(0);
    expect(mac.text()).toBe(theirs);
    expect(mac.state()).toBe("running");
    expect(mac.changes()).toEqual([]);
  });

  it.each([5, null])("keeps the credentials and the pause when launchd does not say whether the service runs (%s)", async (status) => {
    saveDevice(files, DEVICE);
    installed();
    mac.printStatus = status;
    const fetch = vi.fn();
    await expect(setup({ fetch }).run("disconnect")).rejects.toThrow("The bridge stays paused, and the credentials stay on this Mac.");
    expect(fetch).not.toHaveBeenCalled();
    expect([isPaused(files), existsSync(files.device), existsSync(mac.plist()), mac.changes()]).toEqual([true, true, true, []]);
    mac.printStatus = undefined;
    expect(await setup().run("disconnect")).toBe(0);
  });

  it.each([[5, []], [null, []], [5, ["--local-only"]], [null, ["--local-only"]]])("a foreign plist does not hide that launchd gives no answer (%s, %j)", async (status, argv) => {
    saveDevice(files, DEVICE);
    const theirs = installed("/another/home");
    // The loaded job is ours.
    mac.jobs.set(LABEL, jobOf());
    mac.printStatus = status;
    const fetch = vi.fn();
    await expect(setup({ fetch }).run("disconnect", ...argv)).rejects.toThrow("The bridge stays paused, and the credentials stay on this Mac.");
    expect(fetch).not.toHaveBeenCalled();
    expect([isPaused(files), loadDevice(files, false), mac.text(), mac.changes()]).toEqual([true, DEVICE, theirs, []]);
  });

  it("keeps the credentials when launchd stops to answer before their removal", async () => {
    saveDevice(files, DEVICE);
    installed();
    const fetch = ((url: string, init?: RequestInit) => { mac.printStatus = 5; return server.fetch(url, init); }) as typeof globalThis.fetch;
    await expect(setup({ fetch }).run("disconnect")).rejects.toThrow("the credentials stay on this Mac");
    expect([isPaused(files), existsSync(files.device), existsSync(mac.plist())]).toEqual([true, true, true]);
    mac.printStatus = undefined;
    expect(await setup().run("disconnect")).toBe(0);
  });

  it("keeps the credentials with --local-only when the last check of launchd fails", async () => {
    saveDevice(files, DEVICE);
    installed();
    const run = mac.host.run!;
    let after = 0;
    // The first query after the stop confirms it. The next one is the check of the removal, under the lock.
    mac.host.run = (cmd, args, options) => mac.jobs.size === 0 && args[0] === "print" && ++after === 2 ? { status: 5, stdout: "" } : run(cmd, args, options);
    await expect(setup().run("disconnect", "--local-only")).rejects.toThrow("The bridge stays paused, and the credentials stay on this Mac.");
    expect(after).toBe(2);
    expect([isPaused(files), loadDevice(files, false), existsSync(mac.plist())]).toEqual([true, DEVICE, true]);
    expect(await setup().run("disconnect", "--local-only")).toBe(0);
    expect([isPaused(files), existsSync(files.device), existsSync(mac.plist())]).toEqual([false, false, false]);
  });

  it("removes the service before the credentials", async () => {
    saveDevice(files, DEVICE);
    installed();
    const seen: boolean[] = [];
    const run = mac.host.run!;
    mac.host.run = (cmd, args, options) => { seen.push(existsSync(files.device)); return run(cmd, args, options); };
    expect(await setup().run("disconnect", "--local-only")).toBe(0);
    expect([new Set(seen), existsSync(files.device)]).toEqual([new Set([true]), false]);
  });

  it.each([["ours", "other", []], ["other", "ours", []], ["ours", "other", ["--local-only"]], ["other", "ours", ["--local-only"]]])("keeps the credentials and the pause when the job is %s and the plist is %s (%j)", async (job, plist, argv) => {
    saveDevice(files, DEVICE);
    const text = installed(plist === "ours" ? home : "/another/home");
    mac.jobs.set(LABEL, jobOf(job === "ours" ? home : "/another/home"));
    const fetch = vi.fn();
    await expect(setup({ fetch }).run("disconnect", ...argv)).rejects.toThrow(/belong to different Warden installs[\s\S]*The bridge stays paused, and the credentials stay on this Mac\./);
    expect(fetch).not.toHaveBeenCalled();
    expect([isPaused(files), loadDevice(files, false), mac.text(), mac.state(), mac.changes()]).toEqual([true, DEVICE, text, "running", []]);
    // The advice in the message removes the part of this install. The next disconnect is then complete.
    if (job === "ours") mac.jobs.delete(LABEL); else rmSync(mac.plist());
    expect(await setup().run("disconnect")).toBe(0);
    expect([isPaused(files), existsSync(files.device)]).toEqual([false, false]);
  });

  it("does not report success for a conflict without a pair, and keeps the pause of the earlier disconnect", async () => {
    setDisconnecting(files, true);
    installed();
    mac.jobs.set(LABEL, jobOf("/another/home"));
    await expect(setup().run("disconnect")).rejects.toThrow("belong to different Warden installs");
    expect([isPaused(files), mac.changes()]).toEqual([true, []]);
  });

  it("keeps the credentials and the new plist when another program replaces the plist during the last unload", async () => {
    saveDevice(files, DEVICE);
    installed();
    // The job comes back between the stop and the removal, as after a login.
    const fetch = ((url: string, init?: RequestInit) => { mac.jobs.set(LABEL, jobOf(home, "first")); mac.onUnload = () => { installed("/another/home", false); }; return server.fetch(url, init); }) as typeof globalThis.fetch;
    await expect(setup({ fetch }).run("disconnect")).rejects.toThrow(/Another program changed[\s\S]*the credentials stay on this Mac/);
    expect([isPaused(files), loadDevice(files, false), plistEnv(mac.text())["WARDEN_HOME"]]).toEqual([true, DEVICE, "/another/home"]);
  });

  const steps = [["the first unload", ["--local-only"]], ["the first unload", []], ["the request to Hosted Warden", []]] as const;
  it.each(steps.flatMap(([step, argv]) => replacements.map(([name, replace]) => [step, argv, name, replace] as const)))("keeps the credentials when the plist changed during %s (%j) to %s", async (step, argv, _name, replace) => {
    saveDevice(files, DEVICE);
    installed();
    let theirs: string | null | undefined;
    const first = step === "the first unload";
    if (first) mac.onUnload = () => { theirs = replace(); };
    const fetch = vi.fn((async (url: string, init?: RequestInit) => { const response = await server.fetch(url, init); theirs = replace(); return response; }) as typeof globalThis.fetch);
    await expect(setup({ fetch }).run("disconnect", ...argv)).rejects.toThrow(/Another program changed[\s\S]*The bridge stays paused, and the credentials stay on this Mac\./);
    expect(fetch).toHaveBeenCalledTimes(first ? 0 : 1);
    expect([present(), loadDevice(files, false), isPaused(files), existsSync(files.disconnecting)]).toEqual([theirs, DEVICE, true, true]);
    // The next command takes the present service as its reference, so it can complete.
    mac.onUnload = undefined;
    expect(await setup().run("disconnect")).toBe(0);
    expect([existsSync(files.device), isPaused(files)]).toEqual([false, false]);
  });

  it.each([["a new service of this folder", home, "keeps"], ["a service of another install", "/another/home", "completes"]])("%s that comes during the request to Hosted Warden stays", async (_name, owner, result) => {
    saveDevice(files, DEVICE);
    const fetch = (async (url: string, init?: RequestInit) => { installed(owner, true, "later"); return await server.fetch(url, init); }) as typeof globalThis.fetch;
    const done = setup({ fetch }).run("disconnect");
    if (result === "keeps") await expect(done).rejects.toThrow("the credentials stay on this Mac"); else expect(await done).toBe(0);
    expect([mac.state(), plistEnv(mac.text())[SERVICE_GENERATION], existsSync(files.device), isPaused(files)]).toEqual(["running", "later", result === "keeps", result === "keeps"]);
  });

  it("keeps a new job that launchd got from another generation during the request to Hosted Warden", async () => {
    saveDevice(files, DEVICE);
    const plist = installed();
    const fetch = (async (url: string, init?: RequestInit) => { mac.jobs.set(LABEL, jobOf(home, "later")); return await server.fetch(url, init); }) as typeof globalThis.fetch;
    await expect(setup({ fetch }).run("disconnect")).rejects.toThrow("Another program changed");
    expect([mac.state(), mac.text(), existsSync(files.device), isPaused(files)]).toEqual(["running", plist, true, true]);
  });

  it.each([[204, true], [401, true], [503, false]])("the status %i of the revocation counts, also when its body fails (confirmed: %s)", async (status, confirmed) => {
    saveDevice(files, DEVICE);
    const fetch = (async () => ({ ok: status < 300, status, body: { cancel: async () => { throw new Error("body failed"); } } })) as unknown as typeof globalThis.fetch;
    expect(await setup({ fetch }).run("disconnect")).toBe(confirmed ? 0 : 1);
    expect(existsSync(files.device)).toBe(!confirmed);
  });

  it("records the revocation before it removes the service, so a resume after a failure never connects", async () => {
    saveDevice(files, DEVICE);
    installed();
    const fetch = (async (url: string, init?: RequestInit) => { const response = await server.fetch(url, init); mac.printStatus = 5; return response; }) as typeof globalThis.fetch;
    await expect(setup({ fetch }).run("disconnect")).rejects.toThrow("the credentials stay on this Mac");
    expect([readRevocation(files, DEVICE).state, existsSync(files.device), existsSync(mac.plist())]).toEqual(["revoked", true, true]);
    mac.printStatus = undefined;
    server.restore();
    expect(await setup().run("resume")).toBe(0);
    expect(await setup().run("start")).toBe(1);
    expect(await service().done).toBe(0);
    expect(server.upgrades).toHaveLength(0);
    expect(await setup().run("disconnect")).toBe(0);
    expect([existsSync(files.device), existsSync(files.revoked)]).toEqual([false, false]);
  });

  it("removes the token when it cannot record the revocation and the service stays", async () => {
    saveDevice(files, DEVICE);
    installed();
    disk.rename = (_from, to) => { if (to === files.revoked) throw broken("ENOSPC"); };
    const fetch = (async (url: string, init?: RequestInit) => { const response = await server.fetch(url, init); mac.printStatus = 5; return response; }) as typeof globalThis.fetch;
    const t = setup({ fetch });
    const failure = await t.run("disconnect").then(() => "", (error: Error) => error.message);
    expect(failure).toContain("The bridge stays paused. Run warden bridge disconnect again.");
    expect(failure).not.toContain("the credentials stay");
    expect(t.text()).toContain("so it removed the token from this Mac");
    expect([existsSync(files.device), isPaused(files)]).toEqual([false, true]);
    mac.printStatus = undefined;
    expect(await setup().run("disconnect")).toBe(0);
    expect(existsSync(mac.plist())).toBe(false);
  });

  describe("without a device file", () => {
    /** A bridge in a terminal that has its token only in memory. */
    async function orphan() {
      saveDevice(files, DEVICE);
      const signals = new EventEmitter();
      const done = setup({}, { signals }).run("start");
      cleanups.push(async () => { signals.emit("SIGTERM"); await done.catch(() => {}); });
      await server.until(() => server.peers.length === 1);
      rmSync(files.device);
      return { signals, done };
    }

    it("a test that fails before its end leaves no daemon", async () => {
      const { done } = await orphan();
      expect(runningDaemon(files)).toBe(process.pid);
      // The same as afterEach.
      await cleanUp();
      expect([await done, runningDaemon(files)]).toEqual([0, null]);
    });

    it("stops a foreground daemon before it ends the pause", async () => {
      const { signals, done } = await orphan();
      const seen: unknown[] = [];
      const kill = vi.spyOn(process, "kill").mockImplementation((_pid, name) => { seen.push(name, isPaused(files)); signals.emit(String(name)); return true; });
      const t = setup();
      try { expect(await t.run("disconnect")).toBe(0); } finally { kill.mockRestore(); }
      expect(await done).toBe(0);
      expect(seen).toEqual(["SIGTERM", true]);
      expect(t.text()).toBe("This Mac is not paired.\nThe bridge process is stopped.\nCaution: its token can still be valid in Hosted Warden. Revoke the device in Integrations.");
      expect([runningDaemon(files), isPaused(files), readdirSync(files.dir)]).toEqual([null, false, ["pause-generation"]]);
    });

    it("a new pair saves nothing, and the status does not say that this Mac has no access, until a disconnect", async () => {
      const { signals, done } = await orphan();
      deliver(signals);
      const shown = async () => { const t = setup(); expect(await t.run("status")).toBe(0); return t.text(); };
      const state = async () => { const t = setup(); await t.run("status", "--json"); return JSON.parse(t.text()) as object; };
      expect(await state()).toMatchObject({ paired: false, state: "unknown" });
      expect(await shown()).toBe("State:           unknown\nWhatsApp reader: available\nThis Mac has no saved pair, but a bridge process still runs and can have access. Run warden bridge disconnect to stop it.");
      const count = server.upgrades.length;
      await expect(setup().run("pair")).rejects.toThrow("A bridge process of an earlier pair still runs on this Mac. Run warden bridge disconnect first.");
      expect([existsSync(files.device), existsSync(files.service), server.upgrades.length, mac.changes(), runningDaemon(files)]).toEqual([false, false, count, [], process.pid]);
      expect(await setup().run("disconnect")).toBe(0);
      expect(await done).toBe(0);
      expect(await state()).toMatchObject({ paired: false, state: "unpaired" });
      expect(await setup().run("pair")).toBe(0);
    });

    it.each(["a signal that the system refuses", "a daemon lock that is not valid"])("keeps the pause after %s", async (failure) => {
      const { signals, done } = await orphan();
      setDisconnecting(files, true);
      const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw broken("EPERM"); });
      const lock = readFileSync(files.lock, "utf8");
      if (failure !== "a signal that the system refuses") writeFileSync(files.lock, "{", { mode: 0o600 });
      try { await expect(setup().run("disconnect")).rejects.toThrow(/\nThe bridge stays paused\.$/); } finally { kill.mockRestore(); }
      expect([isPaused(files), existsSync(files.disconnecting)]).toEqual([true, true]);
      if (existsSync(files.lock)) writeFileSync(files.lock, lock, { mode: 0o600 });
      signals.emit("SIGTERM");
      await done;
      expect(await setup().run("disconnect")).toBe(0);
      expect(isPaused(files)).toBe(false);
    });
  });

  describe("after a pair that stopped while it saved the device file", () => {
    const copy = () => `${files.device}.${"a".repeat(32)}`;
    /** What the pair leaves when its process ends at this moment. */
    const crashes: [string, () => void][] = [
      ["during the write of the copy", () => writeFileSync(`${copy()}.${"b".repeat(16)}.tmp`, TOKEN, { mode: 0o600 })],
      ["before the link", () => writeFileSync(copy(), TOKEN, { mode: 0o600 })],
      ["after the link", () => { saveDevice(files, DEVICE); linkSync(files.device, copy()); }],
    ];
    const tokens = () => readdirSync(files.dir).filter((name) => readFileSync(join(files.dir, name), "utf8").includes(SECRET));
    beforeEach(() => { mkdirSync(files.dir, { mode: 0o700 }); });

    it.each(crashes.flatMap(([when, crash]) => [["removeDevice", when, crash], ["dropRevokedToken", when, crash]] as const))("%s removes each copy of the token (%s)", (use, _when, crash) => {
      crash();
      expect(tokens().length).toBeGreaterThan(0);
      if (use === "removeDevice") removeDevice(files); else expect(dropRevokedToken(files)).toBe(true);
      expect(readdirSync(files.dir)).toEqual([]);
    });

    it.each(crashes)("a disconnect leaves no token and names the revocation (%s)", async (when, crash) => {
      crash();
      const t = setup();
      expect(await t.run("disconnect", "--local-only")).toBe(0);
      expect(t.text()).toMatch(/Caution: .* in Hosted Warden\. Revoke the device in Integrations\.$/);
      expect(t.text().includes("A pair that did not complete left a copy of its token.")).toBe(when !== "after the link");
      expect(readdirSync(files.dir)).toEqual(["pause-generation"]);
    });

    it("empties each copy when the folder refuses the removal, and reports a copy that stays", () => {
      saveDevice(files, DEVICE);
      linkSync(files.device, copy());
      writeFileSync(`${copy()}.${"b".repeat(16)}.tmp`, TOKEN, { mode: 0o400 });
      chmodSync(files.dir, 0o500);
      try {
        expect(dropRevokedToken(files)).toBe(false);
        expect(tokens()).toEqual([`device.json.${"a".repeat(32)}.${"b".repeat(16)}.tmp`]);
        chmodSync(join(files.dir, tokens()[0]!), 0o600);
        expect(dropRevokedToken(files)).toBe(true);
        expect(tokens()).toEqual([]);
      } finally { chmodSync(files.dir, 0o700); }
    });
  });

  describe("after a pair with another WARDEN_SERVICE_PREFIX", () => {
    const CUSTOM = "my.second.bridge";
    async function pairCustom() {
      vi.stubEnv("WARDEN_SERVICE_PREFIX", "my.second");
      expect(await setup().run("pair")).toBe(0);
      mac.exit(CUSTOM);
      vi.stubEnv("WARDEN_SERVICE_PREFIX", undefined);
      expect(loadServiceRecord(files)).toEqual({ label: CUSTOM, generation: plistEnv(mac.text(CUSTOM))[SERVICE_GENERATION], state: "installed", programs: [PROGRAM] });
      expect(readFileSync(files.service, "utf8")).not.toMatch(new RegExp(`${SECRET}|wdb_`));
    }

    it.each([[[]], [["--local-only"]]])("removes the recorded service and says so (%j)", async (argv) => {
      await pairCustom();
      const t = setup();
      expect(await t.run("disconnect", ...argv)).toBe(0);
      expect(t.text()).toContain(`This Mac was paired with another WARDEN_SERVICE_PREFIX. Its bridge service is ${CUSTOM}, and not ${LABEL}.`);
      expect([mac.jobs.size, folder(), readdirSync(files.dir)]).toEqual([0, [], ["pause-generation"]]);
    });

    it("leaves the service of another install with the present label alone", async () => {
      await pairCustom();
      const theirs = installed("/another/home");
      expect(await setup().run("disconnect")).toBe(0);
      expect([mac.text(), mac.state(), folder(), existsSync(files.device)]).toEqual([theirs, "running", [`${LABEL}.plist`], false]);
    });

    it("changes nothing when this folder has a service with each of the two labels", async () => {
      await pairCustom();
      const second = installed();
      const count = mac.changes().length;
      await expect(setup().run("disconnect")).rejects.toThrow(/has two bridge services, my\.second\.bridge and dev\.warden\.bridge[\s\S]*the credentials stay on this Mac/);
      expect([mac.text(), existsSync(mac.plist(CUSTOM)), mac.changes().length, existsSync(files.device), isPaused(files)]).toEqual([second, true, count, true, true]);
    });

    it("does not trust the record when the recorded label belongs to another install", async () => {
      await pairCustom();
      mac.jobs.clear();
      const theirs = mac.text(CUSTOM).replace(home, "/another/home");
      writeFileSync(mac.plist(CUSTOM), theirs);
      expect(await setup().run("disconnect")).toBe(0);
      expect(mac.text(CUSTOM)).toBe(theirs);
    });

    it.each([["is not valid", () => writeFileSync(files.service, "{", { mode: 0o600 }), "bridge service record is not valid"], ["has a path as its label", () => writeFileSync(files.service, JSON.stringify({ version: 1, label: "../x.bridge", generation: "a" }), { mode: 0o600 }), "bridge service record is not valid"],
      ["is not readable", () => { disk.open = (path) => { if (path === files.service) throw broken("EIO"); }; }, "Warden cannot read the bridge service record file"]])("keeps everything when the record %s", async (_name, damage, message) => {
      await pairCustom();
      damage();
      await expect(setup().run("disconnect")).rejects.toThrow(message);
      expect([mac.state(CUSTOM), existsSync(mac.plist(CUSTOM)), existsSync(files.device), isPaused(files)]).toEqual(["not running", true, true, true]);
    });

    it("refuses a second service for the same folder, and works after a disconnect", async () => {
      await pairCustom();
      rmSync(files.device);
      const count = server.upgrades.length;
      await expect(setup().run("pair")).rejects.toThrow(`This Warden folder already has the bridge service ${CUSTOM}. Run warden bridge disconnect first.`);
      expect([server.upgrades.length, existsSync(files.device)]).toEqual([count, false]);
      expect(await setup().run("disconnect")).toBe(0);
      expect(await setup().run("pair")).toBe(0);
      expect(loadServiceRecord(files)!.label).toBe(LABEL);
      expect(folder()).toEqual([`${LABEL}.plist`]);
    });

    it("names the prefix for a new start when Hosted Warden does not confirm", async () => {
      await pairCustom();
      server.refuse = { status: 503 };
      const t = setup();
      expect(await t.run("disconnect")).toBe(1);
      expect(t.text()).toContain("then warden service start with WARDEN_SERVICE_PREFIX=my.second.");
    });
  });

  describe("after a pair that crashed", () => {
    const CUSTOM = "my.second.bridge";
    /** Runs a pair with another prefix, and brings back everything as it was at one moment of it. No code after a crash runs. The locks of a dead process do not count. */
    async function crash(moment: "the replacement of the plist" | "the bootstrap" | "the record") {
      const copy = join(root, "crashed");
      let job: ReturnType<typeof mac.jobs.get>;
      const agents = dirname(mac.plist());
      const take = () => {
        if (existsSync(copy)) return;
        mkdirSync(agents, { recursive: true });
        cpSync(files.dir, join(copy, "bridge"), { recursive: true });
        cpSync(agents, join(copy, "agents"), { recursive: true });
        job = mac.jobs.get(CUSTOM);
      };
      const run = mac.host.run!;
      if (moment === "the replacement of the plist") mac.host.run = (cmd, args, options) => { if (args[0] === "bootstrap") take(); return run(cmd, args, options); };
      else if (moment === "the bootstrap") mac.onLoad = take;
      else disk.open = (path) => { if (path.endsWith(`${CUSTOM}.log`)) take(); };
      vi.stubEnv("WARDEN_SERVICE_PREFIX", "my.second");
      expect(await setup().run("pair")).toBe(0);
      vi.stubEnv("WARDEN_SERVICE_PREFIX", undefined);
      mac.host.run = run;
      mac.onLoad = disk.open = undefined;
      for (const [from, to] of [["bridge", files.dir], ["agents", agents]] as const) { rmSync(to, { recursive: true }); cpSync(join(copy, from), to, { recursive: true }); }
      for (const path of [files.pairLock, files.serviceLock]) rmSync(path, { force: true });
      for (const name of folder()) if (!name.endsWith(".plist")) rmSync(join(agents, name));
      if (job) mac.jobs.set(CUSTOM, job); else mac.jobs.delete(CUSTOM);
      rmSync(copy, { recursive: true });
      expect(loadServiceRecord(files)).toMatchObject({ label: CUSTOM, state: "installing", programs: [PROGRAM] });
      expect([existsSync(mac.plist(CUSTOM)), mac.state(CUSTOM)]).toEqual([moment !== "the record", moment === "the bootstrap" ? "running" : undefined]);
      server.restore();
    }

    it.each([["the record", []], ["the replacement of the plist", []], ["the replacement of the plist", ["--local-only"]], ["the bootstrap", []], ["the bootstrap", ["--local-only"]]] as const)("right after %s, a disconnect with another prefix leaves nothing (%j)", async (moment, argv) => {
      await crash(moment);
      const t = setup();
      expect(await t.run("disconnect", ...argv)).toBe(0);
      if (moment !== "the record") expect(t.text()).toContain(`The last pair did not complete the installation of ${CUSTOM}.`);
      expect([mac.jobs.size, folder(), readdirSync(files.dir)]).toEqual([0, [], ["pause-generation"]]);
    });

    it("refuses a second service until a disconnect", async () => {
      await crash("the replacement of the plist");
      await expect(setup().run("pair")).rejects.toThrow("Run warden bridge disconnect first.");
      rmSync(files.device);
      await expect(setup().run("pair")).rejects.toThrow(`already has the bridge service ${CUSTOM}`);
    });
  });

  const EARLIER = { label: LABEL, generation: "first", state: "installed" as const, programs: [{ node: "/earlier/node", cli: paths.cli() }] };
  it.each([true, false])("a failed installation brings the earlier record and the earlier service back (with an earlier one: %s)", async (earlier) => {
    if (earlier) {
      saveServiceRecord(files, EARLIER);
      mkdirSync(dirname(mac.plist()), { recursive: true });
      // An earlier version of Node started the service.
      writeFileSync(mac.plist(), launchdPlist(spec({ args: ["/earlier/node", paths.cli(), "bridge", "start"], env: { [SERVICE_GENERATION]: "first" } }), "/log"));
      mac.jobs.set(LABEL, { ...jobOf(), args: ["/earlier/node", paths.cli(), "bridge", "start"] });
    }
    const before = present();
    const run = mac.host.run!;
    mac.host.run = (cmd, args, options) => args[0] === "bootstrap" && !readFileSync(args[2]!, "utf8").includes("/earlier/node") ? { status: 5 } : run(cmd, args, options);
    const t = setup();
    expect(await t.run("pair")).toBe(1);
    expect(t.text()).toContain("launchd could not load");
    expect([loadServiceRecord(files), present(), mac.jobs.get(LABEL)?.env[SERVICE_GENERATION]]).toEqual(earlier ? [EARLIER, before, "first"] : [null, null, undefined]);
  });

  it("keeps the record while the failed service can still run", async () => {
    mac.startup = "silent";
    mac.onLoad = () => { mac.fail.add("bootout"); };
    expect(await setup().run("pair")).toBe(1);
    expect(loadServiceRecord(files)).toMatchObject({ label: LABEL, state: "installing", generation: mac.jobs.get(LABEL)!.env[SERVICE_GENERATION] });
  });

  it("a pair that cannot record its service leaves no service", async () => {
    disk.rename = (_from, to) => { if (to === files.service) throw broken("ENOSPC"); };
    const t = setup();
    expect(await t.run("pair")).toBe(1);
    expect(t.text()).toContain("ENOSPC");
    expect([mac.jobs.size, present(), loadServiceRecord(files), mac.changes()]).toEqual([0, null, null, []]);
  });

  it("a pair that cannot complete the record of its service leaves no service", async () => {
    let writes = 0;
    disk.rename = (_from, to) => { if (to === files.service && ++writes > 1) throw broken("ENOSPC"); };
    const t = setup();
    expect(await t.run("pair")).toBe(1);
    expect(t.text()).toContain("ENOSPC");
    expect([mac.jobs.size, folder(), loadServiceRecord(files)]).toEqual([0, [], null]);
  });

  it("removes a service whose generation is not the recorded one, because it belongs to this folder", async () => {
    saveDevice(files, DEVICE);
    installed();
    saveServiceRecord(files, { label: LABEL, generation: "earlier", state: "installed", programs: [OLDER] });
    const t = setup();
    expect(await t.run("disconnect")).toBe(0);
    expect(t.text()).toContain(`The file of ${LABEL} is not the one from the last pair`);
    expect([mac.jobs.size, folder()]).toEqual([0, []]);
  });

  it.each([false, true])("a second disconnect ends the pause after a plist that Warden could not remove (owner paused: %s)", async (paused) => {
    expect(await setup().run("pair")).toBe(0);
    if (paused) setPaused(files, true);
    // The job is gone, and the folder of the plist is read-only when the removal comes.
    const fetch = (async (url: string, init?: RequestInit) => { const response = await server.fetch(url, init); chmodSync(dirname(mac.plist()), 0o500); return response; }) as typeof globalThis.fetch;
    try { await expect(setup({ fetch }).run("disconnect")).rejects.toThrow(); } finally { chmodSync(dirname(mac.plist()), 0o700); }
    expect([existsSync(files.device), existsSync(files.disconnecting), existsSync(mac.plist())]).toEqual([true, true, true]);
    expect(await setup().run("disconnect")).toBe(0);
    expect([existsSync(files.disconnecting), existsSync(mac.plist()), isPaused(files)]).toEqual([false, false, paused]);
    server.restore();
    if (paused) {
      await expect(setup().run("pair")).rejects.toThrow("The bridge is paused.");
      expect(await setup().run("resume")).toBe(0);
    }
    expect(await setup().run("pair")).toBe(0);
  });

  it("removes a service that stayed without a pair", async () => {
    installed();
    const t = setup();
    expect(await t.run("disconnect")).toBe(0);
    expect(t.text()).toBe("This Mac is not paired.\nThe bridge service is removed.");
    expect([mac.jobs.size, existsSync(mac.plist())]).toEqual([0, false]);
  });
});

describe("the service process", () => {
  it("removes itself when the server revokes the device, and ends with 0", async () => {
    saveDevice(files, DEVICE);
    installed();
    const t = service();
    await server.until(() => server.peers.length === 1);
    server.revoke();
    expect(await t.done).toBe(0);
    expect(existsSync(mac.plist())).toBe(false);
    // The process never waits for its own bootout, and the signal of the bootout does not change the exit code.
    expect(mac.detached).toEqual([[process.execPath, paths.cli(), "bridge", "finish-retirement", "first"]]);
    expect(mac.changes()).toEqual([]);
    expect(t.signals.eventNames()).toEqual([]);
    expect(readStatus(files)).toMatchObject({ state: "revoked", lastError: "BRIDGE_REVOKED" });
    expect(runningDaemon(files)).toBeNull();
    expect(t.text()).toContain("Hosted Warden does not accept this token.");
    // The owner sees the reason, and can pair again after a disconnect.
    const shown = setup();
    await shown.run("status", "--json");
    expect(JSON.parse(shown.text())).toMatchObject({ paired: true, state: "revoked" });
    // The other process unloads the job.
    expect(mac.state()).toBe("running");
    await runDetached();
    expect(mac.state()).toBeUndefined();
  });

  it("a delayed retirement never stops the service of a new pair", async () => {
    expect(await setup().run("pair")).toBe(0);
    mac.exit();
    const first = mac.jobs.get(LABEL)!.env[SERVICE_GENERATION];
    expect(first).toMatch(/^[a-f0-9]{32}$/);
    const t = service();
    await server.until(() => server.peers.length === 1);
    server.revoke();
    expect(await t.done).toBe(0);
    expect(mac.detached).toHaveLength(1);
    expect(await setup().run("disconnect")).toBe(0);
    server.restore();
    expect(await setup().run("pair")).toBe(0);
    const plist = mac.text();
    const job = mac.jobs.get(LABEL);
    expect(job!.env[SERVICE_GENERATION]).not.toBe(first);
    const changes = mac.changes();
    await runDetached();
    expect(mac.jobs.get(LABEL)).toBe(job);
    expect([mac.state(), mac.text(), mac.changes()]).toEqual(["running", plist, changes]);
  });

  it("a revoked device makes no connection after the next login, also when its plist stayed", async () => {
    expect(await setup().run("pair")).toBe(0);
    mac.exit();
    const first = service();
    await server.until(() => server.peers.length === 1);
    chmodSync(dirname(mac.plist()), 0o500);
    try {
      server.revoke();
      expect(await first.done).toBe(0);
      expect(first.text()).toContain("Warden could not remove the bridge service.");
      expect(statSync(files.revoked).mode & 0o777).toBe(0o600);
      // Not even a server that accepts the token again gets a connection.
      server.restore();
      const before = server.upgrades.length;
      mac.startup = "silent";
      rmSync(files.status);
      mac.login();
      expect(mac.state()).toBe("running");
      const next = service();
      expect(await next.done).toBe(0);
      expect(next.text()).toContain("Warden could not remove the bridge service.");
      expect(server.upgrades).toHaveLength(before);
    } finally { chmodSync(dirname(mac.plist()), 0o700); }
    // The login after that can remove the plist.
    mac.login();
    expect(await service().done).toBe(0);
    expect(existsSync(mac.plist())).toBe(false);
    // Only a new pair or a complete disconnect ends the record.
    expect(readRevocation(files, DEVICE).state).toBe("revoked");
    expect(await setup().run("disconnect")).toBe(0);
    expect(existsSync(files.revoked)).toBe(false);
  });

  it("a record of another device does not stop the service, a new device ends the record, and a damaged record stops it", async () => {
    saveDevice(files, DEVICE);
    saveRevoked(files, "f".repeat(32));
    expect(readRevocation(files, DEVICE).state).toBe("active");
    rmSync(files.device);
    saveDevice(files, DEVICE);
    expect(existsSync(files.revoked)).toBe(false);
    writeFileSync(files.revoked, "{", { mode: 0o600 });
    expect(await service().done).toBe(0);
    expect(server.upgrades).toHaveLength(0);
  });

  it.each([["UNSUPPORTED_VERSION", BRIDGE_CLOSE.unsupportedVersion], ["PROTOCOL_ERROR", BRIDGE_CLOSE.protocol]] as const)("%s ends the service with 0 and the foreground with 1, and a later start connects", async (error, code) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    for (const [mode, exit] of [["service", 0], ["foreground", 1]] as const) {
      const count = server.peers.length;
      const t = mode === "service" ? service() : (() => { const f = setup(); return { ...f, done: f.run("start") }; })();
      await server.until(() => server.peers.length === count + 1);
      server.peers.at(-1)!.socket.close(code);
      expect(await t.done).toBe(exit);
      expect(readStatus(files)).toMatchObject({ state: "offline", lastError: error });
      expect(t.text().includes("warden service start")).toBe(mode === "service");
    }
    expect([mac.text(), mac.changes()]).toEqual([plist, []]);
    // After the update, the service starts again and connects.
    const count = server.peers.length;
    const next = service();
    await server.until(() => server.peers.length === count + 1);
    await vi.waitFor(() => expect(readStatus(files)).toMatchObject({ state: "online", lastError: null }));
    next.signals.emit("SIGTERM");
    expect(await next.done).toBe(0);
  });

  it("leaves the service of another install alone when the server revokes the device", async () => {
    saveDevice(files, DEVICE);
    const theirs = installed("/another/home");
    server.revoke();
    expect(await service().done).toBe(0);
    expect(mac.text()).toBe(theirs);
    expect(mac.detached).toEqual([]);
  });

  it("still ends with 0 when it cannot remove its plist", async () => {
    saveDevice(files, DEVICE);
    installed();
    server.revoke();
    chmodSync(dirname(mac.plist()), 0o500);
    try {
      const t = service();
      expect(await t.done).toBe(0);
      expect(t.text()).toContain("Warden could not remove the bridge service.");
    } finally { chmodSync(dirname(mac.plist()), 0o700); }
  });

  it.each([["service", 0], ["foreground", 1]] as const)("a replaced %s process ends with %i and keeps the plist", async (mode, code) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    const t = mode === "service" ? service() : (() => { const s = setup(); return { ...s, done: s.run("start") }; })();
    await server.until(() => server.peers.length === 1);
    server.peers[0]!.socket.close(BRIDGE_CLOSE.replaced);
    expect(await t.done).toBe(code);
    expect(t.text()).toContain("Another bridge process uses this device now.");
    expect(server.upgrades).toHaveLength(1);
    expect(mac.text()).toBe(plist);
    expect([mac.changes(), mac.detached]).toEqual([[], []]);
  });

  it.each([["service", "EIO"], ["service", "EMFILE"], ["service", "EACCES"], ["service", "EPERM"], ["foreground", "EIO"]] as const)("a %s process that cannot read its lock (%s) stops, and names no other process", async (mode, code) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    const t = mode === "service" ? service() : (() => { const s = setup(); return { ...s, done: s.run("start") }; })();
    await server.until(() => server.peers.length === 1);
    await vi.waitFor(() => expect(readStatus(files)?.state).toBe("online"));
    // One error of the periodic check. Each later read works.
    let left = 1;
    disk.open = (path) => { if (path === files.lock && left-- > 0) throw broken(code); };
    const message = "Warden cannot read the bridge lock file.";
    if (mode === "service" && (code === "EACCES" || code === "EPERM")) {
      // A new start meets the same problem.
      expect(await t.done).toBe(0);
      expect(t.text()).toContain(message);
      expect(t.text()).toContain("Correct the problem, then run warden service start.");
    } else await expect(t.done).rejects.toMatchObject({ message: expect.stringContaining(message), cause: { code } });
    expect(t.text()).not.toContain("Another bridge process");
    await server.until(() => server.closes.length === 1);
    expect([server.upgrades.length, mac.text(), mac.changes(), runningDaemon(files), existsSync(files.lock)]).toEqual([1, plist, [], null, false]);
    // The start by launchd works again.
    const next = service();
    await server.until(() => server.peers.length === 2);
    next.signals.emit("SIGTERM");
    expect(await next.done).toBe(0);
  });

  /** The record of one pair. A daemon that cannot prove its lock writes it. */
  const isMarker = (path: string) => /\/(revoked|replaced)\.([a-f0-9]{24}|[a-f0-9]{32})$/.test(path);
  const markers = () => readdirSync(files.dir).filter((name) => isMarker(`/${name}`));
  /** From the moment at which the server ends the connection, the next reads of the daemon lock fail. The last status is the first one that meets them. */
  function failingLock(reads: number, marker = true): BridgeCommandDeps {
    return { connect: (url, options) => {
      const socket = server.connect(url, options);
      // The client adds its own listener after this one, so no other read comes in between.
      socket.on("close", () => { let left = reads; disk.open = (path) => { if ((path === files.lock && left-- > 0) || (!marker && isMarker(path))) throw broken("EIO"); }; });
      if (!marker) disk.link = (_from, to) => { if (isMarker(to)) throw broken("EIO"); };
      return socket;
    } };
  }
  // Without the marker, not even the record of this pair reaches the disk.
  const terminal = ["service", "foreground"].flatMap((mode) => ([[1, true], [Infinity, true], [Infinity, false]] as const).map(([reads, marker]) => [mode, reads, marker] as const));

  it.each(terminal)("a replaced %s process stays replaced when its last status cannot read the lock (%s failed reads, marker: %s)", async (mode, reads, marker) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    const t = mode === "service" ? service(failingLock(reads, marker)) : (() => { const s = setup({}, failingLock(reads, marker)); return { ...s, done: s.run("start") }; })();
    await server.until(() => server.peers.length === 1);
    server.peers[0]!.socket.close(BRIDGE_CLOSE.replaced);
    expect(await t.done).toBe(mode === "service" ? 0 : 1);
    expect(t.text()).toContain("Another bridge process uses this device now.");
    // Without a record, the service loses its file, so the next login starts nothing.
    expect(readRevocation(files, DEVICE).state).toBe(marker ? "replaced" : "active");
    expect(t.text().includes("Caution: Warden could not save that another process uses this device.")).toBe(!marker);
    expect(markers()).toEqual(marker && reads !== 1 ? [`replaced.${DEVICE.deviceId}`] : []);
    expect([server.upgrades.length, present(), existsSync(files.lock)]).toEqual([1, marker ? plist : null, reads !== 1]);
  });

  it.each(terminal)("a revoked %s process stays revoked when its last status cannot read the lock (%s failed reads, marker: %s)", async (mode, reads, marker) => {
    saveDevice(files, DEVICE);
    installed();
    const t = mode === "service" ? service(failingLock(reads, marker)) : (() => { const s = setup({}, failingLock(reads, marker)); return { ...s, done: s.run("start") }; })();
    await server.until(() => server.peers.length === 1);
    server.revoke();
    expect(await t.done).toBe(mode === "service" ? 0 : 1);
    expect(t.text()).toContain("Hosted Warden does not accept this token.");
    // Without a record, each process removes the service file, so launchd starts nothing.
    expect(readRevocation(files, DEVICE).state).toBe(marker ? "revoked" : "active");
    expect(t.text().includes("Caution: Warden could not save the revocation")).toBe(!marker);
    expect(t.text().includes("so the next login does not start it")).toBe(mode === "foreground" && !marker);
    expect(t.text()).not.toContain("This Mac stays paired");
    expect([server.upgrades.length, existsSync(mac.plist())]).toEqual([1, mode === "foreground" && marker]);
    // The next login starts only a service that has a file.
    mac.startup = "silent";
    mac.login();
    if (mac.state() === "running") expect(await service().done).toBe(0);
    expect(server.upgrades).toHaveLength(1);
  });

  /** The server ends the device while this process stops after an error of its lock. The close of the server crosses with the one of this process. */
  function crossing(code: number, stop: () => void): BridgeCommandDeps {
    return { connect: (url, options) => {
      const socket = server.connect(url, options);
      const close = socket.close.bind(socket);
      socket.close = ((own?: number, data?: string) => { if (own === BRIDGE_CLOSE.normal) server.peers[0]!.socket.close(code); else close(own, data); }) as typeof socket.close;
      socket.on("message", () => setImmediate(stop));
      return socket;
    } };
  }
  const ends = [["revoked", BRIDGE_CLOSE.revoked], ["replaced", BRIDGE_CLOSE.replaced]] as const;

  // 5 reads: the whole first check of the end fails. 6 reads: the next status meets an error too. The release reads the lock again.
  const recovered = ["service", "foreground"].flatMap((mode) => ends.flatMap(([state, code]) => [5, 6, 8].map((reads) => [mode, state, reads, code] as const)));
  it.each(recovered)("a %s process that is %s saves the record before it releases a lock that it can read again (%s failed reads), and the next login does not connect", async (mode, state, reads, code) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    const deps = failingLock(reads);
    const t = mode === "service" ? service(deps) : (() => { const s = setup({}, deps); return { ...s, done: s.run("start") }; })();
    await server.until(() => server.peers.length === 1);
    // The daemon still has its lock when it saves the record.
    const locked: boolean[] = [];
    disk.rename = (_from, to) => { if (to === files[state]) locked.push(existsSync(files.lock)); };
    server.peers[0]!.socket.close(code);
    expect(await t.done).toBe(mode === "service" ? 0 : 1);
    expect([locked, existsSync(files.lock), readRevocation(files, DEVICE).state]).toEqual([[true], false, state]);
    expect(t.text()).not.toContain("Caution");
    expect(present()).toBe(mode === "service" && state === "revoked" ? null : plist);
    // The plist can still be there at the next login.
    installed();
    mac.startup = "silent";
    mac.login();
    expect(mac.state()).toBe("running");
    expect(await service().done).toBe(0);
    expect(server.upgrades).toHaveLength(1);
  });

  it.each(ends)("a foreground process that is %s and lost its lock to another process changes no file and keeps the service", async (_state, code) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    const theirs = JSON.stringify({ pid: process.pid, started: "now", nonce: "theirs" });
    const t = setup({}, failingLock(5));
    const done = t.run("start");
    await server.until(() => server.peers.length === 1);
    writeFileSync(files.lock, theirs, { mode: 0o600 });
    server.peers[0]!.socket.close(code);
    expect(await done).toBe(1);
    expect([readFileSync(files.lock, "utf8"), readRevocation(files, DEVICE).state, mac.text()]).toEqual([theirs, "active", plist]);
    expect(t.text()).not.toContain("Caution");
  });

  it.each([true, false])("a revoked foreground process that cannot read its lock keeps the service of another device (marker: %s)", async (marker) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    const other = "f".repeat(32);
    const deps = failingLock(Infinity, marker);
    const t = setup({}, deps);
    const done = t.run("start");
    await server.until(() => server.peers.length === 1);
    // Another pair completes before the removal of the service file.
    rmSync(files.device);
    saveDevice(files, { ...DEVICE, deviceId: other, token: DEVICE.token.replace(DEVICE.deviceId, other) });
    server.peers[0]!.socket.close(BRIDGE_CLOSE.revoked);
    expect(await done).toBe(1);
    expect(t.text().includes("Caution: Warden could not save the revocation")).toBe(!marker);
    expect([mac.text(), readRevocation(files, { deviceId: other }).state]).toEqual([plist, "active"]);
  });

  /** The owner logs in again, and the plist is still there. */
  async function nextLogin() {
    disk.open = disk.link = undefined;
    if (!existsSync(mac.plist())) installed();
    mac.startup = "silent";
    mac.login();
    expect(mac.state()).toBe("running");
    expect(await service().done).toBe(0);
  }

  // EIO: one fault of the disk affects the lock and the device. EMFILE: no file of the bridge folder opens.
  const faults = ["service", "foreground"].flatMap((mode) => ends.flatMap(([state, code]) => (["EIO", "EMFILE"] as const).map((fault) => [mode, state, fault, code] as const)));
  it.each(faults)("a %s process that is %s while %s stops each read of its lock and its device never connects again by itself", async (mode, state, fault, code) => {
    const device = { ...DEVICE, pairId: newPairId() };
    saveDevice(files, device);
    installed();
    let reads = 0;
    const deps: BridgeCommandDeps = { connect: (url, options) => {
      const socket = server.connect(url, options);
      socket.on("close", () => { disk.open = (path) => { if (path === files.lock) reads++; if (path === files.lock || path === files.device || (fault === "EMFILE" && dirname(path) === files.dir)) throw broken(fault); }; });
      return socket;
    } };
    const t = mode === "service" ? service(deps) : (() => { const s = setup({}, deps); return { ...s, done: s.run("start") }; })();
    await server.until(() => server.peers.length === 1);
    server.peers[0]!.socket.close(code);
    expect(await t.done).toBe(mode === "service" ? 0 : 1);
    expect(reads).toBeGreaterThanOrEqual(11);
    expect([markers(), t.text().includes("Caution")]).toEqual([[`${state}.${device.pairId}`], false]);
    await nextLogin();
    expect(server.upgrades).toHaveLength(1);
  });

  it.each(ends.flatMap(([state, code]) => [11, Infinity].map((count) => [state, count, code] as const)))("a service that is %s while a stop command holds the lock of its label, after %s failed reads of its lock, never connects again by itself", async (state, count, code) => {
    const device = { ...DEVICE, pairId: newPairId() };
    saveDevice(files, device);
    const plist = installed();
    let reads = 0;
    const lock = takeServiceLock(LABEL, mac.userHome);
    try {
      const t: ReturnType<typeof service> = service(crossing(code, () => {
        disk.open = (path) => { if (path === files.lock && reads++ < count) throw broken("EIO"); };
        t.signals.emit("SIGTERM");
      }));
      expect(await t.done).toBe(0);
      expect(t.text()).not.toContain("Caution");
    } finally { lock.release(); }
    expect(reads).toBeGreaterThanOrEqual(11);
    expect([mac.text(), markers()]).toEqual([plist, [`${state}.${device.pairId}`]]);
    await nextLogin();
    expect(server.upgrades).toHaveLength(1);
  });

  it.each(ends)("a marker of an earlier pair that is %s does not stop a new pair, and a disconnect removes it", async (state) => {
    const earlier = { ...DEVICE, pairId: newPairId() };
    saveDevice(files, earlier);
    expect(markEnd(files, state, earlier)).toBe(true);
    expect(readRevocation(files, earlier).state).toBe(state);
    rmSync(files.device);
    // The same device pairs again. Its pair ID is another one.
    expect(await setup().run("pair")).toBe(0);
    expect(markers()).toEqual([]);
    const pair = loadDevice(files, false)!;
    expect(pair.pairId).not.toBe(earlier.pairId);
    // The daemon of the earlier pair writes late.
    expect(markEnd(files, state, earlier)).toBe(true);
    expect(readRevocation(files, pair).state).toBe("active");
    mac.exit();
    const count = server.peers.length;
    const next = service();
    await server.until(() => server.peers.length === count + 1);
    next.signals.emit("SIGTERM");
    expect(await next.done).toBe(0);
    expect(await setup().run("disconnect")).toBe(0);
    expect(markers()).toEqual([]);
  });

  it.each(["service", "foreground"])("a start of the %s by the owner ends the marker of a replacement, and never the one of a revocation", async (mode) => {
    const device = { ...DEVICE, pairId: newPairId() };
    saveDevice(files, device);
    installed(home, false);
    expect(markEnd(files, "replaced", device)).toBe(true);
    expect([statSync(join(files.dir, markers()[0]!)).mode & 0o777, readFileSync(join(files.dir, markers()[0]!), "utf8")]).toEqual([0o600, ""]);
    mac.startup = "silent";
    const start = async () => { if (mode === "service") expect(await startBridgeService(LABEL, home, false, mac.host)).toBe(true); };
    await start();
    const signals = new EventEmitter();
    const done = mode === "service" ? service({ signals }).done : setup({}, { signals }).run("start");
    cleanups.push(async () => { signals.emit("SIGTERM"); await done.catch(() => {}); });
    await server.until(() => server.peers.length === 1);
    expect(markers()).toEqual([]);
    signals.emit("SIGTERM");
    expect(await done).toBe(0);
    expect(markEnd(files, "revoked", device)).toBe(true);
    mac.jobs.clear();
    await start();
    expect(await (mode === "service" ? service().done : setup().run("start"))).toBe(mode === "service" ? 0 : 1);
    expect([markers(), server.upgrades.length]).toEqual([[`revoked.${device.pairId}`], 1]);
  });

  it.each(ends)("a marker of %s that nobody can check stops the connection and keeps the service", async (state) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    disk.lstat = (path) => { if (path === `${files[state]}.${DEVICE.deviceId}`) throw broken("EIO"); };
    expect(readRevocation(files, DEVICE).state).toBe("unreadable");
    await expect(service().done).rejects.toThrow("Warden cannot read the bridge");
    expect([server.upgrades.length, mac.text()]).toEqual([0, plist]);
  });

  it("a pair ID that is not valid makes the device file not valid", () => {
    saveDevice(files, { ...DEVICE, pairId: "../device.json" });
    expect(() => loadDevice(files, false)).toThrow("The bridge device file is not valid.");
  });

  it.each(ends)("a service that is %s while one lock error stops it ends with 0", async (state, code) => {
    saveDevice(files, DEVICE);
    installed();
    let left = 1;
    const t = service(crossing(code, () => { disk.open = (path) => { if (path === files.lock && left-- > 0) throw broken("EIO"); }; }));
    expect(await t.done).toBe(0);
    expect(left).toBeLessThan(1);
    expect(t.text()).toContain(state === "revoked" ? "Hosted Warden does not accept this token." : "Another bridge process uses this device now.");
    expect([server.upgrades.length, readRevocation(files, DEVICE).state, existsSync(mac.plist())]).toEqual([1, state, state !== "revoked"]);
  });

  const localErrors = [["PROTOCOL_ERROR", "not JSON"], ["UNSUPPORTED_VERSION", JSON.stringify({ v: 2, type: "pong" })]] as const;
  it.each(localErrors.flatMap(([error, message]) => ends.map(([state, code]) => [error, state, message, code] as const)))("after %s, a service that is %s during the close saves the record, and the next login does not connect", async (_error, state, message, code) => {
    saveDevice(files, DEVICE);
    installed();
    const t = service();
    await server.until(() => server.peers.length === 1);
    await vi.waitFor(() => expect(readStatus(files)?.state).toBe("online"));
    server.peers[0]!.socket.send(message);
    server.peers[0]!.socket.close(code);
    expect(await t.done).toBe(0);
    expect(readRevocation(files, DEVICE).state).toBe(state);
    expect(readStatus(files)).toMatchObject({ state, lastError: state === "revoked" ? "BRIDGE_REVOKED" : "BRIDGE_REPLACED" });
    // The plist can still be there at the next login.
    installed();
    expect(await service().done).toBe(0);
    expect(server.upgrades).toHaveLength(1);
  });

  it.each(ends)("a service that is %s while launchd stops it ends with 0 and does not wait for the lock of its label", async (state, code) => {
    saveDevice(files, DEVICE);
    installed();
    const lock = takeServiceLock(LABEL, mac.userHome);
    try {
      const t: ReturnType<typeof service> = service(crossing(code, () => { t.signals.emit("SIGTERM"); }));
      expect(await t.done).toBe(0);
      expect(readRevocation(files, DEVICE).state).toBe(state);
      expect([mac.changes(), mac.detached]).toEqual([[], []]);
    } finally { lock.release(); }
  });

  it.each(ends)("a service that is %s while it cannot release the pair lock ends with 0, and reports the lock", async (state, code) => {
    saveDevice(files, DEVICE);
    installed();
    disk.open = (path) => { if (path === files.pairLock) throw broken("EIO"); };
    // The server ends the device while the daemon stops because of the failed release.
    const early: BridgeCommandDeps = { connect: () => { const socket = Object.assign(new EventEmitter(), { readyState: 1, close: () => { setImmediate(() => socket.emit("close", code)); }, terminate: () => {}, send: () => {} }); return socket as never; } };
    const t = service(early);
    expect(await t.done).toBe(0);
    expect(t.text()).toContain("Warden cannot release the lock bridge/pair.lock.");
    expect(t.text()).toContain(state === "revoked" ? "Hosted Warden does not accept this token." : "Another bridge process uses this device now.");
  });

  const moments = ends.flatMap(([state, code]) => (["before", "after"] as const).map((moment) => [moment, state, code] as const));
  it.each(moments)("a process that stops right %s the rename of the record of %s never connects again by itself", async (moment, state, code) => {
    saveDevice(files, DEVICE);
    installed();
    const copy = join(root, "stopped");
    const record = files[state];
    // The files are the ones that a killed process leaves. After the rename, the first write is the one of the status.
    disk.rename = (_from, to) => { if ((moment === "before" ? to === record : to !== record && existsSync(record)) && !existsSync(copy)) cpSync(files.dir, copy, { recursive: true }); };
    const said: boolean[] = [];
    const t = service();
    await server.until(() => server.peers.length === 1);
    await vi.waitFor(() => expect(readStatus(files)?.state).toBe("online"));
    const text = t.text();
    server.peers[0]!.socket.close(code);
    await vi.waitFor(() => { said.push(t.text() === text || existsSync(record)); expect(existsSync(copy)).toBe(true); });
    expect(await t.done).toBe(0);
    expect(new Set(said)).toEqual(new Set([true]));
    disk.rename = undefined;
    rmSync(files.dir, { recursive: true });
    cpSync(copy, files.dir, { recursive: true });
    rmSync(files.lock, { force: true });
    const left = () => readdirSync(files.dir).filter((name) => /^(revoked|replaced)/.test(name));
    const [name, ...others] = left();
    expect([others, name]).toEqual([[], moment === "after" ? state : expect.stringMatching(new RegExp(`^${state}\\.[a-f0-9]{16}\\.tmp$`))]);
    // The status was not saved yet.
    expect(readStatus(files)?.state).toBe("online");
    const shown = setup();
    await shown.run("status", "--json");
    expect(JSON.parse(shown.text())).toMatchObject({ state, lastError: state === "revoked" ? "BRIDGE_REVOKED" : "BRIDGE_REPLACED" });
    installed();
    const again = service();
    expect(await again.done).toBe(0);
    expect(server.upgrades).toHaveLength(1);
    expect(existsSync(mac.plist())).toBe(state === "replaced");
    expect(left()).toEqual([name]);
    // A start by the owner ends only a replacement.
    const signals = new EventEmitter();
    const own = setup({}, { signals }).run("start");
    cleanups.push(async () => { signals.emit("SIGTERM"); await own.catch(() => {}); });
    if (state === "revoked") expect([await own, server.upgrades.length, left()]).toEqual([1, 1, [name]]);
    else {
      await server.until(() => server.peers.length === 2);
      expect(left()).toEqual([]);
      signals.emit("SIGTERM");
      expect(await own).toBe(0);
    }
    // A complete disconnect leaves no record.
    server.restore();
    expect(await setup().run("disconnect")).toBe(0);
    expect(left()).toEqual([]);
  });

  it.each(ends)("an incomplete record of %s that comes after the first check stops the connection under the daemon lock", async (state) => {
    saveDevice(files, DEVICE);
    const reader = fakeWhatsApp().local;
    const temporary = `${files[state]}.${"a".repeat(16)}.tmp`;
    const t = service({ whatsapp: () => { writeFileSync(temporary, "", { mode: 0o600 }); return reader; } });
    expect(await t.done).toBe(0);
    expect([server.upgrades.length, readStatus(files)?.state, existsSync(temporary)]).toEqual([0, state, true]);
  });

  it("the end of a replacement removes no file of a revocation, and a revocation wins", () => {
    saveDevice(files, DEVICE);
    saveRevoked(files, DEVICE.deviceId);
    saveReplaced(files, DEVICE.deviceId);
    const [revoked, replaced] = [files.revoked, files.replaced].map((path) => `${path}.${"a".repeat(16)}.tmp`) as [string, string];
    for (const path of [revoked, replaced]) writeFileSync(path, "", { mode: 0o600 });
    expect(readRevocation(files, DEVICE).state).toBe("revoked");
    clearReplaced(files, DEVICE);
    expect([files.revoked, revoked, files.replaced, replaced].map((path) => existsSync(path))).toEqual([true, true, false, false]);
    expect(readRevocation(files, DEVICE).state).toBe("revoked");
  });

  it("an error of the rename never loses a revocation, also when the token cannot go away", async () => {
    saveDevice(files, DEVICE);
    installed();
    disk.rename = (_from, to) => { if (to === files.revoked) { chmodSync(files.device, 0o400); chmodSync(files.dir, 0o500); throw broken("EIO"); } };
    try { expect(recordRevoked(files, DEVICE.deviceId)).toBe("saved"); } finally { chmodSync(files.dir, 0o700); }
    disk.rename = undefined;
    expect([loadDevice(files, false), existsSync(files.revoked), readRevocation(files, DEVICE).state]).toEqual([DEVICE, false, "revoked"]);
    expect(await service().done).toBe(0);
    expect(await setup().run("start")).toBe(1);
    expect(server.upgrades).toHaveLength(0);
  });

  it("a revocation that comes while the owner starts a replaced service stays", async () => {
    saveDevice(files, DEVICE);
    installed(home, false);
    saveReplaced(files, DEVICE.deviceId);
    mac.startup = "silent";
    // The start command found no revocation. Before it removes the replacement, another start ends that one, connects, and is revoked.
    let [checked, crossed] = [false, false];
    disk.open = (path) => { if (path === files.revoked) checked = true; };
    disk.lstat = (path) => {
      if (path !== files.dir || !checked || crossed) return;
      crossed = true;
      clearReplaced(files, DEVICE);
      saveRevoked(files, DEVICE.deviceId);
    };
    expect(await startBridgeService(LABEL, home, false, mac.host)).toBe(true);
    disk.open = disk.lstat = undefined;
    expect([crossed, readRevocation(files, DEVICE).state, existsSync(files.replaced)]).toEqual([true, "revoked", false]);
    expect(await service().done).toBe(0);
    expect(server.upgrades).toHaveLength(0);
  });

  describe("when Warden cannot save a replacement", () => {
    /** Neither the record nor its fallback reaches the disk. */
    const failBoth = () => { let left = 2; disk.open = (path) => { if ((path.startsWith(`${files.replaced}.`)) && left-- > 0) throw broken("EIO"); }; };
    /** Starts the bridge, and the server gives its device to another process. */
    async function replaced(mode: string) {
      failBoth();
      const t = mode === "service" ? service() : (() => { const s = setup(); return { ...s, done: s.run("start") }; })();
      await server.until(() => server.peers.length === 1);
      server.peers[0]!.socket.close(BRIDGE_CLOSE.replaced);
      return t;
    }
    /** The owner logs in again. launchd starts only a service that has a file. */
    async function login() {
      mac.startup = "silent";
      mac.login();
      if (mac.state() === "running") expect(await service().done).toBe(0);
    }

    it.each([["service", 0], ["foreground", 1]] as const)("a %s process ends with %i, the next login does not connect, and the owner can start the bridge again", async (mode, code) => {
      saveDevice(files, DEVICE);
      installed();
      const t = await replaced(mode);
      expect(await t.done).toBe(code);
      expect(t.text()).toContain("Caution: Warden could not save that another process uses this device.");
      expect(t.text()).toContain("Warden removed the file of the bridge service, so the next login does not start it.");
      expect([existsSync(mac.plist()), mac.changes(), mac.detached]).toEqual([false, [], []]);
      await login();
      expect([mac.jobs.size, server.upgrades.length, loadDevice(files, false)]).toEqual([0, 1, DEVICE]);
      const signals = new EventEmitter();
      const own = setup({}, { signals }).run("start");
      cleanups.push(async () => { signals.emit("SIGTERM"); await own.catch(() => {}); });
      await server.until(() => server.peers.length === 2);
      signals.emit("SIGTERM");
      expect(await own).toBe(0);
    });

    it("the owner can start the loaded job before the next login", async () => {
      saveDevice(files, DEVICE);
      installed();
      const t = await replaced("service");
      expect(await t.done).toBe(0);
      mac.exit();
      const run = mac.host.run!;
      const started: string[][] = [];
      mac.host.run = (cmd, args, options) => { if (args[0] !== "kickstart") return run(cmd, args, options); started.push(args); return { status: 0 }; };
      expect(await startBridgeService(LABEL, home, false, mac.host)).toBe(true);
      expect(started).toEqual([["kickstart", `gui/${process.getuid!()}/${LABEL}`]]);
      const next = service();
      await server.until(() => server.peers.length === 2);
      next.signals.emit("SIGTERM");
      expect(await next.done).toBe(0);
    });

    it("reports a service file that it cannot remove either, and still ends with 0", async () => {
      saveDevice(files, DEVICE);
      const plist = installed();
      chmodSync(dirname(mac.plist()), 0o500);
      try {
        const t = await replaced("service");
        expect(await t.done).toBe(0);
        expect(t.text()).toContain("Caution: Warden could not remove the file of the bridge service. The next login can start the service");
        expect(t.text()).toContain(`Delete ${mac.plist()}, or run warden bridge disconnect.`);
      } finally { chmodSync(dirname(mac.plist()), 0o700); }
      expect([mac.text(), loadDevice(files, false)]).toEqual([plist, DEVICE]);
    });

    it("does not connect at any login while the disk refuses new records, also when the service file stays", async () => {
      saveDevice(files, DEVICE);
      const plist = installed();
      chmodSync(dirname(mac.plist()), 0o500);
      try {
        const t = service();
        await server.until(() => server.peers.length === 1);
        // From here on, each new record fails. The locks still work, so they do not stop the next start.
        disk.open = (path) => { if (dirname(path) === files.dir && /\/(replaced|revoked|write-check)\./.test(path)) throw broken("EIO"); };
        server.peers[0]!.socket.close(BRIDGE_CLOSE.replaced);
        expect(await t.done).toBe(0);
        expect(t.text()).toContain("Caution: Warden could not remove the file of the bridge service.");
        expect(readRevocation(files, DEVICE).state).toBe("active");
        for (let count = 0; count < 2; count++) {
          await login();
          expect([mac.state(), mac.text(), server.upgrades.length]).toEqual(["running", plist, 1]);
        }
      } finally { chmodSync(dirname(mac.plist()), 0o700); }
      // The remaining limit: after the disk works again, nothing on this Mac knows of the replacement.
      disk.open = undefined;
      mac.login();
      const next = service();
      await server.until(() => server.peers.length === 2);
      next.signals.emit("SIGTERM");
      expect(await next.done).toBe(0);
    });

    it.each([true, false])("a service that launchd stops does not wait for the lock of its label (another command has it: %s)", async (busy) => {
      saveDevice(files, DEVICE);
      installed();
      failBoth();
      const lock = busy ? takeServiceLock(LABEL, mac.userHome) : undefined;
      try {
        const t: ReturnType<typeof service> = service(crossing(BRIDGE_CLOSE.replaced, () => { t.signals.emit("SIGTERM"); }));
        expect(await t.done).toBe(0);
        expect(t.text().includes("Caution: Warden could not remove the file of the bridge service.")).toBe(busy);
        expect([existsSync(mac.plist()), t.signals.eventNames()]).toEqual([busy, []]);
      } finally { lock?.release(); }
    });

    it.each<[string, RegExp, (fail: () => void) => void]>([
      ["the rename", /^replaced\.[a-f0-9]{16}\.tmp$/, (fail) => { disk.rename = (_from, to) => { if (to === files.replaced) fail(); }; }],
      ["the first write", /^replaced\.fallback$/, (fail) => { disk.open = (path) => { if (/\/replaced\.[a-f0-9]{16}\.tmp$/.test(path)) fail(); }; }],
    ])("one error of %s during a stop of the service still keeps the next login from a connection", async (_name, record, arm) => {
      saveDevice(files, DEVICE);
      const plist = installed();
      let failed = 0;
      arm(() => { if (failed++ === 0) throw broken("EIO"); });
      const left = () => readdirSync(files.dir).filter((name) => name.startsWith("replaced"));
      // The stop command holds this lock until the process ends.
      const lock = takeServiceLock(LABEL, mac.userHome);
      try {
        const t: ReturnType<typeof service> = service(crossing(BRIDGE_CLOSE.replaced, () => { t.signals.emit("SIGTERM"); }));
        expect(await t.done).toBe(0);
        expect(t.text()).not.toContain("Caution");
      } finally { lock.release(); }
      expect([failed, mac.text(), left()]).toEqual([1, plist, [expect.stringMatching(record)]]);
      await login();
      expect([mac.state(), server.upgrades.length, readRevocation(files, DEVICE).state]).toEqual(["running", 1, "replaced"]);
      const shown = setup();
      await shown.run("status", "--json");
      expect(JSON.parse(shown.text())).toMatchObject({ state: "replaced", lastError: "BRIDGE_REPLACED" });
      // The owner can start the service again, and that start ends the record.
      mac.exit();
      const run = mac.host.run!;
      mac.host.run = (cmd, args, options) => args[0] === "kickstart" ? { status: 0 } : run(cmd, args, options);
      expect(await startBridgeService(LABEL, home, false, mac.host)).toBe(true);
      expect(left()).toEqual([]);
      const next = service();
      await server.until(() => server.peers.length === 2);
      next.signals.emit("SIGTERM");
      expect(await next.done).toBe(0);
    });

    it.each(["bridge start", "disconnect", "pair"])("%s removes the fallback record", async (command) => {
      saveDevice(files, DEVICE);
      disk.open = (path) => { if (/\/replaced\.[a-f0-9]{16}\.tmp$/.test(path)) throw broken("EIO"); };
      saveReplaced(files, DEVICE.deviceId);
      disk.open = undefined;
      const fallback = files.replacedFallback;
      expect([statSync(fallback).mode & 0o777, existsSync(files.replaced), readRevocation(files, DEVICE).state]).toEqual([0o600, false, "replaced"]);
      if (command === "disconnect") expect(await setup().run("disconnect")).toBe(0);
      else if (command === "pair") { rmSync(files.device); expect(await setup().run("pair")).toBe(0); }
      else {
        const signals = new EventEmitter();
        const done = setup({}, { signals }).run("start");
        cleanups.push(async () => { signals.emit("SIGTERM"); await done.catch(() => {}); });
        await server.until(() => server.peers.length === 1);
        signals.emit("SIGTERM");
        expect(await done).toBe(0);
      }
      expect(existsSync(fallback)).toBe(false);
    });

    it("removes the file of the recorded service when the terminal has another prefix", async () => {
      vi.stubEnv("WARDEN_SERVICE_PREFIX", "my.second");
      expect(await setup().run("pair")).toBe(0);
      mac.exit("my.second.bridge");
      vi.stubEnv("WARDEN_SERVICE_PREFIX", undefined);
      const count = server.peers.length;
      failBoth();
      const own = setup();
      const done = own.run("start");
      await server.until(() => server.peers.length === count + 1);
      server.peers.at(-1)!.socket.close(BRIDGE_CLOSE.replaced);
      expect(await done).toBe(1);
      expect(folder()).toEqual([]);
    });

    it("keeps the service of another install and the one of a new pair", async () => {
      saveDevice(files, DEVICE);
      const theirs = installed("/another/home");
      const t = await replaced("foreground");
      expect(await t.done).toBe(1);
      expect([mac.text(), t.text().includes("Warden removed the file")]).toEqual([theirs, false]);
      const ours = installed();
      expect(await disarmBridge(LABEL, home, { deviceId: "f".repeat(32) }, mac.host)).toBe(false);
      expect(mac.text()).toBe(ours);
    });

    const [older, newer] = [newPairId(), newPairId()];
    it.each<[string, string | undefined, string | undefined]>([
      ["both pairs have a pair ID", older, newer], ["only the newer pair has a pair ID", undefined, newer], ["only the older pair has a pair ID", older, undefined],
    ])("a late removal by an older pair keeps the service of a newer pair of the same device (%s)", async (_name, before, after) => {
      const pairOf = (pairId?: string) => ({ ...DEVICE, ...(pairId ? { pairId } : {}) });
      saveDevice(files, pairOf(before));
      installed();
      // The process of the older pair waits for this lock, before it can remove the service file.
      const lock = takeServiceLock(LABEL, mac.userHome);
      let plist: string;
      let t: Awaited<ReturnType<typeof replaced>>;
      try {
        t = await replaced("foreground");
        await vi.waitFor(() => expect(t.text()).toContain("Caution: Warden could not save that another process uses this device."));
        rmSync(files.device);
        saveDevice(files, pairOf(after));
        plist = installed();
      } finally { lock.release(); }
      expect(await t.done).toBe(1);
      expect([mac.text(), t.text().includes("Warden removed the file")]).toEqual([plist, false]);
      expect(await disarmBridge(LABEL, home, pairOf(before), mac.host)).toBe(false);
      expect(mac.text()).toBe(plist);
      // The newer pair itself can still remove its own file.
      expect(await disarmBridge(LABEL, home, pairOf(after), mac.host)).toBe(true);
      expect(existsSync(mac.plist())).toBe(false);
    });
  });

  it.each(["service", "foreground"])("the owner can start a replaced %s again", async (mode) => {
    saveDevice(files, DEVICE);
    installed(home, false);
    saveReplaced(files, DEVICE.deviceId);
    expect(await service().done).toBe(0);
    mac.startup = "silent";
    if (mode === "service") expect(await startBridgeService(LABEL, home, false, mac.host)).toBe(true);
    const signals = new EventEmitter();
    const t = mode === "service" ? service() : (() => { const s = setup({}, { signals }); const done = s.run("start"); cleanups.push(async () => { signals.emit("SIGTERM"); await done.catch(() => {}); }); return { ...s, signals, done }; })();
    await server.until(() => server.peers.length === 1);
    expect(readRevocation(files, DEVICE).state).toBe("active");
    t.signals.emit("SIGTERM");
    expect(await t.done).toBe(0);
  });

  it("a start of the service by the owner keeps the record of a revocation", async () => {
    saveDevice(files, DEVICE);
    installed(home, false);
    saveRevoked(files, DEVICE.deviceId);
    mac.startup = "silent";
    await startBridgeService(LABEL, home, false, mac.host);
    expect(readRevocation(files, DEVICE).state).toBe("revoked");
  });

  it("a replacement between the check of a service start and its daemon lock stops the connection", async () => {
    saveDevice(files, DEVICE);
    const reader = fakeWhatsApp().local;
    const t = service({ whatsapp: () => { saveReplaced(files, DEVICE.deviceId); return reader; } });
    expect(await t.done).toBe(0);
    expect(t.text()).toContain("Another bridge process uses this device now.");
    expect(server.upgrades).toHaveLength(0);
  });

  it("the status shows a pair that completes during the check of the reader", async () => {
    const t = setup();
    t.source.available.mockImplementationOnce(async () => { saveDevice(files, DEVICE); return true; });
    expect(await t.run("status", "--json")).toBe(0);
    expect(JSON.parse(t.text())).toMatchObject({ paired: true, device: DEVICE.label, state: "offline" });
  });

  it("the status says revoked when the daemon could not save its last status", async () => {
    saveDevice(files, DEVICE);
    const t = service();
    await server.until(() => server.peers.length === 1);
    await vi.waitFor(() => expect(readStatus(files)?.state).toBe("online"));
    disk.rename = (_from, to) => { if (to === files.status) throw broken("EIO"); };
    server.revoke();
    expect(await t.done).toBe(0);
    expect(readStatus(files)?.state).toBe("online");
    const shown = setup();
    await shown.run("status");
    expect(shown.text()).toMatch(/State: +revoked/);
    expect(shown.text()).toContain("Hosted Warden does not accept this token.");
    writeFileSync(files.revoked, "{", { mode: 0o600 });
    const doubt = setup();
    await doubt.run("status");
    expect(doubt.text()).toMatch(/State: +unknown/);
    expect(doubt.text()).toContain("The bridge revocation file is not valid");
  });

  it("starts again after a read error of the configuration, and stops when it does not exist", async () => {
    saveDevice(files, DEVICE);
    const config = join(home, "config.yaml");
    const whatsapp = () => { loadConfig(); return fakeWhatsApp().local; };
    const failure = Object.assign(broken("EIO"), { errno: -5 });
    disk.read = (path) => { if (path === config) throw failure; };
    await expect(service({ whatsapp }).done).rejects.toBe(failure);
    disk.read = undefined;
    const t = service({ whatsapp });
    expect(await t.done).toBe(0);
    expect(t.text()).toContain("Config not found");
    expect(server.upgrades).toHaveLength(0);
  });

  it("reports a daemon lock that it cannot release", async () => {
    saveDevice(files, DEVICE);
    const t = service();
    await server.until(() => server.peers.length === 1);
    disk.open = (path) => { if (path === files.lock) throw broken("EIO"); };
    t.signals.emit("SIGTERM");
    expect(await t.done).toBe(0);
    expect(t.text()).toContain("Warden cannot release the lock bridge/daemon.lock.");
  });

  it("a failed release of a lock never hides the first error, and each lock is still released", async () => {
    const lock = { release: vi.fn(() => { throw new Error("release failed"); }) };
    const first = new BridgeSetupError("work failed");
    await expect(holdLock(lock, () => { throw first; })).rejects.toBe(first);
    expect(first.message).toBe("work failed release failed");
    await expect(holdLock(lock, () => 0)).rejects.toThrow(/^release failed$/);
    saveDevice(files, DEVICE);
    disk.open = (path) => { if (path === files.pairLock || path === files.serviceLock) throw broken("EIO"); };
    const failure = await setup().run("disconnect", "--local-only").then(() => "", (error: Error) => error.message);
    expect(failure).toContain("bridge/pair.lock");
    expect(failure).toContain("bridge/service.lock");
    // The lock of the folder is free again.
    takeFolderLock(home, mac.userHome).release();
  });

  it("the status never takes a saved status that nobody can read for an absent one", async () => {
    saveDevice(files, DEVICE);
    disk.open = (path) => { if (path === files.status) throw broken("EIO"); };
    const t = setup();
    expect(await t.run("status")).toBe(0);
    expect(t.text()).toMatch(/State: +unknown/);
    expect(t.text()).toMatch(/Last connected: +unknown/);
    expect(t.text()).toContain("Warden cannot read the saved status of the bridge.");
  });

  it("a local disconnect that fails after the removal of the token still names the token in Hosted Warden", async () => {
    saveDevice(files, DEVICE);
    mkdirSync(files.status);
    const t = setup();
    await expect(t.run("disconnect", "--local-only")).rejects.toThrow();
    expect(existsSync(files.device)).toBe(false);
    expect(t.text()).toContain("Caution: the token can still be valid in Hosted Warden.");
  });

  it("a disconnect works after a start that read its pair lock only at the second attempt", async () => {
    saveDevice(files, DEVICE);
    let left = 1;
    disk.open = (path) => { if (path === files.pairLock && left-- > 0) throw broken("EIO"); };
    const t = service();
    await server.until(() => server.peers.length === 1);
    expect([left < 1, existsSync(files.pairLock)]).toEqual([true, false]);
    deliver(t.signals);
    expect(await setup().run("disconnect")).toBe(0);
    expect(await t.done).toBe(0);
    expect(existsSync(files.device)).toBe(false);
  });

  it.each(["service", "foreground"])("a %s start that cannot release the pair lock stops its daemon and fails", async (mode) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    disk.open = (path) => { if (path === files.pairLock) throw broken("EIO"); };
    await expect(mode === "service" ? service().done : setup().run("start")).rejects.toThrow("Warden cannot release the lock bridge/pair.lock. Warden cannot read the bridge lock file.");
    expect([runningDaemon(files), server.peers.length, mac.text(), existsSync(files.device)]).toEqual([null, 0, plist, true]);
  });

  it("a lock that is gone is no replacement, so launchd starts the service again", async () => {
    saveDevice(files, DEVICE);
    const t = service();
    await server.until(() => server.peers.length === 1);
    rmSync(files.lock);
    await expect(t.done).rejects.toThrow("The lock bridge/daemon.lock is gone.");
  });

  it("a service that launchd stops ends with 0, also when its lock is gone before its end", async () => {
    saveDevice(files, DEVICE);
    const t = service();
    await server.until(() => server.peers.length === 1);
    t.signals.emit("SIGTERM");
    rmSync(files.lock);
    expect(await t.done).toBe(0);
    expect(t.text()).not.toContain("Another bridge process");
  });

  it("a revoked foreground process still ends with 1 and changes no service", async () => {
    saveDevice(files, DEVICE);
    const plist = installed();
    server.revoke();
    expect(await setup().run("start")).toBe(1);
    expect(mac.text()).toBe(plist);
    expect([mac.changes(), mac.detached]).toEqual([[], []]);
  });

  it("ends with 0 without a pair, and when another bridge process runs", async () => {
    const unpaired = service();
    expect(await unpaired.done).toBe(0);
    expect(unpaired.text()).toBe("This Mac is not paired. The bridge service stops.");
    expect(existsSync(files.dir)).toBe(false);
    saveDevice(files, DEVICE);
    const lock = takeLock(files);
    try {
      const second = service();
      expect(await second.done).toBe(0);
      expect(second.text()).toContain("The bridge runs already.");
      expect(lock.check().state).toBe("held");
      await expect(setup().run("start")).rejects.toThrow("runs already");
    } finally { lock.release(); }
    expect(server.upgrades).toHaveLength(0);
  });

  it.each(["service", "foreground"])("a revocation between the check of a %s start and its daemon lock stops the connection", async (mode) => {
    saveDevice(files, DEVICE);
    const reader = fakeWhatsApp().local;
    // The daemon before this one saves the record while this start already passed its first check.
    const whatsapp = () => { saveRevoked(files, DEVICE.deviceId); return reader; };
    const t = mode === "service" ? service({ whatsapp }) : (() => { const f = setup({}, { whatsapp }); return { ...f, done: f.run("start") }; })();
    expect(await t.done).toBe(mode === "service" ? 0 : 1);
    expect(t.text()).toContain("Hosted Warden does not accept this token.");
    expect(server.upgrades).toHaveLength(0);
    expect(readStatus(files)).toMatchObject({ state: "revoked", lastError: "BRIDGE_REVOKED" });
    expect([runningDaemon(files), existsSync(files.lock)]).toEqual([null, false]);
  });

  const drops = ["removes", "empties"].flatMap((change) => ["service", "foreground"].map((mode) => [change, mode] as const));
  it.each(drops)("a daemon that %s its revoked token before it gives its lock away stops the next %s start", async (change, mode) => {
    saveDevice(files, DEVICE);
    const reader = fakeWhatsApp().local;
    const earlier = takeLock(files);
    // This start has the token in memory already, and the earlier daemon cannot save the revocation.
    const whatsapp = () => {
      expect(readFileSync(files.device, "utf8")).toContain(DEVICE.deviceId);
      if (change === "empties") chmodSync(files.dir, 0o500);
      try { expect(dropRevokedToken(files)).toBe(true); } finally { chmodSync(files.dir, 0o700); }
      expect(existsSync(files.device)).toBe(change === "empties");
      earlier.release();
      return reader;
    };
    const message = change === "removes" ? "The pair of this Mac changed while the bridge started." : "The bridge device file is not valid.";
    if (mode === "service") {
      const t = service({ whatsapp });
      expect(await t.done).toBe(0);
      expect(t.text()).toContain(message);
    } else await expect(setup({}, { whatsapp }).run("start")).rejects.toThrow(message);
    expect(server.upgrades).toHaveLength(0);
    expect([existsSync(files.lock), existsSync(files.pairLock), existsSync(files.status)]).toEqual([false, false, false]);
  });

  it("a start does not use its copy of a token that another pair replaced", async () => {
    saveDevice(files, DEVICE);
    const reader = fakeWhatsApp().local;
    const id = "f".repeat(32);
    const whatsapp = () => { rmSync(files.device); saveDevice(files, { ...DEVICE, deviceId: id, token: TOKEN.replace(DEVICE.deviceId, id) }); return reader; };
    await expect(setup({}, { whatsapp }).run("start")).rejects.toThrow("The pair of this Mac changed");
    expect(server.upgrades).toHaveLength(0);
  });

  it("a revoked service that waits for the lock of its label ends when launchd stops it", async () => {
    saveDevice(files, DEVICE);
    installed();
    server.revoke();
    const plist = mac.text();
    const lock = takeServiceLock(LABEL, mac.userHome);
    const t = service();
    try {
      await vi.waitFor(() => expect(t.text()).toContain("Hosted Warden does not accept this token."));
      expect(t.signals.listenerCount("SIGTERM")).toBe(1);
      t.signals.emit("SIGTERM");
      expect(await t.done).toBe(0);
      expect(t.signals.eventNames()).toEqual([]);
    } finally { lock.release(); }
    // The command is over, so the free lock starts no late work. A wait would look for the lock each millisecond.
    const said = t.text();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([mac.text(), mac.state(), mac.detached, mac.changes(), t.text()]).toEqual([plist, "running", [], [], said]);
    expect(folder()).toEqual([`${LABEL}.plist`]);
  });

  it("an abort ends the wait for the lock of the label, and the work never runs", async () => {
    installed();
    const lock = takeServiceLock(LABEL, mac.userHome);
    const stop = new AbortController();
    // Without the abort, the wait would sleep for a minute here.
    const waits = expect(retireBridgeService(LABEL, home, "first", ["finish"], { ...mac.host, pollMs: 60_000 }, stop.signal)).rejects.toThrow("aborted");
    stop.abort();
    await waits;
    lock.release();
    await expect(retireBridgeService(LABEL, home, "first", ["finish"], mac.host, stop.signal)).rejects.toThrow("aborted");
    expect([mac.state(), mac.detached, existsSync(mac.plist())]).toEqual(["running", [], true]);
  });

  /** Nothing here proves a revocation. The code of the system error decides whether launchd starts the service again. */
  const doubts: [string, () => void, boolean][] = [
    ["EMFILE", () => { disk.open = (path) => { if (path === files.revoked) throw broken("EMFILE"); }; }, true],
    ["EIO", () => { disk.open = (path) => { if (path === files.revoked) throw broken("EIO"); }; }, true],
    ["EACCES", () => { disk.open = (path) => { if (path === files.revoked) throw broken("EACCES"); }; }, false],
    ["text that is not JSON", () => writeFileSync(files.revoked, "{", { mode: 0o600 }), false],
    ["another version", () => writeFileSync(files.revoked, JSON.stringify({ version: 2, deviceId: DEVICE.deviceId }), { mode: 0o600 }), false],
    ["null", () => writeFileSync(files.revoked, "null", { mode: 0o600 }), false],
    ["an empty file", () => writeFileSync(files.revoked, "", { mode: 0o600 }), false],
    ["an empty device ID", () => saveRevoked(files, ""), false],
    ["a device ID that is not valid", () => saveRevoked(files, "not-an-id"), false],
    ["a device ID in capital letters", () => saveRevoked(files, DEVICE.deviceId.toUpperCase().replace(/^./, "A")), false],
  ];
  it.each(doubts)("a revocation record that gives %s stops the connection and never removes the service", async (_name, damage, again) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    damage();
    expect(readRevocation(files, DEVICE).state).toBe("unreadable");
    const t = service();
    // An error that can pass gives an exit code that is not 0, so launchd starts the service again.
    if (again) await expect(t.done).rejects.toThrow("Warden cannot read the bridge revocation file.");
    else {
      expect(await t.done).toBe(0);
      expect(t.text()).toContain("Correct the problem, then run warden service start.");
    }
    await expect(setup().run("start")).rejects.toThrow(/bridge revocation file/);
    expect(t.text()).not.toContain("does not accept this token");
    expect([server.upgrades.length, mac.text(), mac.state(), mac.detached, mac.changes(), runningDaemon(files)]).toEqual([0, plist, "running", [], [], null]);
    // The next start connects with the same pair.
    disk.open = undefined;
    rmSync(files.revoked, { force: true });
    const next = service();
    await server.until(() => server.peers.length === 1);
    next.signals.emit("SIGTERM");
    expect(await next.done).toBe(0);
  });

  it.each(["service", "foreground"])("an error at the second read of the revocation record, under the daemon lock, stops a %s start", async (mode) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    const reader = fakeWhatsApp().local;
    const whatsapp = () => { disk.open = (path) => { if (path === files.revoked) throw broken("EIO"); }; return reader; };
    await expect(mode === "service" ? service({ whatsapp }).done : setup({}, { whatsapp }).run("start")).rejects.toThrow("Warden cannot read the bridge revocation file.");
    expect([server.upgrades.length, mac.text(), mac.detached, existsSync(files.lock), existsSync(files.pairLock)]).toEqual([0, plist, [], false, false]);
  });

  const damages: [string, string, (() => void) | null, BridgeCommandDeps][] = [
    ["a damaged device file", "The bridge device file is not valid.", () => writeFileSync(files.device, "{"), {}],
    ["open modes of the device file", "The bridge device file must belong to this user", () => chmodSync(files.device, 0o644), {}],
    ["open modes of the bridge folder", "The bridge folder must be a real folder", () => chmodSync(files.dir, 0o755), {}],
    ["a device file that nobody can read", "Warden cannot read the bridge device file.", () => chmodSync(files.device, 0), {}],
    ["a server that the configuration does not allow", "The bridge connects only to", () => { rmSync(files.device); saveDevice(files, { ...DEVICE, origin: STAGING }); }, {}],
    ["a damaged daemon lock", "The bridge lock file is not valid.", () => writeFileSync(files.lock, "{", { mode: 0o600 }), {}],
    ["a configuration that is not valid", "Config not found", null, { whatsapp: () => { throw new Error("Config not found"); } }],
    ["a configuration that nobody can read", "EACCES", null, { whatsapp: () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES", errno: -13 }); } }],
  ];
  it.each(damages)("%s ends the service with 0 and a reason, and the foreground with an error", async (_name, message, damage, deps) => {
    saveDevice(files, DEVICE);
    const plist = installed();
    damage?.();
    const t = service(deps);
    expect(await t.done).toBe(0);
    expect(t.text()).toContain(message);
    expect(t.text()).toContain("Correct the problem, then run warden service start.");
    await expect(setup({}, deps).run("start")).rejects.toThrow(message);
    expect(server.upgrades).toHaveLength(0);
    expect([mac.text(), mac.changes(), existsSync(files.pairLock)]).toEqual([plist, [], false]);
  });

  it.each([["pair", "EPERM"], ["pair", "EROFS"], ["daemon", "EACCES"], ["daemon", "ENOTDIR"]])("a %s lock that the system refuses with %s ends the service with 0", async (name, code) => {
    saveDevice(files, DEVICE);
    disk.link = (_from, to) => { if (to === (name === "pair" ? files.pairLock : files.lock)) throw broken(code); };
    const t = service();
    expect(await t.done).toBe(0);
    expect(t.text()).toContain(`Warden cannot create the lock bridge/${name}.lock.`);
    expect(t.text()).toContain("Correct the problem, then run warden service start.");
    const failure = await setup().run("start").then(() => undefined, (error: Error) => error);
    expect(failure).toMatchObject({ message: `Warden cannot create the lock bridge/${name}.lock.`, cause: { code } });
    expect(server.upgrades).toHaveLength(0);
  });

  it.each(["EPERM", "EACCES", "EROFS", "ENOTDIR"])("a process check that the system refuses with %s ends the service with 0, and the foreground with an error", async (code) => {
    saveDevice(files, DEVICE);
    ps.fails = () => broken(code);
    const t = service();
    expect(await t.done).toBe(0);
    expect(t.text()).toContain("Warden cannot check the bridge process.");
    expect(t.text()).toContain("Correct the problem, then run warden service start.");
    // Each wrapper keeps its cause.
    await expect(setup().run("start")).rejects.toMatchObject({ message: "Warden cannot check the bridge process.", cause: { cause: { code } } });
    expect(server.upgrades).toHaveLength(0);
  });

  it.each(["EAGAIN", "EMFILE", "ETIMEDOUT"])("starts again after a process check that failed with %s", async (code) => {
    saveDevice(files, DEVICE);
    ps.fails = () => broken(code);
    await expect(service().done).rejects.toThrow("Warden cannot check the bridge process.");
    ps.fails = undefined;
    const t = service();
    await server.until(() => server.peers.length === 1);
    t.signals.emit("SIGTERM");
    expect(await t.done).toBe(0);
  });

  it("finds a permanent error at each depth, and ends on a cause that points back", () => {
    const wrap = (cause: unknown, depth: number): unknown => depth ? wrap(new Error("wrapped", { cause }), depth - 1) : cause;
    for (const depth of [0, 1, 5]) expect([isLasting(wrap(broken("EPERM"), depth)), isLasting(wrap(broken("ENOSPC"), depth))]).toEqual([true, false]);
    const circle = new Error("circle");
    circle.cause = circle;
    expect([isLasting(circle), isLasting(undefined), isLasting("EPERM")]).toEqual([false, false, false]);
  });

  describe("the write check before the service connects", () => {
    const checks = () => readdirSync(files.dir).filter((name) => name.startsWith("write-check"));
    const isCheck = (path: string) => path.startsWith(files.writeCheck);

    it.each<[string, string, () => void]>([
      ["the new file", "EIO", () => { disk.open = (path) => { if (isCheck(path)) throw broken("EIO"); }; }],
      ["the write to the disk", "ENOSPC", () => { disk.sync = () => { throw broken("ENOSPC"); }; }],
      ["the rename", "EROFS", () => { disk.rename = (_from, to) => { if (isCheck(to)) throw broken("EROFS"); }; }],
    ])("an error of %s (%s) ends the service with 0 and without a connection, and keeps the pair and the service", async (_name, _code, arm) => {
      saveDevice(files, DEVICE);
      const plist = installed();
      arm();
      const t = service();
      expect(await t.done).toBe(0);
      expect(t.text()).toContain("Warden cannot write in the bridge folder, so the bridge service does not connect.");
      expect(t.text()).toContain("Correct the problem, then run warden service start.");
      expect([server.upgrades.length, checks(), existsSync(files.lock), existsSync(files.pairLock)]).toEqual([0, [], false, false]);
      expect([loadDevice(files, false), mac.text(), mac.changes(), readRevocation(files, DEVICE).state]).toEqual([DEVICE, plist, [], "active"]);
      // The disk works again, so the next start connects.
      disk.open = disk.sync = disk.rename = undefined;
      const next = service();
      await server.until(() => server.peers.length === 1);
      next.signals.emit("SIGTERM");
      expect(await next.done).toBe(0);
    });

    it("runs at each login before the connection, and leaves no file", async () => {
      saveDevice(files, DEVICE);
      installed();
      // A start that stopped in the middle of the check left this file.
      writeFileSync(files.writeCheck, "", { mode: 0o600 });
      mac.startup = "silent";
      for (let login = 1; login <= 2; login++) {
        mac.login();
        const connected: number[] = [];
        disk.sync = () => { connected.push(server.upgrades.length); };
        const t = service();
        await server.until(() => server.peers.length === login);
        expect([connected, checks()]).toEqual([[login - 1], []]);
        t.signals.emit("SIGTERM");
        expect(await t.done).toBe(0);
      }
    });

    it("still removes the service of a revoked device while the disk refuses each write", async () => {
      saveDevice(files, DEVICE);
      installed();
      saveRevoked(files, DEVICE.deviceId);
      disk.sync = () => { throw broken("EIO"); };
      expect(await service().done).toBe(0);
      expect([existsSync(mac.plist()), server.upgrades.length]).toEqual([false, 0]);
    });

    it("does not stop a bridge that the owner starts in a terminal", async () => {
      saveDevice(files, DEVICE);
      disk.sync = () => { throw broken("EIO"); };
      const signals = new EventEmitter();
      const done = setup({}, { signals }).run("start");
      cleanups.push(async () => { signals.emit("SIGTERM"); await done.catch(() => {}); });
      await server.until(() => server.peers.length === 1);
      signals.emit("SIGTERM");
      expect(await done).toBe(0);
    });
  });

  it("starts again after a lock that a full disk refused", async () => {
    saveDevice(files, DEVICE);
    disk.link = () => { throw broken("ENOSPC"); };
    await expect(service().done).rejects.toThrow("Warden cannot create the lock");
  });

  it.each([["a process that ended", 0], ["a process that runs", 1]] as const)("a recovery file of %s ends the service with 0 only when the owner must repair it", async (_name, runs) => {
    saveDevice(files, DEVICE);
    const owner = (started: string) => JSON.stringify({ pid: process.pid, started, nonce: "old" });
    writeFileSync(files.pairLock, owner("earlier"), { mode: 0o600 });
    writeFileSync(`${files.pairLock}.recovery`, owner(runs ? processStart(process.pid)! : "earlier"), { mode: 0o600 });
    const t = service();
    if (runs) return void await expect(t.done).rejects.toThrow("Another process holds the lock.");
    expect(await t.done).toBe(0);
    expect(t.text()).toContain("delete bridge/pair.lock.recovery");
  }, 30_000);

  it("starts again after an error of the system that can pass", async () => {
    saveDevice(files, DEVICE);
    const whatsapp = () => { throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE", errno: -24 }); };
    await expect(service({ whatsapp }).done).rejects.toThrow("EMFILE");
  });

  it("starts again after an error that can pass", async () => {
    saveDevice(files, DEVICE);
    const lock = takePairLock(files);
    // Exit code 1: launchd tries again, and the other command has ended by then.
    try { await expect(service().done).rejects.toThrow("Another warden bridge pair, start or disconnect command runs"); } finally { lock.release(); }
  });

  it("the real command ends with 0 when launchd runs it without a pair", async () => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "bridge", "start"],
      { env: { ...process.env, HOME: mac.userHome, WARDEN_HOME: home, WARDEN_BRIDGE_SERVICE: "1", PATH: "/nonexistent" }, stdio: "ignore" });
    // The bridge needs macOS, so another system refuses the command.
    expect((await once(child, "exit"))[0]).toBe(process.platform === "darwin" ? 0 : 1);
  }, 30_000);

  it("obeys pause and resume, shows its status, and keeps a second process out", async () => {
    expect(await setup().run("pair")).toBe(0);
    mac.exit();
    mac.jobs.get(LABEL)!.state = "running";
    const t = service();
    await server.until(() => server.peers.length === 1);
    const kill = deliver(t.signals);
    const read = async () => { const s = setup(); await s.run("status", "--json"); return JSON.parse(s.text()) as Record<string, unknown>; };
    try {
      await vi.waitFor(async () => expect(await read()).toMatchObject({ paired: true, state: "online" }));
      expect(Object.keys(await read())).toEqual(["paired", "device", "origin", "state", "reader", "lastConnectedAt", "lastError"]);
      await expect(setup().run("start")).rejects.toThrow("runs already");
      expect(await setup().run("pause")).toBe(0);
      expect(kill).toHaveBeenCalledWith(process.pid, "SIGUSR2");
      await server.until(() => server.closes.includes(4003));
      expect((await read())["state"]).toBe("paused");
      expect(await setup().run("resume")).toBe(0);
      await server.until(() => server.peers.length === 2);
      t.signals.emit("SIGTERM");
    } finally { kill.mockRestore(); }
    expect(await t.done).toBe(0);
    // A pause does not touch the service.
    expect(mac.state()).toBe("running");
    expect(t.text()).not.toContain("Ctrl+C");
  });
});

describe("WARDEN_BRIDGE_DISABLED in two processes", () => {
  /** A bridge that runs with one value of the variable, and commands that run with another one. */
  async function both(daemon: string | undefined, terminal: string | undefined) {
    saveDevice(files, DEVICE);
    installed();
    vi.stubEnv("WARDEN_BRIDGE_DISABLED", daemon);
    const t = service();
    vi.stubEnv("WARDEN_BRIDGE_DISABLED", terminal);
    await vi.waitFor(() => expect(readStatus(files)?.state).toBe(daemon ? "paused" : "online"));
    const kill = deliver(t.signals);
    const command = async (...argv: string[]) => { const s = setup(); expect(await s.run(...argv)).toBe(0); return s.text(); };
    return { command, end: async () => { t.signals.emit("SIGTERM"); try { expect(await t.done).toBe(0); } finally { kill.mockRestore(); } } };
  }

  it("a test that fails before its end leaves no mock and no daemon", async () => {
    const kill = process.kill;
    await both(undefined, undefined);
    expect([process.kill === kill, runningDaemon(files)]).toEqual([false, process.pid]);
    // The same as afterEach, without a call of end().
    await cleanUp();
    expect([process.kill === kill, runningDaemon(files)]).toEqual([true, null]);
  });

  it("a value in the terminal never says that the service stays paused", async () => {
    const { command, end } = await both(undefined, "1");
    expect(JSON.parse(await command("status", "--json"))).toMatchObject({ state: "online" });
    expect(await command("status")).toMatch(/State: +online\n[\s\S]*in this terminal pauses only a bridge that you start here/);
    await command("pause");
    expect(JSON.parse(await command("status", "--json"))).toMatchObject({ state: "paused" });
    const count = server.peers.length;
    expect(await command("resume")).toBe("The bridge can connect again.\nWARDEN_BRIDGE_DISABLED=1 in this terminal pauses only a bridge that you start here. It does not pause the background service.");
    await server.until(() => server.peers.length === count + 1);
    await end();
    // No process runs now, and the next one does not have the variable of this terminal.
    expect(JSON.parse(await command("status", "--json"))).toMatchObject({ state: "offline" });
    expect(await command("resume")).toContain("The bridge can connect again.");
  });

  it.each([undefined, "1"])("a value in the service keeps it paused after a resume (terminal: %s)", async (terminal) => {
    const { command, end } = await both("1", terminal);
    expect(await command("status")).toMatch(/State: +paused\n[\s\S]*The bridge process runs with WARDEN_BRIDGE_DISABLED=1/);
    await command("pause");
    const text = await command("resume");
    expect(text).toContain("The pause flag is removed. The bridge process runs with WARDEN_BRIDGE_DISABLED=1, so it stays paused.");
    expect(text).not.toContain("can connect again");
    expect(server.upgrades).toHaveLength(0);
    await end();
  });

  const old = (change: object = {}) => ({ deviceId: DEVICE.deviceId, pid: process.pid, state: "paused" as const, lastConnectedAt: null, lastError: null, updatedAt: new Date().toISOString(), disabled: true, ...change });
  it.each([["another device", { deviceId: "f".repeat(32), lock: "now" }], ["an earlier daemon with the same process ID", { lock: "earlier" }], ["a daemon without a nonce", {}], ["a daemon that saves nothing more", { updatedAt: new Date(Date.now() - 600_000).toISOString(), lock: "now" }]])("the status of %s never says that the bridge is paused", async (_name, change) => {
    saveDevice(files, DEVICE);
    const lock = takeLock(files);
    saveStatus(files, old({ ...change, ...("lock" in change && change.lock === "now" ? { lock: lock.nonce } : {}) }));
    const kill = deliver(new EventEmitter());
    try {
      const t = setup();
      expect(await t.run("status")).toBe(0);
      expect(t.text()).toMatch(/State: +unknown\n/);
      expect(t.text()).toContain("Warden cannot verify whether its environment pauses it.");
      const json = setup();
      await json.run("status", "--json");
      expect(JSON.parse(json.text())).toMatchObject({ state: "unknown" });
      const resumed = setup();
      expect(await resumed.run("resume")).toBe(0);
      expect(resumed.text()).toContain("The pause flag is removed. A bridge process runs, but Warden cannot verify");
      expect(resumed.text()).not.toMatch(/stays paused|can connect again/);
      // The flag of the owner is certain.
      expect(await setup().run("pause")).toBe(0);
      const paused = setup();
      await paused.run("status", "--json");
      expect(JSON.parse(paused.text())).toMatchObject({ state: "paused" });
    } finally { lock.release(); kill.mockRestore(); }
  });

  it("a status that the daemon could not save after a resume never says that the bridge is paused", async () => {
    const { command, end } = await both(undefined, undefined);
    const state = async () => (JSON.parse(await command("status", "--json")) as { state: string }).state;
    await command("pause");
    await vi.waitFor(() => expect(readStatus(files)?.state).toBe("paused"));
    expect(await state()).toBe("paused");
    // From here on, the daemon cannot save its status.
    disk.rename = (_from, to) => { if (to === files.status) throw broken("ENOSPC"); };
    const count = server.peers.length;
    await command("resume");
    await server.until(() => server.peers.length === count + 1);
    expect([readStatus(files)?.state, isPaused(files)]).toEqual(["paused", false]);
    expect(await state()).toBe("unknown");
    expect(await command("status")).toMatch(/State: +unknown\n/);
    // The next status that the daemon saves is good again.
    disk.rename = undefined;
    await command("pause");
    await vi.waitFor(() => expect(server.closes.length).toBeGreaterThan(1));
    await command("resume");
    await vi.waitFor(async () => expect(await state()).toBe("online"));
    await end();
  });

  it.each([["paused", true, "unknown"], ["paused", false, "unknown"], ["online", true, "online"], ["online", false, "unknown"], ["connecting", false, "unknown"]] as const)("a saved %s without a pause flag (same pause generation: %s) shows %s", async (saved, same, shown) => {
    saveDevice(files, DEVICE);
    setPaused(files, true);
    const before = pauseGeneration(files);
    setPaused(files, false);
    const lock = takeLock(files);
    try {
      saveStatus(files, old({ state: saved, disabled: false, lock: lock.nonce, pause: same ? pauseGeneration(files) : before }));
      const t = setup();
      await t.run("status", "--json");
      expect(JSON.parse(t.text())).toMatchObject({ state: shown });
    } finally { lock.release(); }
  });

  const MESSAGE = "The bridge is paused. Run warden bridge resume.";
  /** The status of a daemon that is online, and that had a pause before. */
  async function shown(fails: () => void, change: object = {}) {
    const lock = takeLock(files);
    try {
      saveStatus(files, old({ state: "online", disabled: false, lock: lock.nonce, pause: pauseGeneration(files), lastError: "BRIDGE_PAUSED", ...change }));
      const [json, text] = [setup(), setup()];
      fails();
      expect(await json.run("status", "--json")).toBe(0);
      fails();
      expect(await text.run("status")).toBe(0);
      return { json: JSON.parse(json.text()) as { state: string; lastError: string | null }, text: text.text() };
    } finally { disk.open = disk.lstat = undefined; lock.release(); }
  }
  /** The first use of this file fails, and each later one works. */
  const once = (hook: "open" | "lstat", path: () => string, code: string) => () => { let left = 1; disk[hook] = (used) => { if (used === path() && left-- > 0) throw broken(code); }; };

  it.each<[string, () => void]>([
    ["the generation gives EIO once", once("open", () => files.generation, "EIO")],
    ["the generation gives EMFILE once", once("open", () => files.generation, "EMFILE")],
    ["the flag of the owner gives EIO", once("lstat", () => files.paused, "EIO")],
    ["the flag of a disconnect gives EIO", once("lstat", () => files.disconnecting, "EIO")],
    ["the server pause gives EIO", once("open", () => files.serverPause, "EIO")],
  ])("the status is unknown, and never paused, when %s", async (_name, fails) => {
    saveDevice(files, DEVICE);
    for (const paused of [false, true]) {
      setPaused(files, paused);
      const { json, text } = await shown(fails);
      expect(json).toMatchObject({ state: "unknown", lastError: null });
      expect(text).toBe(`State:           unknown\nDevice:          Test Mac\nServer:          https://app.salvorsecurity.com\nWhatsApp reader: available\nLast connected:  never\nLast error:      none\n`
        + "Warden cannot verify the pause controls of the bridge. Run warden bridge status again. If the state stays unknown, run warden bridge pause to stop all access, or warden bridge resume to permit it.");
      // Without an error, the same files give a certain answer.
      expect((await shown(() => {})).json.state).toBe(paused ? "paused" : "online");
    }
  });

  it("the daemon still stops access when it cannot read a pause control", () => {
    saveDevice(files, DEVICE);
    once("open", () => files.generation, "EIO")();
    expect(isPaused(files)).toBe(true);
    once("open", () => files.generation, "EIO")();
    expect(readPause(files).check).toBe("unknown");
    expect(readPause(files).check).toBe("absent");
  });

  it("a flag without a generation, and a generation that changes during the check, prove no pause", async () => {
    saveDevice(files, DEVICE);
    setPaused(files, true);
    let resumed = false;
    disk.lstat = (path) => { if (path === files.disconnecting && !resumed) { resumed = true; setPaused(files, false); } };
    expect(readPause(files).check).toBe("unknown");
    disk.lstat = undefined;
    setPaused(files, true);
    rmSync(files.generation);
    expect([readPause(files).check, isPaused(files)]).toEqual(["unknown", true]);
  });

  it.each(["unknown", "offline", "online"] as const)("does not show an old advice to resume when the state is %s", async (state) => {
    saveDevice(files, DEVICE);
    const { json, text } = await shown(() => {}, state === "unknown" ? { state: "paused" } : { state });
    expect(json).toMatchObject({ state, lastError: null });
    expect(text).toMatch(new RegExp(`State: +${state}\\n`));
    expect(text).toMatch(/Last error: +none$/);
    // A real pause still shows it, and each other error stays.
    setPaused(files, true);
    expect((await shown(() => {})).text).toContain(MESSAGE);
    expect((await shown(once("open", () => files.generation, "EIO"), { lastError: "BRIDGE_OFFLINE" })).json).toMatchObject({ state: "unknown", lastError: "BRIDGE_OFFLINE" });
  });

  it.each([true, false])("a pause of Hosted Warden shows as paused until a resume (the daemon can save its status after that: %s)", async (saves) => {
    const { command, end } = await both(undefined, undefined);
    const read = async () => JSON.parse(await command("status", "--json")) as { state: string; lastError: string | null };
    expect((await read()).state).toBe("online");
    server.peers[0]!.socket.close(BRIDGE_CLOSE.paused);
    await vi.waitFor(() => expect(readStatus(files)).toMatchObject({ state: "paused", pauseCause: "server" }));
    const id = readStatus(files)!.serverPause;
    expect([id, readPause(files).check]).toEqual([expect.stringMatching(/^[a-f0-9]{32}$/), "absent"]);
    for (let i = 0; i < 2; i++) expect(await read()).toMatchObject({ state: "paused", lastError: "BRIDGE_PAUSED" });
    expect(await command("status")).toContain(MESSAGE);
    // The pause without its identifier, or with another one, proves nothing.
    writeFileSync(files.serverPause, "another\n");
    expect((await read()).state).toBe("unknown");
    writeFileSync(files.serverPause, `${id}\n`);
    expect((await read()).state).toBe("paused");
    if (!saves) disk.rename = (_from, to) => { if (to === files.status) throw broken("ENOSPC"); };
    expect(await command("resume")).toBe("The bridge can connect again.");
    expect(existsSync(files.serverPause)).toBe(false);
    const after = await read();
    expect(after.state).not.toBe("paused");
    expect(after.lastError).toBeNull();
    await server.until(() => server.peers.length === 2);
    if (saves) await vi.waitFor(async () => expect((await read()).state).toBe("online"));
    else {
      expect(readStatus(files)).toMatchObject({ state: "paused", serverPause: id });
      expect(await read()).toMatchObject({ state: "unknown", lastError: null });
      expect(await command("status")).not.toContain(MESSAGE);
    }
    disk.rename = undefined;
    // The next pause has another identifier. A pause of the owner has none.
    server.peers.at(-1)!.socket.close(BRIDGE_CLOSE.paused);
    await vi.waitFor(async () => expect((await read()).state).toBe("paused"));
    expect(readStatus(files)!.serverPause).not.toBe(id);
    await command("pause");
    await vi.waitFor(() => expect(readStatus(files)).toMatchObject({ state: "paused", pauseCause: "owner" }));
    expect([readStatus(files)!.serverPause, existsSync(files.serverPause)]).toEqual([undefined, false]);
    await end();
    expect(await read()).toMatchObject({ state: "paused" });
  });

  it("the status is unknown when the daemon cannot save a pause of Hosted Warden, and a new daemon ends the old pause", async () => {
    const { command, end } = await both(undefined, undefined);
    const state = async () => (JSON.parse(await command("status", "--json")) as { state: string }).state;
    expect(await state()).toBe("online");
    disk.rename = (_from, to) => { if (to === files.status) throw broken("EIO"); };
    server.peers[0]!.socket.close(BRIDGE_CLOSE.paused);
    await vi.waitFor(() => expect(existsSync(files.serverPause)).toBe(true));
    expect(readStatus(files)?.state).toBe("online");
    expect(await state()).toBe("unknown");
    disk.rename = undefined;
    await end();
    // A daemon that crashed leaves the identifier of its pause.
    writeFileSync(files.serverPause, "earlier\n", { mode: 0o600 });
    rmSync(files.device);
    const next = await both(undefined, undefined);
    expect([await state(), existsSync(files.serverPause)]).toEqual(["online", false]);
    await next.end();
  });

  it("no value gives no note", async () => {
    const { command, end } = await both(undefined, undefined);
    expect(await command("status")).not.toContain("WARDEN_BRIDGE_DISABLED");
    expect(await command("resume")).toBe("The bridge can connect again.");
    await end();
  });
});

describe("another system", () => {
  it("counts the variable of the terminal in status and resume, and never names the background service", async () => {
    const linux = { platform: () => "linux" };
    saveDevice(files, DEVICE);
    vi.stubEnv("WARDEN_BRIDGE_DISABLED", "1");
    const run = async (...argv: string[]) => { const t = setup({}, linux); expect(await t.run(...argv)).toBe(0); return t.text(); };
    expect(JSON.parse(await run("status", "--json"))).toMatchObject({ state: "paused" });
    const text = await run("status");
    expect(text).toMatch(/State: +paused\n/);
    expect(text).not.toMatch(/WARDEN_BRIDGE_DISABLED|service/);
    expect(await run("resume")).toBe("The pause flag is removed. WARDEN_BRIDGE_DISABLED=1 still stops the bridge.");
    vi.stubEnv("WARDEN_BRIDGE_DISABLED", undefined);
    expect(await run("resume")).toBe("The bridge can connect again.");
    const lock = takeLock(files);
    try { expect(JSON.parse(await run("status", "--json"))).toMatchObject({ state: "offline" }); } finally { lock.release(); }
  });

  it("the status does not read the file of a pause of Hosted Warden, and a doubt is a pause as before", async () => {
    saveDevice(files, DEVICE);
    const status = async () => { const t = setup({}, { platform: () => "linux" }); expect(await t.run("status")).toBe(0); return t.text(); };
    const before = await status();
    expect(before).toMatch(/State: +offline/);
    writeFileSync(files.serverPause, "id\n", { mode: 0o600 });
    const opened: string[] = [];
    disk.open = (path) => { opened.push(path); if (path === files.serverPause || path === files.status) throw broken("EIO"); };
    expect(await status()).toBe(before);
    expect([opened.includes(files.status), opened.includes(files.serverPause)]).toEqual([true, false]);
    disk.open = (path) => { if (path === files.generation) throw broken("EIO"); };
    expect(await status()).toMatch(/State: +paused/);
    expect(await status()).not.toContain("cannot verify");
  });

  it.each([["linux", "BRIDGE_PAUSED"], ["darwin", null]])("on %s, the status without a daemon gives %j for a saved pause error", async (platform, lastError) => {
    saveDevice(files, DEVICE);
    saveStatus(files, { deviceId: DEVICE.deviceId, pid: process.pid, state: "paused", lastConnectedAt: null, lastError: "BRIDGE_PAUSED", updatedAt: new Date().toISOString() });
    const t = setup({}, { platform: () => platform });
    expect(await t.run("status", "--json")).toBe(0);
    expect(JSON.parse(t.text())).toMatchObject({ state: "offline", lastError });
  });

  it("a live lock without a device is not paired, as before", async () => {
    const run = async (...argv: string[]) => { const t = setup({}, { platform: () => "linux" }); expect(await t.run("status", ...argv)).toBe(0); return t.text(); };
    const lock = takeLock(files);
    try {
      expect(JSON.parse(await run("--json"))).toMatchObject({ paired: false, state: "unpaired" });
      expect(await run()).toBe("State:           not paired\nWhatsApp reader: available\nRun warden bridge pair to connect this Mac.");
    } finally { lock.release(); }
  });

  it("a live lock with a fresh status of an earlier version is online, as before", async () => {
    saveDevice(files, DEVICE);
    const read = async () => { const t = setup({}, { platform: () => "linux" }); expect(await t.run("status", "--json")).toBe(0); return JSON.parse(t.text()) as object; };
    const lastConnectedAt = new Date().toISOString();
    // It has no nonce of the lock and no pause generation.
    const save = (change: object = {}) => saveStatus(files, { deviceId: DEVICE.deviceId, pid: process.pid, state: "online", lastConnectedAt, lastError: null, updatedAt: new Date().toISOString(), ...change });
    const lock = takeLock(files);
    try {
      save();
      expect(await read()).toMatchObject({ state: "online", lastConnectedAt, lastError: null });
      setPaused(files, true);
      expect(await read()).toMatchObject({ state: "paused" });
      setPaused(files, false);
      expect(await read()).toMatchObject({ state: "online" });
      for (const change of [{ pid: process.pid + 1 }, { updatedAt: new Date(Date.now() - 100_000).toISOString() }]) { save(change); expect(await read()).toMatchObject({ state: "offline" }); }
      save();
    } finally { lock.release(); }
    expect(await read()).toMatchObject({ state: "offline" });
  });

  it("a response body that fails keeps the device file, as before", async () => {
    saveDevice(files, DEVICE);
    const fetch = (async () => ({ ok: true, status: 200, body: { cancel: async () => { throw new Error("body failed"); } } })) as unknown as typeof globalThis.fetch;
    const t = setup({ fetch }, { platform: () => "linux" });
    expect(await t.run("disconnect")).toBe(1);
    expect(t.text()).toContain("Hosted Warden did not confirm.");
    expect([loadDevice(files, false), isPaused(files)]).toEqual([DEVICE, true]);
  });

  it("disconnects without launchd, and refuses pair and start as before", async () => {
    const plist = installed();
    const linux = { platform: () => "linux" };
    for (const command of ["pair", "start"]) await expect(setup({}, linux).run(command)).rejects.toThrow("The WhatsApp bridge requires macOS.");
    expect(await setup({}, linux).run("disconnect")).toBe(0);
    saveDevice(files, DEVICE);
    setPaused(files, false);
    expect(await setup({}, linux).run("disconnect")).toBe(0);
    expect(existsSync(files.device)).toBe(false);
    expect(mac.text()).toBe(plist);
    expect(mac.calls).toEqual([]);
  });

  it("a disconnect without a pair keeps each file of the bridge folder", async () => {
    mkdirSync(files.dir, { mode: 0o700 });
    for (const path of [files.service, files.status, files.serverPause, files.revoked, files.disconnecting, files.generation]) writeFileSync(path, "mine", { mode: 0o600 });
    const content = () => readdirSync(files.dir).map((name) => [name, readFileSync(join(files.dir, name), "utf8")]);
    const before = content();
    const t = setup({}, { platform: () => "linux" });
    expect(await t.run("disconnect")).toBe(0);
    expect(t.text()).toBe("This Mac is not paired.");
    expect([before.length, content()]).toEqual([6, before]);
  });

  it.each<[string[], string[], string[], string[]]>([
    [["pause"], ["pause-generation", "paused"], [], []],
    [["resume"], ["pause-generation"], ["paused", "disconnecting"], []],
    [["status"], [], [], []],
    [["disconnect"], ["pause-generation"], ["device.json", "status.json", "disconnecting"], ["paused"]],
    [["disconnect", "--local-only"], ["pause-generation"], ["device.json", "status.json", "disconnecting"], ["paused"]],
  ])("%j changes only the files that it changed before the macOS service", async (argv, changed, removed, stays) => {
    saveDevice(files, DEVICE);
    const copy = `device.json.${"a".repeat(32)}`;
    const names = ["status.json", "server-pause", "revoked", "replaced", `replaced.${"b".repeat(16)}.tmp`, "replaced.fallback", `revoked.${"c".repeat(24)}`, `replaced.${"c".repeat(24)}`, "service.json", "service.lock", "paused", "disconnecting", "pause-generation", "policy.json", copy, `${copy}.${"b".repeat(16)}.tmp`];
    for (const name of names) writeFileSync(join(files.dir, name), "mine", { mode: 0o600 });
    const content = () => Object.fromEntries(readdirSync(files.dir).sort().map((name) => [name, readFileSync(join(files.dir, name), "utf8")]));
    const before = content();
    expect(await setup({}, { platform: () => "linux" }).run(...argv)).toBe(0);
    const after = content();
    const all = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    expect(all.filter((name) => !(name in after)).sort()).toEqual([...removed].sort());
    expect(all.filter((name) => name in after && after[name] !== before[name]).sort()).toEqual(changed);
    for (const name of stays) expect(after[name]).toBe("mine");
    expect([mac.calls, existsSync(join(mac.userHome, "Library"))]).toEqual([[], false]);
  });
});

it("the default path of the plist is in the home folder of the user", () => {
  expect(launchdPlistPath(LABEL)).toBe(join(process.env["HOME"]!, "Library", "LaunchAgents", `${LABEL}.plist`));
});

describe("the environment of the tests", () => {
  const names = ["WARDEN_BRIDGE_DISABLED", "WARDEN_BRIDGE_ENV", "WARDEN_BRIDGE_SERVICE", SERVICE_GENERATION];
  it.each(["first", "second"])("has no bridge variable of the shell or of an earlier test (%s)", () => {
    expect(names.map((name) => process.env[name])).toEqual(names.map(() => undefined));
    for (const name of names) process.env[name] = "1";
  });
});
