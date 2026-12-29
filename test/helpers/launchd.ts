/** A launchd that exists only in memory. The plists go to a temporary home folder, and no command of macOS runs. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { bridgeFiles, loadDevice, takeLock, type BridgeLock } from "../../src/bridge/local/device.js";
import { pauseGeneration } from "../../src/bridge/local/policy.js";
import { saveStatus } from "../../src/bridge/local/status.js";
import type { LaunchdHost } from "../../src/setup/bridge-service.js";

/** What launchd keeps in memory. It does not change when somebody edits or deletes the plist. `args`: the arguments of its program. */
export interface FakeJob { state: string; pid: number; env: Record<string, string>; args?: string[]; /** The process holds the daemon lock. */ lock?: BridgeLock | undefined }

const unxml = (s: string) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
/** The environment in a plist, as launchd loads it. */
export function plistEnv(text: string): Record<string, string> {
  const block = /<key>EnvironmentVariables<\/key><dict>(.*?)<\/dict>/s.exec(text)?.[1] ?? "";
  return Object.fromEntries([...block.matchAll(/<key>(.*?)<\/key><string>(.*?)<\/string>/gs)].map((m) => [m[1]!, unxml(m[2]!)]));
}
/** The arguments in a plist, as launchd loads them. */
export const plistArgs = (text: string): string[] => [...(/<key>ProgramArguments<\/key><array>(.*?)<\/array>/s.exec(text)?.[1] ?? "").matchAll(/<string>(.*?)<\/string>/gs)].map((m) => unxml(m[1]!));
/** The text of `launchctl print` for one job. */
export const printed = (target: string, { state, pid, env, args = [] }: Pick<FakeJob, "state" | "pid" | "env" | "args">) => [
  `${target} = {`, `\tstate = ${state}`, "",
  ...(args.length ? [`\tprogram = ${args[0]}`, "\targuments = {", ...args.map((arg) => `\t\t${arg}`), "\t}", ""] : []), "\tenvironment = {", ...Object.entries(env).map(([k, v]) => `\t\t${k} => ${v}`), "\t}", "",
  ...(state === "running" ? [`\tpid = ${pid}`] : []), "}", "",
].join("\n");

const BRIDGE = "dev.warden.bridge";

export function fakeLaunchd(userHome: string) {
  const calls: string[][] = [];
  const detached: string[][] = [];
  const jobs = new Map<string, FakeJob>();
  const folder = join(userHome, "Library", "LaunchAgents");
  const plist = (label = BRIDGE) => join(folder, `${label}.plist`);
  /** The process of a job ends. The job stays loaded. */
  const exit = (label = BRIDGE) => {
    const job = jobs.get(label);
    job?.lock?.release();
    if (job) Object.assign(job, { state: "not running", lock: undefined });
  };
  const load = (label: string, path: string) => {
    const text = readFileSync(path, "utf8");
    const env = plistEnv(text);
    const job: FakeJob = { state: "running", pid: process.pid, env, args: plistArgs(text) };
    jobs.set(label, job);
    // The process of the bridge: it takes the daemon lock and saves its first status.
    if (fake.startup === "ready" && env["WARDEN_BRIDGE_SERVICE"] === "1") {
      const files = bridgeFiles(env["WARDEN_HOME"]!);
      const device = loadDevice(files, env["WARDEN_BRIDGE_ENV"] === "staging");
      if (device) {
        job.lock = takeLock(files);
        saveStatus(files, { deviceId: device.deviceId, pid: job.pid, state: "connecting", lastConnectedAt: null, lastError: null, updatedAt: new Date().toISOString(), lock: job.lock.nonce, pause: pauseGeneration(files) });
      }
    }
    fake.onLoad?.(label);
  };
  const fake = {
    userHome, calls, detached, jobs, plist, exit,
    /** The commands that fail, such as "bootstrap" or "plutil". */
    fail: new Set<string>(),
    /** The answer to `launchctl print`, when it says nothing about the job. */
    printStatus: undefined as number | null | undefined,
    /** ready: the process takes its lock and saves its status. exit: it ends right after its start. silent: it runs and does nothing. */
    startup: "ready" as "ready" | "exit" | "silent",
    /** Runs when launchd gets a new job or loses one. */
    onLoad: undefined as ((label: string) => void) | undefined,
    onUnload: undefined as ((label: string) => void) | undefined,
    text: (label?: string) => readFileSync(plist(label), "utf8"),
    state: (label = BRIDGE) => jobs.get(label)?.state,
    /** The commands that change something, without the queries. */
    changes: () => calls.filter(([cmd, action]) => cmd === "launchctl" && action !== "print").map(([, ...args]) => args.join(" ")),
    /** The owner logs out and in again: launchd forgets each job, then loads each plist that has RunAtLoad true. */
    login() {
      for (const label of jobs.keys()) exit(label);
      jobs.clear();
      for (const name of existsSync(folder) ? readdirSync(folder) : []) {
        const path = join(folder, name);
        if (name.endsWith(".plist") && readFileSync(path, "utf8").includes("<key>RunAtLoad</key><true/>")) load(basename(name, ".plist"), path);
      }
    },
    host: {
      userHome, pollMs: 1,
      run(cmd, args): { status: number | null; stdout: string } {
        calls.push([cmd, ...args]);
        if (cmd === "plutil") return { status: fake.fail.has("plutil") ? 1 : 0, stdout: "" };
        if (cmd !== "launchctl") throw new Error(`Unexpected command: ${cmd}`);
        const [action, target] = args as [string, string];
        const label = action === "bootstrap" ? basename(args[2]!, ".plist") : target.replace(/^gui\/\d+\//, "");
        const job = jobs.get(label);
        if (action === "print") {
          if (fake.printStatus !== undefined) return { status: fake.printStatus, stdout: "" };
          if (!job) return { status: 113, stdout: "" };
          const answer = { status: 0, stdout: printed(target, job) };
          if (fake.startup === "exit") exit(label);
          return answer;
        }
        if (fake.fail.has(action)) return { status: 5, stdout: "" };
        if (action === "bootout") {
          if (!job) return { status: 3, stdout: "" };
          exit(label);
          jobs.delete(label);
          fake.onUnload?.(label);
          return { status: 0, stdout: "" };
        }
        if (action === "bootstrap") { if (job) return { status: 5, stdout: "" }; load(label, args[2]!); return { status: 0, stdout: "" }; }
        throw new Error(`Unexpected launchctl action: ${action}`);
      },
      /** It only records the command. A test runs it later, as a delayed process. */
      detach: (cmd, args) => { if (fake.fail.has("detach")) throw new Error("no process"); detached.push([cmd, ...args]); },
    } as LaunchdHost,
  };
  return fake;
}
