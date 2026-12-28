import { execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import type { IO } from "../src/cli/shared.js";
import { createUi } from "../src/cli/ui.js";
import { safe } from "../src/cli/update-redact.js";
import { usesFolder } from "../src/cli/update-command.js";
import type { KnownService, ServiceState, ServiceStatus, UpdateSystem } from "../src/cli/update-system.js";
import { lastLines, runUpdate } from "../src/cli/update.js";

/** The system that the update sees. undefined: the real one. */
const fake = vi.hoisted(() => ({ platform: undefined as NodeJS.Platform | undefined }));
vi.mock("node:os", async (original) => { const real = await original<typeof import("node:os")>(); return { ...real, platform: () => fake.platform ?? real.platform() }; });
afterEach(() => { fake.platform = undefined; });

// Git is real and works on temporary repositories, with a local bare repository as origin.
// npm, the installed warden and the services are fakes: no test installs a package or touches a service.
const GIT_ENV = {
  PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Alex", GIT_AUTHOR_EMAIL: "alex@example.com", GIT_COMMITTER_NAME: "Alex", GIT_COMMITTER_EMAIL: "alex@example.com",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();

let temp: string;
let checkout: string;
let upstream: string;
let prefix: string;
let system: UpdateSystem;
let calls: string[];
let states: Record<string, ServiceState>;
let npmEnvs: NodeJS.ProcessEnv[];
/** The config files that npm opens. npm changes the text of a path first, see npmPath(). */
let npmFiles: string[];
/** Runs after the fake npm replaced the installed package. */
let afterInstall: (() => void) | undefined;
/** The version that the installed program prints. Default: the version in the checkout. */
let installed: string | undefined;
let failing: Record<string, { status: number; stdout?: string; stderr?: string }>;
let restartError: string | undefined;
/** The services of all Warden installs of the user. */
let known: KnownService[];
/** Files that the package leaves out. */
let unpacked: string[];
/** npm reports success, but the old program stays. */
let keepsOld: boolean;
const SCRIPTS = ["setup", "build-reader", "check-reboot", "check-funnel", "ensure-funnel"].map(name => `scripts/${name}.mjs`);
const READER = ["reader/Cargo.toml", "reader/Cargo.lock", "reader/build.rs", "reader/src/main.rs"];
const SHIPPED = [...SCRIPTS, "examples/client-instructions.txt", "web/assets/app.css", ...READER];
let out: string[];
let err: string[];

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
function writePackage(dir: string, version: string, name = "@salvorhq/warden") {
  write(join(dir, "package.json"), JSON.stringify({ name, version, bin: { warden: "dist/cli.js" }, scripts: { build: "tsc", prepack: "node scripts/prepack.mjs" } }, null, 2));
  write(join(dir, "src/version.ts"), `export const WARDEN_VERSION = "${version}";\n`);
}
/** One new commit on origin/main. */
function publish(subject: string, version = "0.1.0") {
  writePackage(upstream, version);
  write(join(upstream, "src", "cli.ts"), `// ${subject}\n`);
  git(upstream, "add", "-A");
  git(upstream, "commit", "-m", subject);
  git(upstream, "push", "origin", "main");
}
const head = () => git(checkout, "rev-parse", "HEAD");
/** Everything that a read-only run must keep: HEAD, the branch, the files and the remote-tracking ref. */
const snapshot = () => [head(), git(checkout, "status", "--porcelain", "--branch"), readFileSync(join(checkout, "src/cli.ts"), "utf8"),
  git(checkout, "for-each-ref"), git(checkout, "stash", "list")];
const update = (...args: string[]) => updateWith({}, ...args);
const updateWith = (io: Partial<IO>, ...args: string[]) => runUpdate(args, { out: s => out.push(s), err: s => err.push(s), ...io }, system);
const text = () => [...out, ...err].join("\n");
const restarted = () => calls.filter(c => c.startsWith("restart"));
const npmCalls = () => calls.filter(c => c.startsWith("npm"));
const serviceCommand = (name: string) => `launchctl kickstart -k gui/501/dev.warden.${name}`;
const services = (): ServiceStatus[] => ([["server", "server"], ["web", "dashboard"], ["proxy", "proxy"], ["bridge", "bridge"]] as const)
  .map(([name, title]) => ({ name, title, state: states[name] ?? "missing", program: "/opt/other/dist/cli.js", restart: serviceCommand(name).split(" "),
    start: [["launchctl", "bootstrap", "gui/501", `/agents/dev.warden.${name}.plist`], ["launchctl", "kickstart", `gui/501/dev.warden.${name}`]], show: ["launchctl", "print", `gui/501/dev.warden.${name}`] }));
const knownService = (over: Partial<KnownService>): KnownService => ({ label: "com.example.second.server", active: true, args: [], homes: [], homeUnknown: false, folders: [], ...over });
/** Run something in the middle of the update, before the first command that starts with these words. */
function during(words: string, action: () => void) {
  const run = system.run;
  let done = false;
  system.run = async (command, args, options) => {
    if (!done && `${basename(command)} ${args.join(" ")}`.startsWith(words)) { done = true; action(); }
    return await run(command, args, options);
  };
}
/** What npm does with a path in its environment: @npmcli/config/lib/parse-field.js trims it, replaces ${NAME}, and then resolves it. */
function npmPath(value: string, env: NodeJS.ProcessEnv, cwd: string) {
  const path = value.trim().replace(/(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}/g, (all, _, name: string, optional) => env[name] ?? (optional ? "" : all));
  return path.startsWith("~/") ? join(system.home, path.slice(2)) : resolve(cwd, path);
}
/** The commands to finish a global install by hand. They build a clone, not the checkout. */
const manual = (checkout = "~/warden") => `temp=$(mktemp -d) && git clone --quiet --branch main ${checkout} "$temp/warden" && "$temp/warden/install.sh" --no-setup --prefix ${prefix}`;
const installDir = () => join(prefix, "lib/node_modules/@salvorhq/warden");

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), "warden-update-")));
  const origin = join(temp, "origin.git");
  upstream = join(temp, "upstream");
  checkout = join(temp, "home", "warden");
  prefix = join(temp, "prefix");
  git(temp, "init", "--bare", "--initial-branch=main", origin);
  git(temp, "init", "--initial-branch=main", upstream);
  git(upstream, "remote", "add", "origin", origin);
  write(join(upstream, "scripts", "prepack.mjs"), "");
  write(join(upstream, "install.sh"), "");
  for (const file of SHIPPED) write(join(upstream, file), "");
  write(join(upstream, "package-lock.json"), "{}");
  write(join(upstream, "tsconfig.json"), "{}");
  write(join(upstream, ".gitignore"), "dist/\nnode_modules/\nlocal.txt\n");
  publish("first");
  git(temp, "clone", origin, checkout);
  writePackage(installDir(), "0.1.0");
  write(join(installDir(), "dist/cli.js"), "");
  chmodSync(join(installDir(), "dist/cli.js"), 0o755);
  mkdirSync(join(prefix, "bin"));
  symlinkSync("../lib/node_modules/@salvorhq/warden/dist/cli.js", join(prefix, "bin/warden"));
  calls = [];
  npmEnvs = [];
  npmFiles = [];
  afterInstall = undefined;
  installed = undefined;
  known = [];
  unpacked = [];
  keepsOld = false;
  states = { server: "running" };
  failing = {};
  restartError = undefined;
  out = [];
  err = [];
  system = {
    env: { ...GIT_ENV }, cwd: checkout, home: join(temp, "home"), root: installDir(), node: "/opt/node/bin/node",
    run: async (command, args, options) => {
      // Git and tar are real. tar only lists the package that the fake npm made.
      if (command === "git" || command === "tar") {
        if (command === "git") calls.push(`git ${args.join(" ")}`);
        return await new Promise(resolve => {
          const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
          let stdout = "", stderr = "";
          child.stdout.on("data", d => { stdout += d; });
          child.stderr.on("data", d => { stderr += d; });
          child.on("close", status => resolve({ status, stdout, stderr }));
        });
      }
      const name = basename(command);
      calls.push(`${name} ${args.join(" ")}`);
      const key = name === "node" ? "verify" : args[0]!;
      if (name === "npm") {
        npmEnvs.push(options.env);
        for (const [option, value] of Object.entries(options.env)) if (/^npm_config_(?:user|global)config$/i.test(option)) npmFiles.push(npmPath(value!, options.env, options.cwd));
      }
      if (failing[key]) return { stdout: "", stderr: "", ...failing[key] };
      if (args[0] === "pack") {
        write(join(options.cwd, "dist/cli.js"), "");
        // The build output follows the source.
        write(join(options.cwd, "dist/http.js"), readFileSync(join(options.cwd, "src/cli.ts"), "utf8"));
        const files = ["package.json", "dist/cli.js", "dist/http.js", ...SHIPPED].filter(f => !unpacked.includes(f));
        const folder = args[args.indexOf("--pack-destination") + 1]!;
        for (const file of files) cpSync(join(options.cwd, file), join(folder, "package", file));
        execFileSync("tar", ["-czf", "salvorhq-warden-9.9.9.tgz", "package"], { cwd: folder, stdio: "ignore" });
      }
      if (args[0] === "install" && !keepsOld) {
        // Write the text only, so that a test can change the mode of a file before.
        const folder = join(dirname(args.at(-1)!), "package");
        for (const file of readdirSync(folder, { recursive: true }) as string[]) if (statSync(join(folder, file)).isFile()) write(join(installDir(), file), readFileSync(join(folder, file), "utf8"));
        // npm moves the old command away, also when it is not a link. See #addNodeToTrashList in @npmcli/arborist/lib/arborist/reify.js.
        rmSync(join(prefix, "bin/warden"), { force: true });
        symlinkSync("../lib/node_modules/@salvorhq/warden/dist/cli.js", join(prefix, "bin/warden"));
        afterInstall?.();
      }
      const version = installed ?? JSON.parse(readFileSync(join(checkout, "package.json"), "utf8")).version;
      return { status: 0, stdout: name === "node" ? `warden ${version}\n` : "", stderr: "" };
    },
    service: {
      inspect: () => services(),
      restart: async wanted => {
        calls.push(`restart ${wanted.map(s => s.name).join(" ")}`);
        return restartError ? [{ title: "server", problem: restartError }] : [];
      },
      known: () => known,
    },
  };
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

/** The command file of scripts/setup.mjs, with a data folder and a service prefix that are not the default. */
const COMMAND = "#!/bin/sh\n# Warden MCP command\nexport WARDEN_HOME='/srv/data'\nexport WARDEN_SERVICE_PREFIX='com.example'\nexec '/opt/node/bin/node' '/srv/cli.js' \"$@\"\n";

describe("warden update arguments", () => {
  it.each(["--help", "-h"])("prints the usage for %s and starts nothing", async flag => {
    expect(await update(flag)).toBe(0);
    expect(out[0]).toBe("Usage: warden update [--check | --dry-run] [--no-restart] [--dir <folder>]");
    for (const word of ["--check", "--dry-run", "--no-restart", "--dir", "WARDEN_CHECKOUT", "--help, -h"]) expect(text()).toContain(word);
    expect(calls).toEqual([]);
  });
  it.each([["--force"], ["now"], ["--dir"], ["--check", "--dry-run"]])("refuses %s %s", async (...args) => {
    expect(await update(...args.filter(Boolean))).toBe(1);
    expect(err.at(-1)).toContain("Usage: warden update");
    expect(calls).toEqual([]);
  });
  it("is reachable through the warden command", async () => {
    expect(await runCli(["update", "--help"], { out: s => out.push(s), err: s => err.push(s) })).toBe(0);
    expect(out[0]).toContain("Usage: warden update");
  });
});

describe("the checkout", () => {
  const noCheckout = () => { system.cwd = temp; };
  it("comes from a parent of the current folder", async () => {
    system.cwd = join(checkout, "src");
    expect(await update("--check")).toBe(0);
    expect(text()).toContain("~/warden");
  });
  it("comes from --dir, then WARDEN_CHECKOUT, before the current folder", async () => {
    noCheckout();
    system.env.WARDEN_CHECKOUT = checkout;
    expect(await update("--check")).toBe(0);
    system.env.WARDEN_CHECKOUT = "/nonexistent";
    expect(await update("--check", "--dir", checkout)).toBe(0);
    system.cwd = checkout;
    expect(await update("--check")).toBe(1);
    expect(text()).toContain("/nonexistent");
  });
  it("is the folder of the running program when that is a checkout", async () => {
    noCheckout();
    system.root = checkout;
    expect(await update("--check")).toBe(0);
  });
  it("is missing for a global npm install", async () => {
    noCheckout();
    expect(await update()).toBe(1);
    expect(text()).toContain("No Warden git checkout found");
    expect(text()).toContain("warden update --dir");
    expect(text()).toContain("git clone https://github.com/salvorhq/warden.git");
    // No setup, and the npm prefix of this install.
    expect(text()).toContain(`-> cd warden && ./install.sh --no-setup --prefix ${prefix}`);
    expect(text().replace(/\s+/g, " ")).toContain("If warden is a command file that sets WARDEN_HOME or WARDEN_SERVICE_PREFIX, move it to another folder first");
    expect(calls).toEqual([]);
    rmSync(join(prefix, "bin/warden"));
    write(join(prefix, "bin/warden"), COMMAND);
    out = []; err = [];
    expect(await update()).toBe(1);
    expect(text()).not.toContain("install.sh");
    expect(text()).toContain("-> warden update --dir warden");
    system.root = join(temp, "deleted-checkout");
    out = []; err = [];
    expect(await update()).toBe(1);
    expect(text()).toMatch(/-> cd warden && \.\/install\.sh --no-setup$/m);
  });
  it.each(["another package", "no git", "inside another repository"])("refuses a folder with %s", async kind => {
    const dir = join(temp, "other");
    const source = kind === "inside another repository" ? join(dir, "vendor") : dir;
    writePackage(source, "1.0.0", kind === "another package" ? "example" : undefined);
    write(join(source, "src/cli.ts"), "");
    write(join(source, "scripts/prepack.mjs"), "");
    if (kind !== "no git") git(dir, "init");
    expect(await update("--dir", source)).toBe(1);
    expect(text()).toContain("not a Warden git checkout");
    expect(npmCalls()).toEqual([]);
  });
  it("refuses a checkout that the running program does not come from", async () => {
    publish("second");
    system.root = join(temp, "second-checkout");
    const before = snapshot();
    expect(await update()).toBe(1);
    expect(text()).toContain("second-checkout");
    expect(snapshot()).toEqual(before);
    expect(npmCalls()).toEqual([]);
  });
});

describe("warden update --check", () => {
  it("reports an up to date checkout", async () => {
    expect(await update("--check")).toBe(0);
    expect(text()).toContain("Up to date");
    expect(text()).toContain(head().slice(0, 7));
    expect(err).toEqual([]);
  });
  it("shows how far main is behind, and changes no file and no ref", async () => {
    publish("second");
    publish("third", "0.2.0");
    const files = () => readdirSync(join(checkout, ".git"), { recursive: true }).toSorted();
    const before = [snapshot(), files()];
    expect(await update("--check")).toBe(0);
    expect([snapshot(), files()]).toEqual(before);
    expect(text()).toContain("2 commits behind");
    expect(text()).toMatch(/Current +[0-9a-f]{7} · v0\.1\.0/);
    expect(text()).toMatch(/Available +[0-9a-f]{7} · v0\.2\.0/);
    expect(text()).toMatch(/[0-9a-f]{7} third\n.*[0-9a-f]{7} second/);
    expect(calls.every(c => c.startsWith("git "))).toBe(true);
  });
  it("shortens a long list of commits", async () => {
    for (let i = 1; i <= 12; i++) publish(`change ${i}`);
    await update("--check");
    expect(text()).toContain("12 commits behind");
    expect(text()).toContain("and 2 more");
    expect(text()).not.toContain("change 2\n");
  });
  it("removes control characters from commit subjects", async () => {
    publish("bad \x1b[31mred\x07");
    await update("--check");
    expect(text()).toContain("bad red");
    expect(text()).not.toMatch(/[\x00-\x09\x0b-\x1f]/);
  });
  it("warns when the update cannot install from this checkout", async () => {
    publish("second");
    system.root = join(temp, "second-checkout");
    expect(await update("--check")).toBe(0);
    expect(text().replace(/\s+/g, " ")).toMatch(/warn Install This Warden runs from \S+second-checkout, not from ~\/warden/);
    expect(text()).not.toContain("Install the new commits");
    out = [];
    system.root = join(temp, "missing/lib/node_modules/@salvorhq/warden");
    expect(await update("--check")).toBe(0);
    expect(text().replace(/\s+/g, " ")).toContain("warn Install This user cannot write");
    expect(text()).not.toContain("Install the new commits");
  });
  it("warns about local changes that would stop an update, and exits 0", async () => {
    publish("second");
    write(join(checkout, "notes.md"), "mine");
    expect(await update("--check")).toBe(0);
    expect(text()).toMatch(/warn +Local files/);
    expect(text()).not.toContain("Run warden update to install");
  });
  it("exits 1 when the fetch fails, without the password of the origin", async () => {
    git(checkout, "remote", "set-url", "origin", "https://alex:hunter2secret@127.0.0.1:1/warden.git");
    expect(await update("--check")).toBe(1);
    expect(text()).toMatch(/FAIL +Fetch/);
    expect(text()).not.toContain("hunter2secret");
  });
});

