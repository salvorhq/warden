import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../install.sh", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "warden-install-sh-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Source install.sh in library mode (nothing runs) and call one function. */
function call(fn: string, ...args: string[]): { status: number; out: string; err: string } {
  const r = spawnSync("bash", ["-c", `source "$0"; ${fn} "$@"`, script, ...args],
    { encoding: "utf8", env: { PATH: "/usr/bin:/bin", WARDEN_INSTALL_LIB: "1" } });
  return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

describe("install.sh helpers", () => {
  it("warns root on stderr and continues", () => {
    const { status, out, err } = call("root_warning", "0");
    expect(status).toBe(0);
    expect(out).toBe("");
    expect(err).toContain("regular user account");
    expect(err).toContain("non-root user");
    expect(err).toContain("root-only container or VPS");
    expect(err).not.toMatch(/[\u2013\u2014]/);
  });
  it.each(["1000", "501", "unknown"])("does not warn uid %s", uid => {
    // Only the root warning is under test. A CI shell can print its own stderr noise, so do not require an empty stderr.
    const { status, out, err } = call("root_warning", uid);
    expect(status).toBe(0);
    expect(out).toBe("");
    expect(err).not.toMatch(/regular user account|non-root user|root-only container/);
  });
  it("checks id -u after the header, before the dry run", () => {
    expect(readFileSync(script, "utf8")).toMatch(
      /say "Warden installer"\s+if \[ "\$\(id -u 2>\/dev\/null \|\| true\)" = 0 \]; then\s+root_warning 0\s+fi\s+say ""\s+\[ "\$DRY_RUN"/,
    );
  });
  it.each([
    ["exit 1", false],
    ["echo 501", false],
    ["echo 0", true],
  ] as const)("continues the dry run when id runs %s", (command, warn) => {
    const home = mkdtempSync(join(dir, "dry-"));
    writeFileSync(join(home, "id"), `#!/bin/sh\n[ "$1" = -u ] || exit 2\n${command}\n`, { mode: 0o755 });
    writeFileSync(join(home, "node"), "#!/bin/sh\necho v24.0.0\n", { mode: 0o755 });
    const result = spawnSync("bash", [script, "--dry-run", "--prefix", home], {
      encoding: "utf8", env: { HOME: home, PATH: home + ":/usr/bin:/bin" },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[dry-run]");
    expect(result.stderr).not.toContain("integer expression");
    expect(result.stderr.includes("regular user account")).toBe(warn);
    if (!warn) expect(result.stderr).toBe("");
  });
  it("detects the OS from uname", () => {
    expect(call("detect_os", "Darwin").out).toBe("macos");
    expect(call("detect_os", "Linux").out).toBe("linux");
    expect(call("detect_os", "FreeBSD").out).toBe("other");
  });
  it("detects Arch and Arch based distros", () => {
    const write = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); return p; };
    expect(call("is_arch_like", write("arch", 'NAME="Arch Linux"\nID=arch\n')).status).toBe(0);
    expect(call("is_arch_like", write("omarchy", 'ID=omarchy\nID_LIKE="arch"\n')).status).toBe(0);
    expect(call("is_arch_like", write("ubuntu", "ID=ubuntu\nID_LIKE=debian\n")).status).toBe(1);
    expect(call("is_arch_like", join(dir, "missing")).status).toBe(1);
  });
  it("checks the Node version", () => {
    expect(call("node_major", "v24.22.1").out).toBe("24");
    expect(call("node_major", "nonsense").out).toBe("");
    expect(call("node_suitable", "v24.0.0").status).toBe(0);
    expect(call("node_suitable", "v26.1.0").status).toBe(0);
    expect(call("node_suitable", "v22.9.0").status).toBe(1);
    expect(call("node_suitable", "").status).toBe(1);
  });
  it("resolves the Node choice", () => {
    expect(call("resolve_node_choice", "", "v24.1.0").out).toBe("current");
    expect(call("resolve_node_choice", "", "v22.1.0").out).toBe("24");
    expect(call("resolve_node_choice", "", "").out).toBe("24");
    expect(call("resolve_node_choice", "latest", "v24.1.0").out).toBe("latest");
    expect(call("resolve_node_choice", "24", "v26.1.0").out).toBe("24");
    expect(call("resolve_node_choice", "current", "v26.1.0").out).toBe("current");
    const old = call("resolve_node_choice", "current", "v22.1.0");
    expect(old.status).toBe(1);
    expect(old.err).toMatch(/not 24 or later/);
    expect(call("resolve_node_choice", "18", "").status).toBe(1);
  });
  it("knows a Warden checkout", () => {
    const repo = fileURLToPath(new URL("..", import.meta.url));
    expect(call("is_checkout", repo).status).toBe(0);
    expect(call("is_checkout", dir).status).toBe(1);
    expect(call("is_checkout", "").status).toBe(1);
  });
  it("uses the stable Homebrew opt path, never a Cellar path", () => {
    expect(call("brew_node_dir", "/opt/homebrew", "24").out).toBe("/opt/homebrew/opt/node@24/bin");
    expect(call("brew_node_dir", "/opt/homebrew", "latest").out).toBe("/opt/homebrew/opt/node/bin");
  });
});

describe("install.sh options", () => {
  const runScript = (...args: string[]) => spawnSync("bash", [script, ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: dir } });
  it("documents every flag that replaces a removed question", () => {
    const help = runScript("--help").stdout;
    for (const flag of ["--node", "--home", "--name", "--api-key-file", "--use-shell-key", "--agent", "--connect", "--google-address",
      "--linger", "--no-linger", "--dashboard", "--no-dashboard", "--skip", "--yes", "--no-setup", "--prefix", "--no-path-edit"]) {
      expect(help).toContain(flag);
    }
  });
  it("refuses an unknown option and a flag without its value", () => {
    expect(runScript("--bogus").stderr).toContain("Unknown option: --bogus");
    expect(runScript("--agent").stderr).toContain("--agent needs a value.");
  });
  it("asks no Start question and no ~/.local question", () => {
    const text = readFileSync(script, "utf8");
    expect(text).not.toMatch(/confirm "Start\?"|Install Warden in ~\/\.local instead\?/);
    expect(text).not.toContain("salvorsecurity.com/install.sh");
  });
  it("never says UNTESTED and uses no em dash", () => {
    const text = readFileSync(script, "utf8");
    expect(text).not.toContain("UNTESTED");
    expect(text).not.toContain("\u2014");
  });
});
