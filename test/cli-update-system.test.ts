import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usesFolder } from "../src/cli/update-command.js";
import { runProcess, serviceControl } from "../src/cli/update-system.js";
import { runUpdate } from "../src/cli/update.js";
import { launchdPlist, launchdPlistPath, systemdUnit, systemdUnitPath } from "../src/setup/services.js";
import { bridgeFiles, saveServiceRecord } from "../src/bridge/local/device.js";
import { takeServiceLock } from "../src/setup/bridge-service.js";

// launchctl and systemctl never run: every spawnSync and execFileSync is a fake.
const fake = vi.hoisted(() => ({ platform: "darwin", spawn: vi.fn(), exec: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(), spawnSync: fake.spawn, execFileSync: fake.exec,
}));
/** Each file that the update opens or reads, behind its links. */
const opened = vi.hoisted((): string[] => []);
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const record = <T extends (...args: never[]) => unknown>(read: T) => ((...args: Parameters<T>) => { let file = String(args[0]); try { file = fs.realpathSync(file); } catch { /* it does not exist */ } opened.push(file); return read(...args); }) as T;
  return { ...fs, openSync: record(fs.openSync as never), readFileSync: record(fs.readFileSync as never), createReadStream: record(fs.createReadStream as never), copyFileSync: record(fs.copyFileSync as never) };
});
vi.mock("node:os", async (original) => ({ ...await original<typeof import("node:os")>(), platform: () => fake.platform }));

let home: string;
let data: string;
let root: string;
/** The state that launchctl or systemctl reports for each service. Without one, the job is not loaded. */
let states: Record<string, string>;
/** What the service manager loaded, when it differs from the file. null: it does not show the value. */
let loaded: Record<string, { args?: string[] | null; home?: string | null; folder?: string; extra?: string; load?: string; env?: string; program?: string; inherited?: string }>;
/** The arguments and the data folder in the file of a service. */
let files: Record<string, { args: string[]; home: string }>;
const domain = `gui/${process.getuid!()}`;
const userDomain = `user/${process.getuid!()}`;
/** What the service manager lists. The names in states are only for the details of one service. */
let listed: { label: string; domain?: string; load?: string; active?: string }[];
/** The answer to the list, when it is not a good one. */
let listAnswer: { status: number | null; stdout: string; stderr: string } | undefined;
const service = () => serviceControl({ settleMs: 0 });
const inspect = () => Object.fromEntries(service().inspect(root).map(s => [s.name, s.state]));
const restart = async () => await service().restart(service().inspect(root).filter(s => s.state === "running"), root);
const changes = () => fake.spawn.mock.calls.map(([cmd, args]) => [cmd, ...args].join(" ")).filter(c => !/ print | is-active | show | list-units /.test(c));
const servicePath = (name: string, prefix = "dev.warden") => fake.platform === "darwin" ? launchdPlistPath(`${prefix}.${name}`) : systemdUnitPath(`${prefix}.${name}`);
/** The quotes that systemctl show uses. */
const shellQuote = (word: string) => /^[\w@%+=:,./-]+$/.test(word) ? word : `"${word.replace(/["\\$`]/g, "\\$&")}"`;

function install(name: string, { owner = data, program = root, runAtLoad = true, prefix = "dev.warden" } = {}) {
  const args = ["/opt/node/bin/node", join(program, "dist", name === "proxy" ? "funnel-proxy.js" : "cli.js"), ...(name === "bridge" ? ["bridge", "start"] : ["serve"])];
  const spec = { label: `${prefix}.${name}`, args, home: owner, prefix: "", cwd: program, keepAlive: true, runAtLoad,
    ...(name === "bridge" ? { env: { WARDEN_BRIDGE_SERVICE: "1", WARDEN_SERVICE_GENERATION: "first" } } : {}) };
  files[name] = { args, home: owner };
  // The pair records the program that it installs.
  if (name === "bridge") saveServiceRecord(bridgeFiles(process.env.WARDEN_HOME!), { label: spec.label, generation: "first", state: "installed", programs: [{ node: args[0]!, cli: args[1]! }] });
  // A service counts as Warden only when its program is a file of a Warden package.
  if (program.startsWith(home)) wardenPackage(program);
  mkdirSync(dirname(servicePath(name, prefix)), { recursive: true });
  writeFileSync(servicePath(name, prefix), fake.platform === "darwin" ? launchdPlist(spec, "log") : systemdUnit(spec, "log"));
}

/** A compiled program in a folder without the word "warden" in its name. */
let compiled: string;
/** A compiled program for Linux, by its first bytes. It never runs. */
function native(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]));
  chmodSync(path, 0o755);
  return path;
}
const ENV = { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
/** A checkout of Warden on main, without a change. */
async function repository(folder: string) {
  for (const name of ["src", "scripts", "dist"]) mkdirSync(join(folder, name), { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "@salvorhq/warden" }));
  writeFileSync(join(folder, "scripts/prepack.mjs"), "");
  writeFileSync(join(folder, ".gitignore"), "dist/\n");
  writeFileSync(join(folder, "dist/cli.js"), "");
  for (const git of [["init", "--initial-branch=main"], ["add", "-A"], ["-c", "user.name=Alex", "-c", "user.email=alex@example.com", "commit", "-m", "first"]]) {
    expect((await runProcess("git", git, { cwd: folder, env: ENV })).status).toBe(0);
  }
  return folder;
}
/** The files of a Warden package that services start. It changes no file that is there. */
function wardenPackage(folder: string) {
  if (existsSync(join(folder, "package.json"))) return folder;
  for (const name of ["dist/cli.js", "dist/funnel-proxy.js", "scripts/ensure-funnel.mjs", "scripts/check-reboot.mjs"]) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), "");
  }
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "@salvorhq/warden" }));
  return folder;
}
/** A global package of Warden in a prefix. */
const globalInstall = (prefix: string) => wardenPackage(join(prefix, "lib/node_modules/@salvorhq/warden"));
/** warden update --dry-run for a global install, with its output in one line. */
async function dryRun(checkout: string, installed: string) {
  const lines: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  const code = await runUpdate(["--dry-run"], io, { env: ENV, cwd: checkout, home, root: installed, node: "/opt/node/bin/node", run: runProcess, service: service() });
  return { code, shown: lines.join("\n").replace(/\s+/g, " ") };
}
/** One active service in each form: launchd, or systemd with and without quotes, and with and without a file. */
async function eachForm(args: string[], { folder = "/srv", dataHome = "/srv/data" as string | null, exact = false }, check: (what: string, raw: boolean) => Promise<void>) {
  const path = servicePath("gateway", "com.example");
  listed = [{ label: "com.example.gateway" }];
  states.gateway = "running";
  mkdirSync(dirname(path), { recursive: true });
  for (const extra of fake.platform === "darwin" || exact ? [undefined] : [undefined, "raw"]) for (const withFile of [false, true]) {
    loaded.gateway = { args, home: dataHome, folder, ...(extra ? { extra } : {}) };
    rmSync(path, { force: true });
    if (withFile) writeFileSync(path, fake.platform === "darwin" ? launchdPlist({ label: "com.example.gateway", args, home: dataHome ?? "/x", prefix: "", cwd: folder, keepAlive: true, runAtLoad: true }, "log").replace(dataHome === null ? "<key>WARDEN_HOME</key><string>/x</string>" : "", "")
      : `[Service]\nWorkingDirectory=${folder}\n${dataHome === null ? "" : `Environment="WARDEN_HOME=${dataHome}"\n`}ExecStart=${args.map(shellQuote).join(" ")}\n`);
    await check(`${args.join("|")} ${extra} ${withFile}`, extra === "raw" && !withFile);
  }
  rmSync(path, { force: true });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "warden-update-service-"));
  compiled = native(join(mkdtempSync(join(tmpdir(), "gateway-")), "daemon"));
  data = join(home, "data & 100% \"mine\"");
  root = join(home, "R&D 50%/warden");
  vi.stubEnv("HOME", home);
  vi.stubEnv("WARDEN_HOME", data);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
  fake.platform = "darwin";
  states = {};
  loaded = {};
  files = {};
  listed = [];
  listAnswer = undefined;
  // Only the lock of a service asks for the start time of a process.
  fake.exec.mockReset().mockReturnValue("Sun Dec 27 10:00:00 2026\n");
  fake.spawn.mockReset().mockImplementation((cmd: string, args: string[]) => {
    if (args.includes("list-units")) {
      return listAnswer ?? { status: 0, stderr: "", stdout: listed.map(s => `${s.label}.service ${s.load ?? "loaded"} ${s.active ?? "active"} running A description\n`).join("") };
    }
    if (args[0] === "print" && /^(?:gui|user)\/\d+$/.test(args[1]!)) {
      const rows = listed.filter(s => (s.domain ?? domain) === args[1]).map(s => `\t\t     596      - \t${s.label}\n`).join("");
      return listAnswer ?? { status: 0, stderr: "", stdout: `${args[1]} = {\n\ttype = login\n\tservices = {\n\t\t       0   (pe) \tcom.apple.example\n${rows}\t}\n\n\tdisabled services = {\n\t\t"x" => enabled\n\t}\n}\n` };
    }
    const name = args.at(-1)!.replace(/\.service$/, "").replace(/.*[/.]/, "");
    const now = { ...files[name], ...loaded[name] };
    const env = loaded[name]?.env ? [cmd === "launchctl" ? loaded[name].env.replace("=", " => ") : loaded[name].env] : [];
    if (cmd === "launchctl" && args[0] === "print") {
      if (states[name] === "broken") return { status: 125, stdout: "", stderr: "Domain does not support specified action" };
      const block = (title: string, lines: string[] | null | undefined) => lines ? `\t${title} = {\n${lines.map(l => `\t\t${l}\n`).join("")}\t}\n` : "";
      const program = loaded[name]?.program ?? (name === "bridge" ? now.args?.[0] : undefined);
      if (name === "bridge") env.push("WARDEN_BRIDGE_SERVICE => 1", "WARDEN_SERVICE_GENERATION => first");
      const text = `\tstate = ${states[name]}\n${program ? `\tprogram = ${program}\n` : ""}${block("arguments", now.args)}\tworking directory = ${loaded[name]?.folder ?? "/work"}\n${block("inherited environment", ["WARDEN_HOME => /inherited", ...(loaded[name]?.inherited ? [loaded[name].inherited] : [])])}${block("environment", now.home ? ["PATH => /bin", `WARDEN_HOME => ${now.home}`, ...env] : ["PATH => /bin", ...env])}`;
      return states[name] ? { status: 0, stdout: `${args[1]} = {\n${text}}\n`, stderr: "" } : { status: 113, stdout: "", stderr: "" };
    }
    if (args.includes("show")) {
      if (states[name] === "broken") return { status: 1, stdout: "", stderr: "Failed to connect to bus" };
      const exec = now.args ? `ExecStart={ path=${now.args[0]} ; argv[]=${now.args.map(loaded[name]?.extra === "raw" ? String : shellQuote).join(" ")} ; ignore_errors=no ; start_time=[n/a] ; pid=1 }\n` : "";
      const extra = loaded[name]?.extra && loaded[name].extra !== "raw" ? `${loaded[name].extra}\n` : "";
      return { status: 0, stdout: `LoadState=${loaded[name]?.load ?? (files[name] || loaded[name] || states[name] ? "loaded" : "not-found")}\nActiveState=${states[name] === "running" ? "active" : "inactive"}\n${exec}Environment=PATH=/bin ${env.map(shellQuote).join(" ")} ${now.home ? shellQuote(`WARDEN_HOME=${now.home}`) : ""}\nWorkingDirectory=${loaded[name]?.folder ?? "/work"}\n${extra}`, stderr: "" };
    }
    if (args.includes("is-active")) return { status: states[name] === "running" ? 0 : states[name] === "broken" ? 1 : 3, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  });
});
afterEach(() => { vi.unstubAllEnvs(); for (const folder of [home, dirname(compiled)]) rmSync(folder, { recursive: true, force: true }); });

