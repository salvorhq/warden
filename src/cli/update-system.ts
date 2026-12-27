/** What warden update needs from this computer: processes, folders and the background services. Tests replace it. */
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { inspectBridge, withServiceLock } from "../setup/bridge-service.js";
import { paths } from "../setup/paths.js";
import { launchdOwnership, launchdPlistPath, systemdActivity, systemdOwnership, systemdUnitPath } from "../setup/services.js";
import { sleep } from "./shared.js";
import { belongsToWarden, commandFile, commandFiles, hidesDataFolder, inWarden, keepsFolder, onlyCopies, PROGRAM, readerDatabases, startsWarden, type Environment, type ServiceCommand } from "./update-command.js";
import { canonical, meanings, walk } from "./update-paths.js";

export interface ProcessResult { status: number | null; stdout: string; stderr: string }
export interface ProcessOptions {
  cwd: string; env: NodeJS.ProcessEnv; timeout?: number;
  /** Stops the program. */
  signal?: AbortSignal | undefined;
  /** The signal also stops every program that this one started. It then has its own process group, so it cannot ask in the terminal. */
  group?: boolean;
}
/** The time that a program gets to stop by itself. */
const GRACE_MS = 5000;

/**
 * missing: setup installed no service. other: another WARDEN_HOME owns the service. program: the service starts another copy of Warden.
 * unverified: the service manager does not confirm its program and its data folder. unknown: the query failed.
 */
export type ServiceState = "running" | "stopped" | "missing" | "other" | "program" | "unverified" | "unknown";

export interface ServiceStatus {
  name: string;
  /** The name for the owner, such as "dashboard". */
  title: string;
  state: ServiceState;
  /** The other program, for the state "program". */
  program?: string | undefined;
  /** The service manager has the service, but it has no service file. The state is then "unverified". */
  noFile?: true;
  /** The command that restarts only this service. The update runs it, and shows it to the owner. */
  restart: string[];
  /** The commands that start only this service, when it is stopped. They change no service file. */
  start: string[][];
  /** The command that only shows what the service manager loaded. */
  show: string[];
}

/** A service of any Warden install of this user, also with another WARDEN_SERVICE_PREFIX. The file and the loaded service can differ. */
export interface KnownService {
  label: string;
  /** False only when the service manager says that the service is not loaded or not active. */
  active: boolean;
  args: string[];
  homes: string[];
  /** The service can use a data folder that is not in homes. */
  homeUnknown: boolean;
  /** The working folders. */
  folders: string[];
  /** The command in the file and each loaded command, apart. args has the words of all of them. */
  commands?: ServiceCommand[];
  /** The databases in the arguments of a WhatsApp reader. */
  databases?: string[];
  /** WARDEN_HOME is a relative path. homes has it from each working folder. */
  relativeHome?: true;
  /** The update cannot tell in which folder Warden runs: the command is not simple, or its working folder is unknown. */
  folderUnknown?: true;
}

/** The service manager does not list the services. It says how to solve that. */
export class NoServiceList extends Error {
  constructor(detail: string, readonly advice = "", readonly commands: string[] = []) { super(detail); }
}

export interface ServiceControl {
  /** Every service that runs code of the package in root. It only reads. */
  inspect(root: string): ServiceStatus[];
  /** Restarts these services. It checks each one again first, and returns one line for each that does not run the new code. */
  restart(services: readonly ServiceStatus[], root: string): Promise<{ title: string; problem: string }[]>;
  /** The services of every Warden install of this user. It only reads. */
  known(): KnownService[];
}

export interface UpdateSystem {
  env: NodeJS.ProcessEnv;
  cwd: string;
  home: string;
  /** The folder of the running Warden: a global npm package or a checkout. */
  root: string;
  /** The Node.js binary that runs Warden. */
  node: string;
  run(command: string, args: string[], options: ProcessOptions): Promise<ProcessResult>;
  service: ServiceControl;
}

/** Run a program without stdin and keep its output. It does not block, so the spinner keeps moving. */
export function runProcess(command: string, args: string[], { cwd, env, timeout, signal: stop, group = false }: ProcessOptions): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, { cwd, env, timeout, stdio: ["ignore", "pipe", "pipe"], detached: group });
    const kill = (signal: NodeJS.Signals) => { try { if (child.pid !== undefined) process.kill(group ? -child.pid : child.pid, signal); } catch { /* it is gone */ } };
    let late: NodeJS.Timeout | undefined;
    const abort = () => { kill("SIGTERM"); late = setTimeout(() => kill("SIGKILL"), GRACE_MS); };
    if (stop?.aborted) abort();
    else stop?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => resolve({ status: null, stdout, stderr: stderr + error.message }));
    child.on("close", (status, signal) => {
      clearTimeout(late);
      stop?.removeEventListener("abort", abort);
      // A program without the output of the first one can still run.
      if (group && stop?.aborted) kill("SIGKILL");
      resolve({ status, stdout, stderr: signal ? `${stderr}\nStopped by ${signal}${timeout ? `, possibly at the time limit of ${timeout / 1000} seconds` : ""}.` : stderr });
    });
  });
}

