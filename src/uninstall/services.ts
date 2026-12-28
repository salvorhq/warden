import { readdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BridgeBusyError, bridgeFiles, bridgeLabels, hasTokenFiles, loadServiceRecord, runningDaemon, takePairLock, type BridgeLock } from "../bridge/local/device.js";
import { serviceLabel } from "../config.js";
import { releaseAfter } from "../process-lock.js";
import { inspectBridge, isPlannedBridge, removePlannedBridge, withServiceLock, type BridgeService, type LaunchdHost } from "../setup/bridge-service.js";
import { launchdOwnership, launchdPlistPath, systemdOwnership, systemdQuote, systemdUnitPath, xml } from "../setup/services.js";
import { regularTarget, stat, type System } from "./ports.js";

interface Service { label: string; path: string; /** The bridge service as the plan found it. The removal accepts no other one. */ bridge?: BridgeService; /** launchd can have the job, but this install has no service file. */ noFile?: boolean }

const launchd = (s: System): LaunchdHost => ({ userHome: s.home, program: { node: process.execPath, cli: s.layout.cli }, run: (cmd, args) => s.run(cmd, args), ...(s.pollMs === undefined ? {} : { pollMs: s.pollMs }) });

/** The service that the last pair recorded. It throws when nobody can read the record, because its label can be the only trace of a service. */
const serviceRecord = (s: System) => { const files = bridgeFiles(s.layout.data); return stat(files.service) ? loadServiceRecord(files) : null; };
/** Each label that the bridge of this Warden folder can have. The pair can have another WARDEN_SERVICE_PREFIX than this command. */
export const labels = (s: System) => bridgeLabels(serviceRecord(s), serviceLabel("bridge", s.env));

function ours(s: System, { label, path }: Service): boolean {
  return !!regularTarget(path) && (s.platform === "darwin"
    ? launchdOwnership(label, s.layout.data, s.home)
    : systemdOwnership(label, s.layout.data, s.env, s.home)) === "ours";
}

// Inspect only service files. Never include their contents in a warning.
function sharedProgram(s: System, owned: Service[]): string | undefined {
  const { root, cli, proxy, funnel } = s.layout;
  const mac = s.platform === "darwin";
  const dir = dirname(mac ? launchdPlistPath("server", s.home) : systemdUnitPath("server", s.env, s.home));
  if (!stat(dir)) return;
  const paths = [root, cli, proxy, funnel];
  if (stat(root)) paths.push(realpathSync.native(root));
  const forms = paths.flatMap(path => [path, mac ? xml(path) : systemdQuote(path).slice(1, -1)]);
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(mac ? ".plist" : ".service")) continue;
    const path = join(dir, name);
    if (owned.some(job => job.path === path)) continue;
    const target = regularTarget(path);
    if (!target) continue;
    const text = readFileSync(target, "utf8");
    if (forms.some(program => text.includes(program))) return path;
  }
}

export function services(s: System, kept: string[], failures: string[], warnings: string[]) {
  const mac = s.platform === "darwin";
  const names = mac ? ["whatsapp", "server", "web", "proxy", "funnel", "bridge", "reboot-check", "memory"] : ["server", "web"];
  const owned: Service[] = [];
  let skip = false;
  const planBridge = (label: string, path: string): void => {
    // launchd can have the job of this bridge without its file, also when another install has the file.
    const bridge = inspectBridge(label, s.layout.data, launchd(s));
    const { file, loaded, owner, generation } = bridge;
    if (file === "other") kept.push(`${path} belongs to another install.`);
    else if (loaded === "other") kept.push(`The loaded job ${label} belongs to another install.`);
    if (file === "unknown") failures.push(`Cannot check ownership of ${path}.`);
    if (file === "other" || file === "unknown" || loaded === "other") skip = true;
    // Without an answer, only a Warden folder that had a bridge can have such a job. stopServices refuses each part that is not certain.
    if (file === "ours") owned.push({ label, path, bridge });
    else if (loaded === "ours" || (owner === "unknown" && stat(join(s.layout.data, "bridge")))) owned.push({ label, path, bridge, noFile: true });
    else return;
    const current = serviceLabel("bridge", s.env);
    if (label !== current) warnings.push(`This Mac was paired with another WARDEN_SERVICE_PREFIX. Its bridge service is ${label}, and not ${current}.`);
    const record = serviceRecord(s);
    if (record?.label === label && record.state === "installing") warnings.push(`The last pair did not complete the installation of ${label}.`);
    else if (file === "ours" && record?.label === label && record.generation !== generation) warnings.push(`The file of ${label} is not the one from the last pair, but it belongs to this Warden folder.`);
  };
  for (const name of names) {
    const label = serviceLabel(name, s.env);
    const path = mac ? launchdPlistPath(label, s.home) : systemdUnitPath(label, s.env, s.home);
    try {
      if (!mac && stat(path + ".d")) kept.push(path + ".d (systemd drop-in)");
      if (mac && name === "bridge") {
        for (const each of labels(s)) planBridge(each, launchdPlistPath(each, s.home));
        continue;
      }
      if (!stat(path)) continue;
      if (ours(s, { label, path })) owned.push({ label, path });
      else {
        kept.push(`${path} belongs to another install.`);
        skip = true;
      }
    } catch {
      failures.push(`Cannot check ownership of ${path}.`);
      skip = true;
    }
  }
  let shared: string | undefined;
  try { shared = sharedProgram(s, owned); }
  catch {
    failures.push("Could not check other service files for the same program.");
    skip = true;
  }
  return { owned, skip: skip || !!shared, shared };
}

