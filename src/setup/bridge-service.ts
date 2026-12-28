/**
 * The launchd service of the bridge. The other macOS services use services.ts, and nothing here changes them.
 *
 * A change follows one rule: it holds the lock of the label, it reads the owner of the loaded job and of the service file, and
 * it stops when one of them is unknown or when the two have different owners. Each load, replacement and removal of the file goes
 * through verifiedFile, which first checks that the file is still the one that the command read.
 */
import { spawn, spawnSync, type SpawnSyncOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { bridgeFiles, BridgeSetupError, clearReplaced, loadDevice, loadServiceRecord, readRevoked, type BridgeDevice, type BridgePair, type BridgeProgram } from "../bridge/local/device.js";
import { stableNodePath } from "../node-path.js";
import { acquireLock, holdLock, parseOwner, processStart, type ProcessLock } from "../process-lock.js";
import { paths } from "./paths.js";
import { launchdPlist, launchdPlistPath, type ServiceSpec } from "./services.js";

/** How this file reaches launchd. Tests pass their own runner and home folder. The product uses the defaults. */
export interface LaunchdHost {
  /** The home folder that holds Library/LaunchAgents. */
  userHome?: string;
  run?(cmd: string, args: string[], options: SpawnSyncOptions): { status: number | null; stdout?: string | Buffer | null };
  /** Starts a command that outlives this process. */
  detach?(cmd: string, args: string[]): void;
  /** The time between two checks of launchd. */
  pollMs?: number;
  /** The program of this installation. Default: the Node and the Warden command that run now. */
  program?: BridgeProgram;
}

const runner = (host: LaunchdHost) => host.run ?? ((cmd: string, args: string[], options: SpawnSyncOptions) => spawnSync(cmd, args, options));
/** An abort ends the pause at once. */
const pause = (host: LaunchdHost, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, host.pollMs ?? 250);
  signal?.addEventListener("abort", done);
  if (signal?.aborted) done();
});
const launchdTarget = (label: string) => `gui/${process.getuid!()}/${label}`;
/** The command that shows a job to the owner. */
export const launchctlPrint = (label: string) => `launchctl print ${launchdTarget(label)}`;
export const noAnswer = (label: string) => `launchd does not say whether ${label} runs. Use ${launchctlPrint(label)} to inspect it.`;

/* ---------- The Warden folder ---------- */

/**
 * One name for each path that leads to the same folder, also through a link. A part that does not exist yet keeps its name. The
 * locks and the checks of the owner both use it. It is not for display, and not for the removal of a link.
 */
function folderId(home: string): string {
  const folder = resolve(home);
  const rest: string[] = [];
  for (let path = folder; ; path = dirname(path)) {
    try { return join(realpathSync.native(path), ...rest); }
    catch (error) {
      if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new Error(`Warden cannot check the folder ${home}.`, { cause: error });
      if (dirname(path) === path) return folder;
      rest.unshift(basename(path));
    }
  }
}

/* ---------- The loaded job, the service file and their owner ---------- */

/** The variable that names one installation of the service. A new installation gets a new value, so an old process never changes a new service. */
export const SERVICE_GENERATION = "WARDEN_SERVICE_GENERATION";

/** What launchd has in memory. "unknown": the query failed, and that says nothing about the job. */
export interface LaunchdJob { state: "loaded" | "absent" | "unknown"; /** The word of launchd, such as "running" or "spawn scheduled". */ detail?: string | undefined; running: boolean; pid: number | null; home?: string | undefined; generation?: string | undefined;
  /** What the job starts, when it is the bridge service with this label. undefined: it is something else. */
  program?: BridgeProgram | undefined }

/** The program in the arguments of the bridge service: Node, the Warden command, "bridge" and "start". Everything else gives undefined. */
function bridgeProgram(args: readonly unknown[]): BridgeProgram | undefined {
  const [node, cli, ...command] = args;
  return typeof node === "string" && node && typeof cli === "string" && cli && command.length === 2 && command[0] === "bridge" && command[1] === "start" ? { node, cli } : undefined;
}