describe("warden update refuses", () => {
  const refused = async (words: string) => {
    publish("second");
    const before = snapshot().filter((_, i) => i !== 3);
    expect(await update()).toBe(1);
    expect(text()).toContain(words);
    expect(snapshot().filter((_, i) => i !== 3).map(s => s.replace(/ \[.*\]/g, ""))).toEqual(before.map(s => s.replace(/ \[.*\]/g, "")));
    expect(npmCalls()).toEqual([]);
    expect(restarted()).toEqual([]);
  };
  it("a changed file", async () => {
    write(join(checkout, "src/cli.ts"), "// mine\n");
    await refused("src/cli.ts");
  });
  it("an untracked file, also when git hides untracked files", async () => {
    git(checkout, "config", "status.showUntrackedFiles", "no");
    write(join(checkout, "mine.txt"), "mine");
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toContain("mine.txt");
    expect(npmCalls()).toEqual([]);
  });
  it("another branch", async () => {
    git(checkout, "switch", "-c", "feature");
    await refused("feature");
    expect(text()).toContain("git -C ~/warden switch main");
  });
  it("a detached HEAD", async () => {
    git(checkout, "checkout", "--detach");
    await refused("detached");
  });
  it("a diverged main", async () => {
    write(join(checkout, "local.md"), "mine");
    git(checkout, "add", "-A");
    git(checkout, "commit", "-m", "local work");
    await refused("diverged");
    expect(text()).toContain("1 local commit");
  });
  it("a global folder that this user cannot write", async () => {
    system.root = join(temp, "missing/lib/node_modules/@salvorhq/warden");
    await refused("cannot write");
  });
  it("a failed fetch", async () => {
    publish("second");
    git(checkout, "remote", "set-url", "origin", join(temp, "gone.git"));
    const before = head();
    expect(await update()).toBe(1);
    expect(text()).toContain("Nothing was changed");
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
  });
});

describe("warden update --dry-run", () => {
  it("shows every step, and runs only read commands", async () => {
    publish("second");
    const before = snapshot();
    expect(await update("--dry-run")).toBe(0);
    const words = text().replace(/\s+/g, " ").replaceAll("'", "");
    for (const step of ["git fetch", "git merge --ff-only", "mkdir TEMP/source && git -c tar.umask=0022 archive --format=tar --output=TEMP/source.tar COMMIT && tar -xf TEMP/source.tar -C TEMP/source", "npm ci", "--prefix TEMP/source", "npm pack", "npm install -g", `--prefix ${prefix}`, `${prefix}/bin/warden --version`, serviceCommand("server")]) {
      expect(words).toContain(step);
    }
    expect(text()).toContain("Nothing is changed");
    expect(words).toContain("keeps dist/ and node_modules/ in the checkout");
    expect(text()).not.toContain("rm -rf");
    expect(snapshot()).toEqual(before);
    expect(calls.filter(c => !/^git (rev-parse|symbolic-ref|status)/.test(c))).toEqual([]);
  });
  it("shows the same commands that the update runs", async () => {
    publish("second", "0.2.0");
    await update("--dry-run");
    // In the plain output, only the wrap of a long row splits a command.
    const shown = text().replace(/\s+/g, " ").replaceAll("'", "");
    calls.length = 0;
    expect(await update()).toBe(0);
    const temp = /--pack-destination (\S+)/.exec(calls.join("\n"))![1]!;
    const ran = calls.filter(c => /^(git (fetch|merge|-c tar)|npm|node)/.test(c)).map(c => c.replaceAll(head(), "COMMIT").replaceAll(temp, "TEMP").replaceAll(checkout, "~/warden").replace("9.9.9", "VERSION"));
    expect(ran).toHaveLength(7);
    for (const command of ran) expect(shown).toContain(command);
  });
  it("shows that the restart is skipped", async () => {
    await update("--dry-run", "--no-restart");
    expect(text()).not.toContain("launchctl");
    expect(text()).toContain("--no-restart");
  });
  it("exits 1 when the update would refuse", async () => {
    write(join(checkout, "mine.txt"), "mine");
    expect(await update("--dry-run")).toBe(1);
    expect(text()).toContain("mine.txt");
  });
});

describe("warden update", () => {
  it("stops at an up to date checkout without a build or a restart", async () => {
    expect(await update()).toBe(0);
    expect(text()).toContain("Up to date");
    expect(npmCalls()).toEqual([]);
    expect(restarted()).toEqual([]);
    // A rerun after a failed install ends here too, so the way out must be on the screen.
    expect(text()).toContain(manual());
  });
  it("treats local commits on top of origin/main as up to date", async () => {
    git(checkout, "commit", "--allow-empty", "-m", "local");
    expect(await update()).toBe(0);
    expect(text()).toContain("1 local commit");
    expect(npmCalls()).toEqual([]);
  });
  it("pulls, builds, installs in the same prefix, verifies and restarts", async () => {
    // A service can run from the checkout, so its build and its packages stay.
    write(join(checkout, "dist", "old.js"), "stale");
    write(join(checkout, "node_modules/kept/index.js"), "kept");
    publish("second", "0.2.0");
    let source = "";
    during("npm install", () => { source = /ci .*--prefix (\S+)/.exec(calls.join("\n"))![1]!; expect(readFileSync(join(source, "src/cli.ts"), "utf8")).toContain("second"); });
    expect(await update()).toBe(0);
    expect(head()).toBe(git(upstream, "rev-parse", "HEAD"));
    const steps = calls.filter(c => !c.startsWith("git "));
    expect(steps[0]).toBe(`npm ci --no-fund --no-audit --prefix ${source}`);
    expect(steps[1]).toBe(`npm pack --prefix ${source} --pack-destination ${dirname(source)}`);
    expect(steps[2]).toMatch(new RegExp(`^npm install -g --no-fund --no-audit --prefix ${prefix} .*salvorhq-warden-9\\.9\\.9\\.tgz$`));
    expect(steps[3]).toBe(`node ${prefix}/bin/warden --version`);
    expect(steps[4]).toBe("restart server");
    expect(steps).toHaveLength(5);
    expect(calls.join("\n")).not.toMatch(/--force|(?:^| )(?:setup|reset|stash|clean)\b/m);
    expect(readdirSync(join(checkout, "dist"))).toEqual(["old.js"]);
    expect(readdirSync(join(checkout, "node_modules"))).toEqual(["kept"]);
    // The copy of the commit and the package are gone, and git knows no other worktree.
    expect(source.startsWith(checkout)).toBe(false);
    expect(existsSync(dirname(source))).toBe(false);
    expect(git(checkout, "worktree", "list").split("\n")).toHaveLength(1);
    expect(text()).toContain("v0.2.0");
    expect(err).toEqual([]);
  });
  it("gives npm the real path of the copy, because npm ci refuses a path through a link", async () => {
    // On macOS, the temporary folder is in /var, and that is a link to /private/var.
    mkdirSync(join(temp, "real-tmp"));
    symlinkSync(join(temp, "real-tmp"), join(temp, "tmp"));
    vi.stubEnv("TMPDIR", join(temp, "tmp"));
    publish("second");
    try { expect(await update()).toBe(0); } finally { vi.unstubAllEnvs(); }
    expect(npmCalls()[0]).toContain(`--prefix ${temp}/real-tmp/warden-update-`);
    expect(readdirSync(join(temp, "real-tmp"))).toEqual([]);
  });
  it("uses the npm beside Node.js and gives npm that Node.js first", async () => {
    publish("second");
    const bin = join(temp, "node/bin");
    write(join(bin, "npm"), "");
    system.node = join(bin, "node");
    const run = system.run;
    const seen: string[] = [];
    system.run = async (command, args, options) => {
      if (args[0] === "ci") seen.push(command, options.env.PATH!.split(":")[0]!, options.cwd);
      return await run(command, args, options);
    };
    expect(await update()).toBe(0);
    expect(seen).toEqual([join(bin, "npm"), bin, expect.stringMatching(/warden-update-\w+\/source$/)]);
  });
  it("builds in place when the program runs from the checkout", async () => {
    system.root = checkout;
    write(join(checkout, "dist/cli.js"), "");
    publish("second");
    expect(await update()).toBe(0);
    expect(calls.filter(c => !c.startsWith("git "))).toEqual([`npm ci --no-fund --no-audit --prefix ${checkout}`, `npm run build --prefix ${checkout}`, `node ${checkout}/dist/cli.js --version`, "restart server"]);
    expect(existsSync(join(checkout, "dist/cli.js"))).toBe(true);
  });
  it("never overwrites an ignored local file", async () => {
    write(join(checkout, "local.txt"), "mine");
    write(join(upstream, "local.txt"), "theirs");
    git(upstream, "add", "-f", "local.txt");
    publish("second");
    const before = head();
    expect(await update()).toBe(1);
    expect(readFileSync(join(checkout, "local.txt"), "utf8")).toBe("mine");
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
  });
  it.each([
    ["stopped", "launchctl bootstrap gui/501 /agents/dev.warden.server.plist"], ["missing", "No Warden service"], ["other", "another Warden install"], ["unknown", "launchctl print"], ["unverified", "launchctl print"],
    ["program", "/opt/other/dist/cli.js"],
  ] as const)("does not restart a service that is %s", async (value, words) => {
    states.server = value;
    publish("second");
    expect(await update()).toBe(0);
    expect(restarted()).toEqual([]);
    expect(text()).toContain(words);
    expect(text()).not.toContain("kickstart -k");
  });
  it.each([["running", ["restart bridge"]], ["stopped", []], ["unknown", []]] as const)("never says that no service exists when only the bridge is there and is %s", async (value, wanted) => {
    fake.platform = "darwin";
    states = { server: "missing", bridge: value };
    publish("second");
    expect(await update()).toBe(0);
    expect(restarted()).toEqual(wanted);
    expect(text()).not.toContain("No Warden service");
  });
  it.each([["linux", true], ["darwin", false]] as const)("on %s, a dashboard without a server gives the message that no service exists: %s", async (platform, wanted) => {
    fake.platform = platform;
    states = { server: "missing", web: "running" };
    publish("second");
    expect(await update()).toBe(0);
    expect(restarted()).toEqual(["restart web"]);
    expect(text().includes("No Warden service is installed")).toBe(wanted);
  });
  it("says that no service exists when each one is missing", async () => {
    states = { server: "missing", bridge: "missing" };
    publish("second");
    expect(await update()).toBe(0);
    expect(text()).toContain("No Warden service is installed");
  });
  it.each([[], ["--dry-run"]])("names an active service with another name that runs this Warden %s", async (...args) => {
    states = {};
    known = [knownService({ label: "run-u42", args: ["/opt/node/bin/node", join(installDir(), "dist/cli.js"), "serve"] }), knownService({ label: "dev.warden.funnel", args: ["node", join(installDir(), "scripts/ensure-funnel.mjs")] }),
      knownService({ label: "stopped", active: false, args: ["node", join(installDir(), "dist/cli.js")] })];
    publish("second");
    expect(await update(...args)).toBe(0);
    const shown = text().replace(/\s+/g, " ");
    expect(shown).toContain("run-u42: skipped, its owner is not confirmed");
    if (!args.length) expect(shown).toContain("cannot confirm who owns them: run-u42. They can still run the old code");
    expect(shown).not.toMatch(/No Warden service|not installed|funnel:|stopped:/);
    expect(restarted()).toEqual([]);
  });
  it("skips the restart with --no-restart", async () => {
    publish("second");
    expect(await update("--no-restart")).toBe(0);
    expect(restarted()).toEqual([]);
    expect(text()).toContain("still runs the old code");
    expect(text()).toContain(serviceCommand("server"));
  });
});

describe("a failed step", () => {
  it("keeps the old commit when the pull fails", async () => {
    publish("second");
    const before = head();
    const run = system.run;
    system.run = async (command, args, options) => args[0] === "merge" ? { status: 128, stdout: "", stderr: "fatal: index.lock exists" } : await run(command, args, options);
    expect(await update()).toBe(1);
    expect(text()).toContain("index.lock");
    expect(text()).toContain("installed Warden was not changed");
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
  });
  it.each([
    ["ci", "npm ci", 1], ["pack", "npm pack", 2], ["install", "npm install", 3], ["verify", "--version", 3],
  ] as const)("stops at %s and shows how to recover", async (key, words, npmCount) => {
    failing[key] = { status: 1, stderr: "npm error \x1b[31mbroken\x1b[39m\n//registry.example.com/:_authToken=abc123secret" };
    publish("second");
    const before = head();
    expect(await update()).toBe(1);
    expect(npmCalls()).toHaveLength(npmCount);
    expect(restarted()).toEqual([]);
    expect(text()).toContain(words);
    expect(text()).toContain("broken");
    expect(text()).not.toContain("abc123secret");
    expect(text()).not.toContain("\x1b");
    expect(text()).toContain(manual());
    expect(text()).toContain(serviceCommand("server"));
    expect(text()).toContain(before.slice(0, 7));
    const copy = /--prefix (\S+\/source)/.exec(calls.join("\n"))![1]!;
    expect(existsSync(dirname(copy))).toBe(false);
    expect(existsSync(join(checkout, "node_modules"))).toBe(false);
  });
  it.each([["archive", "git archive failed"], ["-xf", "tar cannot unpack the commit"]])("stops when the copy of the commit fails (%s)", async (word, words) => {
    publish("second");
    const run = system.run;
    system.run = async (command, args, options) => args.includes(word) ? { status: 1, stdout: "", stderr: "disk full" } : await run(command, args, options);
    expect(await update()).toBe(1);
    expect(text()).toMatch(/FAIL +Copy/);
    for (const part of [words, "disk full", manual()]) expect(text()).toContain(part);
    expect(npmCalls()).toEqual([]);
  });
  it("stops when the git attributes of the owner leave a file out of the copy", async () => {
    write(join(checkout, ".git/info/attributes"), "scripts/setup.mjs export-ignore\n");
    publish("second");
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain("The copy of the commit has no scripts/setup.mjs");
    expect(npmCalls()).toEqual([]);
  });
  it("shows the in-place commands for a checkout install", async () => {
    system.root = checkout;
    failing.run = { status: 2, stdout: "src/cli.ts(1,1): error TS1005" };
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toContain("TS1005");
    expect(text()).toContain("cd ~/warden && npm ci --prefix . && npm run build --prefix .");
  });
  it("fails when npm pack leaves no package", async () => {
    const run = system.run;
    system.run = async (command, args, options) => args[0] === "pack" ? { status: 0, stdout: "", stderr: "" } : await run(command, args, options);
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toContain("made no package");
  });
  it("fails when npm pack did not build the program", async () => {
    publish("second");
    during("npm install", () => { throw new Error("must not install"); });
    const run = system.run;
    system.run = async (command, args, options) => {
      const r = await run(command, args, options);
      if (args[0] === "pack") rmSync(join(options.cwd, "dist"), { recursive: true });
      return r;
    };
    expect(await update()).toBe(1);
    expect(text()).toContain("did not build Warden");
  });
  it("fails when the installed program prints no version", async () => {
    failing.verify = { status: 0, stdout: "hello" };
    publish("second");
    expect(await update()).toBe(1);
    expect(restarted()).toEqual([]);
  });
  it("reports a restart that failed after a good install", async () => {
    restartError = "launchd could not load dev.warden.server.";
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toContain("launchd could not load");
    expect(text()).toContain(serviceCommand("server"));
    expect(text()).toContain("warden doctor service");
    expect(text()).not.toContain("install.sh");
  });
});

