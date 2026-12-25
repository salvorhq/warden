import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUi, plainUi } from "../src/cli/ui.js";
import { runCli } from "../src/cli.js";
import { systemdUnit } from "../src/setup/services.js";

const fake = vi.hoisted(() => ({ platform: "linux", spawn: vi.fn(), exec: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(), spawnSync: fake.spawn, execFileSync: fake.exec,
}));
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  return { ...os, platform: () => fake.platform, userInfo: () => ({ ...os.userInfo(), username: "alex" }) };
});

let home: string;
let data: string;
let config: string;
const out: string[] = [];
const err: string[] = [];
const cli = (...argv: string[]) => runCli(argv, { out: line => out.push(line), err: line => err.push(line) });
const status = (ui = createUi({ stream: { isTTY: true, write() {} }, env: { NO_COLOR: "1" }, columns: 60 })) =>
  runCli(["service", "status"], { ui, out: line => out.push(line), err: line => err.push(line) });
const forcedPipe = createUi({ stream: { isTTY: false, write() {} }, env: { FORCE_COLOR: "1" } });
const calls = () => fake.spawn.mock.calls.map(([cmd, args]) => [cmd, ...args]);
const result = (status: number | null, stdout = "", stderr = "") => ({ status, stdout, stderr });

function write(path: string, text: string) {
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
}