describe.each(["darwin", "linux"])("the services on %s", platform => {
  beforeEach(() => { fake.platform = platform; });
  it("tells the states of the server apart", () => {
    expect(inspect().server).toBe("missing");
    install("server");
    expect(inspect().server).toBe("stopped");
    states.server = "running";
    expect(inspect().server).toBe("running");
    states.server = "broken";
    expect(inspect().server).toBe("unknown");
    install("server", { owner: "/another/home" });
    expect(inspect().server).toBe("other");
  });
  it("sees that the service runs another program with the same data folder", async () => {
    install("server", { program: "/opt/other" });
    states.server = "running";
    expect(service().inspect(root)[0]).toMatchObject({ state: "program", program: "/opt/other/dist/cli.js" });
    expect(await restart()).toEqual([]);
    expect(changes()).toEqual([]);
  });
  it("sees the same program through a link", () => {
    mkdirSync(root, { recursive: true });
    symlinkSync(root, join(home, "link"));
    install("server", { program: join(home, "link") });
    states.server = "running";
    expect(inspect().server).toBe("running");
  });
  it("restarts only its own running services, one by one", async () => {
    install("server"); install("web");
    install("proxy", { owner: "/another/home" });
    for (const name of ["funnel", "whatsapp"]) install(name);
    for (const name of ["server", "proxy", "funnel", "whatsapp"]) states[name] = "running";
    expect(await restart()).toEqual([]);
    expect(changes()).toEqual([platform === "darwin" ? `launchctl kickstart -k ${domain}/dev.warden.server` : "systemctl --user restart dev.warden.server.service"]);
  });
  it("never changes a service file", async () => {
    install("server", { runAtLoad: false });
    states.server = "running";
    const before = readFileSync(servicePath("server"), "utf8");
    expect(await restart()).toEqual([]);
    expect(changes()).toHaveLength(1);
    expect(readFileSync(servicePath("server"), "utf8")).toBe(before);
    expect(fake.exec).not.toHaveBeenCalled();
  });
  it.each(["owner", "stopped"])("checks a service again before the restart (%s)", async kind => {
    install("server");
    states.server = "running";
    const wanted = service().inspect(root).filter(s => s.name === "server");
    if (kind === "owner") install("server", { owner: "/another/home" });
    else delete states.server;
    const problems = await service().restart(wanted, root);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.title).toBe("server");
    expect(changes()).toEqual([]);
  });
  it("reports a restart that fails, and still restarts the dashboard", async () => {
    install("server"); install("web");
    states.server = states.web = "running";
    const normal = fake.spawn.getMockImplementation()!;
    fake.spawn.mockImplementation((cmd: string, args: string[]) => /restart|kickstart/.test(args.join(" ")) && args.at(-1)!.includes("server") ? { status: 1, stdout: "", stderr: "Unit is masked." } : normal(cmd, args));
    expect(await restart()).toEqual([{ title: "server", problem: "Unit is masked." }]);
    expect(changes()).toHaveLength(2);
  });
  it("reports a service that does not run after the restart", async () => {
    install("server");
    states.server = "running";
    const normal = fake.spawn.getMockImplementation()!;
    fake.spawn.mockImplementation((cmd: string, args: string[]) => {
      if (/restart|kickstart/.test(args.join(" "))) delete states.server;
      return normal(cmd, args);
    });
    expect((await restart())[0]!.problem).toContain("does not run after the restart");
  });
  it.each([["an override of the program", { args: ["/opt/node/bin/node", "/opt/other/dist/cli.js", "serve"] }, "program"], ["an override of the data folder", { home: "/another/home" }, "other"],
    ["no loaded program", { args: null }, "unverified"], ["no loaded data folder", { home: null }, "unverified"]] as const)("does not restart a service with %s", async (_, override, state) => {
    install("server");
    states.server = "running";
    expect(inspect().server).toBe("running");
    const wanted = service().inspect(root).filter(s => s.name === "server");
    loaded.server = override as typeof loaded[string];
    expect(inspect().server).toBe(state);
    expect(await service().restart(wanted, root)).toHaveLength(1);
    expect(changes()).toEqual([]);
  });
  it("starts a relative WARDEN_HOME from the working folder of the service", async () => {
    install("server");
    states.server = "running";
    const wanted = service().inspect(root).filter(s => s.name === "server");
    // The folder of this process is not the folder of the service, so the same words name two data folders.
    vi.spyOn(process, "cwd").mockReturnValue(dirname(data));
    try {
      loaded.server = { home: "data & 100% \"mine\"", folder: "/srv/other" };
      expect(inspect().server).toBe("other");
      expect(await service().restart(wanted, root)).toHaveLength(1);
      expect(changes()).toEqual([]);
      expect(service().known()[0]!.homes).toContain("/srv/other/data & 100% \"mine\"");
      loaded.server.folder = dirname(data);
      expect(inspect().server).toBe("running");
    } finally { vi.mocked(process.cwd).mockRestore(); }
  });
  it("lists the services of every install, from the file and from the service manager", () => {
    expect(service().known()).toEqual([]);
    install("server");
    install("web", { owner: "/another/home", program: "/opt/second", prefix: "com.example.second" });
    writeFileSync(join(dirname(servicePath("server")), `other.${platform === "darwin" ? "plist" : "service"}`), "another program");
    states.web = "running";
    loaded.web = { home: "/loaded/home", args: ["node", "/opt/loaded/dist/cli.js"] };
    const [web, server] = service().known().toSorted((a, b) => a.label.localeCompare(b.label));
    expect(web).toEqual({ label: "com.example.second.web", active: true, args: ["/opt/node/bin/node", "/opt/second/dist/cli.js", "serve", "node", "/opt/loaded/dist/cli.js"],
      commands: [{ args: ["/opt/node/bin/node", "/opt/second/dist/cli.js", "serve"], folder: "/opt/second", ends: "exact" }, { args: ["node", "/opt/loaded/dist/cli.js"], folder: "/work", ends: platform === "darwin" ? "exact" : "joined" }],
      // Nothing is at the two paths, so the update cannot confirm that they are Warden.
      homes: ["/another/home", "/loaded/home"], folders: ["/opt/second", "/work"], homeUnknown: true, folderUnknown: true });
    expect(server).toMatchObject({ label: "dev.warden.server", active: false });
    expect(server!.homes).toContain(data);
    expect(service().known()).toHaveLength(2);
    expect(changes()).toEqual([]);
  });
  it("counts a service as active, with an unknown data folder, when the service manager does not answer", () => {
    install("server");
    states.server = "broken";
    expect(service().known()[0]).toMatchObject({ active: true, homeUnknown: true });
  });
  it("does not know the data folder of a Warden without WARDEN_HOME, but accepts another program", () => {
    install("server");
    states.server = "running";
    expect(service().known()[0]!.homeUnknown).toBe(false);
    loaded.server = { home: null };
    expect(service().known()[0]!.homeUnknown).toBe(true);
    loaded.server = { home: data, args: ["/usr/bin/env", "WARDEN_HOME=/other", "node", "dist/cli.js"] };
    expect(service().known()[0]!.homeUnknown).toBe(true);
    // A client that only mentions Warden.
    rmSync(servicePath("server"));
    writeFileSync(servicePath("client", "com.example"), "# talks to warden");
    states.client = "running";
    loaded.client = { args: ["/opt/client/run"], home: null };
    expect(service().known()).toMatchObject([{ label: "com.example.client", homeUnknown: false }]);
  });
  it("finds an active Warden without a service file", () => {
    listed = [{ label: "run-u42" }, { label: "app.other" }];
    states = { "run-u42": "running", other: "running" };
    const script = join(wardenPackage(join(home, "warden")), "dist/cli.js");
    loaded = { "run-u42": { args: ["/opt/node/bin/node", script, "service", "serve"], home: "/srv/data", folder: "/srv" }, other: { args: [compiled], home: null } };
    expect(service().known()).toEqual([{ label: "run-u42", active: true, args: loaded["run-u42"]!.args, commands: [{ args: loaded["run-u42"]!.args, folder: "/srv", ends: platform === "darwin" ? "exact" : "joined" }], homes: ["/srv/data"], folders: ["/srv"], homeUnknown: false }]);
    loaded["run-u42"]!.home = null;
    expect(service().known()).toMatchObject([{ label: "run-u42", active: true, homes: [], homeUnknown: true }]);
    expect(changes()).toEqual([]);
  });
  it("finds an active Warden without a service file and without the word in its details", () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "gateway-")));
    try {
      mkdirSync(join(folder, "dist"));
      writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "@salvorhq/warden" }));
      listed = [{ label: "gateway" }];
      states.gateway = "running";
      loaded.gateway = { args: ["/usr/bin/node", "dist/cli.js", "serve"], home: null, folder };
      expect(service().known()).toMatchObject([{ label: "gateway", folders: [folder], homeUnknown: true }]);
      writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "example" }));
      expect(service().known()).toEqual([]);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
  it("needs no data folder of a vaultwarden without a service file", () => {
    listed = [{ label: "vaultwarden" }];
    states.vaultwarden = "running";
    loaded.vaultwarden = { args: ["/usr/bin/vaultwarden"], home: null };
    expect(service().known()).toMatchObject([{ label: "vaultwarden", homeUnknown: false }]);
  });
  it("finds a Warden behind a shell without the word in its details", () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "gateway-")));
    try {
      mkdirSync(join(folder, "dist"));
      writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "@salvorhq/warden" }));
      listed = [{ label: "gateway" }];
      states.gateway = "running";
      // Only a path to a Warden is a sign. The update does not find out what the shell starts.
      for (const [command, at] of [[`exec node ${folder}/dist/cli.js serve`, "/"], [`cd ${folder} && npm start`, "/"], ["npm start", folder]] as const) {
        loaded.gateway = { args: ["/bin/sh", "-c", command], home: null, folder: at };
        expect(service().known(), command).toMatchObject([{ label: "gateway", active: true }]);
      }
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
  it("does not call a loaded service without a file missing", () => {
    states.server = "running";
    loaded.server = { args: ["node", join(root, "dist/cli.js")], home: data };
    expect(service().inspect(root)[0]).toMatchObject({ state: "unverified", noFile: true });
    states.server = "broken";
    expect(inspect().server).toBe("unknown");
    expect(changes()).toEqual([]);
  });
  it.each(["\"$WARDEN_BIN\" service serve", "node --enable-source-maps \"$WARDEN_BIN\" service serve", "\"${WARDEN_BIN}\" serve", "$(cat /etc/program) serve", "`cat /etc/program` serve", "env A=b \"$WARDEN_BIN\" serve", "node --import ./a.js $WARDEN_BIN", "node --env-file .env \"$WARDEN_BIN\" service serve", "node --env-file=.env --conditions a.b \"$WARDEN_BIN\" serve", "bun --env-file .env $WARDEN_BIN", "node /installed/dist/cli.js; $WARDEN_BIN",
    // A space in an option value, a script, a program, a folder and a value after "=". systemd shows "$$" for a "$" of the shell.
    "node --env-file \"/opt/My App/.env\" \"$$WARDEN_BIN\" service serve", "node --env-file=\"/opt/My App/.env\" \"$WARDEN_BIN\" serve", "node --require \"/opt/My App/a b.js\" --import '/opt/My App/c.mjs' \"$WARDEN_BIN\"", "\"/opt/My App/bin/node\" \"$WARDEN_BIN\" serve", "node \"/opt/My App/$WARDEN_BIN\"",
    "cd \"/opt/My App\" && node \"$WARDEN_BIN\" serve", "NAME=\"My App\" node --env-file /opt/My\\ App/.env \"$WARDEN_BIN\"", "bash -c 'node --env-file \"/opt/My App/.env\" \"$WARDEN_BIN\"'", "su me -c 'node --env-file \"/opt/My App/.env\" \"$WARDEN_BIN\"'", "nice -n 5 node --env-file \"/opt/My App/.env\" \"$WARDEN_BIN\"", "node --title \"it's\" --env-file \"/opt/My App/.env\" \"$WARDEN_BIN\""])("needs a direct start of Warden when the service has a sign of Warden, and changes nothing in the checkout: %s", async command => {
    const checkout = await repository(join(realpathSync(home), "app"));
    const installed = globalInstall(join(home, "prefix"));
    listed = [{ label: "gateway" }];
    states.gateway = "running";
    // The value of the variable names Warden, also when its name says nothing. "raw": systemd shows the command without its quotes.
    for (const [shown, name] of [[command, "WARDEN_BIN"], [command.replaceAll("WARDEN_BIN", "PROGRAM"), "PROGRAM"]] as const) for (const extra of [undefined, "raw"]) {
      for (const dataHome of [null, "/srv/data"]) {
        loaded.gateway = { args: ["/bin/sh", "-c", shown], home: dataHome, env: `${name}=${checkout}/dist/cli.js`, ...(extra ? { extra } : {}) };
        const result = await dryRun(checkout, installed);
        // The shell can read another data folder from a file, so the one that the service shows proves nothing.
        expect(result.code, `${shown} ${extra} ${dataHome} ${result.shown}`).toBe(1);
        expect(result.shown).toContain("The data folder of the service gateway is unknown");
        expect(result.shown).not.toMatch(/rm -rf|npm ci [^·]*--prefix ~\/app/);
        expect(usesFolder({ args: loaded.gateway.args!, folders: ["/"] }, checkout)).toBe("unclear");
      }
    }
    expect(changes()).toEqual([]);
  });
  it.each([
    // The words of one argument can look like more arguments when systemd shows no quotes. "raw" is that form.
    ...["--require=/opt/My App/preload.js", "--import=/opt/My App/preload.mjs", "--loader=/opt/My App/a.mjs", "--env-file=/opt/My App/a.js", "-r=/opt/My App/a.js", "--other=/opt/My App/a.js", "--title=run /opt/other/a.js"].map(option => ["/usr/bin/node", option, "${WARDEN_BIN}", "service", "serve"]),
    ["/usr/bin/nice", "-n", "5", "node", "--require=/opt/My App/preload.js", "${WARDEN_BIN}"], ["/usr/bin/env", "NAME=My App", "node", "--import=/opt/My App/a.mjs", "$WARDEN_BIN"], ["/bin/bash", "--rcfile=/opt/My App/rc.sh", "-c", "\"$$WARDEN_BIN\" serve"],
    ...["sh -c 'node --env-file /opt/My\\ App/.env \"$$WARDEN_BIN\" service serve'", "bash -c \"node --env-file /opt/My\\\\ App/.env \\\"\\$WARDEN_BIN\\\"\"", "sh -c 'sh -c \"node --require=/opt/My\\\\ App/a.js \\$WARDEN_BIN\"'", "sh -c '/opt/My\\ App/bin/node \"$$WARDEN_BIN\"'", "su me -c 'node -r /opt/My\\ App/a.js \"$$WARDEN_BIN\"'", "env A=1 sh -c 'node --title a\\ b.js \"$$WARDEN_BIN\"'"].flatMap(command => [["/bin/sh", "-c", command], ["/bin/su", "me", "-c", command]]),
  ].map(args => ({ args })))("does not guess the arguments, and needs a direct start of Warden: $args", async ({ args }) => {
    const checkout = await repository(join(realpathSync(home), "app"));
    const installed = globalInstall(join(home, "prefix"));
    listed = [{ label: "gateway" }];
    states.gateway = "running";
    for (const name of ["WARDEN_BIN", "PROGRAM"]) for (const extra of [undefined, "raw"]) {
      for (const dataHome of [null, "/srv/data", "../data"]) {
        loaded.gateway = { args: args.map(arg => arg.replaceAll("WARDEN_BIN", name)), home: dataHome, env: `${name}=${checkout}/dist/cli.js`, ...(extra ? { extra } : {}) };
        if (dataHome !== "../data") expect(await dryRun(checkout, installed), `${name} ${extra} ${dataHome}`).toMatchObject({ code: 1 });
        expect(service().known()).toMatchObject([{ label: "gateway", active: true, homeUnknown: true, folderUnknown: true }]);
      }
    }
  });
  it("shows a service that runs from the checkout, and goes on, because the build does not touch the checkout", async () => {
    const parent = realpathSync(home);
    const checkout = await repository(join(parent, "My Warden"));
    const installed = globalInstall(join(home, "prefix"));
    for (const args of [["/usr/bin/node", "My Warden/dist/cli.js", "service", "serve"], ["/usr/bin/node", "./My Warden/dist/cli.js"], ["/usr/bin/node", `${checkout}/dist/cli.js`], ["/usr/bin/env", "--chdir=My Warden", "node", "dist/cli.js"], ["/bin/sh", "-c", "cd 'My Warden' && exec node dist/cli.js"]]) {
      await eachForm(args, { folder: parent }, async what => {
        const result = await dryRun(checkout, installed);
        const direct = args[0] === "/usr/bin/node";
        expect(result.code, `${what} ${result.shown}`).toBe(direct ? 0 : 1);
        expect(result.shown, what).toContain(direct ? "com.example.gateway: skipped, it uses" : "The data folder of the service com.example.gateway is unknown");
        expect(result.shown, what).not.toContain("rm -rf");
      });
    }
    expect(changes()).toEqual([]);
  }, 60_000);
  // Older versions stopped for each of these, because a complex command can start Warden from the checkout. An update of a global install no
  // longer changes the checkout. Without a sign of Warden, such a service now has nothing to do with the update.
  it.each([["ssh-agent with a variable", ["/usr/bin/ssh-agent", "-D", "-a", "$SSH_AUTH_SOCK"]], ["a Python program", ["/usr/bin/python3", "/opt/app/main.py"]], ["a backup in a shell", ["/bin/sh", "-c", "rsync -a ~/Documents /backup && date > /tmp/last"]],
    ["caffeinate", ["/usr/bin/caffeinate", "-i", "/opt/app/run"]], ["env", ["/usr/bin/env", "A=b", "node", "/opt/app/server.js"]], ["a script", ["/opt/app/run.sh"]], ["Node.js", ["/usr/bin/node", "/opt/app/dist/cli.js", "serve"]], ["a missing program", ["/nonexistent/agent"]],
    ["npm", ["/usr/bin/npm", "--prefix", "/opt/app", "start"]], ["a variable as program", ["/bin/sh", "-c", "true\n\"$PROGRAM\" serve"]], ["a compiled program", ["/usr/bin/daemon", "--foreground"]]])("leaves out an unrelated service: %s", async (_, args) => {
    const checkout = await repository(join(realpathSync(home), "dev/warden"));
    const installed = globalInstall(join(home, "prefix"));
    const path = servicePath("gateway", "com.example");
    mkdirSync(dirname(path), { recursive: true });
    listed = [{ label: "com.example.gateway" }];
    // An idle job of launchd is loaded, but does not run.
    for (const state of ["running", "not running"]) for (const extra of [undefined, "raw"]) for (const withFile of [false, true]) {
      states.gateway = state;
      loaded.gateway = { args, home: null, ...(extra ? { extra } : {}) };
      rmSync(path, { force: true });
      if (withFile) writeFileSync(path, platform === "darwin" ? `<key>ProgramArguments</key><array>${args.map(arg => `<string>${arg.replaceAll("&", "&amp;").replaceAll(">", "&gt;")}</string>`).join("")}</array>` : `[Service]\nExecStart=${args.map(shellQuote).join(" ").replaceAll("\n", "\\n")}\n`);
      expect(service().known(), `${state} ${extra} ${withFile}`).toEqual([]);
    }
    // Also for a build in the checkout.
    for (const root of [installed, checkout]) expect(await dryRun(checkout, root)).toMatchObject({ code: 0 });
  }, 30_000);
  it("finds a script that sets another data folder, also without a sign of Warden in the service", async () => {
    const checkout = await repository(join(realpathSync(home), "dev/warden"));
    const installed = globalInstall(join(home, "prefix"));
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "gateway-")));
    try {
      const file = (name: string, text: string) => { writeFileSync(join(folder, name), text, { mode: 0o755 }); return join(folder, name); };
      for (const [script, code] of [["#!/bin/sh\nexport WARDEN_HOME=/srv/hidden\nexec /opt/run\n", 1], ["process.env.WARDEN_HOME = \"/srv/hidden\";", 1], ["spawn(node, args, { env: { WARDEN_HOME: \"/srv/hidden\" } });", 1],
        ["#!/bin/sh\necho \"$WARDEN_HOME\" \"${WARDEN_HOME:-none}\"\n", 0], ["#!/bin/sh\nexec /opt/run\n", 0]] as const) {
        for (const args of [[file("start", script)], ["/bin/sh", file("start.sh", script)], ["/bin/sh", "-c", `exec ${folder}/start.sh`], ["/usr/bin/node", file("boot.mjs", script)], ["/usr/bin/node", "./boot.mjs"]]) {
          await eachForm(args, { folder, dataHome: null }, async what => {
            for (const root of [installed, checkout]) {
              const result = await dryRun(checkout, root);
              expect(result.code, `${what} ${script} ${result.shown}`).toBe(code);
              if (code) expect(result.shown).toContain("The data folder of the service com.example.gateway is unknown");
            }
          });
        }
      }
    } finally { rmSync(folder, { recursive: true, force: true }); }
  }, 60_000);
  it.each([["sh -c", ["/bin/sh", "-c", "exec node /opt/other/dist/cli.js serve"]], ["a node option", ["/opt/node/bin/node", "--no-warnings", "/opt/other/dist/cli.js"]], ["env", ["/usr/bin/env", "node", "/opt/other/dist/cli.js"]],
    ["a script of a shell", ["/bin/sh", "/opt/other/run.sh"]], ["a variable", ["/opt/node/bin/node", "$APP/dist/cli.js"]]])("cannot confirm a service with %s, and does not call it another copy", async (_, args) => {
    install("server");
    states.server = "running";
    loaded.server = { args };
    expect(service().inspect(root)[0]!.state).toBe("unverified");
    expect(service().inspect(root)[0]!.program).toBeUndefined();
    expect(await restart()).toEqual([]);
    expect(changes()).toEqual([]);
  });
  it("lists a service with a file only once", () => {
    install("server");
    states.server = "running";
    listed = [{ label: "dev.warden.server" }];
    expect(service().known()).toHaveLength(1);
  });
  it.each([["fails", { status: 1, stdout: "", stderr: "no bus" }], ["does not start", { status: null, stdout: "", stderr: "" }], ["is not readable", { status: 0, stdout: "?\n", stderr: "" }]])("does not guess when the list of services %s", (_, answer) => {
    listAnswer = answer;
    expect(() => service().known()).toThrow(platform === "darwin" ? "launchd" : "systemd");
  });
  it("does not guess when the service manager lists a service but does not show it", () => {
    listed = [{ label: "gateway" }];
    states.gateway = "broken";
    expect(() => service().known()).toThrow("does not show what the service gateway runs");
  });
  it.each([["runs from the checkout", {}, 0, "run-u42: skipped, it uses"], ["runs from the checkout through a shell", { shell: "sh" }, 1, "The data folder of the service run-u42 is unknown"],
    ["runs from the checkout in the other macOS domain", { domain: userDomain }, 0, "run-u42: skipped, it uses"], ["has a path without quotes", { extra: "raw" }, 0, "run-u42: skipped, it uses"], ["has no data folder", { home: null }, 1, "The data folder of the service run-u42 is unknown"],
    ["cannot be listed", undefined, 1, "does not list the services"]] as const)("looks at a service without a file that %s", async (_, over, code, words) => {
    const { shell, domain: at, ...rest } = { ...over } as { shell?: string; domain?: string };
    const checkout = await repository(join(realpathSync(home), "my checkout"));
    listed = [{ label: "run-u42", ...(at ? { domain: at } : {}) }];
    states["run-u42"] = "running";
    const script = join(checkout, "dist/cli.js");
    loaded["run-u42"] = { args: shell ? [`/bin/${shell}`, "-c", `exec node '${script}' service serve`] : ["/opt/node/bin/node", script, "serve"], home: "/srv/data", ...rest };
    if (!over) listAnswer = { status: 1, stdout: "", stderr: "" };
    const result = await dryRun(checkout, globalInstall(join(home, "prefix")));
    expect(result.code, result.shown).toBe(code);
    expect(result.shown).toContain(words);
  });
  it("lets the services pass that setup writes, for a global install and for the checkout", async () => {
    const checkout = await repository(join(realpathSync(home), "dev/warden"));
    const installed = globalInstall(join(home, ".local"));
    const names = platform === "darwin" ? ["server", "web", "proxy", "bridge"] : ["server", "web"];
    vi.stubEnv("WARDEN_HOME", join(home, "data"));
    for (const extra of [undefined, "raw"]) for (const program of [installed, checkout]) {
      for (const name of names) {
        install(name, { program, owner: join(home, "data") });
        states[name] = "running";
        loaded[name] = { folder: program, ...(extra ? { extra } : {}) };
      }
      listed = names.map(name => ({ label: `dev.warden.${name}` }));
      for (const root of [installed, checkout]) {
        const { code, shown } = await dryRun(checkout, root);
        expect(code, `${program} ${root} ${extra} ${shown}`).toBe(0);
        for (const name of names) expect(shown.includes(platform === "darwin" ? `kickstart -k ${domain}/dev.warden.${name}` : `restart dev.warden.${name}.service`), `${program} ${root} ${name} ${shown}`).toBe(realpathSync(program) === realpathSync(root));
        if (realpathSync(program) !== realpathSync(root)) expect(shown).toContain("server: skipped, it runs another program");
      }
    }
    expect(changes()).toEqual([]);
  });
  it("lets the other services of setup pass", async () => {
    const checkout = await repository(join(realpathSync(home), "dev/warden"));
    const installed = globalInstall(join(home, ".local"));
    const reader = native(join(home, ".config/warden/bin/warden-whatsapp-reader"));
    for (const args of [[reader, "--db", join(home, "Library/Group Containers/x/ChatStorage.sqlite"), "--socket", join(home, ".config/warden/run/whatsapp.sock")], ["/opt/node/bin/node", join(installed, "dist/funnel-proxy.js")], ["/opt/node/bin/node", join(installed, "scripts/ensure-funnel.mjs")]]) {
      await eachForm(args, { folder: installed }, async (what, raw) => {
        const result = await dryRun(checkout, installed);
        // Without quotes and without a file, the space in the folder of WhatsApp leaves the arguments of the reader unclear, but not its program.
        expect(result.code, `${what} ${raw} ${result.shown}`).toBe(0);
      });
    }
  });
  it("follows a command file of setup in another folder than the npm prefix", async () => {
    const checkout = await repository(join(realpathSync(home), "My Warden"));
    const installed = globalInstall(join(home, "prefix"));
    const command = join(home, ".local/bin/warden");
    mkdirSync(dirname(command), { recursive: true });
    const setup = (cli: string, pin: string) => writeFileSync(command, `#!/bin/sh\n# Warden MCP command\n${pin && `export WARDEN_HOME='${pin}'\n`}exec '/opt/node/bin/node' '${cli}' "$@"\n`, { mode: 0o755 });
    const cases: [() => void, number, string][] = [
      [() => setup(`${checkout}/dist/cli.js`, "/srv/data"), 0, "com.example.gateway: skipped, it uses"],
      [() => setup(`${installed}/dist/cli.js`, "/srv/data"), 0, "Dry run"],
      // The data folder in the command file counts, not the one of the service.
      [() => setup(`${installed}/dist/cli.js`, join(installed, "data")), 1, "overlaps"],
      // The update does not know these files, and each one can set another data folder.
      [() => writeFileSync(command, `#!/bin/sh\n# Warden MCP command\ncd /srv\nexec node '${checkout}/dist/cli.js' "$@"\n`), 1, "The data folder of the service com.example.gateway is unknown"],
      [() => writeFileSync(command, `#!/bin/sh\n# Another comment\nexport WARDEN_HOME='${installed}/hidden'\nexec node '${checkout}/dist/cli.js' "$@"\n`), 1, "The data folder of the service com.example.gateway is unknown"],
      [() => writeFileSync(command, "#!/bin/sh\nexec something\n"), 1, "The data folder of the service com.example.gateway is unknown"],
      [() => rmSync(command), 1, "The data folder of the service com.example.gateway is unknown"],
    ];
    for (const [write, code, words] of cases) {
      write();
      await eachForm([command, "service", "serve"], {}, async what => {
        const result = await dryRun(checkout, installed);
        expect(result.code, `${what} ${result.shown}`).toBe(code);
        expect(result.shown, what).toContain(words);
      });
    }
  });
  it("knows the data folder of a service that only its command file sets", () => {
    const command = join(home, "tools/warden");
    mkdirSync(dirname(command), { recursive: true });
    const cli = join(wardenPackage(join(home, "other")), "dist/cli.js");
    writeFileSync(command, `#!/bin/sh\n# Warden MCP command\nexport WARDEN_HOME='/srv/pinned'\nexec '/opt/node/bin/node' '${cli}' "$@"\n`);
    listed = [{ label: "gateway" }];
    states.gateway = "running";
    loaded.gateway = { args: [command, "service", "serve"], home: null };
    expect(service().known()).toMatchObject([{ homes: ["/srv/pinned"], homeUnknown: false }]);
    writeFileSync(command, `#!/bin/sh\n# Warden MCP command\nexec '/opt/node/bin/node' '${cli}' "$@"\n`);
    expect(service().known()).toMatchObject([{ homes: [], homeUnknown: true }]);
  });
  it("does not resolve a relative WARDEN_HOME from the wrong folder", async () => {
    const parent = realpathSync(home);
    const checkout = await repository(join(parent, "warden"));
    const installed = globalInstall(join(home, "prefix"));
    symlinkSync(installed, join(parent, "current"));
    mkdirSync(join(installed, "data"));
    writeFileSync(join(installed, "data/config.yaml"), "{}\n");
    const relative = "The data folder of the service com.example.gateway is unknown";
    const cases: [string[], number, string, string][] = [
      [["/bin/sh", "-c", "cd current && exec node dist/cli.js service serve"], 1, parent, relative], [["/usr/bin/env", "-C", "current", "node", "dist/cli.js"], 1, parent, relative], [["/usr/bin/env", "--chdir=current", "node", "dist/cli.js"], 1, parent, relative],
      [["/usr/bin/env", `--chdir=${installed}`, "/usr/bin/node", "dist/cli.js"], 1, parent, relative], [["/usr/bin/sudo", "-D", installed, "/usr/bin/node", "dist/cli.js"], 1, parent, relative], [["/usr/bin/node", "/opt/start.js"], 1, parent, relative],
      // This Warden is not there, so nothing says what starts.
      [["/usr/bin/node", "/opt/other/dist/cli.js"], 1, parent, relative],
      // Nothing changes the folder here, so the check knows the data folder. In the last case no service names it, but the update finds it.
      [["/usr/bin/node", `${installed}/dist/cli.js`, "service", "serve"], 1, join(parent, "current"), "overlaps"], [["/usr/bin/node", "dist/cli.js", "service", "serve"], 1, installed, "overlaps"],
      [["/usr/bin/node", `${installed}/dist/cli.js`, "service", "serve"], 1, parent, "looks like data of Warden"],
    ];
    for (const [args, code, folder, words] of cases) for (const dataHome of args[0] === "/bin/sh" ? ["./data", "data"] : ["./data"]) {
      await eachForm(args, { folder, dataHome }, async what => {
        const result = await dryRun(checkout, installed);
        expect(result.code, `${what} ${result.shown}`).toBe(code);
        expect(result.shown, what).toContain(words);
      });
    }
  }, 30_000);
  it("does not take a wrapper for Warden because of its name", async () => {
    const parent = realpathSync(home);
    const checkout = await repository(join(parent, "warden"));
    const installed = globalInstall(join(home, "prefix"));
    // Each wrapper changes the folder and then starts Warden from the installed package. So "./data" is a folder in that package.
    for (const wrapper of ["wrapper/cli.js", "wrapper/dist/cli.js", "wrapper/boot.mjs"]) {
      mkdirSync(dirname(join(parent, wrapper)), { recursive: true });
      writeFileSync(join(parent, wrapper), `process.chdir(${JSON.stringify(installed)}); await import("${installed}/dist/cli.js");`);
      for (const args of [["/usr/bin/node", join(parent, wrapper), "service", "serve"], ["/usr/bin/node", `./${wrapper}`]]) {
        await eachForm(args, { folder: parent, dataHome: "./data" }, async what => {
          const result = await dryRun(checkout, installed);
          expect(result.code, `${what} ${result.shown}`).toBe(1);
          expect(result.shown, what).toContain("The data folder of the service com.example.gateway is unknown");
        });
        // Its data folder is sure here. The wrapper can start the checkout, and the update does not touch the checkout.
      }
    }
  }, 60_000);
  it("follows a linked working folder before it applies \"..\" of a data folder or a database", async () => {
    const parent = realpathSync(home);
    const checkout = await repository(join(parent, "warden"));
    const installed = realpathSync(globalInstall(join(home, "prefix")));
    const data = join(parent, "safe");
    mkdirSync(data);
    mkdirSync(join(parent, "srv"));
    for (const [link, target] of [["current", join(installed, "dist")], ["relative", "../prefix/lib/node_modules/@salvorhq/warden/dist"], ["second", "current"]] as const) symlinkSync(target, join(parent, "srv", link));
    const serve = ["/usr/bin/node", join(installed, "dist/cli.js"), "service", "serve"];
    for (const [folder, way] of [["current", ".."], ["relative", ".."], ["second", ".."], ["current/../dist", ".."], ["second/../scripts", "../x/.."]] as const) {
      for (const [config, dataHome] of [[undefined, `${way}/data`], ["db_path: DB", data], ["whatsapp: { db_path: DB }", data]] as const) {
        writeFileSync(join(data, "config.yaml"), config?.replace("DB", `${way}/live.db`) ?? "{}");
        await eachForm(serve, { folder: join(parent, "srv") + "/" + folder, dataHome }, async what => {
          const result = await dryRun(checkout, installed);
          expect(result.code, `${folder} ${config} ${what} ${result.shown}`).toBe(1);
          expect(result.shown).toMatch(/FAIL Data \S+(?:data|live\.db) overlaps/);
        });
      }
    }
    // The same words from a folder that is no link lead to a folder outside the package.
    mkdirSync(join(parent, "srv/plain"));
    writeFileSync(join(data, "config.yaml"), "db_path: ../live.db\n");
    for (const dataHome of ["../data", data]) await eachForm(serve, { folder: join(parent, "srv/plain"), dataHome }, async what => expect(await dryRun(checkout, installed), what).toMatchObject({ code: 0 }));
  }, 60_000);
  /** One update for each kind of install. removed: a folder that the update replaces. */
  async function installs() {
    const checkout = await repository(join(realpathSync(home), "dev/app"));
    writeFileSync(join(checkout, ".git/info/exclude"), "node_modules\n");
    mkdirSync(join(checkout, "node_modules"));
    const installed = realpathSync(globalInstall(join(home, "prefix")));
    return { checkout, installed, kinds: [{ root: installed, removed: installed }, { root: checkout, removed: join(checkout, "node_modules") }] };
  }
  it.each(["dev.warden.server", "com.example.warden", "warden", "gateway"])("needs the data folder of a Warden service whose script reads it from another file (%s)", async label => {
    const { checkout, kinds } = await installs();
    // The script reads its environment from another file, so nothing shows WARDEN_HOME.
    const start = join(home, label === "gateway" ? "tools/warden/start" : "tools/start");
    mkdirSync(dirname(start), { recursive: true });
    writeFileSync(start, "#!/bin/sh\n. /srv/warden.env\nexec warden service serve\n", { mode: 0o755 });
    const data = join(realpathSync(home), "data");
    mkdirSync(data);
    const name = label.replace(/.*\./, "");
    const path = platform === "darwin" ? launchdPlistPath(label) : systemdUnitPath(label);
    mkdirSync(dirname(path), { recursive: true });
    listed = [{ label }];
    states[name] = "running";
    for (const { root, removed } of kinds) {
      mkdirSync(join(removed, "private"));
      rmSync(join(data, "tokens"), { force: true });
      symlinkSync(join(removed, "private"), join(data, "tokens"));
      for (const extra of [undefined, "raw"]) for (const withFile of [false, true]) for (const args of [[start], ["/bin/sh", start]]) for (const dataHome of [null, data]) {
        loaded[name] = { args, home: dataHome, folder: "/", ...(extra ? { extra } : {}) };
        rmSync(path, { force: true });
        if (withFile) writeFileSync(path, platform === "darwin" ? `<key>ProgramArguments</key><array>${args.map(arg => `<string>${arg}</string>`).join("")}</array>` : `[Service]\nExecStart=${args.join(" ")}\n`);
        const result = await dryRun(checkout, root);
        expect(result.code, `${root} ${extra} ${withFile} ${dataHome} ${result.shown}`).toBe(1);
        // A folder that the service shows proves nothing here: the script can use another one.
        expect(result.shown).toContain(`The data folder of the service ${label} is unknown`);
      }
    }
  }, 60_000);
  it("needs the data folder of a service that starts something in a Warden package", async () => {
    const { checkout, kinds } = await installs();
    for (const { root } of kinds) for (const [args, folder] of [[["/bin/sh", "-c", `cd ${checkout} && npm start`], "/"], [["/usr/bin/npm", "start"], checkout]] as const) for (const dataHome of [null, "/srv/data"]) {
      await eachForm([...args], { folder, dataHome }, async what => {
        const result = await dryRun(checkout, root);
        expect(result.code, `${what} ${dataHome} ${result.shown}`).toBe(1);
      });
    }
  }, 60_000);
  it("needs the data folder of a loaded service when only its file sets one", () => {
    install("client", { prefix: "com.example" });
    states.client = "running";
    loaded.client = { args: ["/opt/client/run"], home: null };
    expect(service().known()).toMatchObject([{ label: "com.example.client", homeUnknown: true }]);
  });
  it("does not take the home folder of the user or a longer word for a sign of Warden", () => {
    vi.stubEnv("HOME", join(home, "warden"));
    listed = [{ label: "com.bitwarden.desktop" }, { label: "backup" }];
    states = { desktop: "running", backup: "running" };
    loaded = { desktop: { args: ["/opt/Bitwarden/run"], home: null }, backup: { args: ["/bin/sh", join(home, "warden/bin/backup.sh")], home: null } };
    expect(service().known().filter(s => s.homeUnknown)).toEqual([]);
  });
  it("stops when the path to the data goes through a link that the update deletes", async () => {
    const { checkout, kinds } = await installs();
    const parent = realpathSync(home);
    const other = join(parent, "other"), data = join(parent, "plain-data");
    for (const folder of [join(other, "active/tokens"), data]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(other, "active/config.yaml"), "{}\n");
    for (const { root, removed } of kinds) {
      symlinkSync(other, join(removed, "state"));
      // This link is outside, and leads through the other one.
      rmSync(join(parent, "way"), { force: true });
      symlinkSync(join(removed, "state/active"), join(parent, "way"));
      const cases: [string, string | undefined, string | undefined, number][] = [
        // The data folder, the config of the other data folder, and its tokens/ link.
        [`${removed}/state/active`, undefined, undefined, 1], [join(parent, "way"), undefined, undefined, 1], ["./way", undefined, undefined, 1], ["way/../active", undefined, undefined, 1],
        [data, `db_path: ${removed}/state/live.db`, undefined, 1], [data, `db_path: ${parent}/way/live.db`, undefined, 1], [data, `db_path: ../${basename(parent)}/way/../live.db`, undefined, 1], [data, `whatsapp: { db_path: ${removed}/state/chat.db }`, undefined, 1],
        [data, undefined, join(parent, "way/tokens"), 1],
        // The same data without the link.
        [join(other, "active"), `db_path: ${other}/live.db`, join(other, "active/tokens"), 0],
      ];
      for (const [dataHome, config, tokens, code] of cases) {
        writeFileSync(join(data, "config.yaml"), config ?? "{}");
        rmSync(join(data, "tokens"), { force: true });
        if (tokens) symlinkSync(tokens, join(data, "tokens"));
        await eachForm(["/usr/bin/node", join(root, "dist/cli.js"), "service", "serve"], { folder: parent, dataHome }, async what => {
          const result = await dryRun(checkout, root);
          expect(result.code, `${dataHome} ${config} ${tokens} ${what} ${result.shown}`).toBe(code);
          if (code) expect(result.shown, `${dataHome} ${config} ${tokens} ${what} ${result.shown}`).toMatch(/FAIL Data The path \S+ goes through \S+\/state /);
        });
      }
    }
  }, 120_000);
  it("needs a direct start of Warden, because a script can replace the data folder of the service", async () => {
    const { checkout, kinds } = await installs();
    const actual = join(realpathSync(home), "actual");
    mkdirSync(actual);
    writeFileSync(join(actual, "config.yaml"), "{}\n");
    const env = join(home, "service.env");
    writeFileSync(env, `WARDEN_HOME=${actual}\nexport WARDEN_HOME\n`);
    const start = join(home, "tools/start");
    mkdirSync(dirname(start));
    writeFileSync(start, `#!/bin/sh\n. ${env}\nexec warden service serve\n`, { mode: 0o755 });
    // The service with a standard name, and one that only names the command. "false": not the word of Warden, but another program.
    const commands: [string, string[], boolean][] = [["dev.warden.server", [start], true], ["dev.warden.server", ["/bin/sh", start], true], ["dev.warden.server", ["/usr/bin/env", start], true],
      ...["exec warden service serve", "exec \"warden\" service serve", "~/.local/bin/warden service serve", "npx @salvorhq/warden service serve", "(warden service serve)", "$WARDEN_BIN service serve"].map((run): [string, string[], boolean] => ["com.example.gateway", ["/bin/sh", "-c", `. ${env} && ${run}`], true]),
      ["com.example.gateway", ["/usr/bin/env", "warden", "service", "serve"], true], ["com.example.gateway", ["/bin/sh", "-c", "exec vaultwarden serve"], false], ["com.example.gateway", ["/usr/bin/ssh", "-N", "warden"], false]];
    for (const { root, removed } of kinds) {
      // The data scan finds this file by its name and its folder. So the update also stops for the services without a sign, but for another reason.
      mkdirSync(join(removed, "private"));
      writeFileSync(join(removed, "private/work.json"), "{}");
      rmSync(join(actual, "google"), { force: true });
      symlinkSync(join(removed, "private"), join(actual, "google"));
      for (const [label, args, sign] of commands) for (const dataHome of sign ? [null, "/srv/declared"] : [null]) for (const extra of [undefined, "raw"]) for (const withFile of [false, true]) {
        const name = label.replace(/.*\./, "");
        const path = platform === "darwin" ? launchdPlistPath(label) : systemdUnitPath(label);
        mkdirSync(dirname(path), { recursive: true });
        listed = [{ label }];
        states = { [name]: "running" };
        loaded = { [name]: { args, home: dataHome, folder: "/", ...(extra ? { extra } : {}) } };
        if (withFile) writeFileSync(path, platform === "darwin" ? launchdPlist({ label, args, home: "/srv/declared", prefix: "", cwd: "/", keepAlive: true }, "log").replace(dataHome === null ? "<key>WARDEN_HOME</key><string>/srv/declared</string>" : "", "")
          : `[Service]\n${dataHome === null ? "" : "Environment=\"WARDEN_HOME=/srv/declared\"\n"}ExecStart=${args.map(shellQuote).join(" ")}\n`);
        const what = `${root} ${args.join("|")} ${dataHome} ${extra} ${withFile}`;
        expect(service().known().some(s => s.homeUnknown), what).toBe(sign);
        if (extra || withFile) { rmSync(path, { force: true }); continue; }
        const result = await dryRun(checkout, root);
        expect(result.code, `${what} ${result.shown}`).toBe(1);
        expect(result.shown, what).toContain(sign ? `The data folder of the service ${label} is unknown` : "private/work.json looks like data of Warden");
      }
      // The same data folder in a service that starts Warden directly.
      await eachForm(["/usr/bin/node", join(root, "dist/cli.js"), "service", "serve"], { folder: root, dataHome: actual }, async what => {
        const result = await dryRun(checkout, root);
        expect(result.shown, what).toContain("/actual/google overlaps");
      });
      rmSync(join(removed, "private"), { recursive: true });
    }
  }, 120_000);
  it("accepts a package whose build is not complete, but not a missing program in another folder", () => {
    const folder = wardenPackage(join(home, "warden"));
    listed = [{ label: "gateway" }];
    states.gateway = "running";
    const homeUnknown = (args: string[], over = {}) => { loaded.gateway = { args, home: "/srv/data", ...over }; return service().known()[0]!.homeUnknown; };
    const cli = join(folder, "dist/cli.js");
    expect(homeUnknown(["/usr/bin/node", cli])).toBe(false);
    rmSync(cli);
    expect(homeUnknown(["/usr/bin/node", cli])).toBe(false);
    expect(homeUnknown(["/usr/bin/node", join(home, "gone/dist/cli.js")])).toBe(true);
    // The path of Node.js is not sure, or something runs before Warden.
    writeFileSync(cli, "");
    for (const args of [["node", cli], ["/usr/bin/node", "--import=/srv/a.mjs", cli], ["/usr/bin/node", cli, "setup", "--home", "/srv/other"]]) expect(homeUnknown(args), args.join(" ")).toBe(true);
    expect(homeUnknown(["/usr/bin/node", cli], { env: "NODE_OPTIONS=--import=/srv/a.mjs" })).toBe(true);
    expect(homeUnknown(["/usr/bin/node", join(folder, "scripts/check-reboot.mjs"), "verify"])).toBe(false);
  });
  it("lets a backup of a Warden folder pass, but not another command", async () => {
    const { checkout, kinds } = await installs();
    const bin = join(dirname(compiled), "bin");
    for (const name of ["rsync", "cp", "ditto"]) native(join(bin, name));
    writeFileSync(join(bin, "script"), "#!/bin/sh\n");
    mkdirSync(join(bin, "fake"));
    writeFileSync(join(bin, "fake/rsync"), "#!/bin/sh\nexec warden service serve\n", { mode: 0o755 });
    const cases: [string[], number][] = [[[join(bin, "rsync"), "-a", checkout, "/backups"], 0], [[join(bin, "cp"), "-Re", checkout, "/backups"], 0], [[join(bin, "ditto"), checkout, "/backups"], 0],
      ...["-e", "-ae", "--rsh=/srv/run", "--rsync-path=/srv/run", "--rs=/srv/run", "$OPTIONS"].map((option): [string[], number] => [[join(bin, "rsync"), option, checkout, "/backups"], 1]),
      [["rsync", "-a", checkout, "/backups"], 1], [[join(bin, "fake/rsync"), "-a", checkout, "/backups"], 1], [["/bin/sh", "-c", `rsync -a ${checkout} /backups`], 1], [["/nonexistent/rsync", "-a", checkout, "/backups"], 1]];
    for (const { root } of kinds) for (const [args, code] of cases) await eachForm(args, { folder: "/", dataHome: null }, async what => {
      const result = await dryRun(checkout, root);
      expect(result.code, `${root} ${what} ${result.shown}`).toBe(code);
      // A copy of the files needs no build and no restart.
      if (code === 0) expect(result.shown, what).not.toContain("com.example.gateway");
    });
  }, 60_000);
  it("refuses a link in dist/ of the checkout, because the build writes through it", async () => {
    const { checkout, installed } = await installs();
    writeFileSync(join(home, "config.yaml"), "{}\n");
    for (const [name, target] of [["dist/cli.js", "config.yaml"], ["dist/web", "."]] as const) {
      rmSync(join(checkout, name), { force: true });
      symlinkSync(join(home, target), join(checkout, name));
      const result = await dryRun(checkout, checkout);
      expect(result, name).toMatchObject({ code: 1 });
      expect(result.shown, name).toContain(`${name} is a link`);
      // The update of a global install builds in a copy.
      expect(await dryRun(checkout, installed), name).toMatchObject({ code: 0 });
      rmSync(join(checkout, name));
      writeFileSync(join(checkout, "dist/cli.js"), "");
    }
  });
  /** A folder without the word "warden" in its path, for scripts of services. */
  const tools = () => { const folder = join(realpathSync(dirname(compiled)), "tools"); mkdirSync(folder, { recursive: true }); return { folder, file: (name: string, text: string) => { const path = join(folder, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, { mode: 0o755 }); return path; } }; };
  it("stops for a generic service whose script or variable names Warden, so that it keeps linked Google credentials", async () => {
    const { checkout, kinds } = await installs();
    const { file } = tools();
    const actual = join(realpathSync(home), "actual");
    mkdirSync(actual);
    writeFileSync(join(actual, "config.yaml"), "{}\n");
    const env = file("service.env", `WARDEN_HOME=${actual}\nexport WARDEN_HOME\n`);
    const start = file("start", `#!/bin/sh\n. ${env}\nexec warden service serve\n`);
    for (const { root, removed } of kinds) {
      mkdirSync(join(removed, "private"));
      writeFileSync(join(removed, "private/work.json"), "{}");
      rmSync(join(actual, "google"), { force: true });
      symlinkSync(join(removed, "private"), join(actual, "google"));
      const cases: [string[], string | undefined][] = [[[start], undefined], [["/bin/sh", start], undefined], [["/usr/bin/env", start], undefined],
        [["/bin/sh", "-c", `. ${env} && exec node "$PROGRAM" service serve`], `PROGRAM=${root}/dist/cli.js`], [["/bin/sh", "-c", `. ${env} && exec node "$PROGRAM" "$MODE"`], `PROGRAM=${root}/dist/cli.js`],
        [["/bin/sh", "-c", `. ${env} && exec node "$PROGRAM" service serve`], "PROGRAM=/local/lib/node_modules/@salvorhq/warden/dist/cli.js"]];
      listed = [{ label: "com.example.gateway" }];
      states = { gateway: "running" };
      const path = servicePath("gateway", "com.example");
      mkdirSync(dirname(path), { recursive: true });
      for (const [args, variable] of cases) for (const dataHome of [null, "/srv/declared"]) for (const extra of [undefined, "raw"]) for (const withFile of [false, true]) {
        loaded = { gateway: { args, home: dataHome, folder: "/", ...(variable ? { env: variable } : {}), ...(extra ? { extra } : {}) } };
        rmSync(path, { force: true });
        if (withFile) writeFileSync(path, platform === "darwin" ? launchdPlist({ label: "com.example.gateway", args, home: "/x", prefix: "", cwd: "/", keepAlive: true }, "log").replace("<key>WARDEN_HOME</key><string>/x</string>", variable ? `<key>PROGRAM</key><string>${variable.slice(8)}</string>` : "") : `[Service]\n${variable ? `Environment=${variable}\n` : ""}ExecStart=${args.map(shellQuote).join(" ")}\n`);
        const what = `${root} ${args.join("|")} ${variable} ${dataHome} ${extra} ${withFile}`;
        expect(service().known(), what).toMatchObject([{ label: "com.example.gateway", homeUnknown: true }]);
        if (extra) continue;
        const result = await dryRun(checkout, root);
        expect(result.code, `${what} ${result.shown}`).toBe(1);
        expect(result.shown, what).toContain("The data folder of the service com.example.gateway is unknown");
      }
      // The variable is only in the file, and the loaded service has no sign.
      writeFileSync(path, platform === "darwin" ? `<key>EnvironmentVariables</key><dict><key>PROGRAM</key><string>${root}/dist/cli.js</string></dict><key>ProgramArguments</key><array><string>/srv/run</string></array>` : `[Service]\nEnvironment="PROGRAM=${root}/dist/cli.js"\nExecStart=/srv/run\n`);
      loaded = { gateway: { args: ["/srv/run"], home: null, folder: "/" } };
      expect(service().known()).toMatchObject([{ homeUnknown: true }]);
      rmSync(path);
      rmSync(join(removed, "private"), { recursive: true });
    }
  }, 60_000);
  it("keeps linked Google credentials for each indirect start, also when no service names Warden", async () => {
    const { checkout, kinds } = await installs();
    const { folder, file } = tools();
    const actual = join(realpathSync(home), "actual");
    mkdirSync(actual);
    const start = file("start", `#!/bin/sh\n. ${file("service.env", `export WARDEN_HOME=${actual}\n`)}\nexec warden service serve\n`);
    file("package.json", JSON.stringify({ scripts: { gateway: "warden service serve" } }));
    mkdirSync(join(folder, "deep"));
    const found: [string[], string?][] = [[["/usr/bin/env", "--", start]], [["/usr/bin/nice", "--", start]], [["/usr/bin/nice", "-n", "5", "--", start]], [["/usr/bin/sudo", "-u", "app", "--", start]], [["/usr/bin/timeout", "--", "5", start]], [["/usr/bin/env", "-C", folder, "./start"]], [["/usr/bin/env", `--chdir=${folder}`, "--", "./start"]], [["/usr/bin/env", "-C", basename(folder), "./start"], dirname(folder)],
      [["/bin/sh", "-c", `exec "${start}"`]], [["/bin/sh", "-c", `cd '${folder}' && A="b" "./start"`]], [["/usr/bin/node", "--run", "gateway"], folder], [["/usr/bin/node", "--no-warnings", "--run=gateway"], join(folder, "deep")], [["/usr/bin/npm", "run", "gateway"], join(folder, "deep")], [["/usr/bin/npm", "run", "--", "gateway"], folder], [["/usr/bin/env", "-i", "FOO=1", start]]];
    // The update cannot follow these. Only the files in the folder are a sign.
    const hidden: [string[], string?][] = [[["/bin/sh", "-c", `eval "$(cat ${start})"`]], [[compiled]], [["/usr/bin/env", "--unknown", start]]];
    for (const { root, removed } of kinds) {
      mkdirSync(join(removed, "private"));
      writeFileSync(join(removed, "private/work.json"), "{}", { mode: 0o600 });
      rmSync(join(actual, "google"), { force: true });
      symlinkSync(join(removed, "private"), join(actual, "google"));
      for (const [list, words] of [[found, "The data folder of the service com.example.gateway is unknown"], [hidden, "looks like data of Warden"]] as const) for (const [args, at = "/"] of list) {
        await eachForm(args, { folder: at, dataHome: null }, async what => {
          opened.length = 0;
          const result = await dryRun(checkout, root);
          expect(result.code, `${what} ${result.shown}`).toBe(1);
          expect(result.shown, what).toContain(words);
          expect(opened.filter(path => path.endsWith("work.json")), what).toEqual([]);
        });
      }
      rmSync(join(removed, "private"), { recursive: true });
    }
  }, 120_000);
  it("keeps private files with other names that the data folder links to, also when no service names Warden", async () => {
    const { checkout, kinds } = await installs();
    const { folder, file } = tools();
    const actual = join(realpathSync(home), "actual");
    const start = file("start", `#!/bin/sh\n. ${file("service.env", `export WARDEN_HOME=${actual}\n`)}\nexec warden service serve\n`);
    const log = join(folder, "gateway.log");
    file("package.json", JSON.stringify({ scripts: { gateway: `exec ${start}` } }));
    const found: [string[], string?][] = [[["/bin/sh", "-c", `exec ${start} >> ${log} 2>&1`]], [["/bin/sh", "-c", `cd ${folder} && ./start >'${log}' 2>&1`]], [["/bin/sh", "-c", `exec "${start}" &> "${log}"`]],
      [["/usr/bin/corepack", "pnpm", "run", "gateway"], folder], [["/usr/bin/corepack", "yarn@4.1.0", "gateway"], folder], [["/usr/bin/env", "-S", start]], [["/usr/bin/env", `-S${start}`]], [["/usr/bin/env", `--split-string=${start}`]], [["/usr/bin/env", "-S", `-i A=b ${start}`, "more"]]];
    // The update cannot follow this one, so only the files are a sign.
    const hidden: [string[], string?][] = [[[compiled]]];
    const links = [["config.yaml", "settings.yaml"], [".env", "secrets.txt"], ["google/work.json", "google_work.json"], ["tokens/agent", "agent.txt"]] as const;
    for (const { root, removed } of [...kinds, { root: checkout, removed: join(checkout, "dist") }]) for (const [name, target] of links) {
      const secret = join(removed, "private", target);
      mkdirSync(dirname(secret), { mode: 0o700 });
      writeFileSync(secret, "secret", { mode: 0o600 });
      mkdirSync(dirname(join(actual, name)), { recursive: true });
      symlinkSync(secret, join(actual, name));
      // One link is enough to follow each command. The files need no command.
      for (const [list, words] of [[name === "config.yaml" ? found : [], "The data folder of the service com.example.gateway is unknown"], [hidden, `private/${target} looks like data of Warden`]] as const) for (const [args, at = "/"] of list) {
        await eachForm(args, { folder: at, dataHome: null }, async (what, raw) => {
          // Without quotes, systemd does not show where the text of env ends. Then the files are the sign.
          const split = raw && args.includes("more");
          opened.length = 0;
          const result = await dryRun(checkout, root);
          expect(result.code, `${removed} ${name} ${what} ${result.shown}`).toBe(1);
          expect(result.shown, `${removed} ${name} ${what}`).toContain(split ? "looks like data of Warden" : words);
          expect(opened, what).not.toContain(secret);
        });
      }
      rmSync(actual, { recursive: true });
      rmSync(join(removed, "private"), { recursive: true });
      expect(await dryRun(checkout, root), removed).toMatchObject({ code: 0 });
    }
  }, 120_000);
  it("keeps private files in a hidden folder of node_modules/ that is no cache, also when no service names Warden", async () => {
    const { checkout, installed } = await installs();
    const { file } = tools();
    const actual = join(realpathSync(home), "actual");
    const start = file("start", `#!/bin/sh\n. ${file("service.env", `export WARDEN_HOME=${actual}\n`)}\nexec warden service serve\n`);
    // Only the files are a sign of the compiled program.
    const cases = [[["/bin/sh", "-c", `exec ${start}>>/srv/gateway.log 2>&1`], "The data folder of the service com.example.gateway is unknown"], [[compiled], undefined]] as const;
    const links = [["config.yaml", "settings.yaml"], [".env", "secrets.txt"], ["google/work.json", "google_work.json"], ["tokens/agent", "agent.txt"]] as const;
    for (const root of [installed, checkout]) for (const hidden of [".private", ".secrets"]) for (const [name, target] of links) {
      const folder = join(root, "node_modules", hidden);
      const secret = join(folder, target);
      mkdirSync(folder, { recursive: true });
      chmodSync(folder, 0o700);
      writeFileSync(secret, "secret", { mode: 0o600 });
      mkdirSync(dirname(join(actual, name)), { recursive: true });
      symlinkSync(secret, join(actual, name));
      for (const [args, words] of cases) await eachForm([...args], { folder: "/", dataHome: null }, async what => {
        opened.length = 0;
        const result = await dryRun(checkout, root);
        expect(result.code, `${secret} ${what} ${result.shown}`).toBe(1);
        expect(result.shown, `${secret} ${what}`).toContain(words ?? `${hidden}/${target} looks like data of Warden`);
        expect(opened, what).not.toContain(secret);
      });
      rmSync(actual, { recursive: true });
      rmSync(folder, { recursive: true });
      expect(await dryRun(checkout, root), root).toMatchObject({ code: 0 });
    }
  }, 120_000);
  it("reads no regular private program in node_modules/.bin/, and permits a link to one", async () => {
    const { checkout, installed } = await installs();
    for (const root of [installed, checkout]) {
      const bin = join(root, "node_modules/.bin");
      mkdirSync(bin, { recursive: true });
      symlinkSync(compiled, join(bin, "tool"));
      chmodSync(compiled, 0o700);
      expect(await dryRun(checkout, root), root).toMatchObject({ code: 0 });
      const local = join(bin, "local");
      for (const mode of [0o600, 0o700]) {
        writeFileSync(local, "secret");
        chmodSync(local, mode);
        opened.length = 0;
        const result = await dryRun(checkout, root);
        expect(result.code, `${root} ${mode} ${result.shown}`).toBe(1);
        expect(result.shown).toContain(".bin/local looks like data of Warden");
        expect(opened).not.toContain(local);
      }
      rmSync(local);
    }
  });
  it("follows a program before a pipe and beside each form of input and output, and opens no file of them", () => {
    const { folder, file } = tools();
    const start = file("start", "#!/bin/sh\nexec warden service serve\n");
    const log = file("private.log", "exec warden service serve\n");
    listed = [{ label: "com.example.gateway" }];
    states = { gateway: "running" };
    const found = (text: string, args = ["/bin/sh", "-c", text]) => {
      loaded = { gateway: { args, home: null, folder } };
      opened.length = 0;
      const signs = service().known().some(s => s.homeUnknown);
      expect(opened, text).not.toContain(log);
      return signs;
    };
    for (const text of [`exec ${start}>>${log} 2>&1`, `exec ${start}>${log}`, `exec "${start}">>"${log}" 2>&1`, `exec ${start} 2>&1 | /usr/bin/logger -t gateway`, `exec ${start}|/usr/bin/logger`, `/bin/cat ${log} | ${start}`,
      `exec ${start} >> "$HOME/gateway.log" 2>&1`, `exec ${start} >>$HOME/gateway.log 2>&1`, `exec ${start} >> "\${LOGS}/a b.log"`, `exec ${start} </dev/null >> ${log} 2>&1`, `exec ${start} < ${log}`, `>${log} exec ${start}`, `cd ${folder} && ./start 2>${log} >&2`, `exec ${start} &>${log}`]) expect(found(text), text).toBe(true);
    // A file for the input or the output is no program, and in a text without clear positions nothing is one.
    for (const text of [`exec /opt/run>>${log} 2>&1`, `exec /opt/run <${log} | /usr/bin/logger`, `/bin/sh < ${log}`, `/bin/sh /srv/run >${log}`, `/bin/sh <<${log}`, `echo "a > "b" ${log}"`, `echo "a | ${log}"`, `echo 'a > "b" | '${log}`, `echo a \\| ${log}`, `echo $(cat <${log})`]) expect(found(text), text).toBe(false);
  });
  it("reads no private file through a link with the name package.json, and none in a folder that the update replaces after a stop", async () => {
    const { checkout, kinds } = await installs();
    const base = realpathSync(dirname(compiled));
    const secret = join(base, "safe/private");
    mkdirSync(dirname(secret));
    writeFileSync(secret, JSON.stringify({ name: "@salvorhq/warden", scripts: { start: "warden serve" } }));
    mkdirSync(join(base, "site"));
    symlinkSync(secret, join(base, "site/package.json"));
    symlinkSync(join(base, "site/package.json"), join(base, "conf.js"));
    for (const { root, removed } of kinds) {
      for (const args of [["/usr/bin/env", "app", "--config", join(base, "conf.js")], ["/usr/bin/npm", "start"], ["/usr/bin/node", "--run", "start"]]) await eachForm(args, { folder: join(base, "site"), dataHome: null }, async what => {
        opened.length = 0;
        const result = await dryRun(checkout, root);
        expect(result.code, `${what} ${result.shown}`).toBe(0);
        expect(opened, what).not.toContain(secret);
      });
      // A private file is a sign without a look at its text. The mode of the other one says nothing, but the service already stops the update.
      mkdirSync(join(removed, "private"));
      const conf = join(removed, "private/app.conf");
      rmSync(join(base, "app.conf"), { force: true });
      symlinkSync(conf, join(base, "app.conf"));
      for (const [mode, name] of [[0o600, "app"], [0o644, "warden"]] as const) {
        writeFileSync(conf, "secret");
        chmodSync(conf, mode);
        await eachForm(["/usr/bin/env", name, "--config", join(base, "app.conf")], { folder: "/", dataHome: null }, async what => {
          opened.length = 0;
          const result = await dryRun(checkout, root);
          expect(result.code, `${what} ${result.shown}`).toBe(1);
          expect(opened, what).not.toContain(realpathSync(conf));
        });
      }
      rmSync(join(removed, "private"), { recursive: true });
    }
  }, 120_000);
  it("finds other indirect starts of Warden, and no sign in ordinary services", () => {
    const { folder, file } = tools();
    const gateway = realpathSync(wardenPackage(join(folder, "gw")));
    const sh = (name: string, text: string) => file(name, `#!/bin/sh\n${text}\n`);
    const start = sh("start", "exec warden service serve");
    mkdirSync(join(folder, "app"));
    file("app/package.json", JSON.stringify({ name: "app", scripts: { start: "warden service serve", test: "true", nested: start, worker: "node worker.js" } }));
    listed = [{ label: "com.example.gateway" }];
    states = { gateway: "running" };
    const path = servicePath("gateway", "com.example");
    mkdirSync(dirname(path), { recursive: true });
    const found = (args: string[], over: Partial<typeof loaded[string]> = {}) => {
      loaded = { gateway: { args, home: null, folder: "/", ...over } };
      // Without quotes, "A=b" and the next word can be one argument. Only the unit file shows the ends then.
      rmSync(path, { force: true });
      if (platform === "linux" && args.includes("A=b")) writeFileSync(path, `[Service]\nExecStart=${args.map(shellQuote).join(" ")}\n`);
      return service().known().some(s => s.homeUnknown);
    };
    const signs: [string[], Partial<typeof loaded[string]>?][] = [
      // What a script says.
      ...["exec \"warden\" service serve", "exec /usr/local/bin/warden serve", "npx @salvorhq/warden service serve", "CMD=warden\n$CMD service serve", "exec \"$WARDEN_BIN\" service serve", "exec node \"$PROGRAM\" service serve", `cd ${gateway} && exec node dist/cli.js`, `cd "${gateway}"\nexec npm start`, `exec ${start} "$@"`, `set -e\n# don't stop\ncd ${folder}\nexec ./start`]
        .map((text, i): [string[]] => [[sh(`sign${i}`, text)]]),
      [["/usr/bin/node", file("boot.mjs", "spawn(\"warden\", [\"service\", \"serve\"]);")]], [["/usr/bin/python3", "-u", file("boot.py", "subprocess.run(['warden', 'service', 'serve'])")]], [["/usr/bin/ruby", file("boot.rb", "exec 'warden service serve'")]],
      [["/usr/bin/perl", "-w", file("boot.pl", "exec 'warden', 'service', 'serve';")]], [["/opt/bin/bun", "run", join(folder, "boot.mjs")]], [["/usr/bin/node", "--import", join(folder, "boot.mjs"), "/srv/app.js"]], [["/usr/bin/node", `--require=${folder}/boot.mjs`, "/srv/app.js"]],
      // What starts the script.
      ...[["/usr/bin/nohup"], ["/usr/bin/nice", "-n", "5"], ["/usr/bin/timeout", "-k", "5", "60"], ["/usr/bin/env", "-i", "A=b"], ["/usr/bin/caffeinate", "-is"], ["/usr/bin/sudo", "-n", "-u", "me"], ["/usr/bin/flock", "-n", "/tmp/lock"], ["/usr/bin/env", "/usr/bin/nice", "/bin/bash", "-eu"], ["/bin/bash", "-eo", "pipefail"], ["/bin/zsh", "--"]].map((before): [string[]] => [[...before, start]]),
      [["/bin/sh", "-c", `. /srv/service.env && exec ${start}`]], [["/bin/sh", "-c", `cd ${folder}; ./start`]], [["/bin/sh", "-c", "exec \"$START\""], { env: `START=${start}` }],
      [["/usr/bin/npm", "start"], { folder: join(folder, "app") }], [["/usr/bin/npm", "--prefix", join(folder, "app"), "run", "nested"]],
      // What the service says.
      [["/bin/sh", "-c", "exec node \"$PROGRAM\" service serve"]], [["/srv/run"], { env: "COMMAND=warden" }], [["/srv/run"], { env: `ROOT=${gateway}` }], [["/bin/sh", "-c", "$NAME serve"], { env: "NAME=warden" }], [["/bin/sh", "-c", "exec node ~/gw/dist/cli.js"]],
      ...(platform === "darwin" ? [[["/bin/sh", "-c", "exec node \"$PROGRAM\""], { inherited: `PROGRAM => ${gateway}/dist/cli.js` }], [["sh", start], { program: "/bin/sh" }]] as [string[], Partial<typeof loaded[string]>][] : []),
    ];
    symlinkSync(gateway, join(home, "gw"));
    for (const [args, over] of signs) expect(found(args, over), `${args.join("|")} ${JSON.stringify(over)}`).toBe(true);
    const ordinary: [string[], Partial<typeof loaded[string]>?][] = [
      ...["exec /opt/run", "# talks to warden\nexec /opt/run", "exec vaultwarden serve", "curl -H \"Authorization: Bearer $WARDEN_TOKEN\" http://localhost/", "echo \"$WARDEN_HOME\"", "exec app serve", "cd /opt/bitwarden && ./run", "# WARDEN_HOME=/srv/example\nexec /bin/app", "exec /bin/app # used with warden", "exec /bin/app # WARDEN_HOME=/srv/example"].map((text, i): [string[]] => [[sh(`plain${i}`, text)]]),
      [["/bin/sh", "-c", "exec /opt/run >> /srv/run.log 2>&1"]], [["/usr/bin/env", "-S", "/opt/run --all"]], [["/usr/bin/corepack", "pnpm", "run", "worker"], { folder: join(folder, "app") }],
      [["/usr/bin/npm", "test"], { folder: join(folder, "app") }], [["/usr/bin/npm", "run", "worker", "--", "--mode", "start"], { folder: join(folder, "app") }], [["/usr/bin/node", "--run", "worker", "--", "start"], { folder: join(folder, "app") }], [["/srv/run"], { env: "USER=warden" }], [["/srv/run"], { env: `PATH=${gateway}/node_modules/.bin:/bin` }], [["/srv/run"], { env: "URL=https://example.com/a" }], [["/usr/bin/node", "/opt/app/server.js", "serve"]],
      ...(platform === "darwin" ? [[["/srv/run"], { inherited: `PROGRAM => ${gateway}/dist/cli.js` }]] as [string[], Partial<typeof loaded[string]>][] : []),
    ];
    for (const [args, over] of ordinary) expect(found(args, over), `${args.join("|")} ${JSON.stringify(over)}`).toBe(false);
  }, 60_000);
  it("protects the database in the arguments of the WhatsApp reader, also when the config has another path", async () => {
    const { checkout, kinds } = await installs();
    const reader = native(join(realpathSync(home), "bin/warden-whatsapp-reader"));
    const other = join(realpathSync(home), "other state");
    mkdirSync(other);
    for (const { root, removed } of kinds) {
      symlinkSync(other, join(removed, "state"));
      for (const [db, code] of [[`${removed}/state/chat.sqlite`, 1], [`${removed}/chat.sqlite`, 1], [`${other}/chat.sqlite`, 0], [`${home}/Library/Group Containers/x/ChatStorage.sqlite`, 0]] as const) {
        await eachForm([reader, "--db", db, "--socket", "/srv/run/whatsapp.sock"], { folder: root }, async what => {
          const result = await dryRun(checkout, root);
          expect(result.code, `${what} ${result.shown}`).toBe(code);
          if (code) expect(result.shown, what).toMatch(/goes through|overlaps/);
        });
      }
      rmSync(join(removed, "state"));
    }
  }, 60_000);
  it("opens no private file that a service names as an argument", async () => {
    const { checkout, kinds } = await installs();
    const reader = native(join(realpathSync(home), "bin/warden-whatsapp-reader"));
    // Without the word "warden" in the path, because that would be a sign.
    const secret = join(realpathSync(dirname(compiled)), "private files & more");
    mkdirSync(join(secret, "warden"), { recursive: true });
    // Names of scripts, of the command, and no ending. The user can start each one, as on a disk without permissions.
    const names = ["ChatStorage.sqlite", "settings.js", "secret.sh", "npmrc", "warden/warden", "warden/key"];
    for (const name of names) writeFileSync(join(secret, name), "#!/bin/sh\nexport WARDEN_HOME=/private\n", { mode: 0o755 });
    const data = join(realpathSync(home), "data");
    const path = (name: string) => join(secret, name);
    const unrelated = names.filter(name => !name.includes("warden")).flatMap(name => [[compiled, "--config", path(name)], [compiled, path(name)], [compiled, `--config=${path(name)}`], ["/usr/bin/node", "--env-file", path(name), "/srv/app.js"], ["/usr/bin/python3", "-m", "app", path(name)], ["/bin/sh", "/srv/run.sh", path(name)], ["/bin/bash", "--rcfile", path(name), "/srv/run.sh"], ["/usr/bin/env", "/srv/run", path(name)], ["/bin/sh", "-c", `/srv/run --config '${path("npmrc")}'`]]);
    // The name of the argument is not the name of the private file, so only the place behind the link tells.
    const conf = join(realpathSync(dirname(compiled)), "conf.js");
    symlinkSync(path("ChatStorage.sqlite"), conf);
    const closed = join(secret, "data");
    writeFileSync(closed, "secret", { mode: 0o600 });
    for (const file of [conf, closed]) unrelated.push(...[["/usr/bin/env", "app", "--config", file], ["/bin/sh", "-c", `exec /bin/app --config "${file}"`], ["/bin/sh", "-c", `exec /bin/app --config '${file}' && true`], ["/usr/bin/env", "pygmentize", "-l", "python", file], ["/usr/bin/env", "-S", "app", file], ["/usr/bin/env", "-u", "A", "app", "node", file],
      ["/usr/bin/nice", "--unknown", file], ["/usr/bin/nice", "-n", "5", "app", "sh", file], ["/usr/bin/timeout", "5", "app", file], ["/usr/bin/flock", file, "/srv/run"], ["/usr/bin/sudo", "-T", file, "app"], ["/bin/sh", "-s", file], ["/bin/sh", "-c", "/srv/run \"$@\"", "name", file], ["/bin/bash", "-o", file, "/srv/run.sh"], ["/bin/bash", "--unknown", file],
      ["/usr/bin/node", "--unknown", file, "/srv/app.js"], ["/usr/bin/node", "-e", "run()", file], ["/usr/bin/node", "--eval=run()", file], ["/usr/bin/node", "/srv/app.js", file], ["/usr/bin/perl", "-W", "/srv/a.pl", file], ["/usr/bin/perl", "-e", "run", file], ["/usr/bin/ruby", "-E", file, "/srv/a.rb"], ["/usr/bin/python3", "-c", "run()", file], ["/usr/bin/python3", "-W", file, "/srv/a.py"],
      ["/usr/bin/osascript", "-e", "run", file], ["/usr/bin/uv", "tool", file], ["/usr/bin/npm", "start", file], ["/opt/wrap", "--", file], ["/usr/bin/env", "--", "app", file], ["/usr/bin/env", "A=b", "app", file], ["/usr/bin/env", "-C", file, "app"], ["/usr/bin/sudo", "-u", "me", "--", "app", "--config", file], ["/usr/bin/busybox", "--", file], ["/usr/bin/node", "--run", "x", file], ["/bin/sh", "-c", `exec "/bin/app" "${file}"`], ["/bin/sh", "-c", `cat ${file}; /srv/run ${file}`], ["/bin/sh", "-c", `. ${file} && /srv/run`], ["/bin/sh", "-c", `run "a; ${file}"`], ["/bin/sh", "-c", `run a \\\n${file}`], ["/bin/sh", "-c", `cat <<E\n${file}\nE`], ["/bin/sh", "-c", `x # y; ${file}`]]);
    // The same places in a script that the update reads.
    const script = join(realpathSync(dirname(compiled)), "run");
    writeFileSync(script, `#!/bin/sh\n. ${closed}\nexec /bin/app --config ${conf}\n`, { mode: 0o755 });
    unrelated.push([script]);
    const read = () => opened.filter(file => file.startsWith(secret));
    // Without and with a sign of Warden. The second kind stops the update.
    for (const [more, sign] of [[[], false], [["warden"], true]] as const) for (const args of unrelated) await eachForm([...args, ...more], { folder: "/", dataHome: null }, async what => {
      opened.length = 0;
      expect(service().known().some(s => s.homeUnknown), what).toBe(sign);
      expect(read(), what).toEqual([]);
    });
    for (const { root } of kinds) {
      for (const [args, dataHome] of [[[reader, "--db", path("ChatStorage.sqlite"), "--socket", "/srv/whatsapp.sock"], data], [["/usr/bin/node", join(root, "dist/cli.js"), "serve", path("settings.js"), path("warden/warden")], data],
        ...[unrelated[0]!, ["/usr/bin/env", "app", "--config", conf], ["/bin/sh", "-c", `exec /bin/app --config "${conf}"`], ["/usr/bin/env", "pygmentize", "-l", "python", closed]].map(args => [args, null])] as [string[], string | null][]) {
        await eachForm(args, { folder: dataHome === null ? "/" : root, dataHome }, async (what, raw) => {
          opened.length = 0;
          const result = await dryRun(checkout, root);
          // Without a file and without quotes, the "&" leaves the command of a Warden service unclear.
          expect(result.code, `${what} ${result.shown}`).toBe(raw && dataHome !== null ? 1 : 0);
          expect(read(), what).toEqual([]);
          // The record works: the update always reads this file.
          expect(opened, what).toContain(join(checkout, "package.json"));
        });
      }
    }
  }, 120_000);
  it("uses the real working folder to decide who owns a service", () => {
    install("server");
    states.server = "running";
    mkdirSync(join(home, "real/folder"), { recursive: true });
    symlinkSync(join(home, "real/folder"), join(home, "linked"));
    vi.stubEnv("WARDEN_HOME", join(home, "real/data"));
    install("server", { owner: join(home, "real/data") });
    loaded.server = { home: "../data", folder: join(home, "linked") };
    expect(inspect().server).toBe("running");
    vi.stubEnv("WARDEN_HOME", join(home, "data"));
    install("server", { owner: join(home, "data") });
    expect(inspect().server).toBe("other");
  });
  it("starts only the server, without a change of the file", () => {
    install("server");
    const start = () => service().inspect(root)[0]!.start.map(argv => argv.join(" "));
    const kickstart = `launchctl kickstart ${domain}/dev.warden.server`;
    expect(start()).toEqual(platform === "darwin" ? [`launchctl bootstrap ${domain} ${servicePath("server")}`, kickstart] : ["systemctl --user start dev.warden.server.service"]);
    if (platform === "darwin") { states.server = "waiting"; expect(start()).toEqual([kickstart]); }
  });
});