describe("the terminal output", () => {
  const terminal = (env: Record<string, string>, isTTY = true) => createUi({ stream: { isTTY, write: vi.fn() }, env, columns: 80 });
  const color = { TERM: "xterm-256color", LC_ALL: "en_US.UTF-8" };
  const WORDS = /[✓!✗·+x-] (?:ok|warn|FAIL|info)\b/;

  it.each([["--check"], []])("shows icons without words on a color terminal %s", async (...args) => {
    publish("second", "0.2.0");
    expect(await updateWith({ ui: terminal(color) }, ...args.filter(Boolean) as string[])).toBe(0);
    expect(text()).toContain("\x1b[38;5;108m✓\x1b[39m");
    expect(stripVTControlCharacters(text())).not.toMatch(WORDS);
    for (const line of stripVTControlCharacters(text()).split("\n")) if (!line.includes(temp)) expect(line.length, line).toBeLessThanOrEqual(80);
  });
  it("shows a failure on the output of a terminal, with an arrow at the next command", async () => {
    write(join(checkout, "mine.txt"), "mine");
    await updateWith({ ui: terminal(color) });
    expect(err).toEqual([]);
    const plain = stripVTControlCharacters(text());
    expect(plain).toMatch(/^ {2}✗ Local files/m);
    expect(plain).toContain("→ git -C ~/warden status");
  });
  it.each([
    ["NO_COLOR", { ...color, NO_COLOR: "1" }, true, "✓ ok", "→"],
    ["an ASCII terminal", { TERM: "xterm-256color", LC_ALL: "C" }, true, "+ ok", "->"],
    ["a pipe", { LC_ALL: "en_US.UTF-8" }, false, "✓ ok", "->"],
  ] as const)("shows text labels with %s", async (name, env, tty, badge, arrow) => {
    publish("second");
    expect(await updateWith({ ui: terminal(env, tty) }, "--check")).toBe(0);
    const plain = stripVTControlCharacters(text());
    expect(plain).toContain(badge);
    expect(plain).toContain(`${arrow} warden update`);
    if (name !== "an ASCII terminal") expect(text()).not.toContain("\x1b");
  });
  it("sends a failure to stderr in a pipe", async () => {
    write(join(checkout, "mine.txt"), "mine");
    await update();
    expect(err.join("\n")).toMatch(/✗ FAIL +Local files/);
  });
  it("has no long dash", async () => {
    publish("second");
    for (const args of [["--help"], ["--check"], ["--dry-run"], []]) await update(...args);
    expect(text()).not.toMatch(/[\u2013\u2014]/);
  });
});

/** The data of a Warden in this folder. */
function writeData(folder: string) {
  for (const name of ["warden.db", "config.yaml", ".env", "tokens/claude-code"]) write(join(folder, name), name === "config.yaml" ? "{}" : "precious");
}

describe("the data folder", () => {
  const refusedWithData = async (data: string) => {
    publish("second");
    const before = head();
    expect(await update()).toBe(1);
    expect(text()).toMatch(/FAIL +Data [\s\S]*overlaps/);
    expect(readFileSync(join(data, "warden.db"), "utf8")).toBe("precious");
    expect(readFileSync(join(data, "tokens/claude-code"), "utf8")).toBe("precious");
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
    expect(await update("--dry-run")).toBe(1);
    expect(await update("--check")).toBe(0);
    expect(text()).toMatch(/warn +Data/);
  };
  it.each(["dist/data", "dist", "node_modules/.data"])("stops a build in the checkout when it is %s there, but not a global install", async folder => {
    const data = join(checkout, folder);
    writeData(data);
    system.env.WARDEN_HOME = data;
    system.root = checkout;
    await refusedWithData(data);
    // A global install builds a copy of the commit, so this data stays.
    system.root = installDir();
    expect(await update()).toBe(0);
    for (const file of ["warden.db", "tokens/claude-code"]) expect(readFileSync(join(data, file), "utf8")).toBe("precious");
  });
  it.each([["warden.db", "x"], ["config.yaml", "x"], [".env", "x"], ["web-token", "x"], ["chat.sqlite-wal", "x"], ["live", "SQLite format 3\0 and more"],
    ["tokens/claude-code", "x"], ["codex-token", "x"], ["tokens/codex.0123456789abcdef.tmp", "x"], ["private/claude-code", `wdn_${"a".repeat(43)}\n`], ["google/alex.json", "{}"], ["notion/key", "x"], ["granola/key", "x"], ["memory-machine-id", "x"]])("is found in a folder that the update replaces, also when nothing names it (%s)", async (name, content) => {
    publish("second");
    for (const [root, folder] of [[installDir(), installDir()], [installDir(), join(installDir(), "dist/deep/er")], [installDir(), join(installDir(), "node_modules/.data")], [checkout, join(checkout, "dist/x")], [checkout, join(checkout, "node_modules/x")]] as const) {
      system.root = root;
      write(join(folder, name), content);
      out = []; err = [];
      const before = head();
      expect(await update(), folder).toBe(1);
      const shown = text().replace(/\s+/g, " ");
      expect(shown).toContain("looks like data of Warden");
      expect(shown).toContain("Nothing was built or installed");
      expect(readFileSync(join(folder, name), "utf8")).toBe(content);
      expect(head()).toBe(before);
      expect(await update("--check")).toBe(0);
      rmSync(join(folder, name));
    }
    expect(npmCalls()).toEqual([]);
    // Names that a package can have.
    for (const name of ["dist/live", "node_modules/a/tokens/index.js", "node_modules/a/tokens/README.md", "node_modules/a/key", "node_modules/a/LICENSE"]) write(join(installDir(), name), "no database");
    system.root = installDir();
    expect(await update("--dry-run")).toBe(0);
  });
  it("is found by the names, the links and the modes of private files, without a look at their text", async () => {
    const google = (folder: string, mode = 0o600, name = "work.json") => { write(join(folder, name), "precious"); chmodSync(join(folder, name), mode); return folder; };
    /** A link in the folder, to a file outside. */
    const link = (at: string, name: string, to: string) => { mkdirSync(dirname(join(at, name)), { recursive: true }); symlinkSync(to, join(at, name)); };
    const safe = join(temp, "safe");
    const pkg = (folder: string) => { write(join(folder, "package.json"), "{}"); chmodSync(join(folder, "package.json"), 0o644); return folder; };
    const cases: [string, (at: string) => void][] = [
      ["account files in a folder with any name", at => { google(join(at, "private")); }],
      ["account files with the mode of other files", at => { google(join(at, "private"), 0o644); google(join(at, "private"), 0o644, "home-2.json.0123456789abcdef.tmp"); }],
      ["one private account file beside other files", at => { write(join(at, "private/index.js"), ""); google(join(at, "private")); }],
      ["a private folder", at => { write(join(at, "private/index.js"), ""); google(join(at, "private"), 0o644); chmodSync(join(at, "private"), 0o700); }],
      ["a key or a token with an unknown name", at => { google(join(at, "private"), 0o600, "key"); }],
      ["a link to a folder with account files", at => { mkdirSync(at, { recursive: true }); symlinkSync(google(join(safe, "a")), join(at, "private")); }],
      ["a link to a data folder", at => { mkdirSync(at, { recursive: true }); symlinkSync(google(join(safe, "b"), 0o644, "config.yaml"), join(at, "state")); }],
      ...["settings.yaml", "secrets.txt", "google_work.json", "agent.txt", "notes.toml"].flatMap((name): [string, (at: string) => void][] => [
        [`a private file ${name}`, at => { google(join(at, "files"), 0o600, name); }],
        [`a file ${name} below a private folder`, at => { google(join(at, "files/deep"), 0o644, name); chmodSync(join(at, "files"), 0o700); }],
        [`a link to a private file ${name}`, at => link(at, "files/a.js", join(google(join(safe, "d"), 0o600, name), name))],
        [`a link to a file ${name} in a private folder`, at => { link(at, "files/a.yaml", join(google(join(safe, "e"), 0o644, name), name)); chmodSync(join(safe, "e"), 0o700); }],
        [`a link to a closed folder with ${name}`, at => { link(at, "files", google(join(safe, "z"), 0o644, name)); chmodSync(join(safe, "z"), 0o000); }],
        [`a link to a folder with a private file ${name}`, at => link(at, "files", google(join(safe, "f"), 0o600, name))],
      ]),
      ...["config.yaml", ".env", "live.db", "tokens/agent", "notion/key"].flatMap((name): [string, (at: string) => void][] => [
        [`a link to a file with the name ${name}`, at => link(at, "files/a.js", join(google(join(safe, "g"), 0o644, name), name))],
        [`a link to a missing file with the name ${name}`, at => link(at, "files/a.js", join(safe, "gone", name))],
        [`a link to a link with the name ${name}`, at => { google(join(safe, "h"), 0o644, "plain.txt"); link(safe, name, join(safe, "h/plain.txt")); link(at, "files/a.js", join(safe, name)); }],
      ]),
      ["a link to an account file", at => { mkdirSync(join(at, "private"), { recursive: true }); symlinkSync(join(google(join(safe, "c")), "work.json"), join(at, "private/alex.json")); }],
    ];
    for (const [root, folder] of [[installDir(), join(installDir(), "x")], [installDir(), join(installDir(), "node_modules/x")], [installDir(), join(installDir(), "node_modules/.secrets")], [checkout, join(checkout, "dist/x")], [checkout, join(checkout, "node_modules/x")], [checkout, join(checkout, "node_modules/.private")]] as const) {
      system.root = root;
      for (const [what, make] of cases) {
        make(folder);
        out = []; err = [];
        expect(await update("--dry-run"), `${folder} ${what}`).toBe(1);
        expect(text().replace(/\s+/g, " "), `${folder} ${what}`).toMatch(what.startsWith("a link to ") && folder === join(checkout, "dist/x") ? /looks like data of Warden|is a link|EACCES/ : /looks like data of Warden/);
        expect(text()).not.toContain("precious");
        rmSync(folder, { recursive: true });
        if (existsSync(join(safe, "z"))) chmodSync(join(safe, "z"), 0o700);
        rmSync(safe, { recursive: true, force: true });
      }
    }
    // In a package of npm, only the mode is a sign.
    system.root = checkout;
    const dependency = pkg(join(checkout, "node_modules/@scope/a"));
    google(join(dependency, "private"));
    expect(await update("--dry-run")).toBe(1);
    rmSync(join(dependency, "private"), { recursive: true });
    expect(await update("--dry-run")).toBe(0);
    // With a umask that makes each file private, a private file behind a link still counts: npm makes no such link.
    chmodSync(join(checkout, "package.json"), 0o600);
    link(checkout, "node_modules/files/a.yaml", join(google(join(safe, "i"), 0o600, "settings.yaml"), "settings.yaml"));
    expect(await update("--dry-run")).toBe(1);
  }, 120_000);
  it("is not found in the ordinary files of packages and tools, also with a umask that makes each file private", async () => {
    for (const closed of [false, true]) for (const [root, modules, dist] of [[installDir(), join(installDir(), "node_modules"), join(installDir(), "dist")], [checkout, join(checkout, "node_modules"), join(checkout, "dist")]] as const) {
      const linked = join(temp, `linked-${closed}`);
      for (const file of [`${dist}/cli.js`, `${dist}/cli.js.map`, `${dist}/tsconfig.tsbuildinfo`, `${modules}/.package-lock.json`, `${modules}/a/package.json`, `${modules}/a/tsconfig.json`, `${modules}/a/LICENSE`, `${modules}/a/locales/en.json`, `${modules}/a/locales/pt-br.json`,
        `${modules}/@s/b/package.json`, `${modules}/@s/b/data/en.json`, `${modules}/a/node_modules/c/package.json`, `${modules}/a/node_modules/c/i18n/en.json`, `${modules}/.vite/vitest/results.json`, `${modules}/.cache/x/0123abcd.json`, `${modules}/.vite-temp/work.json`, `${modules}/.vitest-cache/0123abcd`, `${modules}/.pnpm/a@1.0.0/node_modules/a/package.json`, `${modules}/.pnpm/a@1.0.0/node_modules/a/locales/en.json`, `${modules}/.pnpm/lock.yaml`, `${modules}/.a-Xy12AbCd/package.json`, `${modules}/.a-Xy12AbCd/locales/en.json`, `${linked}/package.json`, `${linked}/en.json`]) {
        if (!existsSync(file)) write(file, "{}");
        chmodSync(file, closed ? 0o600 : 0o644);
        chmodSync(dirname(file), closed ? 0o700 : 0o755);
      }
      chmodSync(join(root, "package.json"), closed ? 0o600 : 0o644);
      // Workspaces, also with the name of a token, and their commands. A command can also be missing or in a folder with the name "tokens".
      const command = join(temp, "tokens/build");
      write(command, "");
      chmodSync(command, closed ? 0o700 : 0o755);
      mkdirSync(join(modules, ".bin"), { recursive: true });
      for (const [name, to] of [["linked", linked], ["csrf-token", linked], [".bin/build", command], [".bin/csrf-token", command], [".bin/gone", join(temp, "tokens/gone")]] as const) {
        rmSync(join(modules, name), { force: true });
        symlinkSync(to, join(modules, name));
      }
      // The compiler makes only some files private when the umask changed after the first build.
      write(join(dist, "new/part.js"), "");
      write(join(dist, "new/part.js.map"), "{}");
      for (const name of ["new/part.js", "new/part.js.map"]) chmodSync(join(dist, name), 0o600);
      chmodSync(join(dist, "new"), 0o700);
      system.root = root;
      out = []; err = [];
      expect(await update("--dry-run"), `${closed} ${root} ${text()}`).toBe(0);
    }
  });
  it("does not go on when it appears in the installed package during the build", async () => {
    publish("second");
    during("npm pack", () => write(join(installDir(), "data/warden.db"), "precious"));
    expect(await update()).toBe(1);
    expect(calls.join("\n")).not.toContain("npm install -g");
    expect(readFileSync(join(installDir(), "data/warden.db"), "utf8")).toBe("precious");
  });
  it("stops the update when it is in the installed package", async () => {
    const data = join(installDir(), "data");
    writeData(data);
    system.env.WARDEN_HOME = data;
    await refusedWithData(data);
  });
  it("stops the update when a link leads to it", async () => {
    const data = join(checkout, "dist/data");
    writeData(data);
    symlinkSync(data, join(temp, "link"));
    system.env.WARDEN_HOME = join(temp, "link");
    system.root = checkout;
    await refusedWithData(data);
  });
  it("stops the update when the link itself is in dist/", async () => {
    const data = join(temp, "data");
    writeData(data);
    mkdirSync(join(checkout, "dist"));
    symlinkSync(data, join(checkout, "dist/data"));
    system.env.WARDEN_HOME = join(checkout, "dist/data");
    system.root = checkout;
    await refusedWithData(data);
  });
  it("stops the update when node_modules is a link to it", async () => {
    const data = join(temp, "data");
    writeData(data);
    write(join(checkout, ".git/info/exclude"), "node_modules\n");
    symlinkSync(data, join(checkout, "node_modules"));
    system.env.WARDEN_HOME = data;
    system.root = checkout;
    await refusedWithData(data);
  });
  it("is found through the default path and through a service file", async () => {
    const data = join(checkout, "dist/data");
    writeData(data);
    mkdirSync(join(system.home, ".config"));
    symlinkSync(data, join(system.home, ".config/warden"));
    system.root = checkout;
    await refusedWithData(data);
    rmSync(join(system.home, ".config"), { recursive: true });
    known = [knownService({ homes: [data] })];
    expect(await update("--dry-run")).toBe(1);
  });
  it("includes the database that db_path or a link moves", async () => {
    system.root = checkout;
    const db = join(checkout, "dist/live.db");
    write(db, "precious");
    const data = join(temp, "data");
    system.env.WARDEN_HOME = data;
    write(join(data, "config.yaml"), `db_path: ${db}\n`);
    publish("second");
    expect(await update()).toBe(1);
    rmSync(join(data, "config.yaml"));
    symlinkSync(db, join(data, "warden.db"));
    expect(await update()).toBe(1);
    expect(text().match(/(?:live|warden)\.db\s+overlaps/g)).toHaveLength(2);
    expect(readFileSync(db, "utf8")).toBe("precious");
  });
  it("stops the update when its config cannot be read, without a part of the config", async () => {
    system.env.WARDEN_HOME = join(temp, "data");
    write(join(temp, "data/config.yaml"), "a: [hunter2secret\n");
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toContain("place of the database is unknown");
    expect(text()).not.toContain("hunter2secret");
  });
  it.each([
    ["db_path from the checkout", "db_path: dist/live.db"], ["db_path with ~/", "db_path: ~/warden/dist/live.db"],
    ["whatsapp.db_path", "whatsapp:\n  db_path: ~/warden/dist/live.db"], ["a relative whatsapp.db_path", "whatsapp: { db_path: ./dist/live.db }"],
  ])("includes the database of %s", async (_, config) => {
    system.root = checkout;
    write(join(checkout, "dist/live.db"), "precious");
    system.env.WARDEN_HOME = join(temp, "data");
    system.cwd = temp;
    system.env.WARDEN_CHECKOUT = checkout;
    write(join(temp, "data/config.yaml"), `${config}\n`);
    publish("second");
    const before = head();
    expect(await update()).toBe(1);
    expect(text()).toMatch(/dist\/live\.db overlaps/);
    expect(readFileSync(join(checkout, "dist/live.db"), "utf8")).toBe("precious");
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
  });
  it.each(["db_path: \" ~/warden/dist/live.db\"", "db_path: \"\\tdist/live.db \"", "whatsapp:\n  db_path: \" ~/warden/dist/live.db\"", "whatsapp:\n  db_path: \"  ../home/warden/dist/live.db  \""])("removes spaces around a database path, as Warden does (%j)", async config => {
    system.root = checkout;
    write(join(checkout, "dist/live.db"), "precious");
    system.env.WARDEN_HOME = join(temp, "data");
    write(join(temp, "data/config.yaml"), `${config}\n`);
    system.cwd = config.includes("..") ? prefix : checkout;
    system.env.WARDEN_CHECKOUT = checkout;
    publish("second");
    const before = head();
    expect(await update()).toBe(1);
    expect(text()).toMatch(/dist\/live\.db\s+overlaps/);
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
  });
  it("stops the update when the data folder of a service is unknown", async () => {
    known = [knownService({ homes: ["/some/home"], homeUnknown: true })];
    publish("second");
    const before = head();
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain("The data folder of the service com.example.second.server is unknown");
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
    expect(await update("--dry-run")).toBe(1);
    expect(await update("--check")).toBe(0);
    expect(text()).toMatch(/warn +Data/);
  });
  it("includes a relative db_path from the working folder of a service", async () => {
    const data = join(temp, "second-data");
    write(join(data, "config.yaml"), "db_path: warden/dist/live.db\n");
    known = [knownService({ homes: [data] })];
    system.root = checkout;
    expect(await update("--dry-run")).toBe(0);
    known = [knownService({ homes: [data], folders: [join(temp, "home")] })];
    expect(await update("--dry-run")).toBe(1);
    expect(text()).toContain("dist/live.db overlaps");
  });
  it("includes a relative db_path in the installed package, where its services run", async () => {
    system.env.WARDEN_HOME = join(temp, "data");
    write(join(temp, "data/config.yaml"), "db_path: live.db\n");
    write(join(installDir(), "live.db"), "precious");
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toMatch(/FAIL +Data .*live\.db/);
    expect(readFileSync(join(installDir(), "live.db"), "utf8")).toBe("precious");
    expect(npmCalls()).toEqual([]);
  });
  it.each(["tokens", "google", "granola", "notion"])("includes a linked file in %s/, also through a second link", async folder => {
    system.root = checkout;
    const data = join(temp, "data");
    system.env.WARDEN_HOME = data;
    write(join(checkout, "node_modules/kept"), "precious");
    symlinkSync(join(checkout, "node_modules/kept"), join(temp, "second-link"));
    mkdirSync(join(data, folder), { recursive: true });
    symlinkSync(join(temp, "second-link"), join(data, folder, "claude-code"));
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toMatch(/FAIL +Data .*claude-code/);
    expect(readFileSync(join(checkout, "node_modules/kept"), "utf8")).toBe("precious");
    expect(npmCalls()).toEqual([]);
  });
  it("is found through a link in a removed folder, also with another case on a disk that ignores case", async context => {
    const data = join(temp, "other/active");
    writeData(data);
    symlinkSync(join(temp, "other"), join(installDir(), "state"));
    for (const path of [join(installDir(), "state/active"), join(prefix.replace(/prefix$/, "PREFIX"), "lib/node_modules/@salvorhq/WARDEN/STATE/active")]) {
      if (!existsSync(path)) return context.skip();
      system.env.WARDEN_HOME = path;
      out = []; err = [];
      expect(await update("--dry-run"), path).toBe(1);
      expect(text().replace(/\s+/g, " ")).toContain(" goes through ");
    }
  });
  it("prints no part of a config that the YAML parser warns about", async () => {
    system.env.WARDEN_HOME = join(temp, "data");
    write(join(temp, "data/config.yaml"), "a: !hunter2secret value\n");
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      expect(await update("--dry-run")).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
    expect(text()).not.toContain("hunter2secret");
  });
  it("accepts the path of the WhatsApp database in the example config", async () => {
    system.env.WARDEN_HOME = join(temp, "data");
    write(join(temp, "data/config.yaml"), "whatsapp:\n  db_path: ~/Library/Group Containers/example/ChatStorage.sqlite\n");
    for (const root of [installDir(), checkout]) { system.root = root; expect(await update("--dry-run")).toBe(0); }
    write(join(temp, "data/config.yaml"), "whatsapp:\n  db_path: ~/warden/dist/chat.sqlite\n");
    expect(await update("--dry-run")).toBe(1);
  });
  it("may be beside the build folders", async () => {
    system.env.WARDEN_HOME = join(temp, "dist-data");
    writeData(system.env.WARDEN_HOME);
    publish("second");
    expect(await update()).toBe(0);
  });
});