export function launchdJob(label: string, host: LaunchdHost = {}): LaunchdJob {
  const { status, stdout } = runner(host)("launchctl", ["print", launchdTarget(label)], { encoding: "utf8" });
  // 113: launchd does not know the job.
  if (status !== 0) return { state: status === 113 ? "absent" : "unknown", running: false, pid: null };
  const text = String(stdout ?? "");
  const block = (name: string) => new RegExp(`^([ \\t]*)${name} = \\{\\n([\\s\\S]*?)^\\1\\}$`, "m").exec(text)?.[2]?.split("\n").slice(0, -1).map((line) => line.trimStart()) ?? [];
  const environment = block("environment");
  const value = (name: string) => environment.find((line) => line.startsWith(`${name} => `))?.slice(name.length + 4);
  const pid = /^\s*pid = (\d+)$/m.exec(text)?.[1];
  const detail = /^\s*state = (.+)$/m.exec(text)?.[1]?.trim();
  const generation = value(SERVICE_GENERATION);
  const started = bridgeProgram(block("arguments"));
  // launchd starts "program". The arguments only tell that program its name and its work.
  const bridge = text.startsWith(`${launchdTarget(label)} = {\n`) && value("WARDEN_BRIDGE_SERVICE") === "1" && !!generation && /^\s*program = (.+)$/m.exec(text)?.[1] === started?.node;
  return { state: "loaded", detail, running: detail === "running", pid: pid ? Number(pid) : null, home: value("WARDEN_HOME"), generation, program: bridge ? started : undefined };
}

/** The owner of the loaded job or of the service file. "none": it does not exist. "unknown": nothing proves the owner. */
export type Owner = "none" | "ours" | "other" | "unknown";

function ownerOf(home: string, named: string | undefined): Owner {
  if (named === undefined || !isAbsolute(named)) return "unknown";
  try { return named === home || folderId(named) === folderId(home) ? "ours" : "other"; } catch { return "unknown"; }
}

/**
 * The programs that the service of this Warden folder can start: the ones of this installation, and the ones that the pair recorded.
 * Without the record, an update of Node would make the own service a foreign one. A record that nobody can read adds nothing.
 */
function ownPrograms(label: string, home: string, host: LaunchdHost): BridgeProgram[] {
  const running = host.program ?? { node: process.execPath, cli: paths.cli() };
  // A pair writes the stable path of Node into the service.
  const own = [running, { ...running, node: stableNodePath(running.node) }];
  try {
    const record = loadServiceRecord(bridgeFiles(home));
    return record?.label === label ? [...own, ...record.programs] : own;
  } catch { return own; }
}
const includes = (programs: BridgeProgram[], program: BridgeProgram | undefined): boolean => !!program && programs.some(({ node, cli }) => node === program.node && cli === program.cli);

type Plist = string | boolean | Plist[] | Map<string, Plist>;