function unit(label: string, owner = data) {
  write(join(config, "systemd", "user", label + ".service"), systemdUnit({
    label, args: ["node", "cli.js"], home: owner, prefix: "", cwd: home, keepAlive: true,
  }, join(owner, "service.log")));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "warden-service-"));
  data = join(home, "data");
  config = join(home, "xdg");
  vi.stubEnv("HOME", home);
  vi.stubEnv("WARDEN_HOME", data);
  vi.stubEnv("XDG_CONFIG_HOME", config);
  write(join(data, "config.yaml"), 'bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\n');
  out.length = err.length = 0;
  fake.platform = "linux";
  fake.spawn.mockReset().mockReturnValue(result(0));
  fake.exec.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("Linux service commands", () => {
  it.each(["start", "stop", "restart"])("runs %s for the server and dashboard under the installer prefix", async cmd => {
    vi.stubEnv("WARDEN_SERVICE_PREFIX", " astra3. ");
    unit("astra3..server");
    unit("astra3..web");
    expect(await cli("service", cmd)).toBe(0);
    const order = cmd === "stop" ? ["web", "server"] : ["server", "web"];
    expect(calls()).toEqual(order.map(name => ["systemctl", "--user", cmd, "astra3.." + name + ".service"]));
    expect(fake.exec).not.toHaveBeenCalled();
  });

  it("uses the default unit directory and skips an absent dashboard", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    config = join(home, ".config");
    unit("dev.warden.server");
    expect(await cli("service", "restart", "--no-reader")).toBe(0);
    expect(calls()).toEqual([["systemctl", "--user", "restart", "dev.warden.server.service"]]);
  });

  it("shows both units without journal lines and exits 0 if one is stopped, like launchd status", async () => {
    unit("dev.warden.server");
    unit("dev.warden.web");
    fake.spawn.mockReturnValueOnce(result(3, "server inactive\n")).mockReturnValueOnce(result(0, "web active\n"));
    expect(await cli("service", "status")).toBe(0);
    expect(calls()).toEqual(["server", "web"].map(name =>
      ["systemctl", "--user", "status", "--no-pager", "--lines=0", "dev.warden." + name + ".service"]));
    expect(out).toEqual(["server inactive", "web active"]);
    expect(err).toEqual([]);
  });

  it("keeps the plain systemctl report in a pipe with FORCE_COLOR", async () => {
    unit("dev.warden.server");
    const report = "Loaded: loaded\n Active: active (running)";
    fake.spawn.mockReturnValue(result(0, report + "\n"));
    expect(await status(forcedPipe)).toBe(0);
    expect(out).toEqual([report]);
  });

  it("summarizes each service without printing the systemctl report", async () => {
    unit("dev.warden.server");
    unit("dev.warden.web");
    fake.spawn.mockReturnValueOnce(result(0, "Loaded: loaded\n Active: active (running)\n Main PID: 421 (node)\n"))
      .mockReturnValueOnce(result(3, " Active: inactive (dead)\n"));
    expect(await status()).toBe(0);
    const report = out.join("\n");
    expect(report).toContain("1 running · 1 stopped");
    expect(report).toMatch(/✓ ok +Server +running \(pid 421\)/);
    expect(report).toMatch(/! warn Dashboard +stopped/);
    expect(report).toContain("warden service start");
    expect(report).not.toContain("Loaded:");
    expect(err).toEqual([]);
  });

  it("distinguishes an auto-restart loop from a service that starts", async () => {
    unit("dev.warden.server");
    unit("dev.warden.web");
    fake.spawn.mockReturnValueOnce(result(3, " Active: activating (auto-restart) (Result: exit-code) since Fri\n"))
      .mockReturnValueOnce(result(3, " Active: activating (start)\n"));
    expect(await status()).toBe(0);
    const report = out.join("\n");
    expect(report).toContain("0 running · 1 starting · 1 failed");
    expect(report).toMatch(/✗ FAIL Server +auto-restart \(exit-code\)/);
    expect(report).toContain("-> warden doctor service");
    expect(report).toMatch(/· info Dashboard +activating/);
  });

  it("shows a failed unit but keeps exit 3 with a report nonfatal", async () => {
    unit("dev.warden.server");
    fake.spawn.mockReturnValue(result(3, " Active: failed (Result: exit-code)\n"));
    expect(await status()).toBe(0);
    expect(out.join("\n")).toMatch(/✗ FAIL Server +failed/);
    expect(out.join("\n")).toContain("warden service start");
  });

  it("keeps status errors distinct from inactive units", async () => {
    expect(await status()).toBe(1);
    expect(out.join("\n")).toContain("warden setup");
    unit("dev.warden.server");
    fake.spawn.mockReturnValue(result(3, "inactive", "Failed to connect to bus"));
    expect(await status()).toBe(1);
    expect(out.join("\n")).toMatch(/✗ FAIL Server +Failed to connect to bus/);
  });

  it("exits 0 when both units are stopped", async () => {
    unit("dev.warden.server");
    unit("dev.warden.web");
    fake.spawn.mockReturnValue(result(3, "inactive (dead)\n"));
    expect(await cli("service", "status")).toBe(0);
    expect(out).toEqual(["inactive (dead)", "inactive (dead)"]);
    expect(err).toEqual([]);
  });

  it.each([
    ["a bus error", result(1, "", "Failed to connect to bus\n"), "Failed to connect to bus"],
    ["exit 3 with an error", result(3, "", "Unit dev.warden.server.service could not be found.\n"), "Unit dev.warden.server.service could not be found."],
    ["no systemctl", { ...result(null), error: new Error("spawnSync systemctl ENOENT") }, "spawnSync systemctl ENOENT"],
  ])("fails status for %s", async (_name, reply, message) => {
    unit("dev.warden.server");
    fake.spawn.mockReturnValue(reply);
    expect(await cli("service", "status")).toBe(1);
    expect(err).toEqual([message]);
  });

  it("reports a systemctl failure", async () => {
    unit("dev.warden.server");
    fake.spawn.mockReturnValue(result(1, "", "Failed to connect to bus\n"));
    expect(await cli("service", "start")).toBe(1);
    expect(err).toEqual(["Failed to connect to bus"]);
  });

  it("asks for setup when the server is absent", async () => {
    expect(await cli("service", "status")).toBe(1);
    expect(err).toEqual(["Run warden setup first."]);
    expect(calls()).toEqual([]);
  });

  it("does not change either unit if one belongs to another install", async () => {
    unit("dev.warden.server");
    unit("dev.warden.web", join(home, "other"));
    expect(await cli("service", "stop")).toBe(1);
    expect(err[0]).toContain("dev.warden.web belongs to another Warden install");
    expect(calls()).toEqual([]);
  });
});