describe("the secret filter", () => {
  it.each([
    "Authorization: Basic SAMPLE_BASIC_VALUE", "authorization: Digest a=SAMPLE_1, b=SAMPLE_2", "Proxy-Authorization: SAMPLE", "Bearer SAMPLE",
    "//registry.example.com/:_auth=SAMPLE", "_auth = SAMPLE", "//registry.example.com/:_authToken=SAMPLE", "_password=\"SAMPLE one SAMPLE\"",
    "token=SAMPLE_VALUE", "NPM_TOKEN: SAMPLE", "{\"password\": \"SAMPLE\"}", "Cookie: a=SAMPLE; b=SAMPLE", "x-api-key: SAMPLE", "client_secret_v2=SAMPLE",
    "npm login --otp SAMPLE", "--auth-token SAMPLE", "https://alex:SAMPLE@example.com/x.git", "https://example.com/?token=SAMPLE&a=b", "Basic SAMPLESAMPLESAMPLE=",
    "tok\x1b[0men=SAMPLE", "tok\u200ben=SAMPLE", "password:\nSAMPLE", "-----BEGIN RSA PRIVATE KEY-----\nSAMPLE\nSAMPLE\n-----END RSA PRIVATE KEY-----",
    `ghp_${"SAMPLE".repeat(6)}`, `npm_${"SAMPLE".repeat(6)}`, "eyJhbGciOiJI.SAMPLE.SAMPLE",
    `wdn_${"SAMPLE-".repeat(6)}a`, `agent_wdn_${"SAMPLE_".repeat(6)}a`, "--password \"SAMPLE one SAMPLE\" --next", "--auth-token 'SAMPLE one SAMPLE'", "password \"SAMPLE one SAMPLE\"",
    "password=\"SAMPLE one\nSAMPLE two\"", "{\\\"password\\\": \\\"SAMPLE one SAMPLE\\\"}", "secret: 'it\\'s SAMPLE one'", "Bearer \"SAMPLE one SAMPLE\"",
    JSON.stringify({ command: "tool --password \"SAMPLE one SAMPLE\" --next" }), JSON.stringify({ command: "tool --auth-token 'SAMPLE one SAMPLE' --next" }),
    JSON.stringify(JSON.stringify({ command: "tool --password \"SAMPLE one SAMPLE\"" })), JSON.stringify({ command: "tool --password \"SAMPLE \\\"SAMPLE one\\\" SAMPLE\"" }),
    JSON.stringify({ message: "password \"SAMPLE one SAMPLE\"" }), JSON.stringify({ message: "Bearer \"SAMPLE one SAMPLE\"" }), JSON.stringify(["--password", "SAMPLE one SAMPLE"]),
    "--password \"SAMPLE one SAMPLE", "--password \\\"SAMPLE one\nSAMPLE\\\"", "--password SAMPLE\\ one\\ SAMPLE", "--password SAMPLE\" one SAMPLE\"",
  ])("hides the value in %j", value => {
    expect(safe(`before\n${value}\nafter`)).not.toContain("SAMPLE");
    expect(safe(`before\n${value}`)).toContain("before");
  });
  const LIST = ["tool", "--password", "SAMPLE one SAMPLE", "--next"];
  it.each([
    "tool --passwd SAMPLE", "tool --passphrase SAMPLE", "tool --pass SAMPLE", "tool --pwd SAMPLE", "tool --pw SAMPLE", "tool --db-pass SAMPLE", "tool --pass-phrase SAMPLE",
    "tool --credentials SAMPLE", "openssl -passin pass:SAMPLE", "tool -password SAMPLE", "tool --pass=SAMPLE", "DB_PASS=SAMPLE", "{\"pwd\": \"SAMPLE one\"}",
    JSON.stringify(LIST, null, 2), JSON.stringify(["--passphrase", "SAMPLE one SAMPLE"], null, "\t"), JSON.stringify({ args: LIST }, null, 2),
    JSON.stringify({ error: JSON.stringify(LIST, null, 2) }), JSON.stringify(JSON.stringify({ error: JSON.stringify(LIST, null, 2) })), JSON.stringify(LIST, null, 2).replaceAll("\n", "\r\n"),
    JSON.stringify(LIST, null, 2).replaceAll("\n", "\nnpm error "), JSON.stringify(LIST).replaceAll(",", "\n,"), "[\n  'tool',\n  '--passwd',\n  'SAMPLE one SAMPLE'\n]",
    LIST.join("\n"), LIST.join("\n\n"), LIST.map(word => `- ${word}`).join("\n"), LIST.map((word, i) => `argv[${i}]: ${word}`).join("\n"), LIST.map(word => `npm error ${word}`).join("\n"),
    "npm verbose argv \"--password\" \"SAMPLE\"", "tool '--passwd' 'SAMPLE'", "tool \"--password\" SAMPLE", "tool '--db-pass'  'SAMPLE one SAMPLE' '--next'", "argv \"Authorization\" \"Basic SAMPLE\"",
    JSON.stringify({ command: "tool \"--password\" \"SAMPLE one\"" }), "tool --password \\\n  SAMPLE", "tool '--password' \\\n  'SAMPLE one'",
    "curl -u owner:SAMPLE https://example.com", "curl --user owner:SAMPLE https://example.com", "curl --user=owner:SAMPLE x", "curl -uowner:SAMPLE x", "curl -sSu owner:SAMPLE x", "curl -U owner:SAMPLE x",
    "curl --proxy-user owner:SAMPLE x", "curl -u :SAMPLE x", "curl -u \"owner:SAMPLE one SAMPLE\" x", "curl -u 'owner one:SAMPLE' x", "curl -u \"$NAME\":SAMPLE x", "curl -u owner:\"SAMPLE one SAMPLE\" x",
    "curl -u my\\ owner:SAMPLE x", "curl -u owner:SAMPLE\\ one\\ SAMPLE x", "curl \"-u\" \"owner:SAMPLE\" x", "curl '--user' 'owner:SAMPLE one' x", "curl -u \\\n  owner:SAMPLE x", "curl -u owner://SAMPLE x",
    "curl -u \"owner:SAMPLE one\nSAMPLE two\" x", JSON.stringify({ command: "curl -u \"owner:SAMPLE one\" x" }), JSON.stringify(["curl", "-u", "owner:SAMPLE one", "x"]), JSON.stringify(["curl", "--user", "owner:SAMPLE one"], null, 2),
    JSON.stringify({ error: JSON.stringify(["curl", "-u", "owner:SAMPLE"], null, 2) }), "curl\n-u\nowner:SAMPLE\nx", "npm error -u\nnpm error owner:SAMPLE", "curl,-u,owner:SAMPLE",
    "--passwd\n\"SAMPLE one\nSAMPLE two\"", LIST.join(","), JSON.stringify(["Authorization", "Basic SAMPLE"], null, 2), "password:\n\n  SAMPLE",
    "tool --auth=SAMPLE", "tool --passcode=SAMPLE", "tool --pass-phrase=SAMPLE", "tool -auth=SAMPLE x", "tool \"--auth=SAMPLE one SAMPLE\"", "tool --auth='SAMPLE one SAMPLE'", JSON.stringify(["tool", "--auth=SAMPLE one", "x"], null, 2),
    "tool --client-secret-v2 SAMPLE", "auth=SAMPLE", "{\"auth\": \"SAMPLE\"}", "tool --auth SAMPLE", "tool --passcode SAMPLE", "PASSCODE=SAMPLE",
    "curl -fsSuowner:SAMPLE https://example.com", "curl -4kUowner:SAMPLE x", "curl -sSu:SAMPLE x", "curl \"-fsSuowner:SAMPLE\" x", "curl '-fsSuowner one:SAMPLE two SAMPLE' x", "curl \"--user=owner one:SAMPLE\" x",
    "curl -fsSu\"owner:SAMPLE one SAMPLE\" x", JSON.stringify(["curl", "-fsSuowner:SAMPLE", "x"]), JSON.stringify({ command: "curl \"-fsSuowner one:SAMPLE\" x" }), "curl -4u owner:SAMPLE x",
    "npm verbose argv \"--//example.org/:_auth\" \"SAMPLE\"", "npm verbose argv \"config\" \"set\" \"//example.org/:_auth\" \"SAMPLE\"", "npm config set //example.org/:_auth SAMPLE", "npm --//example.org:8080/path/:_authToken SAMPLE",
    "npm config set //example.org/:_password SAMPLE", "npm --//example.org/:_auth=SAMPLE", "npm config set _auth SAMPLE", "npm config set _authToken SAMPLE", JSON.stringify(["npm", "--//example.org/:_auth", "SAMPLE"], null, 2), JSON.stringify({ command: "npm \"--//example.org/:_auth\" \"SAMPLE one\"" }),
  ])("hides the value in the last lines of the output, for %j", value => {
    expect(safe(`before\n${value}\nafter`)).not.toContain("SAMPLE");
    for (const r of [{ status: 1, stdout: "", stderr: `before\n${value}\n` }, { status: 1, stdout: `before\n${value}`, stderr: "" }]) {
      const lines = lastLines(r);
      expect(lines[0]).toBe("before");
      expect(lines.join("\n")).not.toContain("SAMPLE");
      expect(lines.join("\n")).toContain("[redacted]");
    }
  });
  const CURL = [
    "curl -b session=SAMPLE https://example.com", "curl -bsession=SAMPLE x", "curl -fsSb session=SAMPLE x", "curl -fsSbsession=SAMPLE x", "curl -b 'a=SAMPLE; b=SAMPLE' x", "curl '-b' 'a=SAMPLE' x", "curl \"-bsession=SAMPLE\" x",
    "curl -b SAMPLE x", "curl -b \\\n  a=SAMPLE x", "curl \\\n  -sS \\\n  -b a=SAMPLE x", "curl --cookie=a=SAMPLE x", "tool -b session=SAMPLE", JSON.stringify(["curl", "-b", "a=SAMPLE"], null, 2), JSON.stringify({ command: "curl -b \"a=SAMPLE\" x" }),
    "curl -H 'X-JFrog-Art-Api: SAMPLE' https://example.com", "curl -HX-Foo:SAMPLE x", "curl -fsSH X-Foo:SAMPLE x", "curl '-HX-Foo: SAMPLE' x", "curl -H \"Foo: SAMPLE one SAMPLE\" x", "curl --header='Foo: SAMPLE' x", "curl \"--header=Foo: SAMPLE\" x",
    "curl --proxy-header 'Foo: SAMPLE' x", "curl -H 'Accept: */*' -H 'Foo: SAMPLE' x", "curl -H 'Foo: a\nSAMPLE' x", "curl -H Foo:\\ SAMPLE x", "curl -H $'Foo: SAMPLE' x", "curl -H \\\n 'Foo: SAMPLE' x", "wget --header 'Foo: SAMPLE' x",
    JSON.stringify(["curl", "-H", "Foo: SAMPLE"]), JSON.stringify(["curl", "--header", "Foo: SAMPLE"], null, 2).replaceAll("\n", "\nnpm error "), JSON.stringify({ command: "curl -H \"Foo: SAMPLE one\" x" }), "npm error -H\nnpm error Foo: SAMPLE",
    ...["X-Api-Key", "X-Auth", "PRIVATE-TOKEN", "X-Session", "apikey", "X-Foo-Api", "Ocp-Apim-Subscription-Key", "Set-Cookie", "Session"].flatMap((name) => [`curl -H '${name}: SAMPLE' x`, `> ${name}: SAMPLE`, JSON.stringify({ [name]: "SAMPLE one" })]),
    "curl --oauth2-bearer SAMPLE x", "curl --oauth2-bearer=SAMPLE x", "curl -u SAMPLE x", "curl -E client.pem:SAMPLE x", "curl -x owner:SAMPLE@proxy:80 x", "curl -d SAMPLE x", "curl -d'pin=SAMPLE' x", "curl --data-raw '{\"a\": \"SAMPLE\"}' x", "curl -F a=SAMPLE x",
    "git -c http.extraheader='AUTHORIZATION: basic SAMPLE' fetch", "git -c http.https://example.com/.extraheader=Foo:SAMPLE fetch", "https://example.com/x?a=1&sig=SAMPLE", "GH_PAT=SAMPLE", "JSESSIONID=SAMPLE", "docker login -u owner -p SAMPLE x", "CURL -b SAMPLE", "headers: {\n  'x-auth': [\n    'SAMPLE'\n  ]\n}", "machine example.com login owner password SAMPLE",
  ];
  it.each(CURL)("hides cookies, headers and other curl values, for %j", value => {
    for (const shown of [safe(`before\n${value}\nafter`), lastLines({ status: 1, stdout: "", stderr: `before\n${value}\n` }).join("\n"), lastLines({ status: 1, stdout: `before\n${value}`, stderr: "" }).join("\n")]) {
      expect(shown.startsWith("before\n")).toBe(true);
      expect(shown).not.toContain("SAMPLE");
      expect(shown).toContain("[redacted]");
    }
  });
  it("hides a password with a slash or an at sign in a URL", () => {
    expect(safe("git clone https://owner:SAM/PLE@SAMPLE@example.com/x")).not.toMatch(/SAM|PLE/);
  });
  it("covers cookies and headers in a failed step", async () => {
    publish("second");
    failing.ci = { status: 1, stderr: "curl -b session=SAMPLE https://example.com\ncurl -H 'X-JFrog-Art-Api: SAMPLE' https://example.com" };
    expect(await update()).toBe(1);
    expect(text()).toContain("curl -b [redacted] https://example.com");
    expect(text()).toContain("curl -H 'X-JFrog-Art-Api: [redacted]");
    expect(text()).not.toContain("SAMPLE");
  });
  it("covers the passwords in a failed step, also when the name is above the last lines", async () => {
    for (const stderr of [JSON.stringify(LIST, null, 2), "tool --passwd SAMPLE", "tool --passphrase SAMPLE", `--password\nSAMPLE\n${"more\n".repeat(14)}`]) {
      publish(stderr.length.toString());
      failing.ci = { status: 1, stderr };
      expect(await update()).toBe(1);
    }
    expect(text().match(/npm ci failed/g)).toHaveLength(4);
    expect(text()).toContain("--passwd [redacted]");
    expect(text()).not.toContain("SAMPLE");
  });
  it("covers the passwords of a failed step in quotes and for curl", async () => {
    publish("second");
    failing.ci = { status: 1, stderr: "npm verbose argv \"--password\" \"SAMPLE\"\ntool '--passwd' 'SAMPLE'\ncurl -u owner:SAMPLE https://example.com" };
    expect(await update()).toBe(1);
    expect(text()).toContain("npm ci failed");
    expect(text()).toContain("curl -u [redacted] https://example.com");
    expect(text()).not.toContain("SAMPLE");
  });
  it("covers other separators, curl option groups and npm registry options in a failed step", async () => {
    publish("second");
    failing.ci = { status: 1, stderr: "tool --auth=SAMPLE\ntool --passcode=SAMPLE\ncurl -fsSuowner:SAMPLE https://example.com\nnpm verbose argv \"--//example.org/:_auth\" \"SAMPLE\"" };
    expect(await update()).toBe(1);
    expect(text()).toContain("tool --auth=[redacted]");
    expect(text()).toContain("curl -fsSu[redacted] https://example.com");
    expect(text()).toContain("\"--//example.org/:_auth\" [redacted]");
    expect(text()).not.toContain("SAMPLE");
  });
  it("reads a long text without a delay", () => {
    for (const part of ["//", "//a:", "-fsSu", "\"-u", "--auth=\n", "_auth ", "\\", "-u ", "-u \"a\" ", "--user \\\n", "a\"b", "-u a\\\\\"", "--password \\\n", "\"password\" ", "-H ", "-H \"a", "-b a=", "-b\n", "-d \"a", "x-a", "a:b@", "?a=", "login -p", "extraheader="]) {
      const start = performance.now();
      safe(`curl -u ${part.repeat(3000)}`);
      expect(performance.now() - start, part).toBeLessThan(2000);
    }
  });
  it("keeps normal text", () => {
    for (const line of ["tests pass\nnpm error code 1", "npm error a password is needed\nnpm error code E401", "bypass the cache\nthen build", "fix(auth): fail closed when a token changes", "npm error code ENOTFOUND", "src/cli/token.ts(1,1): error TS1005", "sudo -u root npm ci", "git push -u origin main", "systemctl --user status: failed", "systemctl --user\nerror: no bus",
      "curl --user-agent warden: x", "test -u file\nnpm error code 1", "Merge pull request #42 from salvorhq/fix/key-rotation", "fix(auth): use https://example.com/docs: see the notes", "npm http fetch GET 200 https://registry.example.org/x 12ms", "cc -output:warden main.c", "tool --no-auth", "tool --auth-type=web",
      "curl -fsSL https://example.com/install.sh", "tar -xzf warden.tgz", "npm config get //example.org/:registry",
      "curl -H 'Accept: application/json' https://example.com", "curl -H 'Content-Type: text/plain' -o out x", "git checkout -b feature/x", "tar -b 20 -xf x", "npm:string-width@^4.2.0", "git@github.com:salvorhq/warden.git", "curl: (22) The requested URL returned error: 404", "fix(api): add a page"]) {
      expect(safe(line)).toBe(line);
    }
  });
  it("covers commit subjects, also the commit that a failed pull shows", async () => {
    publish("rotate token=SAMPLE_VALUE");
    publish("set Authorization: Basic SAMPLE_BASIC_VALUE");
    expect(await update("--check")).toBe(0);
    expect(text()).toContain("rotate token=[redacted]");
    expect(text()).not.toContain("SAMPLE");
  });
  it("covers the output of npm, file names and thrown errors", async () => {
    write(join(checkout, "token=SAMPLE.txt"), "");
    expect(await update()).toBe(1);
    rmSync(join(checkout, "token=SAMPLE.txt"));
    publish("second");
    failing.ci = { status: 1, stderr: "Authorization: Basic SAMPLE_BASIC_VALUE\n_auth=SAMPLE" };
    expect(await update()).toBe(1);
    system.run = async () => { throw new Error("spawn failed, password=SAMPLE"); };
    expect(await update()).toBe(1);
    expect(text()).toContain("password=[redacted]");
    expect(text()).not.toContain("SAMPLE");
  });
  it("covers a JSON error message of npm", async () => {
    publish("second");
    failing.ci = { status: 1, stderr: JSON.stringify({ error: "failed", command: "tool --password \"SAMPLE one SAMPLE\" --next" }) };
    expect(await update()).toBe(1);
    expect(text()).toContain("--password [redacted]");
    expect(text()).not.toContain("SAMPLE");
  });
  it("covers the paths in rows, notes and recovery commands", async () => {
    const token = `wdn_${"SAMPLE_".repeat(6)}a`;
    const moved = join(temp, "home", token);
    git(temp, "clone", join(temp, "origin.git"), moved);
    system.cwd = moved;
    failing.ci = { status: 1 };
    publish("second");
    expect(await update("--dry-run")).toBe(0);
    expect(await update()).toBe(1);
    system.root = moved;
    expect(await update()).toBe(0);
    expect(text()).toContain("--branch main ~/[redacted] \"$temp/warden\"");
    expect(text()).not.toContain("SAMPLE");
  });
  it("covers the error of a restart", async () => {
    restartError = "failed with token=SAMPLE";
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toContain("token=[redacted]");
  });
});