describe("macOS", () => {
  it("finds the end of the arguments when a command has a line with only a bracket", () => {
    listed = [{ label: "com.example.gateway" }];
    states.gateway = "running";
    loaded.gateway = { args: ["/bin/sh", "-c", "f() {\n  true\n}\nf\nexec node --env-file \"/opt/My App/.env\" /srv/warden/dist/cli.js"], home: null };
    expect(service().known()).toMatchObject([{ label: "com.example.gateway" }]);
  });
  it("finds a job in the user domain, also when a file has the same name", () => {
    install("server");
    states.server = "running";
    listed = [{ label: "dev.warden.server" }, { label: "dev.warden.server", domain: userDomain }];
    expect(service().known()).toHaveLength(2);
    expect(fake.spawn.mock.calls.map(([, args]) => args.at(-1))).toContain(`${userDomain}/dev.warden.server`);
  });
  it("finds a job whose label is not the name of its file", () => {
    install("server");
    listed = [{ label: "com.example.web" }];
    states.web = "running";
    loaded.web = { args: ["node", "/srv/warden/dist/cli.js"], home: "/srv/data" };
    expect(service().known()).toMatchObject([{ label: "dev.warden.server", active: false }, { label: "com.example.web", active: true, homes: ["/srv/data"] }]);
  });
  it("checks Program and ProgramArguments", async () => {
    const checkout = await repository(join(realpathSync(home), "My Warden"));
    const installed = globalInstall(join(home, "prefix"));
    const node = "/usr/bin/node";
    const good = [node, join(installed, "dist/cli.js"), "service", "serve"];
    // When the program is not sure, its folder is not sure either. Then a relative data folder stops the update.
    const relative = "is unknown";
    listed = [{ label: "com.example.gateway" }];
    states.gateway = "running";
    for (const [program, args, code, words] of [[`${checkout}/dist/cli.js`, ["warden", "service", "serve"], 1, relative], [`${checkout}/dist/cli.js`, null, 0, "it uses"], ["/opt/start", good, 1, relative], [node, good, 0, "Dry run"], [undefined, good, 0, "Dry run"], [undefined, null, 1, relative]] as const) {
      loaded.gateway = { args: args && [...args], home: "data", folder: home, ...(program ? { program } : {}) };
      const result = await dryRun(checkout, installed);
      expect(result.code, `${program} ${args} ${result.shown}`).toBe(code);
      expect(result.shown).toContain(words);
    }
    // The same in the plist, when launchd loaded a good command.
    loaded.gateway = { args: good, home: "data", folder: home };
    const path = servicePath("gateway", "com.example");
    mkdirSync(dirname(path), { recursive: true });
    const plist = launchdPlist({ label: "com.example.gateway", args: good, home: "data", prefix: "", cwd: home, keepAlive: true, runAtLoad: true }, "log");
    const items = /<key>ProgramArguments<.*<\/array>/;
    for (const [text, code] of [[plist, 0], [plist.replace("<key>Label<", `<key>Program</key><string>${node}</string><key>Label<`), 0], [plist.replace("<key>Label<", "<!-- <key>Program</key><string>/x</string> --><key>Label<"), 0], [plist.replace("<key>Label<", `<key>Program</key><string>${checkout}/dist/cli.js</string><key>Label<`), 1], [plist.replace("<key>Label<", "<key>Program</key><data>x</data><key>Label<"), 1],
      [plist.replace(items, `<key>Program</key><string>${checkout}/dist/cli.js</string>`), 0], [plist.replace(items, ""), 1], [plist.replace("<string>service", "<string/><string>service"), 1], [plist.replace("<string>service", "<string>a&apos;b</string><string>service"), 1]] as const) {
      writeFileSync(path, text);
      const result = await dryRun(checkout, installed);
      expect(result.code, `${text} ${result.shown}`).toBe(code);
    }
  });
  it("does not restart a job whose Program differs from its arguments", async () => {
    install("server");
    states.server = "running";
    const wanted = service().inspect(root).filter(s => s.name === "server");
    for (const args of [undefined, ["/opt/node/bin/node", "/opt/other/dist/cli.js", "serve"]]) {
      loaded.server = { program: "/opt/other/job", ...(args ? { args } : {}) };
      expect(service().inspect(root)[0]).toMatchObject({ state: "unverified" });
    }
    loaded.server = { program: "/opt/other/job" };
    expect(await service().restart(wanted, root)).toHaveLength(1);
    expect(changes()).toEqual([]);
    loaded.server = { program: "/opt/node/bin/node" };
    expect(inspect().server).toBe("running");
    // The same in the plist.
    writeFileSync(servicePath("server"), readFileSync(servicePath("server"), "utf8").replace("<key>Label<", "<key>Program</key><string>/opt/other/job</string><key>Label<"));
    expect(inspect().server).toBe("unverified");
  });
  it("knows no arguments with an empty line or a line break", () => {
    listed = [{ label: "com.example.gateway" }];
    states.gateway = "running";
    for (const args of [["/usr/bin/node", "", "/opt/warden.js"], ["/usr/bin/node", "/opt/warden.js\n x"], ["/usr/bin/node", " /opt/warden.js"]]) {
      loaded.gateway = { args, home: null };
      expect(service().known()[0]?.commands, JSON.stringify(args)).toMatchObject([{ ends: "unknown" }]);
    }
  });
  it("leaves out a helper in the bundle of an app", () => {
    listed = [{ label: "com.example.gateway" }];
    states.gateway = "running\n\tprogram identifier = Contents/MacOS/Helper (mode: 2)";
    loaded.gateway = { args: null, home: null };
    expect(service().known()).toEqual([]);
  });
  it("leaves out a job that stopped after the list", () => {
    listed = [{ label: "com.example.warden" }];
    expect(service().known()).toEqual([]);
  });
  it("restarts a running dashboard, proxy and bridge, but not the funnel or the reader", async () => {
    for (const name of ["server", "web", "proxy", "bridge", "funnel", "whatsapp"]) { install(name); states[name] = "running"; }
    expect(await restart()).toEqual([]);
    expect(changes()).toEqual(["server", "web", "proxy", "bridge"].map(name => `launchctl kickstart -k ${domain}/dev.warden.${name}`));
  });
  it("holds the lock of the bridge from the check to the restart, so another install cannot replace it in between", async () => {
    install("bridge");
    states.bridge = "running";
    const normal = fake.spawn.getMockImplementation()!;
    const held: boolean[] = [];
    const lock = join(dirname(servicePath("bridge")), ".dev.warden.bridge.lock");
    fake.spawn.mockImplementation((cmd: string, args: string[]) => {
      if (args[0] === "kickstart" || (args[0] === "print" && existsSync(lock))) held.push(existsSync(lock));
      return normal(cmd, args);
    });
    expect(await restart()).toEqual([]);
    // One query for all checks, and the restart.
    expect(held).toEqual([true, true]);
    expect(existsSync(lock)).toBe(false);
  });
  it("does not restart a bridge that another install replaced after the inspection", async () => {
    install("bridge");
    states.bridge = "running";
    const wanted = service().inspect(root).filter(s => s.name === "bridge");
    // The other install works now, so it has the lock.
    const other = takeServiceLock("dev.warden.bridge");
    const done = service().restart(wanted, root);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(changes()).toEqual([]);
    install("bridge", { owner: "/another/home" });
    other.release();
    expect(await done).toMatchObject([{ title: "bridge", problem: expect.stringContaining("\"other\"") }]);
    expect(changes()).toEqual([]);
  });
  it.each(["the link", "the target"])("restarts a bridge that was paired through %s of the Warden folder", async paired => {
    mkdirSync(data, { recursive: true });
    const alias = join(home, "warden-link");
    symlinkSync(data, alias);
    install("bridge", { owner: paired === "the link" ? alias : data });
    states.bridge = "running";
    vi.stubEnv("WARDEN_HOME", paired === "the link" ? data : alias);
    expect(await restart()).toEqual([]);
    expect(changes()).toEqual([`launchctl kickstart -k ${domain}/dev.warden.bridge`]);
  });
  it.each([["executable", 0], ["script", 1]])("does not restart a bridge whose loaded job has another %s", async (_name, index) => {
    install("bridge");
    states.bridge = "running";
    loaded.bridge = { args: files.bridge!.args.with(index, "/other/tool.js") };
    expect(inspect().bridge).toBe("unverified");
    expect(await restart()).toEqual([]);
    expect(changes()).toEqual([]);
  });
  it("does not restart a bridge when the first query fails and the next one shows another executable", async () => {
    install("bridge");
    states.bridge = "running";
    const wanted = service().inspect(root).filter(s => s.name === "bridge");
    expect(wanted).toMatchObject([{ state: "running" }]);
    loaded.bridge = { args: files.bridge!.args.with(0, "/other/tool") };
    const normal = fake.spawn.getMockImplementation()!;
    let queries = 0;
    fake.spawn.mockImplementation((cmd: string, args: string[]) =>
      args[0] === "print" && args[1]!.endsWith(".bridge") && ++queries === 1 ? { status: 5, stdout: "", stderr: "" } : normal(cmd, args));
    expect(await service().restart(wanted, root)).toMatchObject([{ title: "bridge", problem: expect.stringContaining("\"unknown\"") }]);
    expect([changes(), queries]).toEqual([[], 1]);
    // Also a complete answer about that job permits no restart.
    expect(await service().restart(wanted, root)).toMatchObject([{ title: "bridge", problem: expect.stringContaining("\"unverified\"") }]);
    expect(changes()).toEqual([]);
  });
  it("does not start a stopped bridge, and leaves the bridge of another install alone", async () => {
    expect(inspect().bridge).toBe("missing");
    install("bridge");
    states.bridge = "not running";
    expect(inspect().bridge).toBe("stopped");
    install("bridge", { owner: "/another/home" });
    states.bridge = "running";
    expect(inspect().bridge).toBe("other");
    expect(await restart()).toEqual([]);
    expect(changes()).toEqual([]);
  });
  it("uses the arguments that launchd loaded, not only the file", () => {
    install("server");
    states.server = "running";
    loaded.server = { args: ["/opt/node/bin/node", join(root, "dist/cli.js"), "service", "serve"] };
    expect(inspect().server).toBe("running");
    loaded.server.args![1] = "/opt/other/dist/cli.js";
    expect(inspect().server).toBe("program");
  });
});

