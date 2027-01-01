import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { runUninstall } from "../src/cli/uninstall.js";
import { bridgeFiles, takePairLock } from "../src/bridge/local/device.js";
import { launchdPlist, launchdPlistPath, systemdUnit, systemdUnitPath } from "../src/setup/services.js";
import { takeFolderLock } from "../src/setup/bridge-service.js";
import { DataChangedError, inspectData, removeData } from "../src/uninstall/data.js";
import * as ports from "../src/uninstall/ports.js";
import type { System } from "../src/uninstall/ports.js";
import { redactSecrets } from "../src/uninstall/redact.js";
import { processStart } from "../src/process-lock.js";
import { printed } from "./helpers/launchd.js";

const marker = "# Added by the Warden installer";
const pathLine = 'export PATH="$HOME/.local/bin:$PATH"';
const block = "<!-- warden:start -->\nrule\n<!-- warden:end -->";
const pkg = "@salvorhq/warden";
const suffix = "lib/node_modules/" + pkg;
const secret = "sekret-bearer-value-123456";
const read = (file: string) => readFileSync(file, "utf8");

vi.mock("node:fs", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, lstatSync: vi.fn(real.lstatSync), rmSync: vi.fn(real.rmSync), linkSync: vi.fn(real.linkSync), unlinkSync: vi.fn(real.unlinkSync), rmdirSync: vi.fn(real.rmdirSync) };
});

function configText(extra = {}) {
  return JSON.stringify({ bind: ["127.0.0.1"], subject: { name: "Test" }, ...extra });
}