/** The main dictionary of an XML property list. Text that is not exactly that, such as a repeated key or a comment, gives null. */
function parsePlist(text: string): Map<string, Plist> | null {
  const body = /^\s*(?:<\?xml[^>]*\?>)?\s*(?:<!DOCTYPE[^>]*>)?\s*<plist[^>]*>([\s\S]*)<\/plist>\s*$/.exec(text)?.[1];
  if (body === undefined) return null;
  const token = /\s*(?:<(\/?dict|\/?array|dict\/|array\/|string\/|true\/|false\/)>|<(key|string|integer|real|date|data)>([^<]*)<\/\2>)/y;
  const next = (): { tag: string; text: string } => {
    const [, single, tag, raw = ""] = token.exec(body) ?? [];
    if ((!single && !tag) || /&(?!(?:lt|gt|quot|apos|amp);)/.test(raw)) throw new Error("not a property list");
    return { tag: single ?? tag!, text: raw.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&") };
  };
  const value = ({ tag, text }: ReturnType<typeof next>): Plist => {
    if (tag === "string" || tag === "string/") return text;
    if (tag === "true/" || tag === "false/") return tag === "true/";
    // Warden reads no number, date or data. Their type must not look like a text.
    if (["integer", "real", "date", "data"].includes(tag)) return [text];
    if (tag === "array/") return [];
    if (tag === "dict/") return new Map();
    if (tag === "array") { const items: Plist[] = []; for (let item = next(); item.tag !== "/array"; item = next()) items.push(value(item)); return items; }
    if (tag !== "dict") throw new Error("not a value");
    const entries = new Map<string, Plist>();
    for (let key = next(); key.tag !== "/dict"; key = next()) {
      if (key.tag !== "key" || entries.has(key.text)) throw new Error("not a key");
      entries.set(key.text, value(next()));
    }
    return entries;
  };
  try {
    const main = value(next());
    return main instanceof Map && !body.slice(token.lastIndex).trim() ? main : null;
  } catch { return null; }
}

/** What the text of a service file says. `program`: what it starts, when it is a definition of the bridge service with this label. */
function bridgePlist(text: string, label: string): { home?: string | undefined; generation?: string | undefined; program?: BridgeProgram | undefined } {
  const plist = parsePlist(text);
  const env = plist?.get("EnvironmentVariables");
  if (!plist || !(env instanceof Map)) return {};
  const variable = (name: string) => { const value = env.get(name); return typeof value === "string" ? value : undefined; };
  const args = plist.get("ProgramArguments");
  const generation = variable(SERVICE_GENERATION);
  // The key "Program" would start another program with the same arguments.
  const bridge = plist.get("Label") === label && !plist.has("Program") && variable("WARDEN_BRIDGE_SERVICE") === "1" && !!generation;
  return { home: variable("WARDEN_HOME"), generation, program: bridge && Array.isArray(args) ? bridgeProgram(args) : undefined };
}

/**
 * The service file and its owner. `text`: null when there is no file, or when nobody can read it. "ours" needs a complete and valid
 * definition of the bridge service, with a program of this installation. A file that names this Warden folder and defines something
 * else is "unknown" and `invalid`.
 */
function bridgeFile(label: string, home: string, host: LaunchdHost): { owner: Owner; text: string | null; generation?: string | undefined; invalid: boolean } {
  let text: string;
  try { text = readFileSync(launchdPlistPath(label, host.userHome), "utf8"); }
  catch (error) { return { owner: (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unknown", text: null, invalid: false }; }
  const { home: named, generation, program } = bridgePlist(text, label);
  const owner = ownerOf(home, named);
  const invalid = owner === "ours" && !includes(ownPrograms(label, home, host), program);
  return { owner: invalid ? "unknown" : owner, text, generation, invalid };
}

export interface BridgeService {
  label: string; /** The Warden folder that asked. */ home: string; path: string; job: LaunchdJob; text: string | null;
  /** The generation in the service file. */
  generation?: string | undefined;
  /** The owner of the loaded job, and the owner of the service file. */
  loaded: Owner; file: Owner;
  /**
   * Both together. "other": each part that exists belongs to another install. "conflict": one part is ours, and the other one
   * belongs to another install. "unknown" and "conflict" permit no change.
   */
  owner: Owner | "conflict";
  /** The reason for "unknown" and "conflict", for the owner of this Mac. */
  problem: string;
}

export function inspectBridge(label: string, home: string, host: LaunchdHost = {}): BridgeService {
  const path = launchdPlistPath(label, host.userHome);
  const job = launchdJob(label, host);
  const { owner: file, text, generation, invalid } = bridgeFile(label, home, host);
  const named = job.state === "absent" ? "none" : job.state === "unknown" ? "unknown" : ownerOf(home, job.home);
  const strange = named === "ours" && !includes(ownPrograms(label, home, host), job.program);
  const loaded = strange ? "unknown" : named;
  const owner = loaded === "unknown" || file === "unknown" ? "unknown" : loaded === "none" || loaded === file ? file : file === "none" ? loaded : "conflict";
  const problem = job.state === "unknown" ? noAnswer(label)
    : strange ? `The loaded job ${label} names this Warden folder, but it does not run the bridge service of this Warden installation. Warden changed nothing. Use ${launchctlPrint(label)} to inspect it.`
    : loaded === "unknown" ? `Warden cannot check which Warden folder owns the loaded job ${label}. Use ${launchctlPrint(label)} to inspect it.`
    : invalid ? `The file ${path} names this Warden folder, but it is not a valid definition of the bridge service ${label} of this Warden installation. Warden changed nothing. Inspect this file.`
    : file === "unknown" ? `Warden cannot check which Warden folder owns ${path}. Inspect this file.`
    : owner !== "conflict" ? ""
    : `The loaded job ${label} and its file ${path} belong to different Warden installs, so Warden changes neither. ${loaded === "ours" ? `The job is the one of this install. To stop it, run launchctl bootout ${launchdTarget(label)}.` : "The file is the one of this install. To remove it, delete this file."} Then try again.`;
  return { label, home, path, job, text, generation, loaded, file, owner, problem };
}

/* ---------- The locks ---------- */

class ServiceBusyError extends Error {}
const SERVICE_LOCK_WAIT_MS = 30_000;

/**
 * Only one Warden process at a time changes the service with this label, also when the processes use different Warden
 * folders. So the lock is beside the plist. launchd reads only the files with the end ".plist".
 */
export function takeServiceLock(label: string, userHome = homedir()): ProcessLock {
  return takeLibraryLock(join(dirname(launchdPlistPath(label, userHome)), `.${label}.lock`), `Another warden command changes the service ${label}. Try again when it ends.`);
}

/**
 * macOS only. Pair, disconnect and uninstall hold it from their first change to their last one. It is not in the Warden
 * folder, because it must stay valid while uninstall removes that folder. Take it before each other lock.
 */
export function takeFolderLock(home: string, userHome = homedir()): ProcessLock {
  const id = createHash("sha256").update(folderId(home)).digest("hex").slice(0, 16);
  return takeLibraryLock(join(userHome, "Library", `.dev.warden.folder-${id}.lock`), "Another warden bridge pair, start or disconnect command runs, or warden uninstall runs. Try again when it ends.");
}

function takeLibraryLock(path: string, busy: string): ProcessLock {
  mkdirSync(dirname(path), { recursive: true });
  const read = (file: string) => {
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw new Error(`Warden cannot read the service lock ${file}.`, { cause: error }); }
    try {
      const info = fstatSync(fd);
      const owner = info.isFile() && info.uid === process.getuid!() ? parseOwner(readFileSync(fd, "utf8")) : null;
      if (!owner) throw new Error(`The service lock is not valid. Make sure that no other warden command runs, then delete ${file}.`);
      return owner;
    } finally { closeSync(fd); }
  };
  return acquireLock({
    path, startOf: processStart, read, write: (file, content) => writeFileSync(file, content, { mode: 0o600, flag: "wx" }),
    busy: () => new ServiceBusyError(busy), fail: (message, cause) => new Error(message, { cause }), shown: (file) => file,
  });
}

/** Runs `work` with the lock of the label. It waits while another command has the lock. An abort ends the wait with an error, and `work` then never runs. */
export async function withServiceLock<T>(label: string, host: LaunchdHost, work: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  let lock: ProcessLock | undefined;
  for (const end = performance.now() + SERVICE_LOCK_WAIT_MS; !lock;) {
    signal?.throwIfAborted();
    try { lock = takeServiceLock(label, host.userHome); }
    catch (error) { if (!(error instanceof ServiceBusyError) || performance.now() > end) throw error; await pause(host, signal); }
  }
  return await holdLock(lock, work);
}

/* ---------- Install, start, stop and remove. The caller of each helper holds the lock of the label. ---------- */

class FileChangedError extends Error {}

/**
 * The service file as the command read it. Another program can replace it at any moment, so each use reads it again first. It
 * throws, and uses nothing, when the content or the owner is not the same.
 */
function verifiedFile({ label, home, path, text }: BridgeService, host: LaunchdHost) {
  let expected = text;
  const check = (): void => {
    const now = bridgeFile(label, home, host);
    // A read error proves no change, so the caller must not give up its copy of the earlier file.
    if (now.owner === "unknown" && (now.text === null || now.text === expected)) throw new Error(`Warden cannot check ${path}, so it did not load, replace or remove it.`);
    if (now.text !== expected || now.owner !== (expected === null ? "none" : "ours")) throw new FileChangedError(`Another program changed ${path}, so Warden did not load or remove it.`);
  };
  return {
    check,
    /** Moves a complete file with this text to the place of the service file. */
    replace(from: string, next: string): void { check(); renameSync(from, path); expected = next; },
    remove(): void { check(); if (expected !== null) unlinkSync(path); expected = null; },
    /** Loads the job, which also starts it. */
    async load(): Promise<void> {
      for (let attempt = 0; attempt < 20; attempt++) {
        check();
        if (runner(host)("launchctl", ["bootstrap", `gui/${process.getuid!()}`, path], { encoding: "utf8" }).status === 0) return;
        await pause(host);
      }
      throw new Error(`launchd could not load ${label}. Use ${launchctlPrint(label)} to inspect it.`);
    },
  };
}

/** Unload a job, and wait until launchd says that it no longer has it. The caller checked the owner. */
async function unload(label: string, host: LaunchdHost): Promise<void> {
  runner(host)("launchctl", ["bootout", launchdTarget(label)], { stdio: "ignore" });
  // launchd can return from bootout before the job ended. Its state decides, not the exit code.
  for (let attempt = 0; attempt < 40; attempt++) {
    if (launchdJob(label, host).state === "absent") return;
    await pause(host);
  }
  throw new Error(`launchd could not stop ${label}. Use ${launchctlPrint(label)} to inspect it.`);
}

/** The log of the service, private also when an earlier one had open permissions. */
function privateLog(spec: ServiceSpec): string {
  const log = join(spec.home, "logs", `${spec.label}.log`);
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  // The checks run on the open file, and O_NOFOLLOW refuses a link.
  let fd: number;
  try { fd = openSync(log, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600); }
  catch (error) { throw new Error(`The log file ${log} must be a real file of this user.`, { cause: error }); }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid!()) throw new Error(`The log file ${log} must be a real file of this user.`);
    if ((info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
  } finally { closeSync(fd); }
  return log;
}

/** True when the job has a process, or when launchd is about to start one, as after a crash. */
const wasActive = (job: LaunchdJob): boolean => job.running || /^(spawn|xpcproxy|starting)/.test(job.detail ?? "");

/**
 * Writes the service file, loads the job, and waits for `ready`, which throws when the new process does not work. After a failure,
 * the earlier file is back, and its job runs again if it ran before. So a loaded job must come from the file beside it: when
 * Warden could not bring it back, it refuses the replacement and changes nothing. The error says each part that did not work.
 */
export async function installBridgeService(spec: ServiceSpec, host: LaunchdHost = {}, ready?: () => Promise<void>): Promise<void> {
  const { label } = spec;
  await withServiceLock(label, host, async () => {
    const found = inspectBridge(label, spec.home, host);
    const { job, path, text: earlier } = found;
    if (found.owner === "other") throw new Error(`${label} belongs to another Warden install. Set WARDEN_SERVICE_PREFIX for a second install.`);
    if (found.problem) throw new Error(found.problem);
    if (job.state === "loaded" && earlier === null) throw new Error(`launchd has the job ${label}, but its file ${path} is gone. Warden could not bring that job back after a failure, so it changed nothing. Run launchctl bootout ${launchdTarget(label)}, then try again.`);
    if (job.state === "loaded" && (job.generation === undefined || job.generation !== found.generation)) {
      throw new Error(`The loaded job ${label} does not come from its present file ${path}. Warden could not bring that job back after a failure, so it changed nothing. Run warden bridge disconnect to remove both, then pair again with a new token.`);
    }
    const file = verifiedFile(found, host);
    const next = launchdPlist(spec, privateLog(spec));
    // The names have another end, so launchd never loads these files at a login.
    const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
    // The copy exists before the first change, so a full disk cannot stop the restoration.
    const backup = `${temporary.slice(0, -".tmp".length)}.earlier.tmp`;
    const write = (to: string, content: string) => writeFileSync(to, content, { mode: 0o600, flag: "wx" });
    let keepBackup = false;
    try {
      if (earlier !== null) write(backup, earlier);
      write(temporary, next);
      if (runner(host)("plutil", ["-lint", temporary], { stdio: "ignore" }).status !== 0) throw new Error("plutil failed.");
      file.replace(temporary, next);
      try {
        if (job.state === "loaded") await unload(label, host);
        await file.load();
        await ready?.();
      } catch (error) {
        const notes: string[] = [];
        // The file and the job are two separate parts. A failure of one never skips the other.
        let restored = false;
        try {
          // The file goes back first, so the next login never starts the failed service.
          if (earlier === null) file.remove(); else file.replace(backup, earlier);
          restored = true;
        } catch (failure) {
          if (failure instanceof FileChangedError) notes.push(failure.message);
          else if (earlier === null) notes.push(`Warden could not remove the new service file ${path}. ${(failure as Error).message}`);
          else {
            keepBackup = true;
            notes.push(`Warden could not put back the earlier service file. ${(failure as Error).message} It is in ${backup}. Move it to ${path}.`);
            // Without a file, the next login starts nothing.
            try { file.remove(); } catch { notes.push(`The file ${path} is still the one of the new service.`); }
          }
        }
        // launchd can keep a job although it reported an error. Only the job of this installation goes away.
        let now = launchdJob(label, host);
        for (let attempt = 0; attempt < 40 && now.state === "unknown"; attempt++) { await pause(host); now = launchdJob(label, host); }
        let absent = now.state === "absent";
        if (now.state === "unknown") notes.push(noAnswer(label));
        else if (now.state === "loaded" && ownerOf(spec.home, now.home) === "ours" && now.generation === spec.env?.[SERVICE_GENERATION]) {
          try { await unload(label, host); absent = true; } catch (failure) { notes.push(`The new job can still run. ${(failure as Error).message}`); }
        }
        // Each load also starts the job, so an earlier job that did not run stays unloaded until the owner or the next login starts it.
        if (earlier !== null && wasActive(job) && absent) {
          try { if (!restored) throw new Error("Its service file is not back."); await file.load(); }
          catch (failure) { notes.push(`The earlier service did not start again. ${(failure as Error).message}`); }
        }
        if (notes.length) throw new Error([(error as Error).message, ...notes].join(" "), { cause: error });
        throw error;
      }
    } finally { rmSync(temporary, { force: true }); if (!keepBackup) rmSync(backup, { force: true }); }
  });
}

/**
 * Runs `change` under the lock, only when each part that exists belongs to this install. Returns false, and changes nothing, when
 * there is no service or when it belongs to another install. It throws when the owner is unknown or in conflict.
 */
async function changeOwn(label: string, home: string, host: LaunchdHost, change: (found: BridgeService) => Promise<void>): Promise<boolean> {
  const owned = (): BridgeService | null => {
    const found = captureBridge(label, home, host);
    return found.owner === "ours" ? found : null;
  };
  // Without a service of this install, no lock is necessary.
  if (!owned()) return false;
  return await withServiceLock(label, host, async () => {
    const found = owned();
    if (found) await change(found);
    return found !== null;
  });
}

/** Unload the job and wait until launchd no longer has it. The file stays, so the next login loads the job again. For the result, see changeOwn. */
export function stopBridgeService(label: string, home: string, host: LaunchdHost = {}): Promise<boolean> {
  return changeOwn(label, home, host, async ({ job }) => { if (job.state === "loaded") await unload(label, host); });
}

/**
 * The service as it is now, for a command with several steps. The command gives this one reference to each step, so no step takes a
 * later service for the one that the command found. It throws when the owner is unknown or in conflict.
 */
export function captureBridge(label: string, home: string, host: LaunchdHost = {}): BridgeService {
  const found = inspectBridge(label, home, host);
  if (found.problem) throw new Error(found.problem);
  return found;
}

/**
 * The present state, only when each part that exists is still the captured one: the same text of the file, and a job of a
 * captured generation. The job can also be gone. When the captured service was not ours, no service of this folder can exist now.
 */
function stillCaptured(captured: BridgeService, host: LaunchdHost): BridgeService {
  const now = captureBridge(captured.label, captured.home, host);
  if (!sameService(captured, now)) throw new FileChangedError(`Another program changed the service ${captured.label} or its file ${captured.path} while this command ran, so Warden did not remove it.`);
  return now;
}

function sameService(captured: BridgeService, now: BridgeService): boolean {
  const generations = [...(captured.text === null ? [] : [captured.generation]), ...(captured.job.state === "loaded" ? [captured.job.generation] : [])];
  return captured.owner !== "ours" ? now.owner !== "ours"
    : now.text === captured.text && now.file === captured.file && (now.job.state === "absent" || (now.loaded === "ours" && generations.includes(now.job.generation)));
}

async function changeCaptured(captured: BridgeService, host: LaunchdHost, change: (now: BridgeService) => Promise<void>): Promise<boolean> {
  // Without a service of this install, no lock is necessary.
  if (captured.owner !== "ours") { stillCaptured(captured, host); return false; }
  return await withServiceLock(captured.label, host, async () => { await change(stillCaptured(captured, host)); return true; });
}

/** Unload the job of the captured service, and check its file again after that. Returns false when the service is not ours. */
export function stopCapturedBridge(captured: BridgeService, host: LaunchdHost = {}): Promise<boolean> {
  return changeCaptured(captured, host, async (now) => {
    if (now.job.state === "loaded") await unload(now.label, host);
    verifiedFile(now, host).check();
  });
}

/** Stop the job of the captured service, and remove its file. Returns false when the service is not ours. */
export function removeCapturedBridge(captured: BridgeService, host: LaunchdHost = {}): Promise<boolean> {
  return changeCaptured(captured, host, (now) => removeFound(now, host));
}

async function removeFound(found: BridgeService, host: LaunchdHost): Promise<void> {
  const file = verifiedFile(found, host);
  if (found.job.state === "loaded") await unload(found.label, host);
  file.remove();
}

/** The owner starts the service, so the record of a replacement ends. With it, the service would stop at once. A revocation stays, and one that nobody can read is an error. */
function endReplacement(home: string): void {
  const files = bridgeFiles(home);
  // Only the names of the pair are necessary, so the server does not matter. The service itself reports a device file that is not valid.
  let device: BridgeDevice | null = null;
  try { device = loadDevice(files, true); } catch (error) { if (!(error instanceof BridgeSetupError)) throw error; }
  if (!device) return;
  const revocation = readRevoked(files, device);
  if (revocation.state === "unreadable") throw revocation.error;
  clearReplaced(files, device);
}

/** Start the job from its file, or restart it, for the owner. A loaded job starts in place. For the result, see changeOwn. */
export function startBridgeService(label: string, home: string, restart: boolean, host: LaunchdHost = {}): Promise<boolean> {
  return changeOwn(label, home, host, async (found) => {
    const file = verifiedFile(found, host);
    if (found.job.running && !restart) return;
    endReplacement(home);
    if (found.job.state === "loaded") {
      if (runner(host)("launchctl", ["kickstart", ...(restart ? ["-k"] : []), launchdTarget(label)], { stdio: "ignore" }).status === 0) return;
      // Without its file, an unloaded job cannot load again.
      if (!restart || found.text === null) throw new Error(`launchd could not start ${label}. Use ${launchctlPrint(label)} to inspect it.`);
      file.check();
      await unload(label, host);
    }
    await file.load();
  });
}

/** Whether removePlannedBridge accepts the present service. It throws when the service has a problem that the plan did not have. A problem of the plan stays one for the removal. */
export function isPlannedBridge(planned: BridgeService, host: LaunchdHost = {}): boolean {
  const now = inspectBridge(planned.label, planned.home, host);
  if (planned.problem) return true;
  if (now.problem) throw new Error(now.problem);
  return now.owner === "none" || sameService(planned, now);
}

/**
 * For the uninstall: removes the service that its plan names. Without a job and without a file, a disconnect removed the service
 * after the plan, and the result is "gone". It throws, and changes nothing, when a part is not the one of the plan.
 */
export function removePlannedBridge(planned: BridgeService, host: LaunchdHost = {}): Promise<"removed" | "gone"> {
  return withServiceLock(planned.label, host, async () => {
    if (captureBridge(planned.label, planned.home, host).owner === "none") return "gone";
    const now = stillCaptured(planned, host);
    if (now.owner !== "ours") throw new Error("The service file or the loaded job belongs to another install.");
    await removeFound(now, host);
    return "removed";
  });
}

/** Stop the job and remove its file. For the result, see changeOwn. */
export function removeBridgeService(label: string, home: string, host: LaunchdHost = {}): Promise<boolean> {
  return changeOwn(label, home, host, (found) => removeFound(found, host));
}

/**
 * Warden could not save that another process uses this device. Without the service file, the next login starts nothing. The job
 * stays as it is, so the owner can still start a loaded one until the logout. After a disconnect or a new pair, nothing changes. Returns
 * whether it removed the file. An abort of `signal` ends the wait for the lock with an error. When `signal` is aborted already,
 * the command that holds the lock can be the one that stops this process, so this tries the lock only once.
 */
export async function disarmBridge(label: string, home: string, pair: BridgePair, host: LaunchdHost = {}, signal?: AbortSignal): Promise<boolean> {
  const work = (): boolean => {
    // The same device can pair again, so the device ID alone does not name the pair. A pair from an earlier version has no pair ID.
    const saved = loadDevice(bridgeFiles(home), true);
    if (saved?.deviceId !== pair.deviceId || saved.pairId !== pair.pairId) return false;
    const found = inspectBridge(label, home, host);
    if (found.file === "unknown") throw new Error(found.problem);
    if (found.file !== "ours") return false;
    verifiedFile(found, host).remove();
    return true;
  };
  return signal?.aborted ? await holdLock(takeServiceLock(label, host.userHome), async () => work()) : await withServiceLock(label, host, work, signal);
}

/** Removes the file of one installation. Returns whether it did, and whether the loaded job is that installation. A later installation with the same label stays. */
function retireFile(found: BridgeService, generation: string, host: LaunchdHost): { plist: boolean; loaded: boolean } {
  if (found.file === "unknown") throw new Error(found.problem);
  const plist = found.file === "ours" && found.generation === generation;
  if (plist) verifiedFile(found, host).remove();
  return { plist, loaded: found.loaded === "ours" && found.job.generation === generation };
}

/**
 * The removal of one installation, from inside its job. A bootout ends the process that waits for it, so the command `finish`
 * does it in another process, and the caller exits right after this. The plist goes first: whatever happens to the bootout,
 * the next login starts nothing. `finish` must call finishRetirement, which checks the generation again. It can run late.
 * An abort of `signal` ends the wait for the lock with an error, and nothing changes then.
 */
export function retireBridgeService(label: string, home: string, generation: string, finish: string[], host: LaunchdHost = {}, signal?: AbortSignal): Promise<{ plist: boolean; bootout: "none" | "started" | "failed" }> {
  return withServiceLock(label, host, () => {
    const found = inspectBridge(label, home, host);
    const { plist, loaded } = retireFile(found, generation, host);
    if (!loaded && found.job.state !== "unknown") return { plist, bootout: "none" as const };
    // launchd ends the process group of a job with the job. A detached process has its own group. Its errors go to the log of the job.
    const detach = host.detach ?? ((cmd: string, args: string[]) => {
      const child = spawn(cmd, args, { detached: true, stdio: ["ignore", "inherit", "inherit"] });
      if (child.pid === undefined) { child.on("error", () => {}); throw new Error("The process did not start."); }
      child.unref();
    });
    try { detach(finish[0]!, finish.slice(1)); return { plist, bootout: "started" as const }; }
    catch { return { plist, bootout: "failed" as const }; }
  }, signal);
}

/** Unload the job of a retired installation, and remove its plist when that is still there. A later installation stays as it is. Returns false when nothing of the retired one is left. */
export function finishRetirement(label: string, home: string, generation: string, host: LaunchdHost = {}): Promise<boolean> {
  return withServiceLock(label, host, async () => {
    const found = inspectBridge(label, home, host);
    if (found.job.state === "unknown") throw new Error(noAnswer(label));
    const { plist, loaded } = retireFile(found, generation, host);
    if (loaded) await unload(label, host);
    return plist || loaded;
  });
}
