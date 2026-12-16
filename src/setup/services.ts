import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** One background service: a launchd agent on macOS, a systemd user unit on Linux. */
export interface ServiceSpec {
  label: string;
  args: string[];
  /** The Warden runtime home. It also marks which install owns the service. */
  home: string;
  /** WARDEN_SERVICE_PREFIX, or empty for the default. */
  prefix: string;
  /** The working directory: the repo or the package folder. */
  cwd: string;
  keepAlive: boolean;
  /** launchd only: run every N seconds. */
  interval?: number;
  pathEnv?: string;
}

const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const privateWrite = (path: string, content: string) => { writeFileSync(path, content, { mode: 0o600 }); chmodSync(path, 0o600); };
const DEFAULT_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

function serviceEnv(spec: ServiceSpec): Record<string, string> {
  return { WARDEN_HOME: spec.home, ...(spec.prefix ? { WARDEN_SERVICE_PREFIX: spec.prefix } : {}), PATH: spec.pathEnv ?? process.env.PATH ?? DEFAULT_PATH };
}

export function launchdPlistPath(label: string, home = homedir()): string {
  return join(home, "Library", "LaunchAgents", label + ".plist");
}

export function launchdPlist(spec: ServiceSpec, log: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${spec.label}</string>
<key>ProgramArguments</key><array>${spec.args.map((a) => `<string>${xml(a)}</string>`).join("")}</array>
<key>WorkingDirectory</key><string>${xml(spec.cwd)}</string>
<key>EnvironmentVariables</key><dict>${Object.entries(serviceEnv(spec)).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join("")}</dict>
<key>RunAtLoad</key><true/><key>Umask</key><integer>63</integer>
${spec.keepAlive ? "<key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>" : ""}
${spec.interval ? `<key>StartInterval</key><integer>${spec.interval}</integer>` : ""}
<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>\n`;
}

/** The marker that ties a launchd file to one WARDEN_HOME. */
const launchdOwner = (home: string) => `<key>WARDEN_HOME</key><string>${xml(home)}</string>`;

/** "free": no file yet. "ours": the file names this WARDEN_HOME. "other": another install owns it. */
export type Ownership = "free" | "ours" | "other";

export function launchdOwnership(label: string, home: string, userHome = homedir()): Ownership {
  const path = launchdPlistPath(label, userHome);
  if (!existsSync(path)) return "free";
  return readFileSync(path, "utf8").includes(launchdOwner(home)) ? "ours" : "other";
}

function prepareLog(spec: ServiceSpec): string {
  const logs = join(spec.home, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const log = join(logs, spec.label + ".log");
  if (!existsSync(log)) privateWrite(log, "");
  return log;
}

/** Write and load a launchd agent. This is the same code that setup used before the interactive flow. */
export async function installLaunchdService(spec: ServiceSpec): Promise<void> {
  const folder = join(homedir(), "Library", "LaunchAgents");
  mkdirSync(folder, { recursive: true });
  const log = prepareLog(spec);
  const path = launchdPlistPath(spec.label);
  // never replace a service that another install owns, for example a second checkout beside the live one.
  if (launchdOwnership(spec.label, spec.home) === "other") {
    throw new Error(`${spec.label} belongs to another Warden install. Set WARDEN_SERVICE_PREFIX for a second install.`);
  }
  privateWrite(path, launchdPlist(spec, log));
  const lint = spawnSync("plutil", ["-lint", path], { stdio: "inherit" });
  if (lint.status !== 0) throw new Error("plutil failed.");
  const domain = `gui/${process.getuid!()}`;
  spawnSync("launchctl", ["bootout", `${domain}/${spec.label}`], { stdio: "ignore" });
  // launchd can return from bootout before the old job has finished removal.
  for (let attempt = 0; attempt < 20; attempt++) {
    const started = spawnSync("launchctl", ["bootstrap", domain, path], { encoding: "utf8" });
    if (started.status === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`launchd could not load ${spec.label}. Use launchctl print ${domain}/${spec.label} to inspect it.`);
}

// Linux: systemd user units. UNTESTED on a real Linux system. The unit text has unit tests only.

export function systemdUnitPath(label: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const config = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(config, "systemd", "user", label + ".service");
}

/** Quote one word for a systemd unit. % starts a specifier in systemd, so it doubles. */
export function systemdQuote(word: string): string {
  return '"' + word.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%") + '"';
}

export function systemdUnit(spec: ServiceSpec, log: string): string {
  const env = Object.entries(serviceEnv(spec)).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`);
  return [
    "[Unit]",
    `Description=Warden ${spec.label}`,
    "After=network-online.target",
    "",
    "[Service]",
    `ExecStart=${spec.args.map(systemdQuote).join(" ")}`,
    `WorkingDirectory=${spec.cwd.replaceAll("%", "%%")}`,
    ...env,
    "UMask=0077",
    spec.keepAlive ? "Restart=always" : "Restart=no",
    "RestartSec=10",
    `StandardOutput=append:${log.replaceAll("%", "%%")}`,
    `StandardError=append:${log.replaceAll("%", "%%")}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

const systemdOwner = (home: string) => `Environment=${systemdQuote(`WARDEN_HOME=${home}`)}`;

export function systemdOwnership(label: string, home: string, env: NodeJS.ProcessEnv = process.env, userHome = homedir()): Ownership {
  const path = systemdUnitPath(label, env, userHome);
  if (!existsSync(path)) return "free";
  return readFileSync(path, "utf8").split("\n").includes(systemdOwner(home)) ? "ours" : "other";
}

/** Write a systemd user unit, then enable and start it. UNTESTED on Linux. */
export function installSystemdService(spec: ServiceSpec): void {
  const path = systemdUnitPath(spec.label);
  if (systemdOwnership(spec.label, spec.home) === "other") {
    throw new Error(`${spec.label} belongs to another Warden install. Set WARDEN_SERVICE_PREFIX for a second install.`);
  }
  const log = prepareLog(spec);
  mkdirSync(join(path, ".."), { recursive: true });
  privateWrite(path, systemdUnit(spec, log));
  const run = (args: string[]) => {
    const result = spawnSync("systemctl", ["--user", ...args], { stdio: "inherit" });
    if (result.error || result.status !== 0) throw new Error(`systemctl --user ${args.join(" ")} failed.`);
  };
  run(["daemon-reload"]);
  run(["enable", spec.label + ".service"]);
  // restart also starts a unit that is not running yet, and picks up a changed unit file.
  run(["restart", spec.label + ".service"]);
}
