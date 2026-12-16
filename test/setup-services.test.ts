import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { launchdOwnership, launchdPlist, systemdOwnership, systemdQuote, systemdUnit, systemdUnitPath, type ServiceSpec } from "../src/setup/services.js";

const spec: ServiceSpec = {
  label: "test.warden-a.server", args: ["/opt/homebrew/opt/node@24/bin/node", "/pkg dir/dist/cli.js", "serve"],
  home: "/tmp/w home", prefix: "test.warden-a", cwd: "/pkg dir", keepAlive: true, pathEnv: "/usr/bin:/bin",
};

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "warden-svc-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("systemd user units (Linux, UNTESTED on a real system)", () => {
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
