import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bridgeFiles, type BridgeFiles } from "../src/bridge/local/device.js";
import { isPaused, loadPolicy, localAccess, pauseGeneration, permits, setDisconnecting, setPaused, watchPause } from "../src/bridge/local/policy.js";
import { CHAT, GROUP, GROUP_JID, JID, tempHome } from "./helpers/bridge.js";

let home: string;
let files: BridgeFiles;
beforeEach(() => { home = tempHome(); files = bridgeFiles(home); mkdirSync(files.dir, { mode: 0o700 }); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (value: unknown, mode = 0o600) => writeFileSync(files.policy, typeof value === "string" ? value : JSON.stringify(value), { mode });
const both = () => { const policy = loadPolicy(files); return [permits(policy, CHAT), permits(policy, GROUP)]; };

describe("the local chat policy", () => {
  it("permits every chat without a file and without a list", () => {
    expect(both()).toEqual([true, true]);
    write({ version: 1 });
    expect(both()).toEqual([true, true]);
    write({ version: 1, whatsapp: {} });
    expect(both()).toEqual([true, true]);
  });

  it("permits only the allowed chats, and none with an empty list", () => {
    write({ version: 1, whatsapp: { allowChats: [JID] } });
    expect(both()).toEqual([true, false]);
    write({ version: 1, whatsapp: { allowChats: [] } });
    expect(both()).toEqual([false, false]);
  });

  it("lets a deny win", () => {
    write({ version: 1, whatsapp: { allowChats: [JID, GROUP_JID], denyChats: [JID] } });
    expect(both()).toEqual([false, true]);
  });

  it("never permits a value that is not a chat", () => {
    expect(permits(loadPolicy(files), "whatsapp:*")).toBe(false);
  });

  it.each([
    ["broken JSON", "{"], ["another version", { version: 2 }], ["an unknown field", { version: 1, allow: [] }], ["an unknown list", { version: 1, whatsapp: { allow: [] } }],
    ["a contact name", { version: 1, whatsapp: { denyChats: ["Robin"] } }], ["a chat URI", { version: 1, whatsapp: { denyChats: [CHAT] } }], ["an empty file", ""], ["null", "null"],
  ])("reads nothing with %s", (_name, value) => {
    write(value);
    expect(() => loadPolicy(files)).toThrow("LOCAL_POLICY_DENIED");
  });

  it("reads nothing when the file is open to others, a link or not readable", () => {
    write({ version: 1 });
    chmodSync(files.policy, 0o644);
    expect(() => loadPolicy(files)).toThrow("LOCAL_POLICY_DENIED");
    chmodSync(files.policy, 0o000);
    expect(() => loadPolicy(files)).toThrow("LOCAL_POLICY_DENIED");
    rmSync(files.policy);
    const target = join(home, "elsewhere.json");
    writeFileSync(target, JSON.stringify({ version: 1 }), { mode: 0o600 });
    symlinkSync(target, files.policy);
    expect(() => loadPolicy(files)).toThrow("LOCAL_POLICY_DENIED");
    rmSync(files.policy);
    chmodSync(files.dir, 0o755);
    expect(() => loadPolicy(files)).toThrow("LOCAL_POLICY_DENIED");
  });

  it("reads the file again at each call", () => {
    const access = localAccess(files);
    expect(permits(access.policy(), CHAT)).toBe(true);
    write({ version: 1, whatsapp: { denyChats: [JID] } });
    expect(permits(access.policy(), CHAT)).toBe(false);
  });
});

describe("the pause switch", () => {
  it("is a private file that stays until resume", () => {
    expect(isPaused(files)).toBe(false);
    setPaused(files, true);
    expect(isPaused(files)).toBe(true);
    expect(statSync(files.paused).mode & 0o777).toBe(0o600);
    setPaused(files, false);
    expect(isPaused(files)).toBe(false);
    expect(existsSync(files.paused)).toBe(false);
  });

  it("the pause of a disconnect command is separate, and resume removes one that a stopped command left", () => {
    setPaused(files, true);
    setDisconnecting(files, true);
    setDisconnecting(files, false);
    expect(isPaused(files)).toBe(true);
    setPaused(files, false);
    setDisconnecting(files, true);
    expect(isPaused(files)).toBe(true);
    setPaused(files, false);
    expect(isPaused(files)).toBe(false);
  });

  it("is on with WARDEN_BRIDGE_DISABLED, with a dangling link and with a folder that Warden cannot read", () => {
    expect(isPaused(files, true)).toBe(true);
    symlinkSync(join(home, "nothing"), files.paused);
    expect(isPaused(files)).toBe(true);
    rmSync(files.paused);
    chmodSync(files.dir, 0o000);
    try { expect(isPaused(files)).toBe(true); } finally { chmodSync(files.dir, 0o700); }
  });

  it.each([["the owner", setPaused], ["a disconnect command", setDisconnecting]])("a pause of %s leaves a trace after its end", (_name, set) => {
    const before = watchPause(localAccess(files));
    expect(before()).toBe(false);
    set(files, true);
    const during = watchPause(localAccess(files));
    expect([before(), during()]).toEqual([true, true]);
    set(files, false);
    expect(isPaused(files)).toBe(false);
    expect([before(), during()]).toEqual([true, true]);
    expect(watchPause(localAccess(files))()).toBe(false);
    expect(statSync(files.generation).mode & 0o777).toBe(0o600);
  });

  it("a flag that a stopped command left without a new generation still leaves a trace after the resume", () => {
    const before = watchPause(localAccess(files));
    writeFileSync(files.paused, "", { mode: 0o600 });
    setPaused(files, false);
    expect(isPaused(files)).toBe(false);
    expect(before()).toBe(true);
  });

  it("a resume without a pause changes nothing", () => {
    setPaused(files, true);
    setPaused(files, false);
    const generation = readFileSync(files.generation, "utf8");
    const watch = watchPause(localAccess(files));
    setPaused(files, false);
    setDisconnecting(files, false);
    expect(readFileSync(files.generation, "utf8")).toBe(generation);
    expect(watch()).toBe(false);
  });

  it("a generation that Warden cannot read pauses the bridge until a resume", () => {
    const before = watchPause(localAccess(files));
    symlinkSync(join(home, "nothing"), files.generation);
    expect(pauseGeneration(files)).toBeNull();
    expect([isPaused(files), before(), watchPause(localAccess(files))()]).toEqual([true, true, true]);
    setPaused(files, false);
    expect(isPaused(files)).toBe(false);
    expect(before()).toBe(true);
    expect(existsSync(join(home, "nothing"))).toBe(false);
  });

  it("a resume that cannot save a new generation keeps the pause", () => {
    setPaused(files, true);
    rmSync(files.generation);
    mkdirSync(files.generation);
    expect(() => setPaused(files, false)).toThrow();
    expect(existsSync(files.paused)).toBe(true);
    expect(isPaused(files)).toBe(true);
  });
});