describe("the target commit", () => {
  const refusedTarget = async (words: string) => {
    git(upstream, "add", "-A");
    git(upstream, "commit", "-m", "bad target");
    git(upstream, "push", "origin", "main");
    const before = head();
    expect(await update("--check")).toBe(0);
    expect(text()).toMatch(/warn +New commit/);
    expect(text()).not.toContain("Install the new commits");
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain(words);
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
    expect(restarted()).toEqual([]);
  };
  it("must be Warden", async () => {
    writePackage(upstream, "0.2.0", "example");
    await refusedTarget("package.json is not @salvorhq/warden");
  });
  it("must have a valid version, and does not print another one", async () => {
    writePackage(upstream, "SAMPLE");
    await refusedTarget("no valid version");
    expect(text()).not.toContain("SAMPLE");
  });
  it.each(["package-lock.json", "tsconfig.json", "scripts/prepack.mjs"])("must have %s", async file => {
    rmSync(join(upstream, file));
    await refusedTarget(`it has no ${file}`);
  });
  it("must have the build script", async () => {
    write(join(upstream, "package.json"), JSON.stringify({ name: "@salvorhq/warden", version: "0.2.0" }));
    await refusedTarget("does not build the warden command");
  });
  it("must have one version", async () => {
    writePackage(upstream, "0.2.0");
    write(join(upstream, "src/version.ts"), `export const WARDEN_VERSION = "0.1.0";`);
    await refusedTarget("different versions");
  });
});

describe("a checkout that changes during the update", () => {
  const stopped = async (words: string) => {
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain(words);
    expect(npmCalls()).toEqual([]);
    expect(restarted()).toEqual([]);
  };
  it.each(["git fetch", "git merge"])("stops when the branch changes before the end of %s", async words => {
    publish("second");
    const before = head();
    // Before the merge, the last look at the checkout is the status command. Change the branch after the comparison.
    during(words === "git merge" ? "git show" : words, () => { git(checkout, "switch", "-c", "feature"); });
    await stopped("The checkout is on feature");
    expect(git(checkout, "rev-parse", "feature", "main").split("\n")).toEqual([before, before]);
  });
  it("does not build when the branch changes between the last check and the merge", async () => {
    publish("second");
    const before = head();
    during("git merge", () => { git(checkout, "switch", "-c", "feature"); });
    await stopped("The checkout is on feature");
    // This is after the last look at the branch. Git moved the new branch forward. main did not move, and no commit is lost.
    expect(git(checkout, "rev-parse", "main")).toBe(before);
  });
  it("does not merge when the branch changes after the other checks", async () => {
    publish("second");
    const before = head();
    during("git ls-files", () => { git(checkout, "switch", "-c", "feature"); });
    await stopped("The checkout is on feature");
    expect(calls.join("\n")).not.toContain("git merge");
    expect(git(checkout, "rev-parse", "feature", "main").split("\n")).toEqual([before, before]);
  });
  it.each([
    ["npm ci", "an edit", () => write(join(checkout, "src/cli.ts"), "// mine\n"), "src/cli.ts"],
    ["npm ci", "a new source file", () => write(join(checkout, "src/extra.ts"), "// mine\n"), "src/extra.ts"],
    ["npm ci", "a commit", () => { git(checkout, "commit", "--allow-empty", "-m", "mine"); }, "main is not at"],
    ["npm ci", "a branch", () => { git(checkout, "switch", "-c", "feature"); }, "The checkout is on feature"],
    ["npm pack", "an edit", () => write(join(checkout, "src/cli.ts"), "// mine\n"), "src/cli.ts"],
  ] as const)("does not go on after %s when %s came meanwhile", async (words, _, action, shown) => {
    publish("second");
    during(words, action);
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain(shown);
    expect(npmCalls()).toHaveLength(words === "npm ci" ? 1 : 2);
    expect(calls.join("\n")).not.toContain("npm install -g");
    expect(text().replace(/\s+/g, " ")).toContain("installed Warden was not changed");
    expect(restarted()).toEqual([]);
  });
  it("checks again before a build in the checkout", async () => {
    system.root = checkout;
    publish("second");
    during("npm ci", () => write(join(checkout, "src/cli.ts"), "// mine\n"));
    expect(await update()).toBe(1);
    expect(npmCalls()).toHaveLength(1);
  });
  it.each([
    ["an edit", () => write(join(checkout, "src/cli.ts"), "// mine\n"), "src/cli.ts"],
    ["a new source file", () => write(join(checkout, "src/extra.ts"), "// mine\n"), "src/extra.ts"],
  ] as const)("does not restart after a build in the checkout when %s came meanwhile", async (_, action, shown) => {
    for (const words of ["npm run", "node"]) {
      system.root = checkout;
      publish(`before ${words}`);
      calls.length = out.length = 0;
      during(words, action);
      expect(await update()).toBe(1);
      expect(text()).toContain(shown);
      expect(restarted()).toEqual([]);
      expect(text()).not.toContain("is updated to");
      git(checkout, "checkout", "--", ".");
      rmSync(join(checkout, "src/extra.ts"), { force: true });
    }
  });
  it("does not build a new file that a git hook added", async () => {
    // The new .gitignore also shows an old file of the owner. Only the file of the hook is a problem.
    write(join(checkout, "local.txt"), "mine");
    write(join(upstream, ".gitignore"), "dist/\nnode_modules/\n");
    write(join(checkout, ".git/hooks/post-merge"), "#!/bin/sh\necho changed > src/extra.ts\n");
    chmodSync(join(checkout, ".git/hooks/post-merge"), 0o755);
    publish("second");
    await stopped("new files that are not in git");
    expect(text()).toContain("src/extra.ts");
    expect(text()).not.toContain("local.txt");
  });
  it("stops at a new local edit", async () => {
    publish("second");
    const before = head();
    during("git fetch", () => write(join(checkout, "src/cli.ts"), "// mine\n"));
    await stopped("src/cli.ts");
    expect(head()).toBe(before);
    expect(readFileSync(join(checkout, "src/cli.ts"), "utf8")).toBe("// mine\n");
  });
  it("stops at a new local commit", async () => {
    publish("second");
    during("git fetch", () => { git(checkout, "commit", "--allow-empty", "-m", "mine"); });
    await stopped("moved to another commit");
  });
  it("merges the compared commit, not a later one", async () => {
    publish("second");
    const compared = git(upstream, "rev-parse", "HEAD");
    during("git merge", () => { publish("third"); git(checkout, "fetch", "origin"); });
    expect(await update()).toBe(0);
    expect(head()).toBe(compared);
  });
  it("does not build a checkout that a git hook changed", async () => {
    write(join(checkout, ".git/hooks/post-merge"), "#!/bin/sh\necho changed > src/cli.ts\n");
    chmodSync(join(checkout, ".git/hooks/post-merge"), 0o755);
    publish("second");
    await stopped("changed during the pull");
    expect(text()).toContain(manual());
  });
  it("accepts a file that the new .gitignore does not cover", async () => {
    write(join(checkout, "local.txt"), "mine");
    write(join(upstream, ".gitignore"), "dist/\nnode_modules/\n");
    publish("second");
    expect(await update()).toBe(0);
  });
});