const unxml = (s: string) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
/**
 * The characters that systemd writes with a backslash: \n, \t, \s, \x1b and \033. Before a character that needs no backslash, the backslash
 * belongs to the text, as in 'node /opt/My\ App/a.js': there it is for the shell.
 */
const unescape = (part: string) => part.replace(/\\(?:x([\da-fA-F]{2})|([0-3][0-7]{2})|(.))/g, (all, hex?: string, octal?: string, char?: string) =>
  char === undefined ? String.fromCharCode(hex ? parseInt(hex, 16) : parseInt(octal!, 8)) : { n: "\n", t: "\t", r: "\r", s: " " }[char] ?? (/["'\\$`]/.test(char) ? char : all));
const PLAIN = String.raw`[^\s"'\\$\`;&|<>()]+`;
/** One or more words with one space between them, without any sign that can have a meaning. */
const PLAIN_LINE = new RegExp(`^${PLAIN}(?: ${PLAIN})*$`);
/** The same, with quotes around a word that needs them. */
const QUOTED_LINE = new RegExp(String.raw`^(?:(?:${PLAIN}|"(?:\\["\\$\`]|[^"\\$\`])*")(?: |$))+$`);
const NEEDS_QUOTES = /^$|[^\w@%+=:,./-]/;
/**
 * The command that systemd loaded. A new version puts quotes around each argument that needs them. An old version only joins the arguments
 * with spaces, so a line without quotes does not show where an argument with a space ends. path is the program, and it is always clear.
 * file: the command in the unit file. The loaded service can have other arguments with the same line, so the file does not show the ends.
 */
function shownCommand(path: string, line: string, file: ServiceCommand | undefined): Pick<ServiceCommand, "args" | "ends" | "named"> {
  const named = (first: string | undefined) => first === path || (first !== undefined && !first.includes("/") && first === basename(path));
  if (file?.ends === "exact" && file.args.join(" ") === line && named(file.args[0])) {
    const rest = line.slice(file.args[0]!.length + 1);
    return { args: [path, ...(rest ? rest.split(" ") : [])], ends: rest ? "joined" : "exact" };
  }
  if (QUOTED_LINE.test(line) && line.includes('"')) {
    const found = line.match(/"(?:\\.|[^"\\])*"|[^\s"]+/g) ?? [];
    const args = found.map((word) => word.startsWith('"') ? word.slice(1, -1).replace(/\\(.)/g, "$1") : word);
    if (named(args[0]) && found.every((word, i) => !word.startsWith('"') || NEEDS_QUOTES.test(args[i]!))) return { args: [path, ...args.slice(1)], ends: "exact" };
  }
  const start = [path, basename(path)].find((name) => line === name || line.startsWith(`${name} `));
  const rest = line.slice((start ?? "").length + 1);
  if (start !== undefined && (rest === "" || PLAIN_LINE.test(rest))) return { args: [path, ...rest.split(" ").filter(Boolean)], ends: line === start ? "exact" : "joined" };
  const args = words(line);
  // "@" in the unit file gives the program another name. Then the line does not show the program.
  return named(args[0]) ? { args: [path, ...args.slice(1)], ends: "unknown" } : { args: [path, ...args], ends: "unknown", named: true };
}
/** The words of a line from systemd. A word can have a part in "...", '...' or $'...'. */
const words = (line: string): string[] => (line.match(/(?:\$?'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\\.|[^\s"'\\])+/g) ?? []).map((word) =>
  word.replace(/\$?'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|\\(?:x[\da-fA-F]{2}|[0-3][0-7]{2}|.)/g, (all, single?: string, double?: string) => unescape(single ?? double ?? all)));
const homeOf = (environment: readonly string[]) => environment.find((w) => w.startsWith("WARDEN_HOME="))?.slice("WARDEN_HOME=".length);

/** hidden: another setting can change or remove WARDEN_HOME before the program starts. */
interface Definition {
  args?: string[] | undefined; home?: string | undefined; hidden: boolean; folder: string; command?: ServiceCommand | undefined;
  /** The program that starts is not the first argument. Then the arguments do not say what runs. */
  otherProgram?: boolean;
  environment: Environment;
}
/**
 * words: every word of its programs, also when args is not known. commands: each program. text: everything that can name Warden. defined: the service manager has the definition of the service, also when the service is not active.
 */
interface Loaded extends Definition { state: ServiceState; active: boolean; defined: boolean; commands: ServiceCommand[]; from: "manager" | "file" | "nothing"; words: string[]; text: string }

/** UnsetEnvironment removes a variable after Environment and EnvironmentFile set it. */
const unsetsHome = (names: readonly string[]) => names.some((w) => /^WARDEN_HOME(?:=|$)/.test(w));
/** A program argument can also set the variable, as in "env WARDEN_HOME=/data node dist/cli.js". */
const setsHome = (args: readonly string[] | undefined) => args?.some((arg) => arg.includes("WARDEN_HOME")) ?? false;
/** The working folder. Without one, systemd uses the home folder of the user and launchd uses "/". "-" and "!" mean that the folder can be missing. */
const folderOf = (value: string | undefined, linux: boolean) => {
  const folder = value?.replace(/^[-!]+/, "");
  return folder && folder !== "~" ? folder : linux ? homedir() : "/";
};
/** The working folder for the check of a command, or undefined when the text does not say it for sure. "-" and "!" allow a missing folder. */
const sureFolder = (value: string | undefined, linux: boolean) => {
  const folder = folderOf(value, linux);
  return !isAbsolute(folder) || (/^[-!]/.test(value ?? "") && !existsSync(folder)) ? undefined : folder;
};
/** NODE_OPTIONS can load a file before the script, so then the command alone does not say what starts. */
const loadsMore = (environment: readonly string[]) => environment.some((entry, i) => (/^"?NODE_OPTIONS/.test(entry) && environment[i + 1]?.startsWith("-")) || /^"?NODE_OPTIONS(?:=| => )(?!(?:\s*--(?:max-old-space-size=\d+|no-warnings|no-deprecation|enable-source-maps))*\s*"?$)/.test(entry));
/** The path that Node.js makes of a path in the working folder. It gets the real path of that folder from the system. */
const fromFolder = (folder: string, path: string) => resolve(isAbsolute(folder) ? walk(folder).end : folder, path);
/** The script of a service: its arguments are node, the script and the command. An option is no script, as in "sh -c". */
const scriptOf = ({ args, folder }: Definition) => args?.[1] && !args[1].startsWith("-") ? fromFolder(folder, args[1]) : undefined;
/** The service starts a program of Warden with node and a full command. Only then the update can say that it is another copy of Warden. */
const isCopy = ({ args, otherProgram }: Definition) => !otherProgram && /(?:^|\/)(?:node|nodejs|bun)[\d.-]*$/.test(args?.[0] ?? "") && PROGRAM.test(args?.[1] ?? "") && !/[$`]/.test(args![1]!);
/** One word of ExecStart: plain, in "..." with \\ and \", or in '...'. "%%" is a percent sign, and "%h" is the home folder of the user. */
const UNIT_WORD = String.raw`(?:(?:[^\s"'\\%;]|%[%h])+|"(?:[^"\\%]|\\["\\]|%[%h])*"|'(?:[^'\\%]|%[%h])*')`;
const UNIT_LINE = new RegExp(`^${UNIT_WORD}(?:[ \\t]+${UNIT_WORD})*$`);
const specifiers = (text: string) => text.replace(/%([%h])/g, (_, name: string) => name === "h" ? homedir() : "%");
/** The arguments of ExecStart, only when the line is as simple as the one that setup writes. */
function unitArgs(value: string): string[] | undefined {
  // "-" before the program only means that systemd accepts its failure.
  const line = value.trim().replace(/^-/, "");
  if (line.length > 100_000 || !UNIT_LINE.test(line)) return undefined;
  return line.match(new RegExp(UNIT_WORD, "g"))!.map((word) => specifiers(/^["']/.test(word) ? word.slice(1, -1).replace(/\\(["\\])/g, "$1") : word));
}

/** The program, the data folder and the working folder in a service file. */
function readDefinition(text: string, linux: boolean): Definition {
  if (linux) {
    const lines = (name: string) => [...text.matchAll(new RegExp(`^${name}=(.*)$`, "gm"))].map((m) => specifiers(m[1]!));
    // Every form of the line counts here: a second one, spaces around "=" and a command that goes on in the next line.
    const programs = [...text.matchAll(/^[ \t]*ExecStart[ \t]*=(.*)$/gm)].map((m) => m[1]!);
    const exact = programs.length === 1 ? unitArgs(programs[0]!) : undefined;
    const args = exact ?? words(lines("ExecStart")[0] ?? "");
    // Signs before the program, such as "@" and ":", are no part of its path. After "@", the next word is only a name.
    const signs = /^[-@:+!|]*(?=\/)/.exec(args[0] ?? "")?.[0] ?? "";
    const environment = [...text.matchAll(/^[ \t]*Environment[ \t]*=(.*)$/gm)].flatMap((m) => words(specifiers(m[1]!)));
    const folders = [...text.matchAll(/^WorkingDirectory=(.*)$/gm)].map((m) => m[1]!);
    // Another specifier, such as "%t", has a value that only systemd knows.
    const sure = folders.length < 2 && !/%/.test((folders[0] ?? "").replace(/%[%h]/g, ""));
    return { args, home: homeOf(words(lines("Environment").join(" "))), folder: folderOf(lines("WorkingDirectory")[0], true),
      hidden: lines("EnvironmentFile").some((l) => l.trim()) || unsetsHome(words(lines("UnsetEnvironment").join(" "))) || setsHome(args),
      environment: { own: environment },
      command: { args: signs ? [args[0]!.slice(signs.length), ...args.slice(1)] : args, folder: sure ? sureFolder(lines("WorkingDirectory")[0], true) : undefined,
        ends: exact && !/[^-]/.test(signs) && !loadsMore(words(lines("Environment").join(" "))) ? "exact" : "unknown", ...(signs.includes("@") ? { named: true as const } : {}) } };
  }
  const plist = text.replace(/<!--[\s\S]*?-->/g, "");
  const list = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? "";
  const value = (key: string) => {
    const found = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1];
    return found === undefined ? undefined : unxml(found);
  };
  const args = [...list.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unxml(m[1]!));
  // An empty element, another entity or another type in the list: then the list above is not complete.
  const options = value("NODE_OPTIONS");
  const clear = (options === undefined || !loadsMore([`NODE_OPTIONS=${options}`])) && !list.replace(/<string>(?:[^<&]|&(?:lt|gt|quot|amp);)*<\/string>/g, "").trim() && !/<key>(?:EnableGlobbing|RootDirectory)<\/key>/.test(plist);
  const variables = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1] ?? "";
  const environment = { own: [...variables.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)].map((m) => `${unxml(m[1]!)}=${unxml(m[2]!)}`) };
  return { args, environment, home: value("WARDEN_HOME"), folder: folderOf(value("WorkingDirectory"), false), hidden: setsHome(args), ...launchdCommand(value("Program"), /<key>Program<\/key>/.test(plist), args, clear, sureFolder(value("WorkingDirectory"), false)) };
}

/** launchd starts Program, and gives it ProgramArguments. Without Program, it starts the first argument. When the two differ, nothing is sure. */
function launchdCommand(program: string | undefined, hasProgram: boolean, args: readonly string[], clear: boolean, folder: string | undefined): { command: ServiceCommand; otherProgram: boolean } {
  const all = args.length || program === undefined ? args : [program];
  const same = !hasProgram || program === all[0];
  return { command: { args: same || program === undefined ? all : [program, ...all], folder, ends: clear && same ? "exact" : "unknown", ...(same || program === undefined || !all.length ? {} : { named: true as const }) }, otherProgram: !same };
}

/** The properties of a systemd unit that say what it runs. EnvironmentFiles wins over Environment, and UnsetEnvironment over both. */
const SHOWN = ["LoadState", "ActiveState", "ExecStart", "Environment", "EnvironmentFiles", "UnsetEnvironment", "WorkingDirectory"].flatMap((name) => ["-p", name]);

/**
 * The update restarts services itself. "warden service restart" also restarts the reader, does not check who owns the proxy and the
 * funnel, and can change RunAtLoad in a service file.
 */
export function serviceControl({ settleMs = 2000 } = {}): ServiceControl {
  const linux = platform() === "linux";
  // The funnel job starts a new process every minute, so it needs no restart. The update does not change the WhatsApp reader, and a
  // reader restart can make macOS ask for access again. On Linux, setup installs only the server and the dashboard.
  const services = [["server", "server", "cli.js"], ["web", "dashboard", "cli.js"], ...(linux ? [] : [["proxy", "proxy", "funnel-proxy.js"], ["bridge", "bridge", "cli.js"]])] as [string, string, string][];
  const file = (label: string) => linux ? systemdUnitPath(label) : launchdPlistPath(label);
  const gui = `gui/${process.getuid!()}`;
  const user = `user/${process.getuid!()}`;

  /**
   * What the service manager loaded. It can differ from the file: an edit without a reload, or a systemd override. A value that it does
   * not show, or that another setting can change, stays undefined. from "file": launchd did not load the job, so the file counts.
   */
  /** `print`: the answer of launchd, when the caller has it already. */
  function loaded(label: string, file: Definition, domain = gui, print?: SpawnSyncReturns<string>): Loaded {
    if (linux) {
      // Only status() needs the state. The list of all services does not start this query.
      const stateNow = (): ServiceState => { const activity = systemdActivity(label); return activity === "active" ? "running" : activity === "inactive" ? "stopped" : "unknown"; };
      const r = spawnSync("systemctl", ["--user", "show", ...SHOWN, `${label}.service`], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
      if (r.status !== 0) return { get state() { return stateNow(); }, active: true, from: "nothing", defined: true, hidden: true, environment: { own: [] }, folder: file.folder, words: [], commands: [{ args: [], folder: undefined, ends: "unknown" }], text: "" };
      const lines = (name: string) => [...r.stdout.matchAll(new RegExp(`^${name}=(.+)$`, "gm"))].map((m) => m[1]!);
      // A command can have more than one line.
      const programs = [...r.stdout.matchAll(/^ExecStart=\{ path=(.*?) ; argv\[\]=([\s\S]*?) ; ignore_errors=/gm)].map((m) => ({ path: m[1]!, line: m[2]! }));
      const args = programs.length !== 1 ? undefined : programs[0]!.line === file.args?.join(" ") ? file.args : words(programs[0]!.line);
      const all = args ?? programs.flatMap(({ line }) => words(line));
      const environment = words(lines("Environment")[0] ?? "");
      // A value with a space can also have lost its quotes. Then the word after it has no name.
      const after = environment[environment.findIndex((w) => w.startsWith("WARDEN_HOME=")) + 1];
      const cut = homeOf(environment) !== undefined && after !== undefined && !/^[^\s=/]+=/.test(after);
      const hidden = cut || lines("EnvironmentFiles").length > 0 || unsetsHome(words(lines("UnsetEnvironment").join(" "))) || setsHome(all);
      const start = sureFolder(lines("WorkingDirectory")[0], true);
      const commands = programs.map(({ path, line }): ServiceCommand => ({ ...shownCommand(path, line, file.command), folder: start }))
        .map((command): ServiceCommand => loadsMore(environment) ? { ...command, ends: "unknown" } : command);
      // "@" in ExecStart gives the program another first argument.
      const otherProgram = programs.some(({ path, line }) => ![path, basename(path)].some((name) => line === name || line.startsWith(`${name} `) || words(line)[0] === name));
      // A program in a form that this file does not read.
      if (r.stdout.match(/^ExecStart=./gm)?.length !== (programs.length || undefined)) commands.push({ args: [], folder: undefined, ends: "unknown" });
      return { get state() { return stateNow(); }, active: lines("ActiveState")[0] !== "inactive", defined: !/^(?:not-found|)$/.test(lines("LoadState")[0] ?? ""), from: "manager", args, words: all, commands, otherProgram,
        text: r.stdout, folder: folderOf(lines("WorkingDirectory")[0], true), environment: { own: environment },
        hidden, home: hidden ? undefined : homeOf(environment) };
    }
    const r = print ?? spawnSync("launchctl", ["print", `${domain}/${label}`], { encoding: "utf8" });
    // 113: launchd does not know the job. Any other failure says nothing about the job.
    if (r.status === 113) return { ...file, state: "stopped", active: false, defined: false, from: "file", words: [], commands: [], text: "" };
    if (r.status !== 0) return { state: "unknown", active: true, from: "nothing", defined: true, hidden: true, environment: { own: [] }, folder: file.folder, words: [], commands: [{ args: [], folder: undefined, ends: "unknown" }], text: "" };
    const value = (name: string) => new RegExp(`^\\s*${name} = (.+)$`, "m").exec(r.stdout)?.[1];
    // An argument can have a line with only "}". The end of the block has the same space before it as its name.
    const block = (name: string) => {
      const [, space, lines] = new RegExp(`^([ \\t]*)${name} = \\{\\n([\\s\\S]*?)^\\1\\}$`, "m").exec(r.stdout) ?? [];
      return lines === undefined ? undefined : { lines: lines.split("\n").slice(0, -1), indent: `${space}\t` };
    };
    const text = (name: string) => block(name)?.lines.map((l) => l.trim()).filter(Boolean);
    const state = value("state");
    const args = text("arguments");
    const program = value("program");
    const shown = block("arguments");
    const hidden = setsHome(args);
    const environment = text("environment") ?? [];
    // Setup never sets NODE_OPTIONS, but "launchctl setenv" gives it to each job.
    const inherited = [...text("inherited environment") ?? [], ...text("default environment") ?? []];
    // launchd prints an argument with a line break as more than one line, and an empty argument as an empty line.
    const clear = !shown || shown.lines.every((l) => l.startsWith(shown.indent) && l.length > shown.indent.length && !/^\s/.test(l.slice(shown.indent.length)));
    const exact = shown && clear ? shown.lines.map((l) => l.slice(shown.indent.length)) : args ?? [];
    const { command, otherProgram } = launchdCommand(program, program !== undefined, exact, clear && !loadsMore(environment) && !loadsMore(inherited), sureFolder(value("working directory"), false));
    const all = [...command.args];
    // A helper in the bundle of an app has no path here. It is a part of that app.
    const helper = !all.length && value("program identifier") !== undefined;
    const entries = (list: readonly string[]) => list.map((line) => line.replace(" => ", "="));
    return { defined: true, environment: { own: entries(environment), inherited: entries(inherited) }, words: all, commands: helper ? [] : [command], otherProgram, text: [...all, ...environment, value("working directory")].join("\n"), state: state === undefined ? "unknown" : state === "running" ? "running" : "stopped", active: true, from: "manager", args,
      folder: folderOf(value("working directory"), false), hidden, home: hidden ? undefined : environment.find((l) => l.startsWith("WARDEN_HOME => "))?.slice("WARDEN_HOME => ".length) };
  }

  function status([name, title, script]: [string, string, string], root: string): ServiceStatus {
    const label = paths.serviceLabel(name);
    const job = `${gui}/${label}`;
    const kickstart = ["launchctl", "kickstart", job];
    const base = { name, title, start: linux ? [["systemctl", "--user", "start", `${label}.service`]] : [kickstart], restart: linux ? ["systemctl", "--user", "restart", `${label}.service`] : ["launchctl", "kickstart", "-k", job],
      show: linux ? ["systemctl", "--user", "show", ...SHOWN, `${label}.service`] : ["launchctl", "print", job] };
    // One answer of launchd for all checks of the bridge. A second query could show another job, which the first checks did not see.
    const print = name === "bridge" ? spawnSync("launchctl", ["print", job], { encoding: "utf8" }) : undefined;
    const bridge = print && inspectBridge(label, paths.home(), { run: () => print });
    // The restart acts on the loaded job, so its owner and its program count too. Without an answer, nothing proves them.
    if (bridge?.file === "ours" && bridge.job.state === "unknown") return { ...base, state: "unknown" };
    if (bridge?.file === "ours" && bridge.job.state === "loaded" && bridge.loaded !== "ours") return { ...base, state: bridge.loaded === "other" ? "other" : "unverified" };
    const owner = bridge?.file === "none" ? "free" : bridge?.file ?? (linux ? systemdOwnership : launchdOwnership)(label, paths.home());
    if (owner === "free") {
      // Without a file, nothing says whose service it is. macOS can also have it in the user domain.
      for (const domain of linux ? [gui] : [gui, user]) {
        const now = loaded(label, { hidden: false, folder: "", environment: { own: [] } }, domain);
        if (now.active && now.from === "nothing") return { ...base, state: "unknown" };
        // systemd can still have an inactive unit without a file here, for example from another unit folder.
        if (now.active || now.defined) return { ...base, state: "unverified", noFile: true, show: linux ? base.show : ["launchctl", "print", `${domain}/${label}`] };
      }
      return { ...base, state: "missing" };
    }
    if (owner !== "ours") return { ...base, state: "other" };
    const expected = canonical(join(root, "dist", script));
    const inFile = readDefinition(readFileSync(file(label), "utf8"), linux);
    const now = loaded(label, inFile, gui, print);
    // Load the job first. A job that has RunAtLoad false can then still need a start.
    if (now.from === "file") base.start = [["launchctl", "bootstrap", gui, file(label)], kickstart];
    const strange = [inFile, now].map((of) => ({ of, script: scriptOf(of) })).filter(({ script }) => script && canonical(script) !== expected);
    const copy = strange.find(({ of }) => isCopy(of));
    if (copy) return { ...base, state: "program", program: copy.script };
    // Warden makes a relative WARDEN_HOME absolute from its working folder, not from the folder of this process.
    if ([inFile, now].some(({ home, folder }) => home !== undefined && canonical(fromFolder(folder, home)) !== canonical(paths.home()))) return { ...base, state: "other" };
    const { state } = now;
    if (state !== "unknown" && (strange.length || inFile.otherProgram || now.otherProgram || !scriptOf(inFile) || !scriptOf(now) || now.home === undefined || now.hidden)) return { ...base, state: "unverified" };
    return { ...base, state };
  }

  /**
   * The services that the service manager has in memory. A service from "systemd-run --user" or "launchctl submit" has no file in the
   * folder of the service files. orphan: the service is active, but systemd no longer has its definition.
   */
  function managed(): { label: string; domain?: string; orphan: boolean }[] {
    const query = (command: string, args: string[]) => {
      const r = spawnSync(command, args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 64 * 1024 * 1024 });
      if (r.status !== 0) {
        if (!linux) throw new NoServiceList("launchd does not list the services of this user");
        throw new NoServiceList("systemd does not list the services of this user",
          "It needs a systemd user session to find each Warden service, also when you installed Warden with --no-service. A container, sudo or su often has no user session. Log in directly as the user who installed Warden, for example with SSH, or set XDG_RUNTIME_DIR. When the commands below work, run warden update again. For a computer without systemd, see \"Linux without a systemd user session\" in docs/install.md.",
          ["export XDG_RUNTIME_DIR=/run/user/$(id -u)", "systemctl --user list-units --type=service"]);
      }
      return r.stdout;
    };
    if (linux) {
      return query("systemctl", ["--user", "list-units", "--type=service", "--all", "--full", "--plain", "--no-legend", "--no-pager"]).split("\n").filter((l) => l.trim()).map((line) => {
        const [, label, load, active] = /^\s*(?:[^\w\s]\s+)?(\S+)\.service\s+(\S+)\s+(\S+)/.exec(line) ?? [];
        if (!label) throw new Error("The list of services from systemd is not readable");
        return { label, orphan: load !== "loaded" && active !== "inactive" && active !== "failed" };
      });
    }
    // Setup uses the gui domain. A job that starts without a desktop session, for example over SSH, can be in the user domain.
    return [gui, user].flatMap((domain) => {
      const list = /^\s*services = \{\n([\s\S]*?)^\s*\}/m.exec(query("launchctl", ["print", domain]))?.[1];
      if (list === undefined) throw new Error("The list of services from launchd is not readable");
      return list.split("\n").filter((l) => l.trim()).map((line) => {
        // The process, the last exit status and the label.
        const label = /^\s*\S+\s+\S+\s+(.+?)\s*$/.exec(line)?.[1];
        if (!label) throw new Error("The list of services from launchd is not readable");
        return { label, domain, orphan: false };
      }).filter(({ label }) => !label.startsWith("com.apple."));
    });
  }

  /** One service, from its file and from the service manager, or only from the service manager. */
  function describe(label: string, text: string, inFile: Definition | undefined, now: Loaded, inside: ReturnType<typeof inWarden>): KnownService[] {
    const commands = [...(inFile?.command ? [inFile.command] : []), ...now.commands];
    const environmentOf = (command: ServiceCommand) => command === inFile?.command ? inFile.environment : now.environment;
    // A sign only makes the update ask for the data folder. It never proves one.
    const sign = commands.some((command) => belongsToWarden(label, command, inside, environmentOf(command)));
    const hides = commands.some((command) => hidesDataFolder(command, environmentOf(command)));
    // The text of a Warden service does not always have the word: its program can be the only sign. A service without a sign does not matter:
    // an update of a global install changes nothing that such a program runs, and dataIn() finds data that no service names.
    if (!/warden/i.test(label + text) && !sign && !hides) return [];
    const args = [...inFile?.args ?? [], ...now.words];
    const folders = [...new Set([inFile?.folder, now.folder].filter((v) => v !== undefined))];
    // A command file of Warden sets WARDEN_HOME after the service manager did.
    const pinned = ({ home, hidden }: Definition, list: readonly ServiceCommand[]) => {
      const pin = list.length === 1 && list[0]!.ends !== "unknown" ? commandFile(list[0]!.args[0] ?? "")?.home : undefined;
      return pin === undefined ? { home, hidden } : { home: pin, hidden: false };
    };
    const definitions = [...(inFile ? [pinned(inFile, [inFile.command!])] : []), ...(now.from === "file" ? [] : [pinned(now, now.commands)])];
    const files = [...new Set(commands.flatMap((command) => commandFiles(command, environmentOf(command))))];
    const named = [...new Set([...definitions.map(({ home }) => home).filter((v) => v !== undefined), ...files.flatMap(({ home }) => home ?? [])])];
    const homes = named.flatMap((home) => isAbsolute(home) ? [home] : folders.flatMap((at) => meanings(at, home)));
    // Another program can mention Warden too, such as a client or a backup. "vaultwarden" is no Warden.
    const program = files.length > 0 || args.some((arg) => PROGRAM.test(arg));
    const warden = program || text.includes("WARDEN_HOME") || [label, ...args].some((w) => /(?<![a-z])warden/i.test(w));
    // A backup only copies files, also when it names a Warden.
    const starting = commands.filter((command) => !onlyCopies(command));
    const copies = commands.length > 0 && !starting.length;
    // Without a data folder, nothing says where a service of Warden keeps its data. The folder in the service counts only when the service
    // starts Warden directly: a shell or a script can read another folder from another file.
    const needsHome = !copies && (program || text.includes("WARDEN_HOME") || sign);
    const unproven = needsHome && (!starting.every(startsWarden) || !definitions.at(-1)?.home);
    const databases = commands.flatMap((command) => readerDatabases(command).map((path) => ({ path, folder: command.folder })));
    return [{ label, active: now.active, args, commands, homes, folders, homeUnknown: unproven || hides || databases.some(({ path, folder }) => !isAbsolute(path) && folder === undefined) || (!copies && (warden || needsHome) && definitions.some(({ hidden }) => hidden)),
      ...(databases.length ? { databases: [...new Set(databases.flatMap(({ path, folder }) => isAbsolute(path) ? [path] : folder === undefined ? [] : meanings(folder, path)))] } : {}),
      ...(named.some((home) => !isAbsolute(home)) ? { relativeHome: true as const } : {}), ...(!copies && (warden || needsHome) && !(commands.length && commands.every(keepsFolder)) ? { folderUnknown: true as const } : {}) }];
  }

  function known(): KnownService[] {
    const folder = dirname(file("any"));
    const end = linux ? ".service" : ".plist";
    const seen = new Set<string>();
    const inside = inWarden();
    const fromFiles = (existsSync(folder) ? readdirSync(folder) : []).filter((name) => name.endsWith(end)).flatMap((name) => {
      let text: string;
      try { text = readFileSync(join(folder, name), "utf8"); }
      catch (error) {
        // A link to nothing is no service. An unreadable file of another program does not matter.
        if ((error as NodeJS.ErrnoException).code === "ENOENT" || !/warden/i.test(name)) return [];
        throw error;
      }
      const label = name.slice(0, -end.length);
      const inFile = readDefinition(text, linux);
      if (!/warden/i.test(label + text) && !belongsToWarden(label, inFile.command!, inside, inFile.environment) && !hidesDataFolder(inFile.command!, inFile.environment)) return [];
      seen.add(label);
      return describe(label, text, inFile, loaded(label, inFile), inside);
    });
    // A file that does not look like Warden can differ from the loaded service, so only the services above are done.
    const others = managed().filter(({ label, domain }) => !(seen.has(label) && (linux || domain === gui))).flatMap(({ label, domain, orphan }) => {
      const now = loaded(label, { hidden: false, folder: "", environment: { own: [] } }, domain);
      // The service stopped after the list.
      if (now.from === "file") return [];
      if (now.from === "nothing" || (orphan && !now.words.length)) throw new Error(`${linux ? "systemd" : "launchd"} does not show what the service ${label} runs`);
      return describe(label, now.text, undefined, now, inside);
    });
    return [...fromFiles, ...others];
  }

  return {
    inspect: (root) => services.map((s) => status(s, root)),
    async restart(wanted, root) {
      const problems: { title: string; problem: string }[] = [];
      const started: typeof services = [];
      for (const s of services.filter(([name]) => wanted.some((w) => w.name === name))) {
        const title = s[1];
        const restart = (): void => {
          const now = status(s, root);
          if (now.state !== "running") { problems.push({ title, problem: `The ${title} ran before the update. Now its state is "${now.state}", so the update did not restart it.` }); return; }
          const r = spawnSync(now.restart[0]!, now.restart.slice(1), { encoding: "utf8" });
          if (r.status === 0) started.push(s);
          else problems.push({ title, problem: r.error?.message || r.stderr?.trim() || `The ${title} did not restart.` });
        };
        try {
          // Another Warden folder can replace the bridge at any time, so the lock covers the check of the owner and the restart.
          if (s[0] === "bridge") await withServiceLock(paths.serviceLabel("bridge"), {}, restart);
          else restart();
        } catch (error) { problems.push({ title, problem: (error as Error).message }); }
      }
      if (started.length) await sleep(settleMs);
      for (const s of started) {
        try { if (status(s, root).state !== "running") problems.push({ title: s[1], problem: `The ${s[1]} does not run after the restart.` }); }
        catch (error) { problems.push({ title: s[1], problem: (error as Error).message }); }
      }
      return problems;
    },
    known,
  };
}

export function localUpdateSystem(): UpdateSystem {
  return { env: process.env, cwd: process.cwd(), home: homedir(), root: paths.packageRoot(), node: process.execPath, run: runProcess, service: serviceControl() };
}