function put(file: string, text = "") {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

function link(file: string, target: string) {
  mkdirSync(dirname(file), { recursive: true });
  symlinkSync(target, file);
  return file;
}

function snapshot(dir: string) {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map(name => {
    const file = join(dir, name);
    const st = lstatSync(file);
    // A lock of the uninstall comes and goes in these two folders, so only their time changes.
    const time = name === "Library" || (st.isDirectory() && basename(file) === "bridge") ? 0 : st.mtimeMs;
    return [name, st.mode, time, st.isFile() ? read(file) : st.isSymbolicLink() ? readlinkSync(file) : ""];
  });
}

function fixture(platform: string) {
  const home = mkdtempSync(join(tmpdir(), "warden-uninstall-"));
  const at = (...parts: string[]) => join(home, ...parts);
  // Each Mac has this folder.
  if (platform === "darwin") mkdirSync(at("Library"));
  const data = at(".config/warden");
  const root = at("source tree");
  const calls: string[][] = [];
  const events: string[] = [];
  const fail = new Set<string>();
  const signals: [number, string][] = [];
  const ps = { table: "", later: "", starts: {} as Record<number, string> };
  /** The WARDEN_HOME of a loaded launchd job, by its label. Without one, launchd does not know the job. */
  const loaded: Record<string, string> = {};
  /** The generation of a loaded bridge job, when it is not "first". */
  const generations: Record<string, string> = {};
  const global = at("npm");
  const bridgeArgs = () => [process.execPath, s.layout.cli, "bridge", "start"];
  const s: System = {
    pollMs: 1, home, platform, systemTemp: at("system-tmp"), pid: 10, ppid: 9, username: "test_user", uid: lstatSync(home).uid, interactive: false,
    env: { HOME: home, TMPDIR: at("tmp"), PATH: at("bin"), XDG_CONFIG_HOME: at("xdg") },
    layout: {
      data, root, nodePrefix: global, cli: join(root, "dist/cli.js"), proxy: join(root, "dist/funnel-proxy.js"),
      funnel: join(root, "scripts/ensure-funnel.mjs"), reader: join(data, "bin/warden-whatsapp-reader"),
      command: at(".local/bin/warden"),
    },
    run(cmd, args) {
      calls.push([cmd, ...args]);
      if (cmd === "ps") return { status: 0, stdout: ps.table, stderr: "" };
      if (cmd === "launchctl" && args[0] === "print") {
        const owner = loaded[args[1]!.split("/").at(-1)!];
        return owner === undefined ? { status: 113, stdout: "", stderr: "" } : { status: 0, stdout: printed(args[1]!, { state: "running", pid: 60, args: bridgeArgs(), env: { WARDEN_HOME: owner, WARDEN_BRIDGE_SERVICE: "1", WARDEN_SERVICE_GENERATION: generations[args[1]!.split("/").at(-1)!] ?? "first" } }), stderr: "" };
      }
      if (!["launchctl bootout", "systemctl --user", "loginctl disable-linger", "npm uninstall"].includes(cmd + " " + args[0])) {
        throw new Error("Unexpected command.");
      }
      events.push(cmd + (existsSync(data) ? " before data" : " after data"));
      if (args[0] === "bootout" && !fail.has(cmd)) delete loaded[args[1]!.split("/").at(-1)!];
      return { status: fail.has(cmd) ? 1 : 0, stdout: secret, stderr: secret };
    },
    processes: {
      list: () => s.run("ps", ["-Ao", "pid=,args="]).stdout,
      started: (pid) => ps.starts[pid] ?? (pid === process.pid ? processStart(pid) : null),
      kill(pid, signal) { signals.push([pid, signal]); events.push(signal + (existsSync(data) ? " before data" : " after data")); },
      async sleep(ms) { expect(ms).toBe(5000); ps.table = ps.later; },
    },
  };
  function job(name: string, owner = s.layout.data, args: string[] = []) {
    const label = (s.env.WARDEN_SERVICE_PREFIX ?? "dev.warden") + "." + name;
    const spec = { label, home: owner, args, cwd: s.layout.root, keepAlive: true, prefix: "", pathEnv: "/bin",
      ...(name === "bridge" ? { args: bridgeArgs(), env: { WARDEN_BRIDGE_SERVICE: "1", WARDEN_SERVICE_GENERATION: "first" } } : {}) };
    return platform === "darwin" ? put(launchdPlistPath(label, home), launchdPlist(spec, "/log"))
      : put(systemdUnitPath(label, s.env, home), systemdUnit(spec, "/log"));
  }
  async function run(args: string[] = ["--yes"], answer?: string, hook?: () => void) {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const prompt = answer === undefined ? undefined : vi.fn(async () => { hook?.(); return answer; });
    const code = await runUninstall(args, { out: log, err: log, prompt }, s);
    const text = lines.join("\n");
    expect(text).not.toMatch(/[^\x20-\x7e\n]/);
    expect(text).not.toContain(secret);
    return { code, text, lines, prompt };
  }
  return { s, at, job, calls, ps, loaded, generations, signals, fail, run, events, global, data };
}

describe.each(["darwin", "linux"])("uninstall on %s", platform => {
  let f: ReturnType<typeof fixture>;
  const mac = platform === "darwin";
  beforeEach(() => { f = fixture(platform); });
  afterEach(() => { rmSync(f.s.home, { recursive: true, force: true }); });

  it("only reads for a dry run and a cancellation", async () => {
    const { at, s, job, ps, run, calls, signals } = f;
    job("server");
    put(at(".bashrc"), marker);
    put(at(".claude/CLAUDE.md"), block);
    put(at("tmp/warden-install-aBc123"));
    put(join(s.layout.data, "config.yaml"), configText());
    put(s.layout.command, "# Warden MCP command");
    put(join(f.global, suffix, "package.json"));
    ps.table = "20 node " + s.layout.cli + " web serve";
    const original = snapshot(s.home);
    const dry = await run(["--dry-run", "--disable-linger"], "yes");
    expect(dry.code).toBe(0);
    expect(dry.prompt).not.toHaveBeenCalled();
    for (const word of ["Dry run: nothing is changed.", "would stop", "dev.warden.server", "Process 20",
      "would remove", "~/.config/warden", "warden-install-aBc123", "would edit", "~/.bashrc.warden-bak",
      "CLAUDE.md.warden-bak", "would keep", "would leave", "npm uninstall -g @salvorhq/warden"]) expect(dry.text).toContain(word);
    expect(dry.text).toContain("check PATH for another warden command");
    expect(dry.text.includes("systemctl --user daemon-reload")).toBe(!mac);
    expect(dry.text).toContain("program path only");
    expect(dry.text).toContain("by hand in a terminal");
    expect(snapshot(s.home)).toEqual(original);
    const cancel = await run([], "n");
    expect(cancel.prompt).toHaveBeenCalledExactlyOnceWith("Remove Warden from this computer? [y/N] ");
    expect(cancel.code).toBe(1);
    expect(cancel.text).toContain("Cancelled. Nothing was changed.");
    expect(snapshot(s.home)).toEqual(original);
    expect(calls.filter(call => call[1] !== "print")).toEqual(Array(2).fill(["ps", "-Ao", "pid=,args="]));
    expect(signals).toEqual([]);
  });

  it("rejects flags, positionals, unsupported systems and non-interactive use before discovery", async () => {
    const { run, calls, s } = f;
    Object.defineProperty(s, "layout", { get() { throw new Error("Unexpected access."); } });
    for (const arg of ["--bad", "thing", "--yes=no"]) {
      const result = await run(["--yes", arg]);
      expect(result.code).toBe(1);
      expect(result.lines).toHaveLength(2);
      expect(result.lines[1]).toBe("Usage: warden uninstall [--dry-run] [--yes | -y] [--keep-data] [--disable-linger]");
    }
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.text).toBe("warden uninstall needs a terminal to ask first. Run it again with --yes to continue without asking, or with --dry-run to see the plan.");
    s.platform = "win32";
    expect((await run()).text).toContain("Linux and macOS");
    expect(calls).toEqual([]);
  });

  it.each(["--help", "-h"])("prints %s before it checks the system", async flag => {
    Object.defineProperty(f.s, "platform", { get() { throw new Error("Unexpected access."); } });
    const result = await f.run([flag]);
    expect(result.code).toBe(0);
    expect(result.lines[0]).toContain("Usage: warden uninstall");
    expect(result.lines[1]).toContain("Remove Warden");
    for (const option of ["--dry-run", "--yes, -y", "--keep-data", "--disable-linger"]) {
      expect(result.lines.slice(2).join("\n")).toContain(option);
    }
    expect(f.calls).toEqual([]);
  });

  it.each(["EOF", "Ctrl-C"])("cancels without changes when the prompt rejects on %s", async reason => {
    f.job("server");
    put(join(f.data, "config.yaml"), configText());
    const before = snapshot(f.s.home);
    const result = await f.run([], "", () => { throw new Error(reason); });
    expect(result.code).toBe(1);
    expect(result.lines.at(-1)).toBe("Cancelled. Nothing was changed.");
    expect(f.events).toEqual([]);
    expect(snapshot(f.s.home)).toEqual(before);
  });

  it.each(["", "apiVersion: v1\nkind: Pod\n"])("keeps a project with config.yaml (%j)", async config => {
    const { s, at, run } = f;
    const project = s.layout.data = at("dev/myproject");
    put(join(project, "config.yaml"), config);
    const source = put(join(project, "src/main.ts"), "mine");
    put(join(project, "README.md"));
    put(join(project, ".git/index"));
    const before = snapshot(s.home);
    const dry = await run(["--dry-run"]);
    expect(dry.text).toContain("cannot verify config.yaml");
    expect(dry.lines).not.toContain("  ~/dev/myproject/config.yaml");
    expect((await run()).code).toBe(1);
    expect(snapshot(s.home)).toEqual(before);
    expect(read(source)).toBe("mine");
  });

  it("refuses Documents with Logs and an empty config.yaml", async () => {
    f.s.layout.data = f.at("Documents");
    put(f.at("Documents/Logs/photo.jpg"), "mine");
    expect((await f.run()).code).toBe(1);
    put(f.at("Documents/config.yaml"), "");
    const before = snapshot(f.s.home);
    expect((await f.run()).code).toBe(1);
    expect(snapshot(f.s.home)).toEqual(before);
  });

  it("keeps a project with a foreign config and continues the uninstall", async () => {
    const project = f.s.layout.data = f.at("dev/project");
    put(join(project, "config.yaml"), "name: my app");
    for (const name of [".env", "build/out.js", "bin/run", "logs/app.log", "tmp/cache", "api-token"]) {
      put(join(project, name), "mine");
    }
    const service = f.job("server");
    const before = snapshot(project);
    expect((await f.run()).code).toBe(1);
    expect(snapshot(project)).toEqual(before);
    expect(existsSync(service)).toBe(false);
  });

  it("refuses a work folder with only logs, tokens and a report", async () => {
    f.s.layout.data = f.at("work");
    for (const name of ["logs/log", "tokens/file", "report.docx"]) put(f.at("work", name), "mine");
    const before = snapshot(f.s.home);
    expect((await f.run()).code).toBe(1);
    expect(snapshot(f.s.home)).toEqual(before);
  });

  it("refuses an obsolete config even with a real Warden database", async () => {
    put(join(f.data, "config.yaml"), configText({ removed_key: secret }));
    openDb(join(f.data, "warden.db")).close();
    const before = snapshot(f.s.home);
    const result = await f.run();
    expect(result.code).toBe(1);
    expect(result.text).toContain("cannot verify config.yaml");
    expect(result.text).toContain("current Warden schema");
    expect(result.text).toContain("by hand");
    expect(result.text).toContain("docs/install.md");
    expect(snapshot(f.s.home)).toEqual(before);
  });

  it.each(["missing config", "shared folder"])("completes the other steps after refusal for a %s", async reasonType => {
    const { at, calls, data, job, ps, run, s, signals } = f;
    const shared = reasonType === "shared folder";
    if (shared) {
      put(join(data, "config.yaml"), configText());
      put(join(data, "other.txt"), "mine");
    }
    const db = join(data, "warden.db");
    openDb(db).close();
    chmodSync(db, 0o400);
    put(join(data, "logs/file"), "keep");
    const service = job("server");
    ps.table = "50 node " + s.layout.proxy;
    const profile = put(at(".profile"), marker);
    const rules = put(at(".claude/CLAUDE.md"), block);
    const temp = put(at("tmp/warden-install-aBc123"));
    put(s.layout.command, "# Warden MCP command");
    put(join(f.global, suffix, "package.json"));
    const before = snapshot(s.home);
    const original = snapshot(data);
    const reason = shared ? "Unknown entries: other.txt"
      : "no valid Warden config.yaml, so this folder is not recognized as a Warden data folder";
    const manual = shared ? "Remove Warden's own entries by hand" : "To remove Warden by hand";
    const dry = await run(["--dry-run", "--disable-linger"]);
    expect(dry.code).toBe(1);
    expect(dry.text).toContain(reason);
    expect(dry.text).toContain(manual);
    expect(dry.lines).not.toContain("  ~/.config/warden/warden.db");
    expect(snapshot(s.home)).toEqual(before);
    expect(f.events).toEqual([]);

    const result = await run(["--yes", "--disable-linger"]);
    expect(result.code).toBe(1);
    expect(result.text).toContain(reason);
    expect(result.text).toContain(manual);
    expect(result.text).toContain(shared ? "--keep-data" : "docs/install.md");
    expect(snapshot(data)).toEqual(original);
    expect(existsSync(service)).toBe(false);
    expect(signals).toEqual([[50, "SIGTERM"]]);
    expect(read(profile)).toBe("");
    expect(read(rules)).toBe("");
    expect(existsSync(temp)).toBe(false);
    if (!mac) expect(calls).toContainEqual(["loginctl", "disable-linger", "test_user"]);
    expect(calls.at(-1)).toEqual(["npm", "uninstall", "-g", pkg]);
    expect(existsSync(s.layout.command)).toBe(false);
  });

  it("keeps files inside a refused folder even when other steps use them", async () => {
    const { at, calls, data, run, s } = f;
    put(join(data, "warden.db"), "keep");
    link(at(".profile"), put(join(data, "profile"), marker));
    s.env.npm_config_prefix = data;
    put(join(data, suffix, "package.json"));
    s.layout.command = put(join(data, "bin/warden"), "# Warden MCP command");
    const outside = put(at(".bashrc"), marker);
    const before = snapshot(data);
    expect((await run()).code).toBe(1);
    expect(snapshot(data)).toEqual(before);
    expect(calls.map(call => call[0])).not.toContain("npm");
    expect(read(outside)).toBe("");
  });

  it("refuses a shared project in both plans and still edits the profile", async () => {
    const project = f.s.layout.data = f.at("dev/myproject");
    f.s.layout.reader = join(project, "bin/warden-whatsapp-reader");
    for (const name of ["src/main.ts", "bin/run", "build/out.js", "tmp/cache", "logs/app.log", "run/app.pid",
      ".env", ".env.0123456789abcdef.tmp", ".DS_Store", "warden.db"]) put(join(project, name), secret);
    put(f.s.layout.reader, "reader");
    put(join(project, "config.yaml"), configText());
    const profile = put(f.at(".profile"), marker);
    const before = snapshot(project);
    const dry = await f.run(["--dry-run"]);
    expect(snapshot(project)).toEqual(before);
    expect(read(profile)).toBe(marker);
    const result = await f.run();
    for (const output of [dry, result]) {
      expect(output.code).toBe(1);
      expect(output.text).toContain("Refused to remove ~/dev/myproject");
      expect(output.text).toContain("Unknown entries: src");
      expect(output.text).not.toContain("main.ts");
      expect(output.text).toContain("Remove Warden's own entries by hand");
      expect(output.text).toContain("move the other files away");
      expect(output.text).toContain("run warden uninstall again");
      expect(output.text).toContain("--keep-data");
      expect(output.text).not.toContain("OPENROUTER_API_KEY");
      expect(output.text).not.toContain("delete bin/warden-whatsapp-reader");
      expect(output.lines).not.toContain("  ~/dev/myproject/config.yaml");
    }
    const plan = dry.lines.slice(1).filter(line => !line.includes("Keychain")).map(line => line.replace("would", "will"));
    expect(result.lines.slice(1, plan.length + 1)).toEqual(plan);
    expect(snapshot(project)).toEqual(before);
    expect(read(profile)).toBe("");
  });

  it("protects the entire project when only Github-Token is unknown", async () => {
    put(join(f.data, "config.yaml"), configText());
    for (const name of ["tokens/colors.json", "tokens/main", "google/maps-key.txt", "notion/export.md",
      "Github-Token", "pre-migrate-notes/a.txt"]) put(join(f.data, name), secret);
    const before = snapshot(f.data);
    for (const args of [["--dry-run"], ["--yes"], ["--yes", "--keep-data"]]) {
      const result = await f.run(args);
      const keep = args.includes("--keep-data");
      expect(result.code).toBe(keep ? 0 : 1);
      expect(result.text.includes("Unknown entries: Github-Token")).toBe(!keep);
      expect(result.text).toContain("pre-migrate-notes (older copy made by warden data migrate, delete by hand if you no longer need it)");
      expect(snapshot(f.data)).toEqual(before);
    }
  });

  it.each([true, false])("refuses a change of folder use after confirmation (shared at first: %s)", async shared => {
    const config = put(join(f.data, "config.yaml"), configText());
    const log = put(join(f.data, "logs/service.log"), "mine");
    const notes = join(f.data, "notes.txt");
    if (shared) put(notes);
    const result = await f.run([], "yes", () => {
      if (shared) renameSync(notes, f.at("saved"));
      else put(notes);
    });
    expect(result.text).toContain("Refused to remove ~/.config/warden");
    expect(result.text).toContain("Unknown entries: notes.txt");
    expect(result.text).toContain("--keep-data");
    expect(result.code).toBe(1);
    expect(read(config)).toBe(configText());
    expect(read(log)).toBe("mine");
  });

  it("rechecks shared status even if the list of protected names stays the same", async () => {
    const db = join(f.data, "warden.db");
    const config = put(join(f.data, "config.yaml"), configText({ db_path: db }));
    mkdirSync(db); // Wrong type, so the folder is shared.
    const result = await f.run([], "yes", () => {
      renameSync(db, f.at("saved"));
      put(db, "protected"); // Valid type, but db_path still protects it.
    });
    expect(result.code).toBe(1);
    expect(read(config)).toBe(configText({ db_path: db }));
    expect(read(db)).toBe("protected");
  });

  it("lists only the first 20 unknown names and counts the rest", async () => {
    put(join(f.data, "config.yaml"), configText());
    const names = Array.from({ length: 23 }, (_, i) => "note-" + (10 + i));
    for (const name of names) put(join(f.data, name), secret);
    const before = snapshot(f.data);
    for (const args of [["--dry-run"], ["--yes"]]) {
      const result = await f.run(args);
      expect(result.code).toBe(1);
      expect(result.text).toContain("Unknown entries: " + names.slice(0, 20).join(", ") + " and 3 more");
      for (const name of names.slice(20)) expect(result.text).not.toContain(name);
      expect(snapshot(f.data)).toEqual(before);
    }
  });

  it("keeps logs beside a photo outside HOME", async () => {
    const { s, at, run } = f;
    const original = s.home;
    s.home = s.env.HOME = at("home");
    try {
      mkdirSync(s.home);
      s.layout.data = at("volume/backup");
      put(at("volume/backup/config.yaml"), configText());
      put(at("volume/backup/logs/service.log"));
      const photo = put(at("volume/backup/photo.jpg"), "mine");
      expect((await run()).code).toBe(1);
      expect(readdirSync(s.layout.data).sort()).toEqual(["config.yaml", "logs", "photo.jpg"]);
      expect(read(photo)).toBe("mine");
    } finally { s.home = original; }
  });

  it.each(["XDG_CONFIG_HOME", "CODEX_HOME"])("protects the data folder if it equals %s", async key => {
    f.s.env[key] = f.data;
    const config = put(join(f.data, "config.yaml"), configText());
    expect((await f.run()).code).toBe(1);
    expect(existsSync(config)).toBe(true);
    const plan = await f.run(["--dry-run"]);
    expect(plan.text).toContain("unsafe path");
    expect(plan.text).not.toContain("~/.config/warden/config.yaml");
  });

  it.each(["", ".config"])("refuses a link to ~/%s by folder identity", async name => {
    const target = f.at(name);
    put(join(target, "config.yaml"), configText());
    link(f.data, target);
    const result = await f.run();
    expect(result.code).toBe(1);
    expect(result.text).toContain("unsafe path");
    expect(readlinkSync(f.data)).toBe(target);
    expect(read(join(target, "config.yaml"))).toBe(configText());
  });

  it.for(["", ".config"])("protects a case variant of ~/%s", async (name, ctx) => {
    const target = f.at(name);
    put(join(target, "config.yaml"), configText());
    const alias = name ? f.at(".CONFIG") : f.s.home.replace("warden-uninstall-", "WARDEN-UNINSTALL-");
    ctx.skip(!existsSync(join(alias, "config.yaml")), "Case-sensitive file system");
    f.s.layout.data = alias;
    const before = snapshot(f.s.home);
    const result = await f.run();
    expect(result.code).toBe(1);
    expect(result.text).toContain("unsafe path");
    if (mac) expect(result.text).toContain("Refused to remove ~" + (name ? "/.CONFIG" : "") + ".");
    expect(snapshot(f.s.home)).toEqual(before);
  });

  it("protects the real parent of a linked home and the parents of a linked package", () => {
    const parent = f.at("parent");
    mkdirSync(join(parent, "home"), { recursive: true });
    const alias = link(f.at("alias"), join(parent, "home"));
    put(join(parent, "config.yaml"), configText());
    f.s.layout.data = parent;
    expect(inspectData({ ...f.s, home: alias }, false).action).toBe("refuse");
    f.s.layout.root = alias;
    expect(inspectData(f.s, false).action).toBe("refuse");
  });

  it("keeps the normal data folder eligible for removal under a linked home", async () => {
    const alias = link(f.at("alias"), f.s.home);
    f.s.layout.data = join(alias, ".config/warden");
    put(join(f.data, "config.yaml"), configText());
    expect((await f.run()).code).toBe(0);
    expect(existsSync(f.data)).toBe(false);
  });

  it("unlinks known links without touching their targets", async () => {
    const photo = put(f.at("outside/photo"), "mine");
    put(join(f.data, "config.yaml"), configText());
    link(join(f.data, "logs"), f.at("outside"));
    link(join(f.data, ".env"), photo);
    expect((await f.run()).code).toBe(0);
    expect(existsSync(f.data)).toBe(false);
    expect(read(photo)).toBe("mine");
  });

  it.each(["bin", "tokens", "warden.db", "old-token", "web-token", "pre-migrate-link", "pre-migrate-file"])(
    "refuses the whole folder for a wrong type at %s", async name => {
      put(join(f.data, "config.yaml"), configText());
      const path = join(f.data, name);
      if (name === "warden.db") put(join(path, "personal"));
      else if (name.endsWith("-token") || name.endsWith("-link")) link(path, f.at("outside"));
      else put(path);
      const before = snapshot(f.data);
      const result = await f.run();
      expect(result.code).toBe(1);
      expect(result.text).toContain("Unknown entries: " + name);
      expect(snapshot(f.data)).toEqual(before);
    });

  it.each(["logs", "logs/mount"])("keeps a different device at %s", async name => {
    const mount = join(f.data, name);
    const file = put(join(mount, "mine"), "safe");
    put(join(f.data, "config.yaml"), configText());
    const original = ports.stat;
    const spy = vi.spyOn(ports, "stat").mockImplementation(path => {
      const entry = original(path);
      if (path === mount && entry) entry.dev++;
      return entry;
    });
    try {
      const result = await f.run();
      expect(result.code).toBe(0);
      expect(result.text).toContain("Kept 1 entry: logs");
      expect(read(file)).toBe("safe");
    } finally { spy.mockRestore(); }
  });

  it("checks each planned inode after confirmation", async () => {
    const dir = join(f.data, "logs");
    put(join(f.data, "config.yaml"), configText());
    put(join(dir, "original"));
    const result = await f.run([], "yes", () => {
      renameSync(dir, f.at("saved"));
      put(join(dir, "new"), "keep");
    });
    expect(result.code).toBe(1);
    expect(result.lines).toContain("The data folder changed after the plan was made. Run warden uninstall again.");
    expect(read(join(dir, "new"))).toBe("keep");
  });

  it("keeps config.yaml after a partial removal so a second run can finish", async () => {
    const config = put(join(f.data, "config.yaml"), configText());
    const env = put(join(f.data, ".env"));
    const token = put(join(f.data, "tokens/agent"), secret);
    const real = vi.mocked(rmSync).getMockImplementation()!;
    vi.mocked(rmSync).mockImplementation((path, options) => {
      if (path === dirname(token)) throw Object.assign(new Error(secret), { code: "EACCES", path: token });
      real(path, options);
    });

    let first: Awaited<ReturnType<typeof f.run>>;
    try { first = await f.run(); } finally { vi.mocked(rmSync).mockImplementation(real); }
    expect(first.code).toBe(1);
    expect(first.lines.filter(line => line.startsWith("  ~/.config/warden/"))).toEqual([
      "  ~/.config/warden/.env", "  ~/.config/warden/tokens", "  ~/.config/warden/config.yaml",
    ]);
    expect(first.lines).toContain("Could not remove tokens: EACCES");
    expect(first.text).not.toContain("tokens/agent");
    expect(existsSync(env)).toBe(false);
    expect(read(config)).toBe(configText());
    expect(existsSync(token)).toBe(true);

    const second = await f.run();
    expect(second.code).toBe(0);
    expect(existsSync(f.data)).toBe(false);
  });

  it("reports only the planned entry and error code if the folder recheck fails", async () => {
    const config = put(join(f.data, "config.yaml"), configText());
    const logs = join(f.data, "logs");
    put(join(logs, "service.log"), secret);
    const original = ports.stat;
    const spy = vi.spyOn(ports, "stat");
    try {
      const result = await f.run([], "yes", () => {
        spy.mockImplementation(path => {
          if (path === logs) throw Object.assign(new Error(secret), { code: "EIO", path });
          return original(path);
        });
      });
      expect(result.code).toBe(1);
      expect(result.lines).toContain("Could not remove logs: EIO");
      expect(read(config)).toBe(configText());
    } finally { spy.mockRestore(); }
  });

  it("allows SQLite to remove its sidecars before the data check", async () => {
    put(join(f.data, "config.yaml"), configText());
    put(join(f.data, "warden.db"));
    const wal = put(join(f.data, "warden.db-wal"));
    const result = await f.run([], "yes", () => { renameSync(wal, f.at("saved-wal")); });
    expect(result.text).toContain("~/.config/warden/warden.db-wal");
    expect(result.code).toBe(0);
    expect(existsSync(f.data)).toBe(false);
  });

  it("never adds a new allowlisted name after confirmation", async () => {
    put(join(f.data, "config.yaml"), configText());
    const file = join(f.data, "logs/new");
    const result = await f.run([], "yes", () => { put(file, "mine"); });
    expect(result.code).toBe(1);
    expect(read(file)).toBe("mine");
  });

  it("protects the configured database and its sidecars even under an allowed name", async () => {
    const db = put(join(f.data, "warden.db"), "keep");
    const wal = put(db + "-wal", "keep");
    put(join(f.data, "config.yaml"), configText({ db_path: db }));
    expect((await f.run()).code).toBe(0);
    for (const file of [db, wal]) expect(read(file)).toBe("keep");
  });

  it("protects a database inside logs when db_path uses a linked parent", async () => {
    const db = put(join(f.data, "logs/store.db"), "keep");
    const alias = link(f.at("alias"), dirname(db));
    put(join(f.data, "config.yaml"), configText({ db_path: join(alias, "store.db") }));
    expect((await f.run()).code).toBe(0);
    expect(read(db)).toBe("keep");
  });

  it.for(["db_path", "whatsapp.db_path"])("protects a case variant of %s", async (key, ctx) => {
    const file = put(join(f.data, "logs/store.db"), "keep");
    const db_path = f.at(".config/Warden/Logs/STORE.db");
    ctx.skip(!existsSync(db_path), "Case-sensitive file system");
    const whatsapp = key === "whatsapp.db_path";
    put(join(f.data, "config.yaml"), configText(whatsapp ? { whatsapp: { db_path } } : { db_path }));
    const result = await f.run();
    expect(result.code).toBe(whatsapp ? 1 : 0);
    expect(read(file)).toBe("keep");
  });

  it.each(["warden.db", "logs/nested/store.db"])("protects a database by inode at %s", async name => {
    const file = put(join(f.data, name), "keep");
    const db_path = f.at("other.db");
    linkSync(file, db_path);
    put(join(f.data, "config.yaml"), configText({ db_path }));
    expect((await f.run()).code).toBe(0);
    expect(read(file)).toBe("keep");
  });

  it("refuses invalid agent names and temporary copies", async () => {
    const hex = "0123456789abcdef";
    const unknown = ["Github-token", "a.b-token", "bad id-token", ".agent-token", "_agent-token",
      "a".repeat(65) + "-token", "pre-migrate-", "not-mine." + hex + ".tmp", "A-token." + hex + ".tmp",
      "funnel-token." + hex.toUpperCase() + ".tmp", "web-token." + hex.slice(1) + ".tmp", "web-token." + hex + "0.tmp"];
    put(join(f.data, "config.yaml"), configText());
    for (const name of unknown) put(join(f.data, name));
    const before = snapshot(f.data);
    const result = await f.run();
    expect(result.code).toBe(1);
    expect(result.text).toContain("Unknown entries: " + unknown.sort().join(", "));
    expect(snapshot(f.data)).toEqual(before);
  });

  it("removes Warden entries but keeps the older copy and its parent", async () => {
    const copy = join(f.data, "pre-migrate-x");
    put(join(copy, "notes.txt"), "mine");
    const before = snapshot(copy);
    put(join(f.data, "config.yaml"), configText());
    put(join(f.data, "logs/file"));
    put(join(f.data, "warden.db"));
    const dry = await f.run(["--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.lines).toContain("  ~/.config/warden/config.yaml");
    expect(dry.lines).not.toContain("  ~/.config/warden (if empty)");
    const result = await f.run();
    expect(result.code).toBe(0);
    for (const output of [dry, result]) {
      expect(output.text).toContain("~/.config/warden/pre-migrate-x (older copy made by warden data migrate, delete by hand if you no longer need it)");
    }
    expect(result.text.split("Uninstall complete.")[1]).toContain("Kept ~/.config/warden.");
    expect(readdirSync(f.data)).toEqual(["pre-migrate-x"]);
    expect(snapshot(copy)).toEqual(before);
  });

  it.each([false, true])("protects an older copy from a linked profile edit (keep data: %s)", async keep => {
    put(join(f.data, "config.yaml"), configText());
    const profile = put(join(f.data, "pre-migrate-x/profile"), marker);
    link(f.at(".profile"), profile);
    expect((await f.run(keep ? ["--yes", "--keep-data"] : ["--yes"])).code).toBe(0);
    expect(read(profile)).toBe(marker);
  });

  it("refuses a new older copy after confirmation before it removes any files", async () => {
    const config = put(join(f.data, "config.yaml"), configText());
    const copy = join(f.data, "pre-migrate-new/notes");
    const result = await f.run([], "yes", () => { put(copy, "mine"); });
    expect(result.code).toBe(1);
    expect(result.lines).toContain("The data folder changed after the plan was made. Run warden uninstall again.");
    expect(read(config)).toBe(configText());
    expect(read(copy)).toBe("mine");
  });

  it("keeps a .DS_Store directory and its parent without refusal", async () => {
    put(join(f.data, "config.yaml"), configText());
    const file = put(join(f.data, ".DS_Store/photo"), "mine");
    const result = await f.run();
    expect(result.code).toBe(0);
    expect(result.text).toContain("Kept ~/.config/warden. Kept 1 entry: .DS_Store");
    expect(readdirSync(f.data)).toEqual([".DS_Store"]);
    expect(read(file)).toBe("mine");
  });

  it("keeps a .DS_Store link and a migration backup on another device", async () => {
    put(join(f.data, "config.yaml"), configText());
    const ds = link(join(f.data, ".DS_Store"), f.at("other"));
    const mount = join(f.data, "pre-migrate-old");
    const file = put(join(mount, "mine"), "safe");
    const original = ports.stat;
    const spy = vi.spyOn(ports, "stat").mockImplementation(path => {
      const entry = original(path);
      if (path === mount && entry) entry.dev++;
      return entry;
    });
    try {
      expect((await f.run()).code).toBe(0);
      expect(readlinkSync(ds)).toBe(f.at("other"));
      expect(read(file)).toBe("safe");
    } finally { spy.mockRestore(); }
  });

  it.each([false, true])("lists and removes a complete Warden folder (.DS_Store: %s)", async withStore => {
    const files = ["config.yaml", ".env", "warden.db", "warden.db-shm", "warden.db-wal", "warden.db-journal",
      "web-token", "web-session-key", "web-sessions.json", "funnel.json", "funnel-token", "funnel-upstream-token",
      "memory-hmac.key", "memory-machine-id", "signing-identity", "reboot-baseline.json", "reboot-report.json",
      "funnel-watchdog.json", "whatsapp-reader.json", "a2-b_c-token", "a".repeat(64) + "-token"];
    // github-token matches the legacy shape because github is a valid agent ID.
    files.push("github-token");
    for (const name of [".env", "config.yaml", "web-token", "agent-token"]) files.push(name + ".0123456789abcdef.tmp");
    if (withStore) files.push(".DS_Store");
    const dirs = ["tokens", "google", "granola", "notion", "run", "bin", "build", "logs", "tmp"];
    for (const name of files) put(join(f.data, name), name === "config.yaml" ? configText() : "");
    for (const name of dirs) put(join(f.data, name, "nested/file"));
    const dry = await f.run(["--dry-run"]);
    for (const name of [...files, ...dirs]) expect(dry.lines).toContain("  ~/.config/warden/" + name);
    expect(dry.lines).toContain("  ~/.config/warden (if empty)");
    expect((await f.run()).code).toBe(0);
    expect(existsSync(f.data)).toBe(false);
  });

  it.each(["store.db", "~/store.db"])("reports the service and shell paths for %s", async value => {
    const service = put(join(f.s.layout.root, value), "service");
    const expanded = put(f.at("store.db"), "home");
    put(join(f.data, "config.yaml"), configText({ db_path: value }));
    const result = await f.run();
    expect(result.code).toBe(0);
    expect(result.text).toContain("~/source tree/" + value + " is NOT removed");
    expect(result.text).toContain(resolve(value) + " is NOT removed");
    if (value.startsWith("~/")) expect(result.text).toContain("db_path ~/store.db is NOT removed");
    expect(read(service)).toBe("service");
    expect(read(expanded)).toBe("home");
  });

  it.each(["y", "YES", "-y", "--yes"])("accepts %s and keeps external databases", async answer => {
    const { s, at, data, run } = f;
    const db = put(at("outside.db"), "owner");
    const wa = put(at("chat.db"), "private");
    put(join(data, "config.yaml"), configText({ db_path: db, whatsapp: { db_path: wa } }));
    link(join(data, "logs"), dirname(wa));
    put(join(data, "funnel.json"), '{"publicOrigin":"https://host:8443"}');
    put(s.layout.reader);
    const flag = answer.startsWith("-");
    const result = await run(flag ? [answer] : [], answer);
    expect(result.code).toBe(0);
    expect(result.prompt).toHaveBeenCalledTimes(flag ? 0 : 1);
    expect(result.text).toContain("~/outside.db is NOT removed");
    expect(result.text).toContain("tailscale funnel --https=8443 off");
    expect(result.text.includes("Full Disk Access")).toBe(mac);
    expect(result.text.includes("Warden keeps no Keychain items.")).toBe(mac);
    expect(read(db)).toBe("owner");
    expect(read(wa)).toBe("private");
    expect(existsSync(data)).toBe(false);
  });

  it("keeps all data but removes services, profiles and the program", async () => {
    const { s, at, job, data, run } = f;
    put(join(data, "tokens/agent"), secret);
    const before = snapshot(data);
    const service = job("server");
    put(at(".profile"), marker);
    put(s.layout.command, "#!/bin/sh\n# Warden MCP command\n");
    const result = await run(["-y", "--keep-data"]);
    expect(result.code).toBe(0);
    expect(result.text).toContain("Kept ~/.config/warden");
    expect(snapshot(data)).toEqual(before);
    expect(existsSync(service)).toBe(false);
    expect(existsSync(s.layout.command)).toBe(false);
    expect(read(at(".profile"))).toBe("");
  });

  it("rejects roots, parents, unknown folders and data that contains WhatsApp", async () => {
    const { s, at, run, data } = f;
    for (const dir of ["/", "/var", s.home, dirname(s.home), ...[".config", ".local", "Library", ".claude", ".codex"].map(d => at(d))]) {
      s.layout.data = dir;
      expect(inspectData(s, false).action).toBe("refuse");
    }
    s.layout.data = data;
    const file = put(join(data, "personal"), "private");
    expect((await run()).code).toBe(1);
    put(join(data, "config.yaml"), configText({ whatsapp: { db_path: file } }));
    expect((await run()).code).toBe(1);
    expect(read(file)).toBe("private");
  });

  it("unlinks only the data link and leaves empty folders alone", async () => {
    const { at, data, run } = f;
    const external = put(at("other/warden.db"), "kept");
    link(data, at("other"));
    expect((await run()).text).toContain("Left ~/other in place");
    expect(existsSync(data)).toBe(false);
    expect(read(external)).toBe("kept");
    mkdirSync(data);
    expect((await run()).code).toBe(0);
    expect(existsSync(data)).toBe(true);
  });

  it("strips only the installer lines, preserves bytes and modes, and backs up once", async () => {
    const { at, run, s } = f;
    const mine = 'export PATH="/opt/mine:$PATH"';
    const original = ["# me", "", "", "  " + marker, pathLine, pathLine, mine, "user", pathLine, marker, "# stop", pathLine, ""].join("\r\n");
    const file = put(at(".bashrc"), original);
    chmodSync(file, 0o640);
    put(file + ".warden-bak", "old");
    const fish = put(at(".config/fish/config.fish"), marker + "\nfish_add_path /a b\nme");
    const plain = put(at(".zshrc"), pathLine);
    const target = put(at("user-profile"), marker + "\n" + pathLine + "\nend");
    link(at(".zprofile"), target);
    link(at(".bash_profile"), at(".config"));
    expect((await run()).text).toContain("not a regular file");
    expect(read(file)).toBe(["# me", "", mine, "user", pathLine, "# stop", pathLine, ""].join("\r\n"));
    expect(lstatSync(file).mode & 0o777).toBe(0o640);
    expect(read(file + ".warden-bak.1")).toBe(original);
    expect(read(file + ".warden-bak")).toBe("old");
    expect(read(fish)).toBe("me");
    expect(read(plain)).toBe(pathLine);
    expect(existsSync(plain + ".warden-bak")).toBe(false);
    expect(read(target)).toBe("end");
    expect(lstatSync(at(".zprofile")).isSymbolicLink()).toBe(true);
    const after = snapshot(s.home);
    expect((await run()).code).toBe(0);
    expect(snapshot(s.home)).toEqual(after);
  });

  it("shows each profile edit and keeps the first different line and all lines after it", async () => {
    const mine = 'export PATH="$PATH:/mine"';
    // A user line survives if it differs from both installer shapes. A matching second line does not.
    const extra = "fish_add_path /mine";
    const file = put(f.at(".profile"), ["x", "", "", marker, pathLine, mine, extra, ""].join("\n"));
    const fish = put(f.at(".config/fish/config.fish"), [marker, "fish_add_path /bin", extra, "fish_add_path /third"].join("\n"));
    const dry = await f.run(["--dry-run"]);
    expect(dry.lines.filter(line => line.includes("Remove: "))).toEqual([
      marker, "fish_add_path /bin", extra, "(blank line)", marker, pathLine,
    ].map(line => "    Remove: " + line));
    expect((await f.run()).code).toBe(0);
    expect(read(file)).toBe(["x", "", mine, extra, ""].join("\n"));
    expect(read(fish)).toBe("fish_add_path /third");
    const after = snapshot(f.s.home);
    expect((await f.run()).code).toBe(0);
    expect(snapshot(f.s.home)).toEqual(after);
  });

  it("hides URL path tokens and keeps only exact MCP and Warden paths", async () => {
    put(f.at(".cursor/mcp.json"), JSON.stringify({ mcpServers: {
      warden: { url: "https://host.example:8080/u/" + secret + "/mcp" },
      warden2: { url: "https://host.example/warden" },
      warden3: { url: "https://host.example/mcp/" },
    } }));
    const result = await f.run();
    expect(result.text).toContain("https://host.example:8080/(path not shown)");
    expect(result.text).toContain("https://host.example/warden");
    expect(result.text).toContain("https://host.example/(path not shown)");
  });

  it("reports inline Codex entries and flags unreadable rows without their contents", async () => {
    const file = put(f.at(".codex/config.toml"), [
      "[mcp_servers]", 'warden = { url = "https://host/mcp" }', '"other" = { url = "http://localhost:7410/mcp" }',
    ].join("\n"));
    const result = await f.run();
    expect(result.text).toContain("codex mcp remove warden");
    expect(result.text).toContain("codex mcp remove other");
    expect(result.text).not.toContain("check it by hand");
    put(file, read(file) + '\nlocal = { url = "http://localhost:7410/mcp", headers = { auth = "' + secret + '" } }');
    const complex = await f.run();
    expect(complex.text).toContain("codex mcp remove local");
    expect(complex.text).toContain("check it by hand");
    put(file, "[mcp_servers]\nwarden = { url = 'https://host/mcp' }\nbroken = " + secret);
    const bad = await f.run();
    expect(bad.text).toContain("codex mcp remove warden");
    expect(bad.text).toContain("could not read ~/.codex/config.toml, check it by hand");
  });

  it("skips the sweep for a second service prefix that shares the CLI", async () => {
    const { s, ps, job, run, calls, signals } = f;
    const owner = job("server");
    s.env.WARDEN_SERVICE_PREFIX = "second.warden";
    const other = job("server", f.at("second-home"), ["node", s.layout.cli, "service", "serve", secret]);
    delete s.env.WARDEN_SERVICE_PREFIX;
    ps.table = "4242 node " + s.layout.cli + " service serve";
    const dry = await run(["--dry-run"]);
    expect(dry.text).toContain("skipped the process sweep");
    expect(dry.text).toContain(other.replace(s.home, "~"));
    expect(dry.text).not.toContain("Process 4242");
    expect((await run()).code).toBe(0);
    expect(signals).toEqual([]);
    expect(calls.map(call => call[0])).not.toContain("ps");
    expect(existsSync(other)).toBe(true);
    expect(existsSync(owner)).toBe(false);
  });

  it("skips the sweep for an escaped program path in another service", async () => {
    const { layout } = f.s;
    layout.root = f.at("R&D 100% done/warden");
    layout.cli = join(layout.root, "dist/cli.js");
    const other = f.job("other", f.at("other"), ["node", layout.cli, "service", "serve"]);
    expect(read(other)).toContain(mac ? "R&amp;D 100% done" : "R&D 100%% done");
    f.ps.table = "4242 node " + layout.cli + " service serve";
    expect((await f.run()).text).toContain("skipped the process sweep");
    expect(f.signals).toEqual([]);
  });

  it("checks the real program path again after confirmation", async () => {
    const { s, ps, at, run, signals } = f;
    mkdirSync(at("real"));
    link(s.layout.root, at("real"));
    const service = mac ? launchdPlistPath("other", s.home) : systemdUnitPath("other", s.env, s.home);
    ps.table = "4242 node " + s.layout.cli + " service serve";
    const result = await run([], "y", () => { put(service, join(realpathSync.native(s.layout.root), "dist/cli.js")); });
    expect(result.text).toContain(service.replace(s.home, "~"));
    expect(signals).toEqual([]);
  });

  it("still sweeps processes with an unrelated service file", async () => {
    const { s, ps, run, signals } = f;
    put(mac ? launchdPlistPath("other", s.home) : systemdUnitPath("other", s.env, s.home), "/other/dist/cli.js");
    ps.table = "4242 node " + s.layout.cli + " service serve";
    expect((await run()).text).toContain("program path only");
    expect(signals).toEqual([[4242, "SIGTERM"]]);
  });

  if (mac) it("reports a bootout error but still removes the plist", async () => {
    f.fail.add("launchctl");
    const file = f.job("server");
    const result = await f.run();
    expect(result.code).toBe(1);
    expect(result.text).toContain("launchctl bootout gui/" + f.s.uid + "/dev.warden.server");
    expect(existsSync(file)).toBe(false);
  });

  it.each(["unset", "distinct", "alias"])("scans the system temp folder once with TMPDIR %s", async mode => {
    const { s, at, run } = f;
    const file = put(join(s.systemTemp, "warden-install-abc123"));
    if (mode === "unset") delete s.env.TMPDIR;
    if (mode === "alias") s.env.TMPDIR = link(at("tmp"), s.systemTemp);
    const other = mode === "distinct" ? put(at("tmp/warden-pacman-aBc123")) : undefined;
    const dry = await run(["--dry-run"]);
    expect(dry.text.match(/warden-install-abc123/g)).toHaveLength(1);
    expect((await run()).code).toBe(0);
    expect(existsSync(file)).toBe(false);
    if (other) expect(existsSync(other)).toBe(false);
  });

  it("keeps unknown data entries even if TMPDIR points to the data folder through a link", async () => {
    put(join(f.data, "config.yaml"), configText());
    const file = put(join(f.data, "warden-install-abc123"), "mine");
    f.s.env.TMPDIR = link(f.at("tmp"), f.data);
    expect((await f.run()).code).toBe(1);
    expect(read(file)).toBe("mine");
  });

  it.each(["absolute", "relative"])("derives the default prefix with %s npm_config_prefix", async mode => {
    const configured = f.at("configured");
    f.s.env.npm_config_prefix = mode === "absolute" ? configured : "relative";
    const prefix = mode === "absolute" ? configured : f.global;
    put(join(prefix, suffix, "package.json"));
    const dry = await f.run(["--dry-run"]);
    expect(dry.text).toContain("npm uninstall -g " + pkg);
    expect(f.calls.some(([cmd]) => cmd === "npm")).toBe(false);
    expect((await f.run()).code).toBe(0);
    expect(f.calls.filter(([cmd]) => cmd === "npm")).toEqual([["npm", "uninstall", "-g", pkg]]);
  });

  it("warns for a relative Node prefix and fails only if a package cannot be removed", async () => {
    f.s.layout.nodePrefix = "relative";
    const original = f.s.run;
    f.s.run = (cmd, args) => cmd === "npm" ? { status: 1, stdout: "", stderr: secret } : original(cmd, args);
    const checkout = await f.run();
    expect(checkout.code).toBe(0);
    expect(checkout.text).toContain("default npm prefix is not an absolute path.");
    put(f.at(".local", suffix, "package.json"));
    const installed = await f.run();
    expect(installed.code).toBe(1);
    expect(installed.text).toContain("npm failed. Run by hand: npm uninstall -g --prefix ~/.local " + pkg);
  });

  it("removes complete rule blocks only and honors CODEX_HOME", async () => {
    const { s, at, run } = f;
    s.env.CODEX_HOME = at("custom");
    const original = "a\n\n\nb\n\n" + block + "\n\nhello" + block + "!";
    const claude = put(at(".claude/CLAUDE.md"), original);
    const agents = put(at("custom/AGENTS.md"), "\n" + block + "\n");
    const override = put(at("custom/AGENTS.override.md"), original);
    const other = put(at(".codex/AGENTS.md"), block);
    expect((await run()).code).toBe(0);
    for (const file of [claude, override]) {
      expect(read(file)).toBe("a\n\n\nb\n\nhello!");
      expect(read(file + ".warden-bak")).toBe(original);
    }
    expect(read(agents)).toBe("");
    expect(read(other)).toBe(block);
    for (const bad of ["<!-- warden:start -->", "<!-- warden:end -->", "<!-- warden:start -->" + block]) {
      put(agents, bad);
      expect((await run()).text).toContain("Unbalanced");
      expect(read(agents)).toBe(bad);
      expect(existsSync(agents + ".warden-bak.1")).toBe(false);
    }
  });

  it("reports MCP entries without secrets or file changes", async () => {
    const { at, s, run } = f;
    const url = "http://user:" + secret + "@localhost:7410/mcp?token=" + secret + "#" + secret;
    const entry = { url, headers: { Authorization: "Bearer " + secret } };
    const cmd = { command: "/bin/node", args: [secret], env: { KEY: secret } };
    put(at(".claude.json"), JSON.stringify({
      mcpServers: { "my'warden $x": cmd, "other\u001b": entry, skip: { url: "http://localhost:7410/other" } },
      projects: { "/tmp/my project": { mcpServers: { local: entry } } },
    }));
    put(at(".cursor/mcp.json"), JSON.stringify({ mcpServers: { Warden: entry } }));
    put(at(mac ? "Library/Application Support" : ".config", "Claude/claude_desktop_config.json"),
      JSON.stringify({ mcpServers: { warden2: cmd } }));
    put(at(".codex/config.toml"), [
      '[mcp_servers."my warden; $(echo bad)"]', 'command = "/bin/node"', 'args = ["' + secret + '"]',
      "[mcp_servers.test]", 'url = "' + url + '"', "[mcp_servers.test.env]", 'token = "' + secret + '"',
    ].join("\n"));
    const before = snapshot(s.home);
    const result = await run();
    expect(result.code).toBe(0);
    for (const str of ["claude mcp remove 'my'\\''warden $x' --scope user", "cd '/tmp/my project' && claude mcp remove local --scope local",
      "codex mcp remove 'my warden; $(echo bad)'", "codex mcp remove test", "Delete entry Warden from ~/.cursor/mcp.json",
      "claude_desktop_config.json", "command: node (arguments not shown)", "http://localhost:7410/mcp", "other?"]) {
      expect(result.text).toContain(str);
    }
    expect(result.text).not.toMatch(/user:|\?token|server skip|Authorization/);
    expect(snapshot(s.home)).toEqual(before);
  });

  it("never edits an MCP config through a rule file link", async () => {
    const file = put(f.at(".codex/config.toml"), "# " + block);
    link(f.at(".codex/AGENTS.md"), file);
    const result = await f.run();
    expect(result.code).toBe(0);
    expect(result.text).toContain("MCP config file");
    expect(read(file)).toBe("# " + block);
  });

  it("reports oversized files and invalid JSON without any source text", async () => {
    put(f.at(".claude.json"), secret);
    put(f.at(".cursor/mcp.json"), " ".repeat(5 * 1024 * 1024 + 1));
    const { text } = await f.run();
    for (const file of [".claude.json", ".cursor/mcp.json"]) expect(text).toContain("could not read ~/" + file + ", check it by hand");
  });

  it("matches exact Warden commands and checks for pid reuse before SIGKILL", async () => {
    const { s, ps, signals, run } = f;
    const { cli, proxy, funnel, reader } = s.layout;
    const server = "node " + cli + " service serve";
    ps.table = [
      ...[0, 1, s.pid, s.ppid, 12].map(pid => "  " + pid + " " + server),
      "13 /usr/bin/node " + cli + " web serve --port 7420", "14 node " + proxy, "15 node " + funnel,
      "16 " + reader + " --db hidden", "17 bash " + server, "18 node " + proxy + ".other",
      "19 node " + cli + " service server", "20 " + reader + "2", "21 node other warden", "22 echo " + reader,
      "23 node " + cli + " bridge start", "24 node " + cli + " bridge status",
    ].join("\n");
    ps.later = "12 " + server + "\n13 node " + proxy + "\n14 node other";
    expect((await run()).code).toBe(0);
    expect(signals).toEqual([...[12, 13, 14, 15, 16].map(pid => [pid, "SIGTERM"]), [12, "SIGKILL"]]);
  });

  /** The files of a bridge, with the modes of the bridge. */
  function bridge(dir: string, files: Record<string, string>) {
    mkdirSync(join(dir, "bridge"), { recursive: true, mode: 0o700 });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "bridge", name), text, { mode: 0o600 });
  }
  const lock = (pid: number, started = "start " + pid) => JSON.stringify({ pid, started, nonce: "n" });

  it("stops only the bridge process of its own Warden folder, and only on macOS", async () => {
    const { ps, s, signals, run, at, data } = f;
    const command = "node " + s.layout.cli + " bridge start";
    ps.table = ps.later = ["30 " + command, "31 " + command, "32 " + command].join("\n");
    ps.starts = { 30: "start 30", 31: "start 31", 32: "start 32" };
    bridge(data, { "daemon.lock": lock(30) });
    bridge(at("second"), { "daemon.lock": lock(31) });
    await run(["--yes", "--keep-data"]);
    expect(signals).toEqual(mac ? [[30, "SIGTERM"], [30, "SIGKILL"]] : []);
    signals.length = 0;
    s.layout.data = at("second");
    await run(["--yes", "--keep-data"]);
    expect(signals).toEqual(mac ? [[31, "SIGTERM"], [31, "SIGKILL"]] : []);
  });

  it.each([["a reused process ID", lock(30, "earlier")], ["a damaged lock", "{"], ["no lock", undefined]])("signals no bridge process for %s", async (_name, text) => {
    const { ps, s, signals, run, data } = f;
    ps.table = ["30 node " + s.layout.cli + " bridge start", "33 node other", "34 node " + s.layout.proxy].join("\n");
    ps.starts = { 30: "start 30", 33: "start 33" };
    bridge(data, text === undefined ? {} : { "daemon.lock": text });
    const result = await run(["--yes", "--keep-data"]);
    expect(signals).toEqual([[34, "SIGTERM"]]);
    // A damaged lock cannot prove that no daemon runs.
    const stops = mac && text === "{";
    expect(result.code).toBe(stops ? 1 : 0);
    expect(result.text.includes("Uninstall stopped, because Warden cannot verify that no bridge process runs: The bridge lock file is not valid.")).toBe(stops);
  });

  /** A paired Mac with a package, a server and a bridge. */
  function installedBridge(withFile = true) {
    put(join(f.data, "config.yaml"), configText());
    bridge(f.data, { "device.json": "{}" });
    const program = put(join(f.global, suffix, "package.json"));
    put(f.at(".bashrc"), marker);
    f.loaded["dev.warden.bridge"] = f.data;
    const file = launchdPlistPath("dev.warden.bridge", f.s.home);
    if (withFile) f.job("bridge");
    return { file, program };
  }
  const intact = (file: string) => {
    expect([existsSync(file), read(join(f.data, "bridge/device.json")), existsSync(join(f.data, "config.yaml")), read(f.at(".bashrc"))]).toEqual([true, "{}", true, marker]);
    expect(f.calls.some(call => call[0] === "npm")).toBe(false);
  };

  describe.runIf(mac)("the bridge on macOS", () => {
    it("waits until launchd removed the job, then removes the file, the data and the program", async () => {
      const { file } = installedBridge();
      const original = f.s.run;
      let left = 0;
      const seen: boolean[] = [];
      f.s.run = (cmd, args) => {
        if (args[0] === "bootout") { left = 3; f.calls.push([cmd, ...args]); return { status: 0, stdout: "", stderr: "" }; }
        if (args[0] === "print" && left > 0 && --left === 0) delete f.loaded["dev.warden.bridge"];
        if (args[0] === "print" && left > 0) seen.push(existsSync(file) && existsSync(f.data));
        return original(cmd, args);
      };
      expect((await f.run()).code).toBe(0);
      expect(seen).toEqual([true, true]);
      expect([existsSync(file), existsSync(f.data)]).toEqual([false, false]);
      expect(f.calls.at(-1)![0]).toBe("npm");
    });

    it.each([true, false])("keeps the file, the data and the program after a failed bootout (with a file: %s)", async withFile => {
      const { file } = installedBridge(withFile);
      f.fail.add("launchctl");
      const result = await f.run();
      expect(result.code).toBe(1);
      expect(result.text).toContain("Could not remove service dev.warden.bridge. launchd could not stop dev.warden.bridge");
      expect(result.text).toContain("Uninstall stopped, because launchd did not confirm that the bridge service stopped.");
      intact(withFile ? file : f.data);
      expect(f.signals).toEqual([]);
      // The next run can complete the work.
      f.fail.clear();
      expect((await f.run()).code).toBe(0);
      expect([existsSync(file), existsSync(f.data), f.loaded["dev.warden.bridge"]]).toEqual([false, false, undefined]);
    });

    it.each([[true, 5], [true, null], [false, 5], [false, null]])("keeps everything when launchd gives no answer (with a file: %s, print gives %s)", async (withFile, status) => {
      const { file } = installedBridge(withFile);
      const original = f.s.run;
      f.s.run = (cmd, args) => args[0] === "print" ? { status, stdout: "", stderr: "" } : original(cmd, args);
      const result = await f.run();
      expect(result.code).toBe(1);
      expect(result.text).toContain("launchd does not say whether dev.warden.bridge runs.");
      intact(withFile ? file : f.data);
      expect(f.calls.some(call => call[1] === "bootout")).toBe(false);
    });

    it("needs no answer of launchd on a Mac that never had a bridge", async () => {
      put(join(f.data, "config.yaml"), configText());
      const original = f.s.run;
      f.s.run = (cmd, args) => args[0] === "print" ? { status: 125, stdout: "", stderr: "" } : original(cmd, args);
      expect((await f.run()).code).toBe(0);
      expect(existsSync(f.data)).toBe(false);
    });

    it("stops a loaded job that has no file, and does not list a file", async () => {
      const { file } = installedBridge(false);
      const result = await f.run();
      expect(result.code).toBe(0);
      expect(result.text).toContain("Stopped dev.warden.bridge");
      expect(result.text).not.toContain(basename(file));
      expect([f.loaded["dev.warden.bridge"], existsSync(f.data)]).toEqual([undefined, false]);
    });

    it("keeps everything when the job is ours and the file is not", async () => {
      const { file } = installedBridge(false);
      f.job("bridge", f.at("second"));
      expect((await f.run()).code).toBe(1);
      intact(file);
      expect(f.loaded["dev.warden.bridge"]).toBe(f.data);
    });

    it("leaves a loaded job of another install without a file alone", async () => {
      installedBridge(false);
      f.loaded["dev.warden.bridge"] = f.at("second");
      expect((await f.run()).code).toBe(0);
      expect(f.loaded["dev.warden.bridge"]).toBe(f.at("second"));
      expect(existsSync(f.data)).toBe(false);
    });

    it("changes nothing while a pair or a disconnect command runs", async () => {
      const { file } = installedBridge();
      const held = takeFolderLock(f.data, f.s.home);
      const before = snapshot(f.s.home);
      try {
        const result = await f.run();
        expect(result.code).toBe(1);
        expect(result.text).toContain("Another warden bridge pair, start or disconnect command runs");
        expect(snapshot(f.s.home)).toEqual(before);
      } finally { held.release(); }
      intact(file);
      expect((await f.run()).code).toBe(0);
    });

    it("keeps pair and disconnect out until the data and the program are gone", async () => {
      installedBridge();
      const original = f.s.run;
      const busy: string[] = [];
      f.s.run = (cmd, args) => {
        if (args[0] === "bootout" || cmd === "npm") {
          expect(() => takeFolderLock(f.data, f.s.home).release()).toThrow("or warden uninstall runs");
          busy.push(`${cmd}, data ${existsSync(f.data)}`);
        }
        return original(cmd, args);
      };
      expect((await f.run()).code).toBe(0);
      expect(busy).toEqual(["launchctl, data true", "npm, data false"]);
      takeFolderLock(f.data, f.s.home).release();
      expect(readdirSync(f.at("Library")).filter(name => name !== "LaunchAgents")).toEqual([]);
    });

    it.each(["device", "service", "job"])("changes nothing when a pair completed while the question was open (%s)", async kind => {
      put(join(f.data, "config.yaml"), configText());
      bridge(f.data, kind === "device" ? {} : { "device.json": "{}" });
      const result = await f.run([], "yes", () => {
        if (kind === "device") bridge(f.data, { "device.json": "{}" });
        if (kind === "service") f.job("bridge");
        if (kind === "job") f.loaded["dev.warden.bridge"] = f.data;
      });
      expect(result.code).toBe(1);
      expect(result.text).toContain("was paired after the plan was made. Nothing was changed.");
      expect(read(join(f.data, "bridge/device.json"))).toBe("{}");
      expect(f.events).toEqual([]);
    });

    /** One check of the device file fails, and each later one works. */
    function deviceCheckFails() {
      const real = vi.mocked(lstatSync).getMockImplementation()!;
      let left = 1;
      vi.mocked(lstatSync).mockImplementation(((path: string, ...rest: []) => {
        if (path === bridgeFiles(f.data).device && left-- > 0) throw Object.assign(new Error("EIO"), { code: "EIO" });
        return real(path, ...rest);
      }) as typeof lstatSync);
      return { used: () => left < 1, restore: () => { vi.mocked(lstatSync).mockImplementation(real); } };
    }

    it.each(["the confirmation", "the plan"])("changes nothing when a pair completed while the question was open and the device check fails once during %s", async when => {
      put(join(f.data, "config.yaml"), configText());
      bridge(f.data, { "policy.json": "{}" });
      const program = put(join(f.global, suffix, "package.json"));
      f.job("server");
      let fails = when === "the plan" ? deviceCheckFails() : undefined;
      try {
        const result = await f.run([], "yes", () => { bridge(f.data, { "device.json": "{}" }); fails ??= deviceCheckFails(); });
        expect([result.code, result.text]).toEqual([1, expect.stringContaining("Cannot check the bridge service. Warden cannot read the bridge device file.\nNothing was changed.")]);
        expect(fails!.used()).toBe(true);
      } finally { fails?.restore(); }
      expect([read(join(f.data, "bridge/device.json")), existsSync(join(f.data, "config.yaml")), existsSync(program), f.events]).toEqual(["{}", true, true, []]);
    });

    it.each([["a new device file", {}, "device.json"], ["a new copy of the token", {}, "device.json." + "a".repeat(32)], ["another device file", { "device.json": "{}" }, "device.json"]])("the last inspection never approves %s that is not in the plan", (_name, before, name) => {
      put(join(f.data, "config.yaml"), configText());
      bridge(f.data, { "policy.json": "{}", ...before });
      const plan = inspectData(f.s, false);
      const path = join(f.data, "bridge", name);
      writeFileSync(path + ".next", "new", { mode: 0o600 });
      renameSync(path + ".next", path);
      // A file that the bridge changes is no reason to stop.
      bridge(f.data, { "status.json": "{}" });
      expect(() => removeData(f.s, plan)).toThrow(DataChangedError);
      expect([read(path), existsSync(join(f.data, "bridge/policy.json")), existsSync(join(f.data, "config.yaml"))]).toEqual(["new", true, true]);
    });

    /** launchd gives this answer to each query after the first `good` ones. */
    function printFails(good: () => boolean) {
      const original = f.s.run;
      f.s.run = (cmd, args) => args[0] === "print" && !good() ? { status: 5, stdout: "", stderr: "" } : original(cmd, args);
    }

    it.each([["device.json", 0], ["pause-generation", 0], ["device.json", 1]])("changes nothing when a job came before the confirmation and launchd then gives no answer (%s, %i good answers)", async (name, good) => {
      put(join(f.data, "config.yaml"), configText());
      bridge(f.data, { [name]: "{}" });
      const program = put(join(f.global, suffix, "package.json"));
      let asked = false;
      let left = good;
      printFails(() => !asked || left-- > 0);
      const result = await f.run([], "yes", () => { asked = true; if (!good) f.loaded["dev.warden.bridge"] = f.data; });
      expect(result.code).toBe(1);
      expect(result.text).toContain("launchd does not say whether dev.warden.bridge runs.");
      expect(result.text).toContain("Nothing was changed.");
      expect([existsSync(join(f.data, "bridge", name)), existsSync(program), f.events]).toEqual([true, true, []]);
    });

    it.each(["ours", "no answer"])("keeps the data and the program when a service comes back during the uninstall (%s)", async kind => {
      const { program } = installedBridge();
      const original = f.s.run;
      let back = false;
      f.s.run = (cmd, args) => {
        // The sweep of the processes comes after the stop of the services.
        if (cmd === "ps" && f.loaded["dev.warden.bridge"] === undefined) { back = true; if (kind === "ours") f.loaded["dev.warden.bridge"] = f.data; }
        if (back && kind !== "ours" && args[0] === "print") return { status: null, stdout: "", stderr: "" };
        return original(cmd, args);
      };
      f.ps.table = f.ps.later = "50 node " + f.s.layout.proxy;
      const result = await f.run();
      expect(result.code).toBe(1);
      expect(result.text).toContain(kind === "ours" ? "Uninstall stopped, because a bridge service of this Warden folder is still there." : "Uninstall stopped, because launchd did not confirm");
      expect([existsSync(join(f.data, "bridge/device.json")), existsSync(program), existsSync(bridgeFiles(f.data).pairLock)]).toEqual([true, true, false]);
    });

    it.each([["an I/O error of the pair lock", "lock"], ["a process check that fails", "process"], ["a damaged pair lock", "damaged"]])("keeps the data and the program after %s", async (_name, kind) => {
      const { program } = installedBridge();
      const files = bridgeFiles(f.data);
      const started = f.s.processes.started;
      if (kind === "process") { bridge(f.data, { "daemon.lock": lock(33) }); f.s.processes.started = pid => { if (pid === 33) throw new Error("ps failed"); return started(pid); }; }
      if (kind === "damaged") bridge(f.data, { "pair.lock": "{" });
      // The lock of the label and the lock of the folder still work.
      const real = (await vi.importActual<typeof import("node:fs")>("node:fs")).linkSync;
      if (kind === "lock") vi.mocked(linkSync).mockImplementation((from, to) => { if (String(to).endsWith("/pair.lock")) throw Object.assign(new Error("EIO"), { code: "EIO" }); real(from, to); });
      let result;
      try { result = await f.run(); } finally { vi.mocked(linkSync).mockImplementation(real); f.s.processes.started = started; }
      expect(result.code).toBe(1);
      expect(result.text).toContain("Uninstall stopped, because Warden cannot verify that no bridge process runs: ");
      expect([read(files.device), existsSync(program), f.calls.some(call => call[0] === "npm")]).toEqual(["{}", true, false]);
      if (kind !== "damaged") expect(existsSync(files.pairLock)).toBe(false);
      else rmSync(files.pairLock);
      expect((await f.run()).code).toBe(0);
      expect(existsSync(f.data)).toBe(false);
    });

    it("shares the lock of the folder behind a link, and still removes only the link", async () => {
      const target = f.at("real-warden");
      put(join(target, "config.yaml"), configText());
      link(f.data, target);
      const held = takeFolderLock(target, f.s.home);
      try { expect((await f.run()).text).toContain("Another warden bridge pair, start or disconnect command runs"); } finally { held.release(); }
      expect(lstatSync(f.data).isSymbolicLink()).toBe(true);
      expect((await f.run()).code).toBe(0);
      expect([existsSync(f.data), existsSync(join(target, "config.yaml"))]).toEqual([false, true]);
    });

    it.each([["the link", "the target", true], ["the link", "the target", false], ["the target", "the link", true], ["the target", "the link", false]])("removes a bridge that was paired through %s, from %s (loaded: %s)", async (paired, _from, loaded) => {
      const target = f.at("real-warden");
      const alias = f.at("warden-link");
      put(join(target, "config.yaml"), configText());
      bridge(target, { "device.json": "{}" });
      link(alias, target);
      const [owner, data] = paired === "the link" ? [alias, target] : [target, alias];
      const file = f.job("bridge", owner);
      if (loaded) f.loaded["dev.warden.bridge"] = owner;
      f.s.layout.data = data;
      const result = await f.run();
      expect(result.code).toBe(0);
      expect(result.text).not.toContain("belongs to another install");
      expect([existsSync(file), f.loaded["dev.warden.bridge"]]).toEqual([false, undefined]);
      // Through the link, only the link goes away.
      expect([existsSync(join(target, "config.yaml")), lstatSync(alias, { throwIfNoEntry: false }) === undefined]).toEqual(data === alias ? [true, true] : [false, false]);
    });

    it("stops when another program replaces the service file during the unload", async () => {
      const { file } = installedBridge();
      const original = f.s.run;
      f.s.run = (cmd, args) => { const result = original(cmd, args); if (args[0] === "bootout") f.job("bridge", f.at("second")); return result; };
      const result = await f.run();
      expect([result.code, result.text]).toEqual([1, expect.stringContaining("Another program changed")]);
      intact(file);
      expect(read(file)).toContain(f.at("second"));
    });

    it("keeps everything when the service file names no Warden folder", async () => {
      const { file } = installedBridge();
      writeFileSync(file, "<plist/>");
      const result = await f.run();
      expect([result.code, result.text]).toEqual([1, expect.stringContaining("Cannot check ownership of")]);
      intact(file);
      expect(f.loaded["dev.warden.bridge"]).toBe(f.data);
    });

    describe("after a pair with another WARDEN_SERVICE_PREFIX", () => {
      const label = "my.second.bridge";
      const record = (generation = "first") => JSON.stringify({ version: 1, label, generation, state: "installed", programs: [] });
      function installedCustom(owner = f.data) {
        const { program } = installedBridge(false);
        delete f.loaded["dev.warden.bridge"];
        f.s.env.WARDEN_SERVICE_PREFIX = "my.second";
        const file = f.job("bridge", owner);
        delete f.s.env.WARDEN_SERVICE_PREFIX;
        f.loaded[label] = owner;
        bridge(f.data, { "service.json": record() });
        return { file, program };
      }

      it("removes the recorded service and says so", async () => {
        const { file } = installedCustom();
        const dry = await f.run(["--dry-run"]);
        expect(dry.text).toContain(`This Mac was paired with another WARDEN_SERVICE_PREFIX. Its bridge service is ${label}, and not dev.warden.bridge.`);
        expect(dry.text).toContain(basename(file));
        const result = await f.run();
        expect(result.code).toBe(0);
        expect(result.text).toContain(`Its bridge service is ${label}`);
        expect([existsSync(file), f.loaded[label], existsSync(f.data)]).toEqual([false, undefined, false]);
      });

      it.each([[true, true], [true, false], [false, false]])("removes the service of a pair that crashed during its installation (file: %s, job: %s)", async (withFile, job) => {
        const { file } = installedCustom();
        bridge(f.data, { "service.json": JSON.stringify({ ...JSON.parse(record()), state: "installing" }) });
        if (!withFile) rmSync(file);
        if (!job) delete f.loaded[label];
        const result = await f.run();
        expect(result.code).toBe(0);
        if (withFile) expect(result.text).toContain(`The last pair did not complete the installation of ${label}.`);
        expect([existsSync(file), f.loaded[label], existsSync(f.data)]).toEqual([false, undefined, false]);
      });

      it("removes the services of both labels when both belong to this folder", async () => {
        const { file } = installedCustom();
        const second = f.job("bridge");
        f.loaded["dev.warden.bridge"] = f.data;
        expect((await f.run()).code).toBe(0);
        expect([existsSync(file), existsSync(second), f.loaded]).toEqual([false, false, {}]);
      });

      it("leaves the recorded label alone when it belongs to another install", async () => {
        const { file } = installedCustom(f.at("second"));
        const text = read(file);
        expect((await f.run()).code).toBe(0);
        expect([read(file), f.loaded[label]]).toEqual([text, f.at("second")]);
      });

      it("keeps the data and the program when launchd does not stop the recorded service", async () => {
        const { file } = installedCustom();
        f.fail.add("launchctl");
        const result = await f.run();
        expect([result.code, result.text]).toEqual([1, expect.stringContaining(`Could not remove service ${label}.`)]);
        intact(file);
      });

      it("changes nothing when nobody can read the record", async () => {
        const { file } = installedCustom();
        bridge(f.data, { "service.json": "{" });
        const result = await f.run();
        expect([result.code, result.text]).toEqual([1, expect.stringContaining("The bridge service record is not valid")]);
        expect(result.text).toContain("Nothing was changed.");
        intact(file);
        expect(f.events).toEqual([]);
      });

      it("completes when a disconnect ended while the question was open", async () => {
        const { file } = installedCustom();
        const result = await f.run([], "yes", () => { rmSync(file); delete f.loaded[label]; for (const name of ["device.json", "service.json"]) rmSync(join(f.data, "bridge", name)); });
        expect(result.code).toBe(0);
        expect(existsSync(f.data)).toBe(false);
      });
    });

    it("keeps everything when the file of the bridge has the definition of the server", async () => {
      const { file } = installedBridge(false);
      put(file, read(f.job("server")));
      const result = await f.run();
      expect([result.code, result.text]).toEqual([1, expect.stringContaining("is not a valid definition of the bridge service")]);
      intact(file);
      expect(f.loaded["dev.warden.bridge"]).toBe(f.data);
    });

    it("completes when a disconnect ended while the question was open", async () => {
      const { file } = installedBridge();
      const result = await f.run([], "yes", () => { rmSync(file); rmSync(join(f.data, "bridge/device.json")); delete f.loaded["dev.warden.bridge"]; });
      expect(result.code).toBe(0);
      expect(existsSync(f.data)).toBe(false);
    });

    it("keeps the data and the program while a start command runs, and while a daemon runs", async () => {
      installedBridge(false);
      delete f.loaded["dev.warden.bridge"];
      const files = bridgeFiles(f.data);
      const held = takePairLock(files);
      try {
        const result = await f.run();
        expect([result.code, result.text]).toEqual([1, expect.stringContaining("Uninstall stopped, because another warden bridge command runs.")]);
      } finally { held.release(); }
      intact(f.data);
      // The process of the daemon came after the plan, or the sweep could not stop it.
      f.ps.starts = { 33: "start 33" };
      bridge(f.data, { "daemon.lock": lock(33) });
      const result = await f.run();
      expect([result.code, result.text]).toEqual([1, expect.stringContaining("Uninstall stopped, because the bridge process 33 still runs.")]);
      intact(f.data);
      expect(existsSync(files.pairLock)).toBe(false);
      f.ps.starts = {};
      expect((await f.run()).code).toBe(0);
      expect(existsSync(f.data)).toBe(false);
    });

    it("no start can take the pair lock before the token is gone", async () => {
      installedBridge();
      const files = bridgeFiles(f.data);
      bridge(f.data, { "policy.json": "{}" });
      const [unlink, rmdir] = [vi.mocked(unlinkSync).getMockImplementation()!, vi.mocked(rmdirSync).getMockImplementation()!];
      const seen: string[] = [];
      vi.mocked(unlinkSync).mockImplementation(path => {
        if (path === files.device) expect(() => takePairLock(files)).toThrow("Another warden bridge");
        if (dirname(String(path)) === files.dir && !/\.[a-f0-9]{32}$/.test(String(path))) seen.push(basename(String(path)));
        unlink(path);
      });
      vi.mocked(rmdirSync).mockImplementation(path => { if (path === files.dir) seen.push("folder"); rmdir(path); });
      vi.mocked(rmSync).mockClear();
      try { expect((await f.run()).code).toBe(0); } finally { vi.mocked(unlinkSync).mockImplementation(unlink); vi.mocked(rmdirSync).mockImplementation(rmdir); }
      expect(seen).toEqual(["device.json", "policy.json", "pair.lock", "folder"]);
      // The folder never goes away with everything in it.
      expect(vi.mocked(rmSync).mock.calls.filter(([path, options]) => path === files.dir || (options?.recursive && String(path).startsWith(files.dir)))).toEqual([]);
    });

    /** Runs right after the token is gone, which is after the last inspection of the folder. */
    async function duringRemoval(change: () => void) {
      const files = bridgeFiles(f.data);
      const real = vi.mocked(unlinkSync).getMockImplementation()!;
      vi.mocked(unlinkSync).mockImplementation(path => { real(path); if (path === files.device) change(); });
      try { return await f.run(); } finally { vi.mocked(unlinkSync).mockImplementation(real); }
    }

    it.each([["a file", "notes.txt"], ["a folder", "mine/notes.txt"]])("keeps and reports %s that comes into the bridge folder after the last inspection", async (_name, name) => {
      installedBridge();
      const path = join(f.data, "bridge", name);
      const result = await duringRemoval(() => { put(path, "mine"); });
      expect(result.code).toBe(1);
      expect(result.text).toContain("Unknown entries: bridge/" + name.split("/")[0]);
      expect(result.text).toMatch(/Refused to remove .*warden\. The data folder changed after the plan was made\./);
      expect([read(path), existsSync(join(f.data, "config.yaml")), existsSync(join(f.data, "bridge/device.json"))]).toEqual(["mine", true, false]);
      rmSync(join(f.data, "bridge", name.split("/")[0]!), { recursive: true });
      expect((await f.run()).code).toBe(0);
      expect(existsSync(f.data)).toBe(false);
    });

    it.each(["replaced", "new"])("keeps a known file of the bridge folder that is %s after the last inspection", async kind => {
      installedBridge();
      const path = join(f.data, "bridge/policy.json");
      if (kind === "replaced") bridge(f.data, { "policy.json": "{}" });
      const result = await duringRemoval(() => { put(path + ".next", "mine"); renameSync(path + ".next", path); });
      expect(result.code).toBe(1);
      expect(result.text).toContain("The data folder changed after the plan was made.");
      expect(read(path)).toBe("mine");
    });

    it("tells the owner to revoke a paired bridge, in the plan and at the end", async () => {
      const step = "Open Integrations in Hosted Warden and revoke this Mac. The uninstall does not revoke its bridge token.";
      put(join(f.data, "config.yaml"), configText());
      expect((await f.run(["--dry-run"])).text).not.toContain("Hosted Warden");
      installedBridge();
      expect((await f.run(["--dry-run"])).lines).toContain("  " + step);
      const { code, lines } = await f.run();
      expect(code).toBe(0);
      expect([lines.includes("  " + step), lines.lastIndexOf(step) > lines.indexOf("Uninstall complete.")]).toEqual([true, true]);
    });

    it.each(["device.json." + "a".repeat(32), "device.json." + "a".repeat(32) + "." + "b".repeat(16) + ".tmp"])("tells the owner to revoke the device when only the copy %s is left", async name => {
      put(join(f.data, "config.yaml"), configText());
      bridge(f.data, { [name]: "{}" });
      const { code, text } = await f.run();
      expect(code).toBe(0);
      expect(text.lastIndexOf("Open Integrations in Hosted Warden and revoke this Mac.")).toBeGreaterThan(text.indexOf("Uninstall complete."));
      expect(existsSync(f.data)).toBe(false);
    });

    it("keeps the program when the removal of the token fails once, and a second run removes both", async () => {
      const { program } = installedBridge();
      const real = vi.mocked(unlinkSync).getMockImplementation()!;
      let left = 1;
      vi.mocked(unlinkSync).mockImplementation(path => { if (String(path).endsWith("/device.json") && left-- > 0) throw Object.assign(new Error("EIO"), { code: "EIO" }); real(path); });
      let result;
      try { result = await f.run(); } finally { vi.mocked(unlinkSync).mockImplementation(real); }
      expect([result.code, existsSync(bridgeFiles(f.data).device)]).toEqual([1, true]);
      expect(result.text).toContain("Could not remove bridge: EIO");
      expect(result.text).toContain("Uninstall stopped, because a file with the bridge token can still be on this Mac.");
      expect(result.text).toContain("run warden bridge disconnect");
      expect([existsSync(program), read(f.at(".bashrc")), f.calls.some(call => call[0] === "npm")]).toEqual([true, marker, false]);
      expect((await f.run()).code).toBe(0);
      expect([existsSync(f.data), f.calls.some(call => call[0] === "npm")]).toEqual([false, true]);
    });

    it("keeps the program when it refuses a data folder that has the token", async () => {
      const { program } = installedBridge();
      put(join(f.data, "bridge/notes.txt"), "mine");
      const result = await f.run();
      expect([result.code, existsSync(bridgeFiles(f.data).device), existsSync(program), f.calls.some(call => call[0] === "npm")]).toEqual([1, true, true, false]);
      expect(result.text).toContain("Kept the warden program and the shell files.");
    });

    it("reports the folder lock that it cannot release", async () => {
      installedBridge();
      const real = vi.mocked(rmSync).getMockImplementation()!;
      vi.mocked(rmSync).mockImplementation((path, options) => { if (/\.dev\.warden\.folder-[a-f0-9]{16}\.lock$/.test(String(path))) throw new Error("the folder lock stays"); real(path, options); });
      let result;
      try { result = await f.run(); } finally { vi.mocked(rmSync).mockImplementation(real); }
      expect([result.code, result.lines.at(-1)]).toEqual([1, "the folder lock stays"]);
    });

    const another = (file: string) => writeFileSync(file, read(file).replace("<string>first</string>", "<string>second</string>"));
    it.each<[string, boolean, (file: string) => void]>([
      ["a new plist beside a planned job without a file", false, () => { f.job("bridge"); }],
      ["a plist of another generation", true, another],
      ["other text in the plist", true, file => writeFileSync(file, read(file).replace("/log", "/other-log"))],
      ["a job of another generation", true, () => { f.generations["dev.warden.bridge"] = "second"; }],
    ])("changes nothing when %s comes while the question is open", async (_name, withFile, change) => {
      const { file } = installedBridge(withFile);
      f.job("server");
      let text = "";
      const result = await f.run([], "yes", () => { change(file); text = read(file); });
      expect(result.code).toBe(1);
      expect(result.text).toContain("The bridge service of this Mac changed after the plan was made. Nothing was changed.");
      expect([read(file), f.loaded["dev.warden.bridge"], f.events]).toEqual([text, f.data, []]);
      intact(file);
    });

    it.each([["new", false], ["replaced", true]])("never removes a %s plist that comes after the first check, during the stop of the other services", async (_name, withFile) => {
      const { file } = installedBridge(withFile);
      f.job("server");
      const original = f.s.run;
      let text = "";
      f.s.run = (cmd, args) => {
        if (args[0] === "bootout" && args[1]!.endsWith(".server")) { f.job("bridge"); another(file); text = read(file); }
        return original(cmd, args);
      };
      const result = await f.run();
      expect([result.code, result.text]).toEqual([1, expect.stringContaining("Could not remove service dev.warden.bridge. Another program changed the service")]);
      expect([read(file), f.loaded["dev.warden.bridge"]]).toEqual([text, f.data]);
      intact(file);
    });

    it.each([["the executable", process.execPath, "/other/tool"], ["the script", "cli.js", "other.js"]])("keeps everything when %s in the service file is another one", async (_name, from, to) => {
      const { file } = installedBridge();
      const text = read(file).replace(from, to);
      expect(text).not.toBe(read(file));
      writeFileSync(file, text);
      const result = await f.run();
      expect([result.code, result.text]).toEqual([1, expect.stringContaining("is not a valid definition of the bridge service")]);
      expect(read(file)).toBe(text);
      intact(file);
    });
  });

  it.runIf(mac)("does not stop a loaded bridge of another install, also with an own plist", async () => {
    const { job, loaded, calls, run, at } = f;
    const file = job("bridge");
    loaded["dev.warden.bridge"] = at("second");
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.text).toContain("Could not remove service dev.warden.bridge.");
    expect(calls.some(call => call[1] === "bootout")).toBe(false);
    expect(existsSync(file)).toBe(true);
    expect(readdirSync(dirname(file))).toEqual(["dev.warden.bridge.plist"]);
  });

  const hex = "0123456789abcdef";
  const paired = Object.fromEntries(["device.json", "policy.json", "beeper.enc", "beeper-key", "paused", "disconnecting", "pause-generation", "status.json", "daemon.lock", "pair.lock", "service.lock", "revoked", "replaced", "service.json", "server-pause", "write-check", ".DS_Store",
    "revoked." + hex + ".tmp", "replaced." + hex + ".tmp", "replaced.fallback", "revoked." + hex + hex, "replaced." + hex + hex.slice(8),
    "status.json." + hex + ".tmp", "write-check." + hex + ".tmp", "daemon.lock.recovery", "pair.lock." + hex + hex, "pair.lock." + hex + hex + "." + hex + ".tmp", "device.json." + hex + hex]
    // The process of each lock ended.
    .map(name => [name, /^(daemon|pair)\.lock$/.test(name) ? lock(40) : name === "service.json" ? JSON.stringify({ version: 1, label: "dev.warden.bridge", generation: "first", state: "installed", programs: [] }) : ""]));
  it.each([["paired", paired], ["disconnected", { "policy.json": "{}", "pause-generation": "x" }], ["empty", {}]])("removes the data folder with the files of a bridge that is %s, only on macOS", async (_name, files) => {
    put(join(f.data, "config.yaml"), configText());
    bridge(f.data, files);
    if (!mac) {
      // Another system has no bridge, so its folder is unknown, as in each earlier version.
      const before = snapshot(f.data);
      const result = await f.run();
      expect([result.code, snapshot(f.data)]).toEqual([1, before]);
      expect(result.text).toMatch(/Unknown entries: bridge$/m);
      return;
    }
    expect((await f.run()).code).toBe(0);
    expect(existsSync(f.data)).toBe(false);
  });

  it.each(["notes.txt", "device.json.bak", "policy.json/mine", "keys/a"])("refuses the data folder when the bridge folder has %s", async name => {
    put(join(f.data, "config.yaml"), configText());
    bridge(f.data, { "pause-generation": "x" });
    put(join(f.data, "bridge", name), "mine");
    const before = snapshot(f.data);
    for (const args of [["--dry-run"], ["--yes"]]) {
      const result = await f.run(args);
      expect(result.code).toBe(1);
      expect(result.text).toContain("Unknown entries: bridge" + (mac ? "/" + name.split("/")[0] : ""));
      expect(snapshot(f.data)).toEqual(before);
    }
  });

  it("refuses a file that comes into the bridge folder after the confirmation", async () => {
    put(join(f.data, "config.yaml"), configText());
    bridge(f.data, { "policy.json": "{}" });
    const result = await f.run([], "yes", () => { put(join(f.data, "bridge/notes.txt"), "mine"); });
    expect(result.code).toBe(1);
    expect(result.text).toContain("Unknown entries: bridge" + (mac ? "/notes.txt" : ""));
    expect(read(join(f.data, "bridge/notes.txt"))).toBe("mine");
  });

  it("keeps the bridge folder with --keep-data", async () => {
    put(join(f.data, "config.yaml"), configText());
    // Warden removes the pair lock of a process that ended, so this folder has none.
    const { "pair.lock": _, ...files } = paired;
    bridge(f.data, { ...files, "notes.txt": "mine" });
    const before = snapshot(f.data);
    expect((await f.run(["--yes", "--keep-data"])).code).toBe(0);
    expect(snapshot(f.data)).toEqual(before);
  });

  it("leaves foreign services alone and skips all process signals", async () => {
    const { job, ps, s, run, signals } = f;
    const file = job("server", f.at("second"));
    const own = job("web");
    ps.table = "20 node " + s.layout.cli + " web serve";
    const original = read(file);
    const result = await run();
    expect(result.code).toBe(0);
    expect(result.text).toContain("belongs to another install");
    expect(result.text).toContain("skipped the process sweep");
    expect(signals).toEqual([]);
    expect(read(file)).toBe(original);
    expect(existsSync(own)).toBe(false);
  });

  it.each(["dev.warden", "test.warden"])("removes all owned services for %s in order", async prefix => {
    const { s, job, calls, run } = f;
    if (prefix !== "dev.warden") s.env.WARDEN_SERVICE_PREFIX = prefix;
    const names = mac ? ["whatsapp", "server", "web", "proxy", "funnel", "bridge", "reboot-check", "memory"] : ["server", "web"];
    const files = names.map(name => job(name));
    f.loaded[prefix + ".bridge"] = f.data;
    const drop = files[0] + ".d";
    if (!mac) put(join(drop, "override.conf"));
    const original = s.run;
    s.run = (cmd, args) => {
      const result = original(cmd, args);
      return cmd === "launchctl" && args[0] === "bootout" ? { ...result, status: 3 } : result;
    };
    const result = await run();
    expect(result.code).toBe(0);
    for (const file of files) expect(existsSync(file)).toBe(false);
    expect(calls.filter(call => call[1] !== "print").slice(1)).toEqual(mac ?
      names.map(name => ["launchctl", "bootout", "gui/" + s.uid + "/" + prefix + "." + name]) :
      [...names.map(name => ["systemctl", "--user", "disable", "--now", prefix + "." + name + ".service"]),
        ["systemctl", "--user", "daemon-reload"]]);
    if (!mac) {
      expect(result.text).toContain(".service.d");
      expect(existsSync(drop)).toBe(true);
    }
  });

  it("continues after service and linger failures and runs npm last", async () => {
    const { s, job, fail, calls, events, run, data, ps } = f;
    const file = job("server");
    put(join(data, "config.yaml"), configText());
    put(join(data, "warden.db"));
    put(join(f.global, suffix, "package.json"));
    ps.table = "50 node " + s.layout.proxy;
    fail.add("systemctl");
    fail.add("loginctl");
    const result = await run(["--yes", "--disable-linger"]);
    expect(result.code).toBe(mac ? 0 : 1);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(data)).toBe(false);
    expect(events).toEqual([...(mac ? ["launchctl before data"] : ["systemctl before data", "systemctl before data"]),
      "SIGTERM before data", ...(mac ? [] : ["loginctl after data"]), "npm after data"]);
    expect(calls.at(-1)).toEqual(["npm", "uninstall", "-g", pkg]);
    if (mac) expect(result.text).toContain("Linux only");
    else {
      expect(calls.at(-2)).toEqual(["loginctl", "disable-linger", "test_user"]);
      expect(result.text).toContain("systemctl --user disable --now dev.warden.server.service");
      expect(result.text).toContain("systemctl --user daemon-reload");
      expect(result.text).toContain("sudo loginctl disable-linger test_user");
    }
  });

  it("deletes only matching installer files and real pack directories of this user", async () => {
    const { at, run, s } = f;
    const temp = (name: string) => at("tmp/warden-" + name);
    const remove = [put(temp("install-Ab123a")), put(temp("pacman-abcdef")), put(join(temp("pack-a1b2c3"), "pkg"))];
    const keep = [put(temp("install-12345")), put(temp("pacman-1234567")), put(temp("install-12345_")),
      put(temp("pack-abcdef")), put(join(temp("install-abcdef"), "log")),
      link(temp("install-123456"), at("tmp/warden-pack-abcdef")), link(temp("pack-123456"), at("tmp"))];
    s.uid++;
    expect((await run()).code).toBe(0);
    for (const path of remove) expect(existsSync(path)).toBe(true);
    s.uid--;
    expect((await run()).code).toBe(0);
    for (const path of remove) expect(existsSync(path)).toBe(false);
    for (const path of keep) expect(existsSync(path)).toBe(true);
  });

  it("deduplicates npm prefixes and removes only Warden links and shims", async () => {
    const { at, global, run, calls, s, fail } = f;
    const prefix = at("custom prefix");
    s.layout.root = join(prefix, suffix);
    for (const base of [prefix, global, at(".local")]) put(join(base, suffix, "package.json"));
    const symlink = link(join(prefix, "bin/warden"), "../" + suffix + "/dist/cli.js");
    const other = put(join(global, "bin/warden"), "other");
    const own = link(s.layout.command, s.layout.cli);
    const backup = put(own + ".previous-link");
    const map = put(own + "-map");
    const path = link(at("bin/warden"), other);
    fail.add("npm");
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.text).toContain("npm uninstall -g --prefix ~/'custom prefix' " + pkg);
    expect(result.text).toContain("warden.previous-link");
    expect(result.text).toContain("warden-map");
    expect(result.text).toContain("PATH at ~/bin/warden");
    expect(calls.filter(call => call[1] !== "print").slice(1)).toEqual([
      ["npm", "uninstall", "-g", "--prefix", prefix, pkg], ["npm", "uninstall", "-g", pkg],
      ["npm", "uninstall", "-g", "--prefix", at(".local"), pkg],
    ]);
    for (const file of [symlink, own]) expect(lstatSync(file, { throwIfNoEntry: false })).toBeUndefined();
    for (const file of [other, backup, map, path]) expect(existsSync(file)).toBe(true);
    calls.length = 0;
    link(at("alias"), global);
    s.layout.root = at("alias", suffix);
    await run();
    expect(calls.filter(call => call[1] !== "print").slice(1)).toEqual([["npm", "uninstall", "-g", pkg], ["npm", "uninstall", "-g", "--prefix", at(".local"), pkg]]);
  });

  it("does not need npm without a package and validates the linger user before a command", async () => {
    const { run, s, calls } = f;
    s.username = "-invalid";
    const original = s.run;
    s.run = (cmd, args) => cmd === "npm" ? { status: null, stdout: "", stderr: secret } : original(cmd, args);
    const result = await run(["--yes", "--disable-linger"]);
    expect(result.code).toBe(mac ? 0 : 1);
    expect(result.text).not.toContain("npm uninstall -g @salvorhq/warden");
    expect(calls.map(call => call[0])).not.toContain("loginctl");
    expect(result.text.includes("Invalid username")).toBe(!mac);
  });

  it("rechecks a service before removal and never removes a link target", async () => {
    const { run, job, at, signals, ps, s } = f;
    const service = job("server");
    const target = put(at("original"), read(service));
    rmSync(service);
    link(service, target);
    expect((await run()).code).toBe(0);
    expect(existsSync(target)).toBe(true);
    expect(existsSync(service)).toBe(false);
    job("web");
    ps.table = "30 node " + s.layout.proxy;
    expect((await run([], "y", () => { job("web", "other"); })).code).toBe(1);
    expect(signals).toEqual([]);
  });

  it("keeps a data folder when it cannot check the database paths", async () => {
    const config = put(join(f.data, "config.yaml"), "whatsapp: [");
    const result = await f.run();
    expect(result.code).toBe(1);
    expect(result.text).toContain("cannot verify config.yaml");
    expect(existsSync(config)).toBe(true);
  });

  it("preserves a checkout and a foreign link and detects post-confirmation changes", async () => {
    const { s, at, run, calls } = f;
    const checkout = put(s.layout.cli, "cli");
    link(s.layout.command, at("another-program"));
    const profile = put(at(".bashrc"), marker);
    put(join(f.global, suffix, "package.json"));
    const result = await run([], "y", () => { put(profile, "new"); });
    expect(result.code).toBe(1);
    expect(result.text).toContain("Git checkout");
    expect(read(checkout)).toBe("cli");
    expect(read(profile)).toBe("new");
    expect(readlinkSync(s.layout.command)).toBe(at("another-program"));
    expect(calls.at(-1)).toEqual(["npm", "uninstall", "-g", pkg]);
  });
});