describe("the fetch", () => {
  it("changes only origin/main", async () => {
    git(checkout, "config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/mirror/*");
    git(checkout, "config", "remote.origin.prune", "true");
    git(checkout, "config", "remote.origin.tagOpt", "--tags");
    git(checkout, "update-ref", "refs/remotes/origin/gone", "HEAD");
    write(join(checkout, ".git/FETCH_HEAD"), "mine\n");
    publish("second");
    git(upstream, "tag", "v9");
    git(upstream, "push", "origin", "v9");
    const others = () => git(checkout, "for-each-ref").split("\n").filter(l => !l.endsWith("refs/heads/main") && !l.endsWith("refs/remotes/origin/main") && !l.endsWith("refs/remotes/origin/HEAD"));
    const before = others();
    const refs = git(checkout, "for-each-ref");
    expect(await update("--check")).toBe(0);
    expect(text()).toContain("1 commit behind");
    expect(git(checkout, "for-each-ref")).toBe(refs);
    expect(await update()).toBe(0);
    expect(others()).toEqual(before);
    expect(readFileSync(join(checkout, ".git/FETCH_HEAD"), "utf8")).toBe("mine\n");
  });
});

describe("the details of --check", () => {
  it("reads the current version from the commit, not from the changed file", async () => {
    writePackage(checkout, "7.7.7");
    expect(await update("--check")).toBe(0);
    expect(text()).toMatch(/Current .* v0\.1\.0/);
    expect(text()).not.toContain("7.7.7");
  });
  it("keeps --no-restart in the next command", async () => {
    publish("second");
    expect(await update("--check", "--no-restart")).toBe(0);
    expect(text()).toContain("-> warden update --no-restart");
  });
  it("offers a command that changes no ref", async () => {
    git(checkout, "remote", "set-url", "origin", join(temp, "gone.git"));
    expect(await update("--check")).toBe(1);
    expect(text()).toContain("ls-remote origin main");
  });
  it("keeps --dir in the next command", async () => {
    publish("second");
    system.cwd = temp;
    expect(await update("--check", "--dir", checkout)).toBe(0);
    expect(text()).toContain("-> warden update --dir ~/warden");
  });
});

describe("a folder or a service that a build could damage", () => {
  const refused = async (words: string, root = installDir()) => {
    system.root = root;
    publish("second");
    const before = head();
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain(words);
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
    expect(await update("--dry-run")).toBe(1);
    expect(await update("--check")).toBe(0);
  };
  it.each(["node_modules", "dist"])("refuses a %s link to another folder", async folder => {
    const other = join(temp, "other", folder);
    write(join(other, "keep.txt"), "keep");
    write(join(checkout, ".git/info/exclude"), `${folder}\n`);
    symlinkSync(other, join(checkout, folder));
    await refused(`~/warden/${folder} is a link`, checkout);
    // A global install does not use the folder.
    system.root = installDir();
    expect(await update()).toBe(0);
    expect(lstatSync(join(checkout, folder)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(other, "keep.txt"), "utf8")).toBe("keep");
  });
  it("refuses a link that appears during npm ci", async () => {
    write(join(checkout, ".git/info/exclude"), "dist\n");
    system.root = checkout;
    publish("second");
    during("npm ci", () => symlinkSync(temp, join(checkout, "dist")));
    expect(await update()).toBe(1);
    expect(npmCalls()).toHaveLength(1);
    expect(existsSync(upstream)).toBe(true);
  });
  it("does not break an active service that runs from the checkout, and shows how to update it", async () => {
    write(join(checkout, "dist/cli.js"), "old build");
    write(join(checkout, "node_modules/kept/index.js"), "kept");
    for (const service of [{ args: ["/opt/node/bin/node", join(checkout, "dist/cli.js"), "service", "serve"] }, { args: ["/usr/bin/node", "dist/cli.js", "service", "serve"], folders: [checkout] }]) {
      known = [knownService(service)];
      publish(service.args[1]!);
      expect(await update()).toBe(0);
      expect(readFileSync(join(checkout, "dist/cli.js"), "utf8")).toBe("old build");
      expect(readFileSync(join(checkout, "node_modules/kept/index.js"), "utf8")).toBe("kept");
      const shown = text().replace(/\s+/g, " ");
      expect(shown).toContain("com.example.second.server: skipped, it uses ~/warden");
      expect(shown).toContain("it keeps the old code in dist/");
      // The checkout is at the new commit now, so "warden update" there would build nothing.
      expect(shown).toContain("-> cd ~/warden && npm ci --prefix . && npm run build --prefix .");
      expect(shown).toContain("Then start them again yourself.");
      expect(shown).not.toContain("update --dir");
    }
    known = [knownService({ args: ["/usr/bin/node", "dist/cli.js", "service", "serve"], folders: [installDir()] })];
    out = [];
    expect(await update("--dry-run")).toBe(0);
    expect(text()).not.toContain("it uses");
  });
  it.each(["program", "other program"])("shows how to update a service with a standard name that runs the checkout (%s)", async kind => {
    write(join(checkout, "dist/cli.js"), "old build");
    const inspect = system.service.inspect;
    const program = kind === "program" ? join(checkout, "dist/cli.js") : "/opt/other/dist/cli.js";
    system.service.inspect = root => inspect(root).map(s => ({ ...s, program }));
    states = { server: "program", web: "running" };
    for (const danger of [false, true]) {
      publish(`change ${danger}`);
      if (danger) { write(join(checkout, ".git/info/exclude"), "node_modules\n"); symlinkSync(upstream, join(checkout, "node_modules")); }
      out = [];
      expect(await update()).toBe(0);
      const shown = text().replace(/\s+/g, " ");
      const build = "-> cd ~/warden && npm ci --prefix . && npm run build --prefix .";
      if (kind === "program") {
        expect(shown).toContain("this update did not build it: server.");
        expect(shown).not.toContain("Update that copy of Warden");
        if (danger) expect(shown).toContain("A build in the checkout is not safe now");
      } else expect(shown).toContain("did not change the program of: server. Update that copy of Warden");
      expect(shown.includes(build)).toBe(kind === "program" && !danger);
    }
  });
  it("shows no build command for a checkout with an active service when that build could delete files", async () => {
    write(join(checkout, ".git/info/exclude"), "node_modules\n");
    symlinkSync(upstream, join(checkout, "node_modules"));
    known = [knownService({ args: ["/usr/bin/node", join(checkout, "dist/cli.js"), "service", "serve"] })];
    publish("second");
    expect(await update()).toBe(0);
    const shown = text().replace(/\s+/g, " ");
    expect(shown).toContain("A build in the checkout is not safe now: ~/warden/node_modules is a link.");
    expect(shown).not.toContain("npm ci --prefix");
  });
  it("shows no build command for an up to date checkout with a link at node_modules", async () => {
    system.root = checkout;
    write(join(checkout, ".git/info/exclude"), "node_modules\n");
    symlinkSync(upstream, join(checkout, "node_modules"));
    expect(await update()).toBe(0);
    expect(text()).toMatch(/warn +Link/);
    expect(text()).not.toMatch(/npm ci|install\.sh|kickstart/);
    // The commands for a global install do not use the checkout.
    system.root = installDir();
    out = [];
    expect(await update()).toBe(0);
    expect(text()).toContain(manual());
  });
  it("shows no build command after a failed step when a build is not safe", async () => {
    write(join(checkout, ".git/info/exclude"), "node_modules\n");
    system.root = checkout;
    publish("second");
    failing.ci = { status: 1 };
    during("npm ci", () => symlinkSync(upstream, join(checkout, "node_modules")));
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain("not safe to finish by hand");
    expect(text()).toContain("-> warden update --dir ~/warden");
    expect(text()).not.toMatch(/install\.sh|kickstart/);
  });
  it("tells npm to use its own folder, not a parent project that has it as a workspace", async () => {
    write(join(system.home, "package.json"), JSON.stringify({ name: "parent", workspaces: ["warden"] }));
    system.env.npm_config_workspace = "warden";
    publish("second");
    expect(await update()).toBe(0);
    expect(npmCalls().slice(0, 2).every(c => /--prefix \S+\/source/.test(c))).toBe(true);
    expect(npmEnvs.some(env => "npm_config_workspace" in env)).toBe(false);
    // The commands for a build in the checkout name it. The other ones use a clone in a temporary folder.
    for (const [root, words] of [[installDir(), manual()], [checkout, "npm ci --prefix ."]] as const) {
      system.root = root;
      expect(await update()).toBe(0);
      expect(text()).toContain(words);
    }
  });
  it("refuses a temporary folder in a project with workspaces, because npm can use the config of that project", async () => {
    write(join(temp, "work/package.json"), JSON.stringify({ name: "parent", workspaces: ["tmp/**"] }));
    mkdirSync(join(temp, "work/tmp"));
    vi.stubEnv("TMPDIR", join(temp, "work/tmp"));
    try {
      await refused("is an npm project with workspaces");
      expect(text().replace(/\s+/g, " ")).toContain("Set TMPDIR to a folder outside the project");
      system.root = checkout;
      expect(await update()).toBe(0);
    } finally { vi.unstubAllEnvs(); }
  });
  // npm removes a byte order mark before it reads the file.
  it.each(["", "\uFEFF"])("refuses a parent project whose npm config is ~/.npmrc (%j)", async mark => {
    write(join(system.home, "package.json"), mark + JSON.stringify({ name: "parent", workspaces: ["warden"] }));
    write(join(system.home, ".npmrc"), "mine");
    await refused("is your private npm config", checkout);
    // The copy for a global install is not in that project.
    system.root = installDir();
    expect(await update()).toBe(0);
  });
  /** Commands that start the checkout, but not in a simple form. The update does not read them. A global install does not need to. */
  const COMPLEX: [string, (dir: string) => Partial<KnownService>][] = [
    ["sh -c", dir => ({ args: ["/bin/sh", "-c", `exec node ${dir}/dist/cli.js service serve`] })],
    ["bash -lc with quotes", dir => ({ args: ["/bin/bash", "-lc", `exec "/usr/bin/node" '${dir}/dist/cli.js' service serve`] })],
    ["zsh -c in sh -c", dir => ({ args: ["/bin/sh", "-c", `exec zsh -c "node \\"${dir}/dist/cli.js\\" serve"`] })],
    ["cd", dir => ({ args: ["/bin/sh", "-c", `cd ${dir} && exec node dist/cli.js`] })],
    ["a relative path in a shell", dir => ({ args: ["/bin/sh", "-c", `node ${basename(dir)}/dist/cli.js`], folders: [dirname(dir)] })],
    ["the home folder", () => ({ args: ["/bin/sh", "-c", "node $HOME/warden/dist/cli.js; node ~/x"] })],
    ["npm --prefix", dir => ({ args: ["/usr/bin/npm", "--prefix", dir, "start"] })],
    ["npm in the working folder", dir => ({ args: ["/usr/bin/npm", "start"], folders: [dir] })],
    ["env -C", dir => ({ args: ["/usr/bin/env", "-C", dir, "node", "dist/cli.js"] })],
    ["a variable", () => ({ args: ["/usr/bin/node", "${WARDEN_BIN}", "service", "serve"] })],
    ["a variable in a shell", () => ({ args: ["/bin/sh", "-c", "exec \"$WARDEN_BIN\" service serve"] })],
    ["words without clear ends", dir => ({ commands: [{ args: ["/usr/bin/node", `${dir}/dist/cli.js`], folder: "/", ends: "unknown" }] })],
    // These start nothing from the checkout. Older versions stopped for them too.
    ["a shell with another program", () => ({ args: ["/bin/sh", "-c", "exec node /opt/other/dist/cli.js serve --port $PORT"] })],
    ["a copy of the checkout", dir => ({ args: ["/usr/bin/rsync", "-a", dir, "/backup"] })],
  ];
  it.each(COMPLEX)("does not stop for an active service with %s, and keeps the files that it can use", async (_, service) => {
    known = [knownService(service(checkout))];
    write(join(checkout, "dist/cli.js"), "old build");
    write(join(checkout, "node_modules/kept/index.js"), "kept");
    publish("second");
    expect(await update("--dry-run")).toBe(0);
    expect(await update()).toBe(0);
    expect(readdirSync(join(checkout, "dist"))).toEqual(["cli.js"]);
    expect(readFileSync(join(checkout, "dist/cli.js"), "utf8")).toBe("old build");
    expect(readFileSync(join(checkout, "node_modules/kept/index.js"), "utf8")).toBe("kept");
    expect(restarted()).toEqual(["restart server"]);
    // A build in the checkout is the update of that service itself.
    system.root = checkout;
    expect(await update("--dry-run")).toBe(0);
  });
  it("shows no command of a service", async () => {
    known = ["one", "two"].map(label => knownService({ label, args: ["/bin/sh", "-c", `token SAMPLE ${checkout}`] }));
    publish("second");
    expect(await update()).toBe(0);
    expect(text().replace(/\s+/g, " ")).toContain("did not build it: one, two.");
    expect(text()).not.toContain("SAMPLE");
  });
  it("finds a checkout with spaces in its path, also without quotes", async () => {
    const moved = join(temp, "home", "my own warden");
    renameSync(checkout, moved);
    symlinkSync(join(temp, "home"), join(temp, "link"));
    system.cwd = checkout = moved;
    publish("second");
    for (const path of [`${moved}/dist/cli.js`, `${temp}/link/my own warden/dist/cli.js`]) for (const ends of ["exact", "joined"] as const) {
      const line = ["/usr/bin/node", path, "serve"];
      known = [knownService({ commands: [{ args: ends === "exact" ? line : line.join(" ").split(" "), folder: "/", ends }] })];
      out = []; err = [];
      expect(await update("--dry-run"), `${path} ${ends}`).toBe(0);
      expect(text().replace(/\s+/g, " ")).toContain("com.example.second.server: skipped, it uses");
    }
  });
  it("looks at each command, also beside the installed Warden", async () => {
    const good = { args: ["node", join(installDir(), "dist/cli.js"), "serve"], folder: "/", ends: "exact" as const };
    for (const more of [[], [{ ...good, args: ["node", join(checkout, "dist/cli.js")] }]]) {
      const commands = [good, ...more];
      known = [knownService({ label: "dev.warden.funnel", commands }), knownService({ label: "gateway", commands })];
      out = [];
      expect(await update("--dry-run")).toBe(0);
      expect(text().includes("gateway: skipped, its owner is not confirmed")).toBe(true);
      expect(usesFolder(known[1]!, checkout) === "runs").toBe(more.length > 0);
    }
  });
  it("shows a service with a complex command in the list of services that can run the old code of a checkout", async () => {
    system.root = checkout;
    states = {};
    known = [knownService({ label: "run-u42", args: ["/bin/sh", "-c", `exec node ${checkout}/dist/cli.js serve`] }), knownService({ label: "backup", args: ["/bin/sh", "-c", "x"] })];
    publish("second");
    expect(await update()).toBe(0);
    expect(text()).toContain("run-u42: skipped, its owner is not confirmed");
    expect(text()).not.toContain("backup");
  });
  it("accepts simple commands that do not run from the checkout", async () => {
    known = [["/usr/bin/node", join(installDir(), "dist/cli.js"), "service", "serve"], ["/usr/bin/node", `${checkout}-old/dist/cli.js`], ["/usr/bin/node", `/data${checkout}/dist/cli.js`], ["/usr/bin/node", "/opt/other/dist/cli.js", "service", "serve"], [join(prefix, "bin/warden"), "service", "serve"]]
      .map(args => knownService({ args, folders: ["/"] }));
    known.push(knownService({ args: ["node", join(installDir(), "dist/cli.js")], folders: [checkout] }), knownService({ active: false, args: ["/bin/sh", "-c", `node ${checkout}/dist/cli.js`] }));
    publish("second");
    expect(await update()).toBe(0);
    expect(text()).not.toContain("it uses");
  });
  it("stops for a relative data folder when the folder of the service is not sure, also for a build in the checkout", async () => {
    publish("second");
    const before = head();
    for (const root of [installDir(), checkout]) {
      system.root = root;
      out = []; err = [];
      known = [knownService({ args: ["/usr/bin/node", join(installDir(), "dist/cli.js")], homes: ["/srv/data"], relativeHome: true, folderUnknown: true })];
      expect(await update()).toBe(1);
      const shown = text().replace(/\s+/g, " ");
      for (const words of ["The data folder of the service com.example.second.server is a relative path", "Nothing was built or installed", "Set WARDEN_HOME to a full path"]) expect(shown).toContain(words);
      known[0]!.folderUnknown = undefined!;
      expect(await update("--dry-run")).toBe(0);
    }
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
  });
  it.each([["db_path: live.db", true], ["db_path: ~/live.db", true], ["whatsapp: { db_path: ./chat.db }", true], ["db_path: /srv/live.db", false], ["whatsapp: { db_path: ~/chat.db }", false]])("stops for a relative database when the folder of the service is not sure (%s)", async (config, stops) => {
    const data = join(temp, "second-data");
    write(join(data, "config.yaml"), `${config}\n`);
    publish("second");
    // The same check protects a build in the checkout.
    system.root = checkout;
    known = [knownService({ args: ["/usr/bin/node", join(installDir(), "dist/cli.js")], homes: [data], folderUnknown: true })];
    expect(await update("--dry-run")).toBe(stops ? 1 : 0);
    if (stops) expect(text().replace(/\s+/g, " ")).toMatch(/The database path in .* is relative.* Write the full path of the database/);
    known[0]!.folderUnknown = undefined!;
    expect(await update("--dry-run")).toBe(0);
  });
  it.each(["~/.local/bin", "the npm prefix"])("protects the data folder that the command file in %s sets", async place => {
    const path = join(place === "~/.local/bin" ? join(system.home, ".local") : prefix, "bin/warden");
    const content = (home: string) => COMMAND.replace("/srv/data", home);
    rmSync(path, { force: true });
    write(path, content(join(installDir(), "data")));
    write(join(installDir(), "data/warden.db"), "precious");
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toMatch(/FAIL +Data .*data\s+overlaps/);
    expect(npmCalls()).toEqual([]);
    // A form that setup does not write. Its data folder is not known.
    rmSync(join(installDir(), "data"), { recursive: true });
    write(path, content(join(installDir(), "data")).replace("exec", "cd /srv; exec"));
    out = []; err = [];
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain(place === "~/.local/bin" ? "sets a data folder in a form that the update does not know" : "is a Warden command file that sets WARDEN_HOME");
    if (place !== "~/.local/bin") return;
    // The comment of setup is not needed.
    for (const other of ["# Warden MCP command (local)", "# mine", ""]) for (const root of [installDir(), checkout]) {
      system.root = root;
      write(path, content(join(root, "dist/data")).replace("# Warden MCP command", other));
      out = []; err = [];
      expect(await update(), other).toBe(1);
      expect(text().replace(/\s+/g, " "), other).toContain("sets a data folder in a form that the update does not know");
    }
    for (const other of ["#!/bin/sh\nexec node /srv/cli.js \"$@\"\n", "#!/bin/sh\necho \"$WARDEN_HOME\" \"${WARDEN_HOME:-x}\"\n"]) {
      write(path, other);
      expect(await update("--dry-run"), other).toBe(0);
    }
    system.root = installDir();
    // The command of another global install is a link to its own program. That program has the word WARDEN_HOME in it.
    writePackage(join(temp, "other"), "0.1.0");
    write(join(temp, "other/dist/cli.js"), "env = { WARDEN_HOME: home }");
    rmSync(path);
    symlinkSync(join(temp, "other/dist/cli.js"), path);
    expect(await update("--dry-run")).toBe(0);
    rmSync(path);
    write(path, content("/srv/data"));
    expect(await update("--dry-run")).toBe(0);
  });
  it("accepts an inactive service, a service of the installed Warden, and its own service", async () => {
    known = [knownService({ active: false, args: ["node", join(checkout, "dist/cli.js")] }), knownService({ args: ["node", join(installDir(), "dist/cli.js")] })];
    expect(await update("--dry-run")).toBe(0);
    known = [knownService({ args: ["node", join(checkout, "dist/cli.js")] })];
    system.root = checkout;
    expect(await update("--dry-run")).toBe(0);
  });
  it("refuses when the services cannot be listed", async () => {
    system.service.known = () => { throw new Error("EACCES"); };
    await refused("EACCES");
  });
  it("does not matter to a checkout that is up to date", async () => {
    system.service.known = () => { throw new Error("EACCES"); };
    system.service.inspect = () => { throw new Error("launchctl failed"); };
    chmodSync(join(prefix, "lib/node_modules/@salvorhq"), 0o500);
    try { expect(await update()).toBe(0); } finally { chmodSync(join(prefix, "lib/node_modules/@salvorhq"), 0o755); }
    expect(text()).toContain("Up to date");
  });
});