describe("Linux doctor", () => {
  it("checks the server and linger in the full report without calling launchctl", async () => {
    vi.stubEnv("WARDEN_SERVICE_PREFIX", "example-2");
    unit("example-2.server");
    fake.spawn.mockReturnValueOnce(result(0)).mockReturnValueOnce(result(0, "yes\n"));
    expect(await cli("doctor")).toBe(0);
    expect(out.join("\n")).toMatch(/^info  whatsapp +macOS only, not available on Linux$/m);
    expect(out.join("\n")).not.toContain("build:reader");
    expect(calls()).toEqual([
      ["systemctl", "--user", "is-active", "--quiet", "example-2.server.service"],
      ["loginctl", "show-user", "alex", "-p", "Linger", "--value"],
    ]);
    expect(out.join("\n")).toMatch(/ok\s+warden\s+the server runs/);
    expect(out.join("\n")).toMatch(/ok\s+linger\s+on/);
    expect(fake.exec).not.toHaveBeenCalled();
  });

  it("shows WhatsApp as macOS only, without a fix, and exits 0", async () => {
    expect(await cli("doctor", "whatsapp")).toBe(0);
    expect(out).toEqual(["info  whatsapp  macOS only, not available on Linux"]);
    expect(calls()).toEqual([]);
  });

  it("keeps the exit code of the other rows next to the WhatsApp info row", async () => {
    unit("dev.warden.server");
    fake.spawn.mockReturnValueOnce(result(3)).mockReturnValueOnce(result(0, "yes\n"));
    expect(await cli("doctor")).toBe(1);
    expect(out.join("\n")).toMatch(/FAIL\s+warden\s+the server does not run/);
    expect(out.join("\n")).toMatch(/info\s+whatsapp\s+macOS only/);
  });

  it("warns about logout without failing or changing linger", async () => {
    unit("dev.warden.server");
    fake.spawn.mockReturnValueOnce(result(0)).mockReturnValueOnce(result(0, "no\n"));
    expect(await cli("doctor", "service")).toBe(0);
    expect(calls()).toHaveLength(2);
    expect(out.join("\n")).toMatch(/warn\s+linger\s+off.*logout\n\s+fix: sudo loginctl enable-linger alex/);
  });

  it("fails for a stopped server and does not mistake an unavailable loginctl for linger off", async () => {
    unit("dev.warden.server");
    fake.spawn.mockReturnValueOnce(result(3)).mockReturnValueOnce(result(null));
    expect(await cli("doctor", "service")).toBe(1);
    expect(calls()[0]).toEqual(["systemctl", "--user", "is-active", "--quiet", "dev.warden.server.service"]);
    expect(out.join("\n")).toMatch(/FAIL\s+warden\s+the server does not run\n\s+fix: warden service start/);
    expect(out.join("\n")).toContain("loginctl could not check linger");
    expect(out.join("\n")).not.toContain("enable-linger");
  });

  it("distinguishes a failed systemctl query from a stopped server", async () => {
    unit("dev.warden.server");
    fake.spawn.mockReturnValueOnce(result(null)).mockReturnValueOnce(result(0, "yes\n"));
    expect(await cli("doctor", "service")).toBe(1);
    expect(out.join("\n")).toContain("cannot check dev.warden.server.service");
    expect(out.join("\n")).toContain("fix: warden service status");
  });

  it.each(["absent", "foreign"])("still checks linger when the server unit is %s", async state => {
    if (state === "foreign") unit("dev.warden.server", join(home, "other"));
    fake.spawn.mockReturnValue(result(0, "yes\n"));
    expect(await cli("doctor", "service")).toBe(1);
    expect(calls()).toEqual([["loginctl", "show-user", "alex", "-p", "Linger", "--value"]]);
    expect(out.join("\n")).toContain(state === "foreign" ? "another Warden install" : "fix: warden setup");
    expect(out.join("\n")).toMatch(/ok\s+linger\s+on/);
  });
});

