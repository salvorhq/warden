import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateWrite } from "../token-files.js";
import { sameNode } from "../node-path.js";

/** the launchd service of the memory watcher. Only the owner runs install, after the merge. */

export const MEMORY_LABEL = "dev.warden.memory";
export const TEMPLATE_PATH = fileURLToPath(new URL("../../scripts/launchd/dev.warden.memory.plist", import.meta.url));

export interface ServicePaths {
  /** The node binary. */
  node: string;
  /** The Warden repo. dist/cli.js must exist. */
  repo: string;
  wardenHome: string;
  /** The user home folder: the plist goes to ~/Library/LaunchAgents. */
  home: string;
  pathEnv: string;
}

export type Runner = (command: string, args: string[]) => { status: number | null };
/** A runner that also returns the output. Tests pass a fake. */
export type Reader = (command: string, args: string[]) => { status: number | null; stdout: string | null };

const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export const plistPath = (home: string) => join(home, "Library", "LaunchAgents", `${MEMORY_LABEL}.plist`);
export const logPath = (wardenHome: string) => join(wardenHome, "logs", `${MEMORY_LABEL}.log`);

/** The plist from the template, with the same layout as dev.warden.server (setup.mjs). */
export function memoryPlist(p: ServicePaths): string {
  const values: Record<string, string> = {
    NODE: p.node, CLI: join(p.repo, "dist", "cli.js"), REPO: p.repo, WARDEN_HOME: p.wardenHome, PATH: p.pathEnv, LOG: logPath(p.wardenHome),
  };
  const template = readFileSync(TEMPLATE_PATH, "utf8").replace(/^<!-- template for the Warden memory watcher.*-->\n/m, "");
  return template.replace(/@@([A-Z_]+)@@/g, (_m, key: string) => {
    if (!(key in values)) throw new Error(`Unknown template value ${key}`);
    return xml(values[key]!);
  });
}

/** Write the plist and load it in the user's launchd domain. Never called by tests with the real runner. */
export async function installMemoryService(p: ServicePaths, run: Runner, uid: number): Promise<string> {
  if (!existsSync(join(p.repo, "dist", "cli.js"))) throw new Error("dist/cli.js is missing. Run npm run build first.");
  const logs = join(p.wardenHome, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const log = logPath(p.wardenHome);
  if (!existsSync(log)) { writeFileSync(log, "", { mode: 0o600 }); chmodSync(log, 0o600); }
  const path = plistPath(p.home);
  mkdirSync(join(p.home, "Library", "LaunchAgents"), { recursive: true });
  privateWrite(path, memoryPlist(p));
  if (run("plutil", ["-lint", path]).status !== 0) throw new Error(`plutil rejected ${path}.`);
  const domain = `gui/${uid}`;
  run("launchctl", ["bootout", `${domain}/${MEMORY_LABEL}`]);
  // launchd can return from bootout before the old job is gone.
  for (let attempt = 0; attempt < 20; attempt++) {
    if (run("launchctl", ["bootstrap", domain, path]).status === 0) return path;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`launchd could not load ${MEMORY_LABEL}. Use launchctl print ${domain}/${MEMORY_LABEL} to inspect it.`);
}

/** Stop the service and remove the plist. The captured memory stays in warden.db. */
export function uninstallMemoryService(home: string, run: Runner, uid: number): boolean {
  const path = plistPath(home);
  run("launchctl", ["bootout", `gui/${uid}/${MEMORY_LABEL}`]);
  if (!existsSync(path)) return false;
  rmSync(path);
  return true;
}

/**
 * One line for "warden service status" and "warden memory status": the launchd state of dev.warden.memory. It only reads
 * (launchctl print). It never loads, starts or stops the job.
 */
export function memoryServiceState(home: string, uid: number, read: Reader): string {
  if (!existsSync(plistPath(home))) return "not installed";
  const current = read("launchctl", ["print", `gui/${uid}/${MEMORY_LABEL}`]);
  const state = current.stdout?.match(/state = ([^\n]+)/)?.[1] ?? "not loaded";
  const pid = current.stdout?.match(/pid = (\d+)/)?.[1];
  return `${state}${pid ? ` (pid ${pid})` : ""}`;
}

/** The node binary in the installed plist, or null when there is no plist. */
export function installedNode(home: string): string | null {
  const path = plistPath(home);
  if (!existsSync(path)) return null;
  const first = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(readFileSync(path, "utf8"))?.[1];
  if (first === undefined) return null;
  return first.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

/** A warning when the installed service runs another node than this Warden (such as after a Homebrew update). */
export function nodeDrift(home: string, node: string): string | null {
  const installed = installedNode(home);
  if (installed === null || sameNode(installed, node)) return null;
  const gone = existsSync(installed) ? "" : " That file is gone.";
  return `The service uses node ${installed}, but this Warden runs on ${node}.${gone} Run warden memory install to update it.`;
}

/**
 * Size-based rotation of the memory log: at maxBytes, log -> log.1 -> log.2 ... up to `keep` files.
 * launchd holds the log open in append mode, so the log is copied and truncated, not renamed.
 * A line written between the copy and the truncate is lost. That is acceptable for this log.
 */
export function rotateLog(path: string, maxBytes = 10 * 1024 * 1024, keep = 3): boolean {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return false;
  }
  if (size < maxBytes) return false;
  rmSync(`${path}.${keep}`, { force: true });
  for (let n = keep - 1; n >= 1; n--) if (existsSync(`${path}.${n}`)) renameSync(`${path}.${n}`, `${path}.${n + 1}`);
  copyFileSync(path, `${path}.1`);
  chmodSync(`${path}.1`, 0o600);
  truncateSync(path, 0);
  return true;
}