export type Report = { out(line: string): void; fail(line: string): void };

/** `skip`: do not signal processes. `bridge`: false when launchd did not confirm the end of the bridge, so its program and data must stay. */
export async function stopServices(s: System, plan: ReturnType<typeof services>, report: Report): Promise<{ skip: boolean; bridge: boolean }> {
  let skip = plan.skip;
  let bridge = true;
  const systemctl = (...args: string[]) => {
    if (s.run("systemctl", ["--user", ...args]).status !== 0) {
      report.fail(`Warning: systemctl failed. Run later: systemctl --user ${args.join(" ")}`);
    }
  };
  for (const service of plan.owned) {
    const { label, path } = service;
    if (service.bridge) {
      try {
        // It removes only the service of the plan, and its file only after launchd confirms that the job is gone.
        const result = await removePlannedBridge(service.bridge, launchd(s));
        report.out(result === "gone" ? `${label} is already gone` : service.bridge.text === null ? `Stopped ${label}` : `Removed ${path}`);
      } catch (error) {
        skip = true;
        bridge = false;
        report.fail(`Could not remove service ${label}. ${(error as Error).message}`);
      }
      continue;
    }
    try {
      if (!ours(s, service)) throw new Error("Ownership changed.");
      if (s.platform === "darwin") {
        const target = `gui/${s.uid}/${label}`;
        const { status } = s.run("launchctl", ["bootout", target]);
        if (status !== 0 && status !== 3) report.fail(`Could not stop ${label}. Run by hand: launchctl bootout ${target}`);
      } else systemctl("disable", "--now", label + ".service");
      if (!ours(s, service)) throw new Error("Ownership changed.");
      unlinkSync(path);
      report.out(`Removed ${path}`);
    } catch {
      skip = true;
      report.fail(`Could not remove service ${label}.`);
    }
  }
  if (s.platform === "linux" && plan.owned.length) systemctl("daemon-reload");
  // Another service can appear while the confirmation prompt is open.
  if (!skip) {
    try {
      const shared = sharedProgram(s, []);
      if (shared) {
        report.out(`Warning: another service uses the same program at ${shared}.`);
        return { skip: true, bridge };
      }
    } catch {
      report.fail("Could not check other service files for the same program.");
      return { skip: true, bridge };
    }
  }
  return { skip, bridge };
}

/** The identity of the device file. "unreadable": the check failed, and that never says that there is no file. */
function deviceFile(s: System): { dev: number; ino: number } | "absent" | "unreadable" {
  if (s.platform !== "darwin") return "absent";
  try {
    const file = stat(bridgeFiles(s.layout.data).device);
    return file ? { dev: file.dev, ino: file.ino } : "absent";
  } catch { return "unreadable"; }
}

/** Whether a file with the bridge token can be on this Mac, also a copy that an interrupted pair left. A folder that Warden cannot read can have one. */
export function mayHaveToken(s: System): boolean {
  if (s.platform !== "darwin") return false;
  try { return hasTokenFiles(bridgeFiles(s.layout.data)); }
  catch (error) { return ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code !== "ENOTDIR"; }
}

/** What a pair changes. The plan has it, and the uninstall compares it when no pair or disconnect command can run any more. */
export const bridgeState = (s: System, owned: Service[]) => ({ services: owned.flatMap((job) => job.bridge ?? []), device: deviceFile(s) });

/**
 * Whether launchd has a bridge service of this Warden folder: the plist or the loaded job. "unknown": nothing proves the owner,
 * and this folder had a bridge. A folder that never had one cannot have such a job. The last answer comes under the lock of
 * the label, so no other command changes the service during the check. The labels of `planned` do not count.
 */