describe("macOS services", () => {
  const target = "gui/" + process.getuid!() + "/astra3..server";
  beforeEach(() => {
    fake.platform = "darwin";
    vi.stubEnv("WARDEN_SERVICE_PREFIX", "astra3.");
    write(join(home, "Library", "LaunchAgents", "astra3..server.plist"), "<plist/>");
    fake.spawn.mockReturnValue(result(0, "state = running\npid = 42\n"));
  });

  it("keeps the doctor PID and the failure hint", async () => {
    expect(await cli("doctor", "service")).toBe(0);
    expect(out).toEqual(["ok    warden  the server runs (pid 42)"]);
    out.length = 0;
    fake.spawn.mockReturnValue(result(1));
    expect(await cli("doctor", "service")).toBe(1);
    expect(out).toEqual(["FAIL  warden  the server does not run", "              fix: warden service start"]);
    expect(calls()).toEqual([["launchctl", "print", target], ["launchctl", "print", target]]);
  });

  it("keeps the WhatsApp setup warning and fix in doctor", async () => {
    expect(await cli("doctor", "whatsapp")).toBe(0);
    expect(out).toEqual(["warn  whatsapp  not set up", "                fix: npm run build:reader, then npm run setup"]);
    out.length = 0;
    expect(await cli("doctor")).toBe(0);
    expect(out.join("\n")).toMatch(/warn\s+whatsapp\s+not set up\n\s+fix: npm run build:reader, then npm run setup/);
    expect(out.join("\n")).not.toContain("info");
  });

  it("keeps launchd status with no memory row", async () => {
    expect(await cli("service", "status")).toBe(0);
    expect(calls()).toEqual([["launchctl", "print", target]]);
    expect(out).toEqual(["astra3..server: running (pid 42)"]);
  });

  it("shows the dashboard only in the terminal and keeps unloaded jobs nonfatal", async () => {
    write(join(home, "Library", "LaunchAgents", "astra3..web.plist"), "<plist/>");
    fake.spawn.mockReturnValueOnce(result(0, "state = running\npid = 42\n")).mockReturnValueOnce(result(1));
    expect(await status()).toBe(0);
    expect(out.join("\n")).toMatch(/✓ ok +Server +running \(pid 42\)/);
    expect(out.join("\n")).toMatch(/! warn Dashboard +not loaded/);
    expect(out.join("\n")).toContain("warden setup --dashboard");
    out.length = 0;
    expect(await status(plainUi())).toBe(0);
    expect(out).toEqual(["astra3..server: running (pid 42)"]);
    out.length = 0;
    expect(await status(forcedPipe)).toBe(0);
    expect(out).toEqual(["astra3..server: running (pid 42)"]);
  });

  it("counts a server that starts and warns if launchd did not load Funnel", async () => {
    write(join(home, "Library", "LaunchAgents", "astra3..funnel.plist"), "<plist/>");
    fake.spawn.mockReturnValueOnce(result(0, "state = starting\n")).mockReturnValueOnce(result(1));
    expect(await status()).toBe(0);
    const report = out.join("\n");
    expect(report).toContain("0 running · 1 starting · 1 stopped");
    expect(report).toMatch(/! warn Funnel +not loaded/);
    expect(report).toContain("warden service start");
  });

  it("shows an idle Funnel job as scheduled and keeps each Tailscale route on its own line", async () => {
    write(join(home, "Library", "LaunchAgents", "astra3..funnel.plist"), "<plist/>");
    write(join(data, "funnel.json"), "{}");
    fake.spawn.mockReturnValueOnce(result(0, "state = running\n"))
      .mockReturnValueOnce(result(0, "state = not running\n"))
      .mockReturnValueOnce(result(0, "https://example.test\n|-- / proxy localhost:80\n|-- /api proxy localhost:81\n"));
    expect(await status()).toBe(0);
    const report = out.join("\n");
    expect(report).toMatch(/· info Funnel +runs every minute/);
    expect(report).not.toMatch(/warn|warden service start|starting|stopped/);
    expect(report).toMatch(/https:\/\/example.test\n +\|-- \/ proxy localhost:80\n +\|-- \/api proxy localhost:81/);
  });

  it("keeps start, restart and stop for a loaded service", async () => {
    fake.spawn.mockReturnValueOnce(result(0, "state = waiting\n"));
    for (const cmd of ["start", "restart", "stop"]) expect(await cli("service", cmd)).toBe(0);
    const print = ["launchctl", "print", target];
    expect(calls()).toEqual([print, ["launchctl", "kickstart", target], print, ["launchctl", "kickstart", "-k", target], print]);
    expect(fake.exec).toHaveBeenCalledExactlyOnceWith("launchctl", ["bootout", target]);
    expect([...out, ...err]).toEqual([]);
  });
});
