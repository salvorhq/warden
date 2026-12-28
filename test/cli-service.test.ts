import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUi, plainUi } from "../src/cli/ui.js";
import { runCli } from "../src/cli.js";
import { paths } from "../src/setup/paths.js";
import { launchdPlist, installSystemdService, systemdUnit } from "../src/setup/services.js";
import { printed } from "./helpers/launchd.js";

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
    expect(report).toContain("→ warden doctor service");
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

describe("the log of a systemd unit", () => {
  const spec = () => ({ label: "dev.warden.server", args: ["node", "cli.js"], home: data, prefix: "", cwd: home, keepAlive: true });
  const log = () => join(data, "logs", "dev.warden.server.log");

  it("is new and private when it is absent", () => {
    installSystemdService(spec(), { quiet: true });
    expect([statSync(log()).mode & 0o777, readFileSync(log(), "utf8")]).toEqual([0o600, ""]);
  });

  it("keeps an existing log as it is, also with open modes or as a link", () => {
    write(log(), "old line\n");
    chmodSync(log(), 0o644);
    installSystemdService(spec(), { quiet: true });
    expect([statSync(log()).mode & 0o777, readFileSync(log(), "utf8")]).toEqual([0o644, "old line\n"]);
    rmSync(log());
    write(join(home, "elsewhere.log"), "");
    symlinkSync(join(home, "elsewhere.log"), log());
    installSystemdService(spec(), { quiet: true });
    expect(lstatSync(log()).isSymbolicLink()).toBe(true);
    expect(calls().map((call) => call[2])).toEqual(["daemon-reload", "enable", "restart", "daemon-reload", "enable", "restart"]);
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
    // launchd can have a bridge without a file, so the command asks for it. This job names no owner, so it gets no row.
    expect(calls()).toEqual([["launchctl", "print", target], ["launchctl", "print", target.replace(/server$/, "bridge")]]);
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
      .mockReturnValueOnce(result(113))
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
    expect(calls().filter((call) => !call.at(-1)!.endsWith(".bridge"))).toEqual([print, ["launchctl", "kickstart", target], print, ["launchctl", "kickstart", "-k", target], print]);
    expect(fake.exec).toHaveBeenCalledExactlyOnceWith("launchctl", ["bootout", target]);
    expect([...out, ...err]).toEqual([]);
  });

  describe("the bridge", () => {
    const bridge = target.replace(/server$/, "bridge");
    const PROGRAM = [process.execPath, paths.cli(), "bridge", "start"];
    const agents = () => join(home, "Library", "LaunchAgents");
    /** The owner of the loaded job. undefined: launchd does not have the job. */
    let owner: string | null | undefined;
    let state: string;
    let query: number | null;
    const plist = (warden = data) => write(join(agents(), "astra3..bridge.plist"), launchdPlist({ label: "astra3..bridge", args: PROGRAM, home: warden, prefix: "astra3.", cwd: home, keepAlive: "on-failure", env: { WARDEN_BRIDGE_SERVICE: "1", WARDEN_SERVICE_GENERATION: "first" } }, "/log"));
    const only = () => rmSync(join(agents(), "astra3..server.plist"));
    const changes = () => [...calls(), ...fake.exec.mock.calls.map(([cmd, args]) => [cmd, ...args])].filter(([cmd, action]) => cmd === "launchctl" && action !== "print").map((call) => call.slice(1).join(" "));
    /** The arguments of the loaded job. */
    let job: string[];
    /** The exit code of a command that fails, such as "kickstart". */
    let fails: Record<string, number>;
    beforeEach(() => {
      fails = {};
      job = PROGRAM;
      owner = data;
      state = "running";
      query = 0;
      plist();
      fake.spawn.mockImplementation((_cmd, args: string[]) => {
        const action = args[0]!;
        if (action !== "print" && args.some((arg) => arg === bridge || arg.endsWith("astra3..bridge.plist"))) {
          if (fails[action] !== undefined) return result(fails[action]);
          if (action === "bootout") owner = undefined; else [owner, state] = [data, "running"];
          return result(0);
        }
        if (args[0] !== "print" || args[1] !== bridge) return result(0, "state = running\npid = 42\n");
        if (query !== 0) return result(query);
        return owner === undefined ? result(113) : result(0, printed(bridge, { state, pid: 43, args: job, env: { ...(owner === null ? {} : { WARDEN_HOME: owner }), WARDEN_BRIDGE_SERVICE: "1", WARDEN_SERVICE_GENERATION: "first" } }));
      });
      // The lock of the service asks ps for the start time of this process.
      fake.exec.mockImplementation((cmd: string) => cmd === "/bin/ps" ? "Sun Dec 27 10:00:00 2026\n" : "");
    });
    afterEach(() => { expect(readdirSync(agents()).filter((name) => !name.endsWith(".plist"))).toEqual([]); });

    it("works beside the server", async () => {
      expect(await cli("service", "status")).toBe(0);
      expect(out).toEqual(["astra3..server: running (pid 42)", "astra3..bridge: running (pid 43)"]);
      out.length = 0;
      expect(await status()).toBe(0);
      expect(out.join("\n")).toMatch(/ok +Bridge +running \(pid 43\)/);
      expect(await cli("service", "restart")).toBe(0);
      expect(changes()).toEqual([`kickstart -k ${target}`, `kickstart -k ${bridge}`]);
      expect(await cli("service", "stop")).toBe(0);
      expect(changes().slice(2)).toEqual([`bootout ${bridge}`, `bootout ${target}`]);
    });

    it("works without a server", async () => {
      only();
      expect(await cli("service", "status")).toBe(0);
      expect(out).toEqual(["astra3..bridge: running (pid 43)"]);
      out.length = 0;
      expect(await status()).toBe(0);
      expect(out.join("\n")).toMatch(/ok +Bridge +running \(pid 43\)/);
      expect(out.join("\n")).not.toMatch(/Server|not installed|warden setup/);
      expect(await cli("service", "restart")).toBe(0);
      expect(await cli("service", "stop")).toBe(0);
      [owner, state] = [data, "not running"];
      expect(await cli("service", "start")).toBe(0);
      owner = undefined;
      expect(await cli("service", "start")).toBe(0);
      expect(changes().sort()).toEqual([`bootout ${bridge}`, `bootstrap ${bridge.replace("/astra3..bridge", "")} ${join(agents(), "astra3..bridge.plist")}`, `kickstart ${bridge}`, `kickstart -k ${bridge}`].sort());
      expect(err).toEqual([]);
    });

    it.each(["status", "start", "stop", "restart"])("asks for setup when %s finds no service of this install", async (cmd) => {
      only();
      rmSync(join(agents(), "astra3..bridge.plist"));
      owner = undefined;
      expect(await cli("service", cmd)).toBe(1);
      expect(err).toEqual(["Run warden setup first."]);
      expect(changes()).toEqual([]);
    });

    it.each([["both parts belong", "/another/home", "/another/home", "belongs to another Warden install. Check WARDEN_HOME and WARDEN_SERVICE_PREFIX."], ["only the plist belongs", "/another/home", undefined, "belong to different Warden installs"],
      ["only the loaded job belongs", undefined, "/another/home", "belong to different Warden installs"]])("changes nothing when %s to another install", async (_name, file, job, message) => {
      if (file) plist(file);
      if (job !== undefined) owner = job;
      for (const cmd of ["start", "stop", "restart"]) expect(await cli("service", cmd)).toBe(1);
      expect(err).toEqual(Array(3).fill(expect.stringContaining(message)));
      expect(changes().filter((change) => change.includes("bridge"))).toEqual([]);
      expect(await status()).toBe(1);
      expect(out.join("\n").replace(/\s+/g, " ")).toContain(message);
    });

    it("changes nothing when the loaded job names no owner", async () => {
      owner = null;
      for (const cmd of ["start", "stop", "restart", "status"]) expect(await cli("service", cmd)).toBe(1);
      expect(err).toEqual(Array(4).fill(expect.stringContaining("Warden cannot check which Warden folder owns the loaded job astra3..bridge.")));
      expect(changes().filter((change) => change.includes("bridge"))).toEqual([]);
    });

    it.each([["another executable", 0, "/other/tool"], ["another script", 1, "/pkg/dist/other.js"]])("changes nothing when the file or the loaded job has %s", async (_name, index, value) => {
      const args = PROGRAM.with(index, value);
      const file = join(agents(), "astra3..bridge.plist");
      const good = readFileSync(file, "utf8");
      write(file, good.replace(`<string>${PROGRAM[index]!}</string>`, `<string>${value}</string>`));
      for (const cmd of ["start", "stop", "restart", "status"]) expect(await cli("service", cmd)).toBe(1);
      expect(err).toEqual(Array(4).fill(expect.stringContaining("is not a valid definition of the bridge service")));
      write(file, good);
      err.length = 0;
      job = args;
      for (const cmd of ["start", "stop", "restart", "status"]) expect(await cli("service", cmd)).toBe(1);
      expect(err).toEqual(Array(4).fill(expect.stringContaining("does not run the bridge service of this Warden installation")));
      expect(changes().filter((change) => change.includes("bridge"))).toEqual([]);
    });

    it.each([true, false])("stops, shows and starts a loaded bridge that has no file (with a server: %s)", async (server) => {
      if (!server) only();
      rmSync(join(agents(), "astra3..bridge.plist"));
      expect(await cli("service", "status")).toBe(0);
      expect(out.at(-1)).toBe("astra3..bridge: running (pid 43)");
      state = "not running";
      expect(await cli("service", "start")).toBe(0);
      expect(changes()).toEqual([`kickstart ${bridge}`]);
      expect(await cli("service", "stop")).toBe(0);
      expect(owner).toBeUndefined();
      expect(changes().slice(1)).toEqual([`bootout ${bridge}`, ...(server ? [`bootout ${target}`] : [])]);
      expect(err).toEqual([]);
    });

    it("never unloads a bridge without a file for a restart, because it could not load it again", async () => {
      rmSync(join(agents(), "astra3..bridge.plist"));
      fails = { kickstart: 5 };
      expect(await cli("service", "restart")).toBe(1);
      expect(err[0]).toContain("launchd could not start astra3..bridge.");
      expect([owner, changes().filter((change) => change.startsWith("bootout"))]).toEqual([data, []]);
    });

    it("leaves a bridge of another install without a file alone", async () => {
      rmSync(join(agents(), "astra3..bridge.plist"));
      owner = "/another/home";
      expect(await cli("service", "stop")).toBe(0);
      expect([owner, changes(), err]).toEqual(["/another/home", [`bootout ${target}`], []]);
    });

    it.each(["status", "stop"])("%s reports a failed query without a file only when this folder had a bridge", async (cmd) => {
      rmSync(join(agents(), "astra3..bridge.plist"));
      query = 5;
      expect(await cli("service", cmd)).toBe(0);
      mkdirSync(join(data, "bridge"));
      expect(await cli("service", cmd)).toBe(1);
      expect(err).toEqual([expect.stringContaining("launchd does not say whether astra3..bridge runs.")]);
    });

    it("does not take a service folder that nobody can read for a folder without a bridge", async () => {
      owner = undefined;
      chmodSync(agents(), 0);
      try { expect(await cli("service", "status")).toBe(1); } finally { chmodSync(agents(), 0o700); }
      expect(err.at(-1)).toContain("Warden cannot check which Warden folder owns");
    });

    it("takes the owner and the state of a status from one answer of launchd", async () => {
      const normal = fake.spawn.getMockImplementation()!;
      let queries = 0;
      fake.spawn.mockImplementation((cmd, args: string[]) => args[0] === "print" && args[1] === bridge && ++queries > 1 ? result(5) : normal(cmd, args));
      expect(await cli("service", "status")).toBe(0);
      expect(out).toEqual(["astra3..server: running (pid 42)", "astra3..bridge: running (pid 43)"]);
      expect(queries).toBe(1);
      // The second query is the only one of the next status, and it fails.
      out.length = 0;
      expect(await cli("service", "status")).toBe(1);
      expect(out.join()).not.toContain("not loaded");
      expect(err[0]).toContain("launchd does not say");
    });

    it("does not take a query that fails after the check of the owner as a stop", async () => {
      only();
      const normal = fake.spawn.getMockImplementation()!;
      let queries = 0;
      fake.spawn.mockImplementation((cmd, args: string[]) => args[0] === "print" && args[1] === bridge && ++queries > 1 ? result(null) : normal(cmd, args));
      expect(await cli("service", "stop")).toBe(1);
      expect(err[0]).toContain("launchd does not say");
      expect([owner, changes()]).toEqual([data, []]);
    });

    it("says that a start failed when kickstart fails", async () => {
      only();
      state = "not running";
      fails = { kickstart: 5 };
      expect(await cli("service", "start")).toBe(1);
      expect(err[0]).toContain("launchd could not start astra3..bridge.");
      expect(changes()).toEqual([`kickstart ${bridge}`]);
    });

    it("loads the job again when a restart in place fails", async () => {
      only();
      fails = { kickstart: 5 };
      expect(await cli("service", "restart")).toBe(0);
      expect(changes().map((change) => change.split(" ")[0])).toEqual(["kickstart", "bootout", "bootstrap"]);
    });

    it("holds the lock of the label until launchd removed the job", async () => {
      only();
      const normal = fake.spawn.getMockImplementation()!;
      let left = 0;
      const locked: boolean[] = [];
      fake.spawn.mockImplementation((cmd, args: string[]) => {
        if (args[0] === "bootout") { left = 2; return result(0); }
        if (args[0] === "print" && left > 0) { locked.push(readdirSync(agents()).includes(".astra3..bridge.lock")); if (--left === 0) owner = undefined; }
        return normal(cmd, args);
      });
      expect(await cli("service", "stop")).toBe(0);
      expect(locked).toEqual([true, true]);
    });

    it("stops the server also when the bridge does not stop", async () => {
      const normal = fake.spawn.getMockImplementation()!;
      let queries = 0;
      fake.spawn.mockImplementation((cmd, args: string[]) => args[0] === "print" && args[1] === bridge && ++queries > 1 ? result(5) : normal(cmd, args));
      expect(await cli("service", "stop")).toBe(1);
      expect(changes()).toEqual([`bootout ${target}`]);
    });

    it("changes nothing when launchd does not say who owns the job", async () => {
      query = 5;
      for (const cmd of ["start", "stop", "restart"]) expect(await cli("service", cmd)).toBe(1);
      expect(err[0]).toContain("launchd does not say");
      expect(changes().filter((change) => change.includes("bridge"))).toEqual([]);
      out.length = 0;
      expect(await cli("service", "status")).toBe(1);
      expect(out).toEqual(["astra3..server: running (pid 42)"]);
    });
  });
});