describe("a copy of the commit", () => {
  it.each(["node_modules", "dist"])("is not built when the commit has a link at %s", async folder => {
    const other = join(temp, "other");
    write(join(other, "keep.txt"), "keep");
    write(join(upstream, ".gitignore"), "");
    symlinkSync(other, join(upstream, folder));
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toMatch(/FAIL +New commit/);
    expect(text().replace(/\s+/g, " ")).toContain(`cannot be installed: it has a link at ${folder}`);
    // A build by hand would delete the same files, so the update shows no command for it.
    expect(text()).not.toMatch(/install\.sh|npm ci/);
    expect(npmCalls()).toEqual([]);
    expect(calls.filter(call => call.startsWith("git merge"))).toEqual([]);
    // The same after a pull by hand, for each kind of install.
    git(checkout, "pull", "--ff-only", "origin", "main");
    rmSync(join(checkout, folder));
    git(checkout, "update-index", "--skip-worktree", folder);
    for (const root of [installDir(), checkout]) {
      system.root = root;
      out = []; err = [];
      expect(await update()).toBe(0);
      expect(text().replace(/\s+/g, " ")).toContain(`cannot be built: it has a link at ${folder}`);
      expect(text()).not.toMatch(/install\.sh|npm ci/);
    }
    expect(readFileSync(join(other, "keep.txt"), "utf8")).toBe("keep");
  });
});

describe("a stop signal", () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await new Promise(r => setTimeout(r, 100)); expect(done()).toBe(true); };
  // Only the update gets the signal, as when another program stops it. The fake npm starts a program of its own, as an install script does.
  it.each([["SIGTERM", 143, ""], ["SIGINT", 130, ""], ["SIGTERM", 143, "trap '' TERM;"]] as const)("also stops npm and its programs, and then deletes the temporary folder (%s, %s, %s)", async (signal, code, trap) => {
    publish("second");
    const bin = join(temp, "node/bin"), tmp = join(temp, "tmp"), pids = join(temp, "pids");
    mkdirSync(tmp);
    write(join(bin, "npm"), `#!/bin/sh\n${trap}\n(${trap} while :; do sleep 0.1; done) > /dev/null 2>&1 &\necho "$$ $!" > '${pids}.new'\nmv '${pids}.new' '${pids}'\nwait\n`);
    chmodSync(join(bin, "npm"), 0o755);
    const src = resolve("src/cli");
    write(join(temp, "run.mts"), `import { runUpdate } from ${JSON.stringify(join(src, "update.ts"))};
import { runProcess } from ${JSON.stringify(join(src, "update-system.ts"))};
const io = { out: console.log, err: console.error };
process.exitCode = await runUpdate([], io, ${JSON.stringify({ env: GIT_ENV, cwd: checkout, home: system.home, root: installDir(), node: join(bin, "node") }).slice(0, -1)}, run: runProcess, service: { inspect: () => [], known: () => [], restart: async () => [] } });
`);
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(temp, "run.mts")], { env: { ...process.env, TMPDIR: tmp }, stdio: "ignore" });
    const ended = new Promise<number | null>(done => child.on("close", done));
    let started: number[] = [];
    try {
      await until(() => existsSync(pids));
      started = readFileSync(pids, "utf8").trim().split(" ").map(Number);
      expect(started.every(alive)).toBe(true);
      child.kill(signal);
      expect(await ended).toBe(code);
      // The update waited for both programs, so nothing writes in the folder after the cleanup.
      expect(started.filter(alive)).toEqual([]);
      expect(readdirSync(tmp).filter(name => name.startsWith("warden-update-"))).toEqual([]);
    } finally { for (const pid of started) if (alive(pid)) process.kill(pid, "SIGKILL"); child.kill("SIGKILL"); }
  }, 90_000);
});

describe("the package", () => {
  it.each(["dist/cli.js", "dist/http.js", "package.json", ...SHIPPED])("must contain %s before the install", async file => {
    unpacked = [file];
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toContain(`The package has no ${file}`);
    expect(text().replace(/\s+/g, " ")).toContain("installed Warden was not changed");
    expect(calls.join("\n")).not.toContain("npm install -g");
    expect(restarted()).toEqual([]);
  });
  it("needs the reader source when it ships the script that builds the reader", async () => {
    const path = join(upstream, "package.json");
    const ship = (files: string[]) => {
      publish(files.join());
      write(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), files }));
      git(upstream, "commit", "-am", "files");
      git(upstream, "push", "origin", "main");
    };
    unpacked = READER;
    for (const files of [["dist/", "scripts/"], ["dist/", "reader/src/"]]) {
      ship(files);
      out = []; err = [];
      expect(await update()).toBe(1);
      expect(text().replace(/\s+/g, " ")).toContain("The package has no reader/Cargo.lock, reader/Cargo.toml");
    }
    // The source must also be in git.
    git(upstream, "rm", "-r", "reader");
    ship(["dist/", "scripts/", "reader/"]);
    out = []; err = [];
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain("The package has no reader/Cargo.toml, reader/Cargo.lock, reader/build.rs, reader/src");
    // Without the script, nothing uses the source.
    git(upstream, "rm", "scripts/build-reader.mjs");
    unpacked = [...READER, "scripts/build-reader.mjs"];
    ship(["dist/", "scripts/"]);
    out = []; err = [];
    expect(await update()).toBe(0);
  });
  it("must be an archive", async () => {
    publish("second");
    const run = system.run;
    system.run = async (command, args, options) => {
      const r = await run(command, args, options);
      if (args[0] === "pack") write(join(args.at(-1)!, "salvorhq-warden-9.9.9.tgz"), "no archive");
      return r;
    };
    expect(await update()).toBe(1);
    expect(text()).toContain("cannot read the package");
    expect(calls.join("\n")).not.toContain("npm install -g");
  });
});

describe("the warden command in the npm prefix", () => {
  const command = () => join(prefix, "bin/warden");
  const replace = (content: string) => { rmSync(command(), { force: true }); write(command(), content); };
  it.each([
    ["a command file with its own data folder", COMMAND, "is a Warden command file that sets WARDEN_HOME and WARDEN_SERVICE_PREFIX", "<folder>/warden"],
    ["a command file with the default values", COMMAND.replace(/export .*\n/g, ""), "is a Warden command file", "<folder>/warden"],
    ["another program", "#!/bin/sh\necho mine\n", "is not the link of this install", "ls -l"],
  ])("stays when it is %s", async (_, content, words, advice) => {
    replace(content);
    publish("second");
    const before = head();
    expect(await update()).toBe(1);
    const shown = text().replace(/\s+/g, " ");
    expect(shown).toContain(words);
    expect(shown).toContain(advice);
    expect(readFileSync(command(), "utf8")).toBe(content);
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
    expect(await update("--dry-run")).toBe(1);
    out = [];
    expect(await update("--check")).toBe(0);
    expect(text()).toMatch(/warn +Command/);
    expect(text()).not.toContain("Install the new commits");
    // install.sh replaces it too, so an up to date checkout does not show that command.
    git(checkout, "merge", "--ff-only", "origin/main");
    out = [];
    expect(await update()).toBe(0);
    expect(text()).toMatch(/warn +Command/);
    expect(text()).not.toContain("install.sh");
  });
  it("stays when setup writes it during the build", async () => {
    publish("second");
    during("npm pack", () => replace(COMMAND));
    expect(await update()).toBe(1);
    expect(readFileSync(command(), "utf8")).toBe(COMMAND);
    expect(npmCalls()).toHaveLength(2);
    expect(text().replace(/\s+/g, " ")).toContain("installed Warden was not changed");
    expect(text()).not.toContain("install.sh");
  });
  it("stays when it is a link to another program", async () => {
    write(join(temp, "other/warden"), "mine");
    rmSync(command());
    symlinkSync(join(temp, "other/warden"), command());
    publish("second");
    expect(await update()).toBe(1);
    expect(npmCalls()).toEqual([]);
  });
  it.each(["missing", "a link through a linked folder"])("can be %s", async kind => {
    if (kind === "missing") rmSync(command());
    else {
      cpSync(prefix, join(temp, "real"), { recursive: true, verbatimSymlinks: true });
      rmSync(prefix, { recursive: true });
      symlinkSync(join(temp, "real"), prefix);
    }
    publish("second");
    expect(await update()).toBe(0);
    expect(lstatSync(command()).isSymbolicLink()).toBe(true);
  });
  it("does not matter to a build in the checkout", async () => {
    replace(COMMAND);
    system.root = checkout;
    publish("second");
    expect(await update()).toBe(0);
    expect(readFileSync(command(), "utf8")).toBe(COMMAND);
  });
});

describe("the check of the installed program", () => {
  const badInstall = async (words: string) => {
    publish("second", "0.2.0");
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain(words);
    expect(text()).toContain(manual());
    expect(text()).not.toContain("is updated to");
    expect(restarted()).toEqual([]);
  };
  it("fails for another version", async () => {
    installed = "0.1.0";
    await badInstall("shows 0.1.0, but the new commit has 0.2.0");
  });
  it("fails when npm leaves the old program, also when both commits have one version", async () => {
    keepsOld = true;
    publish("second", "0.1.0");
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain("The installed dist/http.js is not from the new commit");
    expect(restarted()).toEqual([]);
  });
  it("fails when the warden command is missing", async () => {
    afterInstall = () => rmSync(join(prefix, "bin/warden"));
    await badInstall("is missing");
  });
  it("fails when the warden command starts another program", async () => {
    afterInstall = () => { rmSync(join(prefix, "bin/warden")); write(join(prefix, "bin/warden"), "#!/bin/sh\n"); };
    publish("second", "0.2.0");
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain("does not start the installed Warden");
    // install.sh would replace that program too.
    expect(text()).not.toContain("install.sh");
    expect(text()).not.toContain("is updated to");
    expect(restarted()).toEqual([]);
  });
  it("fails when the warden command is not executable", async () => {
    during("npm install", () => chmodSync(join(installDir(), "dist/cli.js"), 0o644));
    await badInstall("is not executable");
  });
});

