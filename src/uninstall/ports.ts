import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { processStart } from "../process-lock.js";
import { paths } from "../setup/paths.js";

export type Runner = (command: string, args: string[]) => {
  status: number | null; stdout: string; stderr: string;
};

export interface System {
  platform: string;
  interactive: boolean;
  home: string;
  systemTemp: string;
  env: NodeJS.ProcessEnv;
  uid: number;
  username: string;
  pid: number;
  ppid: number;
  layout: {
    nodePrefix: string; data: string; root: string; cli: string; proxy: string; funnel: string; reader: string; command: string;
  };
  run: Runner;
  /** The time between two checks of launchd. Only tests set it. */
  pollMs?: number;
  processes: {
    list(): string;
    /** The start time of a process, or null when it does not run. */
    started(pid: number): string | null;
    kill(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
    sleep(ms: number): Promise<void>;
  };
}

const run: Runner = (command, args) => {
  try {
    const result = spawnSync(command, args, {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, npm_config_logs_max: "0", npm_config_update_notifier: "false" },
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } catch {
    return { status: null, stdout: "", stderr: "" };
  }
};

export function localSystem(interactive: boolean): System {
  return {
    platform: process.platform, interactive, home: homedir(), systemTemp: "/tmp", env: process.env,
    uid: process.getuid!(), username: userInfo().username, pid: process.pid, ppid: process.ppid,
    layout: {
      nodePrefix: dirname(dirname(process.execPath)),
      data: paths.home(), root: paths.packageRoot(), cli: paths.cli(), proxy: paths.funnelProxy(),
      funnel: paths.script("ensure-funnel.mjs"), reader: paths.reader(), command: paths.commandFile(),
    },
    run,
    processes: {
      list() {
        const result = run("ps", ["-Ao", "pid=,args="]);
        if (result.status !== 0) throw new Error("Cannot list processes.");
        return result.stdout;
      },
      started: processStart,
      kill(pid, signal) {
        try { process.kill(pid, signal); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      },
      sleep: (ms) => setTimeout(ms),
    },
  };
}

export const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
export const codexHome = (s: System) => s.env.CODEX_HOME ?? join(s.home, ".codex");

export function regularTarget(path: string): string | undefined {
  try {
    const target = stat(path)?.isSymbolicLink() ? realpathSync.native(path) : path;
    return stat(target)?.isFile() ? target : undefined;
  } catch (error) {
    if (["ENOENT", "ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}
