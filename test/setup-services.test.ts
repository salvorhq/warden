import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Record each command that services.ts runs. The commands still run (plutil), except that launchctl must not.
const calls = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, spawnSync: ((cmd: string, ...rest: unknown[]) => { calls.push(cmd); return (real.spawnSync as (...a: unknown[]) => unknown)(cmd, ...rest); }) as typeof real.spawnSync };
});
import { enableLinger, installLaunchdService, lingerCommands, launchdOwnership, launchdPlistPath, launchdPlist, systemdOwnership, systemdQuote, systemdUnit, systemdUnitPath, type ServiceSpec } from "../src/setup/services.js";

const spec: ServiceSpec = {
  label: "test.warden-a.server", args: ["/opt/homebrew/opt/node@24/bin/node", "/pkg dir/dist/cli.js", "serve"],
  home: "/tmp/w home", prefix: "test.warden-a", cwd: "/pkg dir", keepAlive: true, pathEnv: "/usr/bin:/bin",
};

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "warden-svc-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("systemd user units (Linux)", () => {
  it("quotes words and doubles %", () => {
    expect(systemdQuote('a "b" \\ 100%')).toBe('"a \\"b\\" \\\\ 100%%"');
  });
  it("writes the program, the environment and the restart rule", () => {
    const unit = systemdUnit(spec, "/tmp/w home/logs/x.log");
    expect(unit).toContain('ExecStart="/opt/homebrew/opt/node@24/bin/node" "/pkg dir/dist/cli.js" "serve"');
    expect(unit).toContain('Environment="WARDEN_HOME=/tmp/w home"');
    expect(unit).toContain('Environment="WARDEN_SERVICE_PREFIX=test.warden-a"');
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("UMask=0077");
    expect(unit).toContain("WantedBy=default.target");
  });
  it("uses XDG_CONFIG_HOME when set", () => {
    expect(systemdUnitPath("x.server", { XDG_CONFIG_HOME: "/cfg" }, "/home/a")).toBe("/cfg/systemd/user/x.server.service");
    expect(systemdUnitPath("x.server", {}, "/home/a")).toBe("/home/a/.config/systemd/user/x.server.service");
  });
  it("tells a free, an own and a foreign unit apart", () => {
    const home = temp();
    const env = { XDG_CONFIG_HOME: join(home, "cfg") };
    expect(systemdOwnership(spec.label, spec.home, env, home)).toBe("free");
    mkdirSync(join(home, "cfg", "systemd", "user"), { recursive: true });
    writeFileSync(systemdUnitPath(spec.label, env, home), systemdUnit(spec, "/l"));
    expect(systemdOwnership(spec.label, spec.home, env, home)).toBe("ours");
    expect(systemdOwnership(spec.label, "/other/home", env, home)).toBe("other");
  });
});

describe("launchd agents", () => {
  it("escapes XML and names the WARDEN_HOME", () => {
    const plist = launchdPlist({ ...spec, args: ["a&b"] }, "/l");
    expect(plist).toContain("<string>a&amp;b</string>");
    expect(plist).toContain("<key>WARDEN_HOME</key><string>/tmp/w home</string>");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
  });
  it("tells a free, an own and a foreign agent apart", () => {
    const home = temp();
    expect(launchdOwnership(spec.label, spec.home, home)).toBe("free");
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(home, "Library", "LaunchAgents", spec.label + ".plist"), launchdPlist(spec, "/l"));
    expect(launchdOwnership(spec.label, spec.home, home)).toBe("ours");
    expect(launchdOwnership(spec.label, "/other/home", home)).toBe("other");
  });
});

describe("a server that waits for the API key", () => {
  it.runIf(process.platform === "darwin")("writes the launchd plist and does not load it", async () => {
    calls.length = 0;
    const home = temp();
    const label = "test.warden-wait.server";
    try {
      await installLaunchdService({ ...spec, label, home }, { start: false, quiet: true });
      const path = launchdPlistPath(label);
      expect(path.startsWith(homedir())).toBe(true);
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toContain(`<key>Label</key><string>${label}</string>`);
      expect(calls).not.toContain("launchctl");
      expect(calls).toContain("plutil");
    } finally { rmSync(launchdPlistPath(label), { force: true }); }
  });
});

describe("linger (Linux)", () => {
  it("tries loginctl without sudo first, then sudo, and sudo -n without a terminal", () => {
    expect(lingerCommands("ann", { terminal: true })).toEqual([
      { cmd: "loginctl", args: ["enable-linger", "ann"] },
      { cmd: "sudo", args: ["loginctl", "enable-linger", "ann"] },
    ]);
    expect(lingerCommands("ann", { terminal: false })[1]).toEqual({ cmd: "sudo", args: ["-n", "loginctl", "enable-linger", "ann"] });
  });
  it("stops after loginctl works and does not use sudo", () => {
    const ran: string[] = [];
    let sudoNote = false;
    expect(enableLinger("ann", { terminal: true, beforeSudo: () => { sudoNote = true; } }, (cmd) => { ran.push(cmd); return 0; })).toBe(true);
    expect(ran).toEqual(["loginctl"]);
    expect(sudoNote).toBe(false);
  });
  it("uses sudo when loginctl fails, and says so first", () => {
    const ran: string[] = [];
    let sudoNote = false;
    const ok = enableLinger("ann", { terminal: true, beforeSudo: () => { sudoNote = true; } }, (cmd, args) => { ran.push([cmd, ...args].join(" ")); return cmd === "sudo" ? 0 : 1; });
    expect(ok).toBe(true);
    expect(ran).toEqual(["loginctl enable-linger ann", "sudo loginctl enable-linger ann"]);
    expect(sudoNote).toBe(true);
  });
  it("returns false, without an error, when sudo fails or is missing", () => {
    expect(enableLinger("ann", { terminal: false }, () => 1)).toBe(false);
    expect(enableLinger("ann", { terminal: false }, (cmd) => (cmd === "sudo" ? null : 1))).toBe(false);
  });
});