describe("the npm user config", () => {
  const configs = () => npmEnvs.map(env => Object.entries(env).filter(([name]) => /^npm_config_userconfig$/i.test(name)));
  it.each([undefined, "npm_config_userconfig", "NPM_CONFIG_USERCONFIG"])("is an empty temporary file, also when npm set %s to ~/.npmrc", async name => {
    if (name) system.env[name] = join(system.home, ".npmrc");
    system.env.npm_config_registry = "https://registry.example.com/";
    write(join(system.home, ".npmrc"), "mine");
    const before = statSync(join(system.home, ".npmrc")).mtimeMs;
    publish("second");
    let content: string | undefined;
    during("npm install", () => { content = readFileSync(configs()[0]![0]![1]!, "utf8"); });
    expect(await update()).toBe(0);
    expect(configs()).toHaveLength(3);
    const file = configs()[0]![0]![1]!;
    for (const found of configs()) expect(found).toEqual([["npm_config_userconfig", file]]);
    expect(file.startsWith(system.home)).toBe(false);
    expect(content).toBe("");
    expect(existsSync(dirname(file))).toBe(false);
    // The way to use a private registry: the environment.
    expect(npmEnvs.every(env => env.npm_config_registry === "https://registry.example.com/")).toBe(true);
    expect(readFileSync(join(system.home, ".npmrc"), "utf8")).toBe("mine");
    expect(statSync(join(system.home, ".npmrc")).mtimeMs).toBe(before);
  });
  it("is the other file that the owner names", async () => {
    system.env.npm_config_userconfig = join(temp, "work.npmrc");
    publish("second");
    expect(await update()).toBe(0);
    expect(configs()[0]).toEqual([["npm_config_userconfig", join(temp, "work.npmrc")]]);
  });
  const globals = () => npmEnvs.map(env => env.npm_config_globalconfig);
  it.each(["npm_config_globalconfig", "NPM_CONFIG_GLOBALCONFIG", "a link", "etc/npmrc"])("never leads to ~/.npmrc through the global config (%s)", async kind => {
    write(join(system.home, ".npmrc"), "mine");
    if (kind.toLowerCase().startsWith("npm")) system.env[kind] = join(system.home, ".npmrc");
    else {
      const link = join(kind === "a link" ? temp : join(prefix, "etc"), "npmrc");
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(join(system.home, ".npmrc"), link);
      if (kind === "a link") system.env.npm_config_globalconfig = link;
    }
    publish("second");
    let content: string | undefined;
    during("npm install", () => { content = readFileSync(globals()[0]!, "utf8"); });
    expect(await update()).toBe(0);
    expect(content).toBe("");
    // npm refuses to load one file as both configs.
    expect(globals()[0]).not.toBe(configs()[0]![0]![1]);
    expect(npmEnvs.every(env => !Object.values(env).includes(join(system.home, ".npmrc")))).toBe(true);
    expect(readFileSync(join(system.home, ".npmrc"), "utf8")).toBe("mine");
  });
  it.each(["PATH\n", " PATH", "\tPATH \r\n", "~/.npmrc\n", "\n~/.npmrc", "${HOME}/.npmrc", "${HOME?}/.npmrc\n", "PATH\n/.", "../.npmrc\n"])("never lets npm turn a path into ~/.npmrc (%j)", async value => {
    const file = join(system.home, ".npmrc");
    write(file, "mine");
    system.env.HOME = system.home;
    system.env.npm_config_userconfig = system.env.npm_config_globalconfig = value.replace("PATH", file);
    publish("second");
    expect(await update()).toBe(0);
    expect(npmFiles).toHaveLength(6);
    expect(npmFiles).not.toContain(file);
    expect(npmEnvs.every(env => env.npm_config_userconfig === env.npm_config_userconfig!.trim())).toBe(true);
  });
  it.each(["PATH\n", "${WORK}/work.npmrc"])("keeps another file with a path that npm changes (%j)", async value => {
    system.env.WORK = temp;
    system.env.npm_config_userconfig = value.replace("PATH", join(temp, "work.npmrc"));
    system.env.npm_config_globalconfig = " \n";
    publish("second");
    expect(await update()).toBe(0);
    expect(npmFiles[0]).toBe(join(temp, "work.npmrc"));
    expect(configs()[0]).toEqual([["npm_config_userconfig", join(temp, "work.npmrc")]]);
    expect(npmFiles[1]!.endsWith("/global-npmrc")).toBe(true);
  });
  it("always names a global config, so that a project .npmrc cannot name ~/.npmrc", async () => {
    write(join(system.home, ".npmrc"), "mine");
    write(join(upstream, ".npmrc"), "globalconfig=${HOME}/.npmrc\n");
    publish("second");
    let content: string | undefined;
    during("npm install", () => { content = readFileSync(globals()[0]!, "utf8"); });
    expect(await update()).toBe(0);
    expect(globals()).toHaveLength(3);
    expect(new Set(globals()).size).toBe(1);
    expect(globals()[0]).not.toBe(configs()[0]![0]![1]);
    expect(content).toBe("");
  });
  it("keeps the global config of the npm prefix", async () => {
    write(join(prefix, "etc/npmrc"), "");
    publish("second");
    expect(await update()).toBe(0);
    expect(new Set(globals())).toEqual(new Set([join(prefix, "etc/npmrc")]));
  });
  it("never names one file as both configs", async () => {
    write(join(temp, "work.npmrc"), "");
    system.env.npm_config_userconfig = system.env.npm_config_globalconfig = join(temp, "work.npmrc");
    publish("second");
    expect(await update()).toBe(0);
    expect(configs()[0]![0]![1]).toBe(join(temp, "work.npmrc"));
    expect(globals()[0]).not.toBe(join(temp, "work.npmrc"));
  });
  it("keeps another global config", async () => {
    system.env.npm_config_globalconfig = "~/work.npmrc";
    publish("third");
    expect(await update()).toBe(0);
    expect(globals().at(-1)).toBe(join(system.home, "work.npmrc"));
  });
  it("refuses a checkout whose .npmrc is a link to ~/.npmrc", async () => {
    write(join(system.home, ".npmrc"), "mine");
    write(join(checkout, ".git/info/exclude"), ".npmrc\n");
    symlinkSync(join(system.home, ".npmrc"), join(checkout, ".npmrc"));
    publish("second");
    const before = head();
    system.root = checkout;
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain("~/warden/.npmrc leads to ~/.npmrc");
    expect(head()).toBe(before);
    expect(npmCalls()).toEqual([]);
    // It is not in git, so it is not in the copy for a global install.
    system.root = installDir();
    let copied: string[] = [];
    const run = system.run;
    system.run = async (command, args, options) => {
      if (args[0] === "ci") copied = readdirSync(options.cwd);
      return await run(command, args, options);
    };
    expect(await update()).toBe(0);
    expect(copied).toContain("package.json");
    expect(copied).not.toContain(".npmrc");
  });
  it("is not ~/.npmrc when the new commit has a link to it", async () => {
    write(join(system.home, ".npmrc"), "mine");
    symlinkSync(join(system.home, ".npmrc"), join(upstream, ".npmrc"));
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toMatch(/FAIL +Copy/);
    expect(npmCalls()).toEqual([]);
  });
  it.each([["git merge", "ci"], ["npm pack", "install"]])("is not another file that becomes a link to ~/.npmrc before %s", async (words, command) => {
    write(join(system.home, ".npmrc"), "mine");
    for (const option of ["npm_config_userconfig", "npm_config_globalconfig"]) {
      const file = join(temp, "work.npmrc");
      rmSync(file, { force: true });
      write(file, "registry=https://registry.example.com/");
      system.env = { ...GIT_ENV, [option]: file };
      publish(option);
      during(words, () => { rmSync(file); symlinkSync(join(system.home, ".npmrc"), file); });
      calls = []; out = []; err = [];
      expect(await update()).toBe(1);
      expect(text().replace(/\s+/g, " ")).toContain("work.npmrc leads to ~/.npmrc now");
      expect(npmCalls().join("\n")).not.toContain(`npm ${command}`);
    }
  });
  it("is not ~/.npmrc when a script of a package puts a link to it in the copy", async () => {
    write(join(system.home, ".npmrc"), "mine");
    publish("second");
    const run = system.run;
    system.run = async (command, args, options) => {
      if (args[0] === "ci") symlinkSync(join(system.home, ".npmrc"), join(options.cwd, ".npmrc"));
      return await run(command, args, options);
    };
    expect(await update()).toBe(1);
    expect(npmCalls().join("\n")).not.toContain("npm pack");
  });
  it("is explained when npm cannot install", async () => {
    failing.ci = { status: 1 };
    publish("second");
    expect(await update()).toBe(1);
    expect(text().replace(/\s+/g, " ")).toContain("npm without ~/.npmrc");
  });
});

describe("an error outside a command", () => {
  it.each([["a build folder that is gone", "npm pack", "Package"], ["a process that does not start", "npm install", "Install"]])("keeps the step and the recovery for %s", async (_, words, source) => {
    publish("second");
    const before = head();
    during(words, () => {
      if (source === "Package") rmSync(/ci .*--prefix (\S+)/.exec(calls.join("\n"))![1]!, { recursive: true });
      else throw new Error("spawn EAGAIN");
    });
    expect(await update()).toBe(1);
    expect(text()).toMatch(new RegExp(`FAIL +${source}`));
    expect(text()).toMatch(/ENOENT|EAGAIN/);
    expect(text()).toContain(before.slice(0, 7));
    expect(text()).toContain(manual());
    expect(text()).toContain(serviceCommand("server"));
  });
  it("keeps the recovery when git fails right after the pull", async () => {
    publish("second");
    const run = system.run;
    let merged = false;
    system.run = async (command, args, options) => {
      if (merged && args[0] === "status") return { status: 128, stdout: "", stderr: "fatal: index file corrupt" };
      merged ||= args[0] === "merge";
      return await run(command, args, options);
    };
    expect(await update()).toBe(1);
    expect(text()).toMatch(/FAIL +Pull +git status failed/);
    expect(text()).toContain("index file corrupt");
    expect(text()).toContain(manual());
    expect(npmCalls()).toEqual([]);
  });
  it("names the restart when the service query throws", async () => {
    system.service.restart = async () => { throw new Error("launchctl ENOENT"); };
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toMatch(/FAIL +Restart/);
    expect(text()).toContain("launchctl ENOENT");
    expect(text()).toContain(serviceCommand("server"));
  });
  it.each(["other", "program", "unverified"] as const)("shows no restart for a service that is %s after the error", async state => {
    system.service.restart = async wanted => { states.server = state; return wanted.map(({ title }) => ({ title, problem: "changed" })); };
    publish("second");
    expect(await update()).toBe(1);
    expect(text()).toMatch(/FAIL +Restart/);
    expect(text()).not.toContain("kickstart");
    expect(text()).toContain("launchctl print gui/501/dev.warden.server");
  });
  it("shows no restart in the recovery of a failed build when the service changed", async () => {
    failing.pack = { status: 1 };
    publish("second");
    during("npm pack", () => { states.server = "other"; });
    expect(await update()).toBe(1);
    expect(text()).toContain(manual());
    expect(text()).not.toContain("kickstart");
  });
  it("changes nothing when the services cannot be inspected", async () => {
    system.service.inspect = () => { throw new Error("WARDEN_SERVICE_PREFIX is wrong"); };
    publish("second");
    const before = head();
    expect(await update()).toBe(1);
    expect(head()).toBe(before);
  });
  it.each([[false, 0], [true, 1]])("reports a cleanup error apart from the result (failed step: %s)", async (fails, code) => {
    const folder = join(temp, "tmp");
    mkdirSync(folder);
    vi.stubEnv("TMPDIR", folder);
    if (fails) failing.install = { status: 1, stderr: "disk full" };
    publish("second");
    during("npm install", () => chmodSync(folder, 0o500));
    try { expect(await update()).toBe(code); } finally { chmodSync(folder, 0o700); vi.unstubAllEnvs(); }
    expect(readdirSync(folder)).toHaveLength(1);
    expect(text()).toMatch(/warn +Cleanup/);
    expect(text()).toContain(fails ? "disk full" : "is updated to");
  });
});

describe("the services", () => {
  it("restarts only the ones that ran before", async () => {
    states = { server: "running", web: "stopped", proxy: "other" };
    publish("second");
    expect(await update()).toBe(0);
    expect(restarted()).toEqual(["restart server"]);
    expect(text()).toMatch(/dashboard: skipped, stopped/);
    expect(text()).toMatch(/proxy: skipped, part of another/);
  });
  it("shows no start for a server that changed during the update", async () => {
    states.server = "stopped";
    publish("second");
    during("npm install", () => { states.server = "other"; });
    expect(await update()).toBe(0);
    expect(text()).not.toMatch(/bootstrap|kickstart|service start/);
  });
  it.each([["--no-restart", "running"], ["", "stopped"]] as const)("leaves the restart out of the recovery with %s and a %s service", async (flag, state) => {
    states.server = state;
    failing.ci = { status: 1 };
    publish("second");
    expect(await update(...flag ? [flag] : [])).toBe(1);
    expect(text()).toContain(manual());
    expect(text()).not.toContain("launchctl");
    expect(await update(...flag ? [flag] : [])).toBe(0);
    expect(text()).toContain("Up to date");
    expect(text()).not.toContain("launchctl");
  });
});

describe("the layout", () => {
  const color = { TERM: "xterm-256color", LC_ALL: "en_US.UTF-8" };
  const ui = (columns: number, env: Record<string, string> = color, isTTY = true) => createUi({ stream: { isTTY, write: vi.fn() }, env, columns });
  it.each([[true, { ...color, NO_COLOR: "1" }], [true, { TERM: "xterm", LC_ALL: "C" }], [false, {}]] as const)("keeps one column for all labels (terminal: %s)", async (isTTY, env) => {
    states = { server: "running", web: "other" };
    publish("second");
    await updateWith({ ui: ui(80, env, isTTY) }, "--check");
    write(join(checkout, "mine.txt"), "");
    await updateWith({ ui: ui(80, env, isTTY) });
    const rows = stripVTControlCharacters(text()).split("\n").map(l => /^( {2}\S (?:ok|info|warn|FAIL) +)(Checkout|Current|Available|Local files) +/.exec(l)).filter(m => m !== null);
    expect(new Set(rows.map(m => m[2])).size).toBe(4);
    expect(new Set(rows.map(m => m[1]!.length)).size).toBe(1);
    expect(new Set(rows.map(m => m[0].length)).size).toBe(1);
  });
  it("breaks a long recovery command so that a paste still works", async () => {
    failing.ci = { status: 1 };
    publish("second");
    await updateWith({ ui: ui(50) });
    const lines = stripVTControlCharacters(text()).split("\n");
    const start = lines.findIndex(l => l.includes("→ temp="));
    const end = lines.findIndex((l, i) => i >= start && !l.endsWith(" \\"));
    expect(end).toBeGreaterThan(start);
    const command = lines.slice(start, end + 1).join("\n").replace("→", " ");
    // Echo the words through a real shell: the shell must see one command.
    expect(execFileSync("sh", ["-c", command.replace("$(mktemp -d)", "/t").replace("git clone", "echo clone").replace("\"$temp/warden/install.sh\"", "echo \"$temp/warden/install.sh\"")], { encoding: "utf8", env: { ...GIT_ENV, HOME: "/h" } }))
      .toBe(`clone --quiet --branch main /h/warden /t/warden\n/t/warden/install.sh --no-setup --prefix ${prefix}\n`);
    for (const line of lines) if (!line.includes(temp)) expect(line.length, line).toBeLessThanOrEqual(50);
  });
  it("keeps repeated spaces in a quoted path of the dry run", async () => {
    const moved = join(temp, "home/my   warden");
    git(temp, "clone", join(temp, "origin.git"), moved);
    system.cwd = moved;
    expect(await update("--dry-run")).toBe(0);
    expect(text()).toMatch(/Checkout +~\/'my   warden'/);
    system.root = moved;
    expect(await update("--dry-run")).toBe(0);
    expect(text()).toContain("--prefix ~/'my   warden'");
    expect(text()).not.toMatch(/\p{Co}/u);
  });
  it("keeps a command on one line in a pipe", async () => {
    failing.ci = { status: 1 };
    publish("second");
    await updateWith({ ui: ui(50, {}, false) });
    expect(text()).toContain(manual());
  });
});