describe("Linux", () => {
  beforeEach(() => { fake.platform = "linux"; });
  it("does not judge a command that is too long to check", () => {
    listed = [{ label: "gateway" }];
    states.gateway = "running";
    loaded.gateway = { args: ["/usr/bin/node", "/opt/warden/dist/cli.js", ...Array.from({ length: 400 }, (_, i) => `/a/x${i} c${i}/d.js`)], home: "/srv/data" };
    const [found] = service().known();
    expect(found).toMatchObject({ label: "gateway", folderUnknown: true });
    expect(usesFolder(found!, "/srv/app")).toBe("unclear");
  });
  it("reads the escapes of a unit file as systemd does", () => {
    install("server");
    states.server = "running";
    writeFileSync(servicePath("server"), readFileSync(servicePath("server"), "utf8").replace(/^ExecStart=.*$/m, () => "ExecStart=/bin/sh -c 'node --env-file /opt/My\\ App/.env \"$$X\"' /a\\sb/c\\x20d"));
    loaded.server = { args: null };
    expect(service().known()[0]!.commands![0]).toMatchObject({ args: ["/bin/sh", "-c", "node --env-file /opt/My\\ App/.env \"$$X\"", "/a b/c d"], ends: "unknown" });
  });
  it("reads the ends of the arguments only when they are sure", () => {
    const path = servicePath("gateway", "com.example");
    mkdirSync(dirname(path), { recursive: true });
    listed = [{ label: "com.example.gateway" }];
    states.gateway = "running";
    const file = (line: string) => { writeFileSync(path, `# warden\n[Service]\n${line}\n`); return service().known()[0]!.commands![0]; };
    loaded.gateway = { args: ["/usr/bin/node", "/opt/a.js"], home: "/srv/data" };
    const node = (args: string[]) => ({ args: ["/usr/bin/node", ...args], folder: home, ends: "exact" });
    expect(file("ExecStart=/usr/bin/node \"/a b/c.js\" '/d e' %%x")).toEqual(node(["/a b/c.js", "/d e", "%x"]));
    expect(file("ExecStart = -/usr/bin/node  %h/a.js")).toEqual(node([`${home}/a.js`]));
    for (const line of ["ExecStart=/usr/bin/node /a\\ b.js", "ExecStart=/usr/bin/node a\"b c\"", "ExecStart=/usr/bin/node %t/a.js", "ExecStart=/usr/bin/node /a.js ; /bin/x", "ExecStart=/usr/bin/node /a.js \\\n  b", "ExecStart=/usr/bin/node /a.js\nExecStart=/bin/x", "ExecStart=\nExecStart=/usr/bin/node /a.js", "ExecStart=/usr/bin/node \"/a.js", "ExecStart=/usr/bin/node \"/a\\x20b.js\""]) expect(file(line), line).toMatchObject({ ends: "unknown" });
    for (const folder of ["%t/x", "-/nonexistent", "relative"]) expect(file(`WorkingDirectory=${folder}\nExecStart=/usr/bin/node /a.js`), folder).toEqual({ args: ["/usr/bin/node", "/a.js"], folder: undefined, ends: "exact" });
    rmSync(path);
    const normal = fake.spawn.getMockImplementation()!;
    // What systemd shows: the program, and the line of arguments.
    for (const [program, line, ends] of [["/usr/bin/node", "/usr/bin/node /a.js x", "joined"], ["/usr/bin/node", "node /a.js", "joined"], ["/usr/bin/node", "/usr/bin/node \"/a b.js\" x", "exact"], ["/opt/My App/node", "/opt/My App/node /a.js", "joined"], ["/usr/bin/warden", "/usr/bin/warden", "exact"],
      ["/usr/bin/node", "/usr/bin/node /a  b.js", "unknown"], ["/usr/bin/node", "/usr/bin/node /Sam's/a.js", "unknown"], ["/usr/bin/node", "/usr/bin/node /a.js $X", "unknown"], ["/usr/bin/node", "/usr/bin/node \"plain\" /a.js", "unknown"], ["/usr/bin/node", "other /a.js", "unknown"], ["/usr/bin/node", "/usr/bin/node a\"b c\"", "unknown"]] as const) {
      fake.spawn.mockImplementation((cmd: string, args: string[]) => { const r = normal(cmd, args); return args.includes("show") ? { ...r, stdout: r.stdout.replace(/^ExecStart=.*$/m, () => `ExecStart={ path=${program} ; argv[]=${line} ; ignore_errors=no ; pid=1 }`) } : r; });
      expect(service().known()[0]!.commands, line).toMatchObject([{ ends }]);
    }
    fake.spawn.mockImplementation((cmd: string, args: string[]) => { const r = normal(cmd, args); return args.includes("show") ? { ...r, stdout: r.stdout.replace(/^ExecStart=.*$/m, "ExecStart=[unprintable]") } : r; });
    expect(service().known()[0]!.commands).toMatchObject([{ ends: "unknown" }]);
  });
  it("does not trust a job that is not loaded and that loads more code with NODE_OPTIONS", () => {
    for (const at of ["darwin", "linux"]) {
      fake.platform = at;
      install("server");
      expect(service().known()[0]!.homeUnknown).toBe(false);
      const text = readFileSync(servicePath("server"), "utf8");
      writeFileSync(servicePath("server"), at === "darwin" ? text.replace("<key>PATH</key>", "<key>NODE_OPTIONS</key><string>--import=/srv/a.mjs</string><key>PATH</key>") : text.replace("UMask=", "Environment=\"NODE_OPTIONS=--import=/srv/a.mjs\"\nUMask="));
      expect(service().known()[0]!.homeUnknown, at).toBe(true);
    }
  });
  it("accepts the standard units when an old systemd shows no quotes, also with an operator in the path", () => {
    install("server");
    states.server = "running";
    loaded.server = { extra: "raw", folder: root };
    expect(root).toContain("R&D 50%");
    expect(service().known()).toMatchObject([{ homeUnknown: false }]);
  });
  it("does not judge a service that loads more code with NODE_OPTIONS", () => {
    const installed = globalInstall(join(home, "prefix"));
    listed = [{ label: "com.example.gateway" }];
    states.gateway = "running";
    for (const [value, sure] of [["--no-warnings", true], ["--import=/srv/a.js", false], ["--max-old-space-size=4096", true], ["--no-warnings --require /a.js", false]] as const) {
      // launchd also gives a job the variables of "launchctl setenv".
      for (const [at, inherited] of [["linux", false], ["darwin", false], ["darwin", true]] as const) {
        fake.platform = at;
        loaded.gateway = { args: ["/usr/bin/node", join(installed, "dist/cli.js")], home: "data", folder: home, ...(inherited ? { inherited: `NODE_OPTIONS => ${value}` } : { env: `NODE_OPTIONS=${value}` }) };
        expect(service().known()[0]!.folderUnknown, `${value} ${at} ${inherited}`).toBe(sure ? undefined : true);
      }
    }
  });
  it("does not trust the ends of the arguments in a unit file when systemd shows a line without quotes", async () => {
    const checkout = await repository(join(realpathSync(home), "warden"));
    const installed = globalInstall(join(home, "prefix"));
    symlinkSync(join(installed, "dist/cli.js"), join(home, "live"));
    symlinkSync(join(checkout, "dist/cli.js"), join(home, "live current"));
    const path = servicePath("gateway", "com.example");
    mkdirSync(dirname(path), { recursive: true });
    listed = [{ label: "com.example.gateway" }];
    states.gateway = "running";
    loaded.gateway = { args: ["/usr/bin/node", `${home}/live current`, "service", "serve"], home: "data", folder: home, extra: "raw" };
    // The file has two arguments with the same text. Only the loaded service counts.
    for (const line of [undefined, `ExecStart=/usr/bin/node ${home}/live current service serve`]) {
      if (line) writeFileSync(path, `[Service]\nWorkingDirectory=${home}\nEnvironment="WARDEN_HOME=data"\n${line}\n`);
      const [found] = service().known();
      expect(found!.commands!.at(-1)).toMatchObject({ ends: "joined" });
      expect(usesFolder(found!, checkout)).toBe("runs");
    }
  });
  it("does not restart a unit that gives the program another first argument", () => {
    install("server");
    states.server = "running";
    const normal = fake.spawn.getMockImplementation()!;
    expect(inspect().server).toBe("running");
    fake.spawn.mockImplementation((cmd: string, args: string[]) => { const r = normal(cmd, args); return args.includes("show") ? { ...r, stdout: r.stdout.replace(/path=\S+/, "path=/opt/other/job") } : r; });
    expect(inspect().server).toBe("unverified");
  });
  it("does not guess the data folder when systemd shows it without quotes", () => {
    listed = [{ label: "run-u42" }];
    states["run-u42"] = "running";
    loaded["run-u42"] = { args: ["/opt/node/bin/node", join(wardenPackage(join(home, "warden")), "dist/cli.js"), "serve"], home: null, env: "" };
    const normal = fake.spawn.getMockImplementation()!;
    for (const [shown, homeUnknown] of [["WARDEN_HOME=/srv/my data", true], ["\"WARDEN_HOME=/srv/my data\"", false]] as const) {
      fake.spawn.mockImplementation((cmd: string, args: string[]) => { const r = normal(cmd, args); return args.includes("show") ? { ...r, stdout: r.stdout.replace(/^Environment=.*$/m, "Environment=PATH=/bin " + shown) } : r; });
      expect(service().known(), shown).toMatchObject([{ homeUnknown, homes: homeUnknown ? [] : ["/srv/my data"] }]);
    }
  });
  it("reads a line break in the quotes of systemd", () => {
    listed = [{ label: "gateway" }];
    states.gateway = "running";
    loaded.gateway = { args: ["/bin/sh", "-c", "X"], home: null, env: "NAME=warden" };
    const normal = fake.spawn.getMockImplementation()!;
    fake.spawn.mockImplementation((cmd: string, args: string[]) => { const r = normal(cmd, args); return args.includes("show") ? { ...r, stdout: r.stdout.replace("-c X", () => "-c \"echo hi\\n\\\"\\$PROGRAM\\\" serve\"") } : r; });
    expect(service().known()).toMatchObject([{ label: "gateway", active: true }]);
  });
  it("finds a Warden in a unit without a file that has two programs", () => {
    listed = [{ label: "two" }];
    states.two = "running";
    loaded.two = { args: ["/bin/first"], home: "/srv/data", extra: "ExecStart={ path=/bin/node ; argv[]=/bin/node /srv/warden/dist/cli.js ; ignore_errors=no ; pid=2 }" };
    expect(service().known()).toMatchObject([{ label: "two", args: ["/bin/first", "/bin/node", "/srv/warden/dist/cli.js"], homes: ["/srv/data"] }]);
  });
  it("does not guess the program of an active unit that systemd no longer has", () => {
    listed = [{ label: "gone", load: "not-found" }];
    states.gone = "running";
    loaded.gone = { args: null, home: null };
    expect(() => service().known()).toThrow("does not show what the service gone runs");
    listed[0]!.active = "failed";
    expect(service().known()).toEqual([]);
  });
  it("does not call an inactive unit missing when systemd still has it", () => {
    loaded.server = { args: ["node", join(root, "dist/cli.js")], home: data };
    expect(service().inspect(root)[0]).toMatchObject({ state: "unverified", noFile: true });
    loaded.server.load = "not-found";
    expect(inspect().server).toBe("missing");
    expect(changes()).toEqual([]);
  });
  it("accepts arguments that systemd prints without quotes", () => {
    install("server");
    states.server = "running";
    loaded.server = { extra: "raw" };
    expect(inspect().server).toBe("running");
  });
  it("cannot confirm the data folder when the unit has an environment file", () => {
    install("server");
    states.server = "running";
    loaded.server = { extra: "EnvironmentFiles=/etc/warden.env (ignore_errors=no)" };
    expect(inspect().server).toBe("unverified");
  });
  it.each(["EnvironmentFiles=/etc/warden.env (ignore_errors=no)", "UnsetEnvironment=WARDEN_HOME", "UnsetEnvironment=OTHER WARDEN_HOME=/x"])("does not trust WARDEN_HOME with %s", async extra => {
    install("server");
    states.server = "running";
    const wanted = service().inspect(root).filter(s => s.name === "server");
    loaded.server = { extra };
    expect(inspect().server).toBe("unverified");
    expect(service().known()[0]!.homeUnknown).toBe(true);
    expect(await service().restart(wanted, root)).toHaveLength(1);
    expect(changes()).toEqual([]);
    // Also not for a start by hand.
    delete states.server;
    expect(inspect().server).toBe("unverified");
  });
  it("accepts UnsetEnvironment for another variable", () => {
    install("server");
    states.server = "running";
    loaded.server = { extra: "UnsetEnvironment=OTHER" };
    expect(inspect().server).toBe("running");
    expect(service().known()[0]!.homeUnknown).toBe(false);
  });
  it.each(["EnvironmentFile=-/etc/warden.env", "UnsetEnvironment=WARDEN_HOME"])("reads %s in the unit file", line => {
    install("server");
    const path = servicePath("server");
    writeFileSync(path, readFileSync(path, "utf8").replace("[Service]", `[Service]\n${line}`));
    expect(service().known()[0]!.homeUnknown).toBe(true);
  });
  it("finds the program of a relative path in the working folder", () => {
    install("server");
    const path = servicePath("server");
    writeFileSync(path, readFileSync(path, "utf8").replace(/ExecStart=.*/, "ExecStart=/usr/bin/node dist/cli.js service serve"));
    states.server = "running";
    const args = ["/usr/bin/node", "dist/cli.js", "service", "serve"];
    loaded.server = { args, folder: root };
    expect(inspect().server).toBe("running");
    loaded.server = { args };
    expect(service().known()[0]).toMatchObject({ args: [...args, ...args], folders: [root, "/work"] });
    expect(service().inspect(root)[0]).toMatchObject({ state: "program", program: "/work/dist/cli.js" });
  });
  /** A unit that a person wrote. No line in it has the word "warden". */
  function plainUnit(label: string, folder: string, { program = "/usr/bin/node dist/cli.js service serve", envFile = true, home = null as string | null } = {}) {
    const path = systemdUnitPath(label);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `[Service]\nWorkingDirectory=${folder}\n${envFile ? "EnvironmentFile=/etc/gateway.env\n" : ""}ExecStart=${program}\n`);
    const name = label.replace(/.*\./, "");
    states[name] = "running";
    loaded[name] = { args: program.split(" "), folder, home, ...(envFile ? { extra: "EnvironmentFiles=/etc/gateway.env (ignore_errors=no)" } : {}) };
  }
  /** The name of the other temporary folder has the word "warden". */
  let neutral: string;
  beforeEach(() => { neutral = realpathSync(mkdtempSync(join(tmpdir(), "gateway-"))); });
  afterEach(() => rmSync(neutral, { recursive: true, force: true }));
  /** A Warden package without the word "warden" in its path. */
  function gateway(name = "@salvorhq/warden") {
    const folder = join(neutral, name.replace(/\W/g, "-").replace("warden", ""));
    mkdirSync(join(folder, "dist"), { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name }));
    return folder;
  }
  it("finds a Warden service by its name when the text of the unit has no \"warden\"", () => {
    plainUnit("dev.warden.server", "/srv/gateway");
    expect(readFileSync(systemdUnitPath("dev.warden.server"), "utf8")).not.toMatch(/warden/i);
    expect(service().known()).toMatchObject([{ label: "dev.warden.server", active: true, homeUnknown: true, folders: ["/srv/gateway"] }]);
  });
  it("finds a Warden service by its program when its name is also different", () => {
    plainUnit("gateway", gateway());
    expect(readFileSync(systemdUnitPath("gateway"), "utf8")).not.toMatch(/warden/i);
    expect(service().known()).toMatchObject([{ label: "gateway", homeUnknown: true }]);
  });
  it("leaves out the services of other programs", () => {
    plainUnit("gateway", gateway("example"));
    plainUnit("other", "/nonexistent");
    expect(service().known()).toEqual([]);
    plainUnit("vaultwarden", "/srv/vault", { program: "/usr/bin/vaultwarden" });
    expect(service().known()).toMatchObject([{ label: "vaultwarden", homeUnknown: false }]);
  });
  it.each([["dev.warden.server", true, 1, "data folder of the service dev.warden.server is unknown"], ["dev.warden.server", false, 0, "server: skipped, part of another Warden install"],
    ["gateway", false, 0, "gateway: skipped, it uses"]] as const)("finds a unit without \"warden\" that runs from the checkout (%s, environment file: %s)", async (label, envFile, code, words) => {
    const checkout = await repository(gateway());
    plainUnit(label, checkout, { envFile, home: envFile ? null : data });
    listed = [{ label }];
    const result = await dryRun(checkout, globalInstall(join(home, "prefix")));
    expect(result.code, result.shown).toBe(code);
    expect(result.shown).toContain(words);
    expect(changes()).toEqual([]);
  });
  it("explains the user session when systemd does not list the services", async () => {
    listAnswer = { status: 1, stdout: "", stderr: "Failed to connect to bus" };
    const checkout = gateway();
    mkdirSync(join(checkout, "src")); mkdirSync(join(checkout, "scripts"));
    writeFileSync(join(checkout, "scripts/prepack.mjs"), "");
    const env = { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    for (const args of [["init", "--initial-branch=main"], ["add", "-A"], ["-c", "user.name=Alex", "-c", "user.email=alex@example.com", "commit", "-m", "first"]]) await runProcess("git", args, { cwd: checkout, env });
    const lines: string[] = [];
    const io = { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s) };
    const system = { env, cwd: checkout, home, root: join(home, "prefix/lib/node_modules/@salvorhq/warden"), node: "/opt/node/bin/node", run: runProcess, service: service() };
    expect(await runUpdate(["--dry-run"], io, system)).toBe(1);
    const shown = lines.join("\n").replace(/\s+/g, " ");
    for (const words of ["needs a systemd user session", "--no-service", "docs/install.md", "export XDG_RUNTIME_DIR=/run/user/$(id -u)", "systemctl --user list-units --type=service"]) expect(shown).toContain(words);
  });
  it("asks systemd once for each service in the list", () => {
    listed = [{ label: "one" }, { label: "two" }];
    states = { one: "running", two: "running" };
    loaded = { one: { args: ["/bin/one"] }, two: { args: ["/bin/two"] } };
    service().known();
    expect(fake.spawn.mock.calls.filter(([, args]) => args.includes("show"))).toHaveLength(2);
    expect(fake.spawn.mock.calls.filter(([, args]) => args.includes("is-active"))).toEqual([]);
  });
  it("cannot confirm a unit with two programs", () => {
    install("server");
    states.server = "running";
    loaded.server = { extra: "ExecStart={ path=/bin/x ; argv[]=/bin/x ; ignore_errors=no ; pid=2 }" };
    expect(inspect().server).toBe("unverified");
  });
});

describe("runProcess", () => {
  it("returns the output and the exit code", async () => {
    const r = await runProcess(process.execPath, ["-e", "console.log('a'); console.error('b'); process.exit(3)"], { cwd: home, env: {} });
    expect(r).toEqual({ status: 3, stdout: "a\n", stderr: "b\n" });
  });
  it("reports a missing program", async () => {
    const r = await runProcess("/nonexistent/program", [], { cwd: home, env: {} });
    expect(r.status).toBeNull();
    expect(r.stderr).toContain("ENOENT");
  });
  it.each([false, true])("stops a process after a signal (with its own group: %s)", async group => {
    const stop = new AbortController();
    const running = runProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: home, env: {}, signal: stop.signal, group });
    setTimeout(() => stop.abort(), 200);
    expect(await running).toMatchObject({ status: null, stderr: "\nStopped by SIGTERM." });
  });
  it("stops a process at the time limit", async () => {
    const r = await runProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: home, env: {}, timeout: 200 });
    expect(r.status).toBeNull();
    expect(r.stderr).toContain("time limit");
  });
});