export async function bridgeService(s: System, planned: readonly BridgeService[] = []): Promise<"none" | "ours" | "unknown"> {
  if (s.platform !== "darwin") return "none";
  const had = !!stat(join(s.layout.data, "bridge"));
  const ask = (label: string) => {
    const { file, loaded, owner } = inspectBridge(label, s.layout.data, launchd(s));
    if (owner === "unknown" && had) return "unknown";
    return file === "ours" || loaded === "ours" ? "ours" : "none";
  };
  for (const label of labels(s)) {
    if (planned.some((service) => service.label === label)) continue;
    const first = ask(label);
    const answer = first !== "none" || !had ? first : await withServiceLock(label, launchd(s), () => ask(label));
    if (answer !== "none") return answer;
  }
  return "none";
}

/** "paired": a pair completed after the plan. "changed": a planned service is another one now. A disconnect after the plan only leaves less to remove. It throws when it cannot check the device file. */
export async function pairedSince(s: System, plan: ReturnType<typeof bridgeState>): Promise<"no" | "paired" | "changed" | "unknown"> {
  if (s.platform !== "darwin") return "no";
  const device = deviceFile(s);
  if (device === "unreadable" || plan.device === "unreadable") throw new Error("Warden cannot read the bridge device file.");
  if (device !== "absent" && !isDeepStrictEqual(device, plan.device)) return "paired";
  // stopServices checks each planned service again, under the lock of its label.
  if (plan.services.some((service) => !isPlannedBridge(service, launchd(s)))) return "changed";
  const now = await bridgeService(s, plan.services);
  return now === "ours" ? "paired" : now === "none" ? "no" : "unknown";
}

/**
 * Keeps a bridge from a start until the release, or gives the reason why the data and the program must stay. A start needs the
 * pair lock. Each error is a reason too: it cannot prove that no process needs the files. removeData removes the token before the locks.
 */
export function holdBridge(s: System): { release(): void } | string {
  const none = { release: () => {} };
  if (s.platform !== "darwin") return none;
  const why = (error: unknown) => (error as Error).message.replace(/\.$/, "");
  let lock: BridgeLock | undefined;
  try {
    if (!stat(s.layout.data)) return none;
    // The folder can be behind a link that goes away. A link to nothing has no bridge.
    let data: string;
    try { data = realpathSync.native(s.layout.data); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return none; throw error; }
    const files = bridgeFiles(data);
    if (!stat(files.dir)) return none;
    const started = (pid: number) => s.processes.started(pid);
    lock = takePairLock(files, started);
    const daemon = runningDaemon(files, started);
    if (daemon === null) return lock;
    const held = lock;
    lock = undefined;
    held.release();
    return `the bridge process ${daemon} still runs`;
  } catch (error) {
    if (lock) releaseAfter(lock, error);
    if (error instanceof BridgeBusyError) return "another warden bridge command runs";
    return `Warden cannot verify that no bridge process runs: ${why(error)}`;
  }
}

/** The process of the bridge of this Warden folder. Another folder can use the same program, so only the daemon lock tells. A damaged lock names no process. */
function bridgeProcess(s: System): number | null {
  if (s.platform !== "darwin") return null;
  try { return runningDaemon(bridgeFiles(s.layout.data), (pid) => s.processes.started(pid)); } catch { return null; }
}

export function processes(s: System): Map<number, string> {
  const { cli, reader, proxy, funnel } = s.layout;
  const matches = new Map<number, string>();
  const bridge = bridgeProcess(s);
  for (const line of s.processes.list().split("\n")) {
    const row = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!row) continue;
    const pid = Number(row[1]);
    if (pid <= 1 || pid === s.pid || pid === s.ppid || !Number.isSafeInteger(pid)) continue;
    const args = row[2]!;
    const script = args.replace(/^(?:\/\S*\/)?node\s+/, "");
    const starts = (cmd: string, path: string) => cmd === path || cmd.startsWith(path + " ");
    if (starts(args, reader) || (script !== args && [cli + " service serve", cli + " web serve", ...(pid === bridge ? [cli + " bridge start"] : []), proxy, funnel]
      .some(path => starts(script, path)))) matches.set(pid, args);
  }
  return matches;
}

export async function stopProcesses(s: System, planned: Map<number, string>, report: Report): Promise<void> {
  if (!planned.size) return;
  const live = processes(s);
  const sent = new Map<number, string>();
  for (const [pid, args] of planned) {
    if (live.get(pid) !== args) continue;
    try {
      s.processes.kill(pid, "SIGTERM");
      sent.set(pid, args);
      report.out(`Sent SIGTERM to ${pid}.`);
    } catch { report.fail(`Could not send SIGTERM to ${pid}.`); }
  }
  if (!sent.size) return;
  await s.processes.sleep(5000);
  const remaining = processes(s);
  for (const [pid, args] of sent) {
    if (remaining.get(pid) !== args) continue;
    try {
      s.processes.kill(pid, "SIGKILL");
      report.out(`Sent SIGKILL to ${pid}.`);
    } catch { report.fail(`Could not send SIGKILL to ${pid}.`); }
  }
}