it("redacts secrets in scan output", () => {
  for (const prefix of ["Bearer ", "Authorization: Bearer ", "token=", "api_key=", "SECRET=", "password=",
    "authorization=", "token ", "secret:", "https://user:"]) {
    const text = prefix + secret + (prefix === "https://user:" ? "@host/path" : "");
    expect(redactSecrets(text)).not.toContain(secret);
  }
  expect(redactSecrets("Bearer abc")).toBe("Bearer [redacted]");
  expect(redactSecrets("hello https://user:pass@host/path")).toBe("hello https://host/path");
  const start = performance.now();
  expect(redactSecrets(`${"a".repeat(200_000)}://user:pass@host`)).toBe(`${"a".repeat(200_000)}://host`);
  expect(redactSecrets("a".repeat(200_000))).toHaveLength(200_000);
  expect(performance.now() - start).toBeLessThan(2000);
});

describe.each(["darwin", "linux"])("the webhook key on %s", platform => {
  const key = "webhooks/key";
  const start = () => {
    const f = fixture(platform);
    put(join(f.data, "config.yaml"), configText());
    put(join(f.data, key), "fictional");
    return f;
  };

  it("removes the folder with the key and its temporary files", async () => {
    const f = start();
    put(join(f.data, "webhooks/key.0123456789abcdef.tmp"), "x");
    expect((await f.run()).code).toBe(0);
    expect(existsSync(f.data)).toBe(false);
  });

  it.each(["notes.txt", "key.bak", "key/mine", "sub/a"])("refuses the data folder when the folder has %s, and names it", async name => {
    const f = start();
    if (name.startsWith("key/")) unlinkSync(join(f.data, key));
    put(join(f.data, "webhooks", name), "mine");
    const before = snapshot(f.data);
    const result = await f.run();
    expect(result.code).toBe(1);
    expect(result.text).toContain("webhooks/" + name.split("/")[0]);
    expect(snapshot(f.data)).toEqual(before);
  });

  it("the last inspection never approves a new key that is not in the plan", () => {
    const f = start();
    const plan = inspectData(f.s, false);
    writeFileSync(join(f.data, "webhooks/next"), "new", { mode: 0o600 });
    renameSync(join(f.data, "webhooks/next"), join(f.data, key));
    expect(() => removeData(f.s, plan)).toThrow(DataChangedError);
    expect(read(join(f.data, key))).toBe("new");
  });
});
