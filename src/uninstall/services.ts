import { readdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { serviceLabel } from "../config.js";
import { launchdOwnership, launchdPlistPath, systemdOwnership, systemdQuote, systemdUnitPath, xml } from "../setup/services.js";
import { regularTarget, stat, type System } from "./ports.js";

interface Service { label: string; path: string }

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

export function services(s: System, kept: string[], failures: string[]) {
  const mac = s.platform === "darwin";
  const names = mac ? ["whatsapp", "server", "web", "proxy", "funnel", "reboot-check", "memory"] : ["server", "web"];
  const owned: Service[] = [];
  let skip = false;
  for (const name of names) {
    const label = serviceLabel(name, s.env);
    const path = mac ? launchdPlistPath(label, s.home) : systemdUnitPath(label, s.env, s.home);
    try {
      if (!mac && stat(path + ".d")) kept.push(path + ".d (systemd drop-in)");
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

export function stopServices(s: System, plan: ReturnType<typeof services>, report: Report): boolean {
  let skip = plan.skip;
  const systemctl = (...args: string[]) => {
    if (s.run("systemctl", ["--user", ...args]).status !== 0) {
      report.fail(`Warning: systemctl failed. Run later: systemctl --user ${args.join(" ")}`);
    }
  };
  for (const service of plan.owned) {
    const { label, path } = service;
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
        return true;
      }
    } catch {
      report.fail("Could not check other service files for the same program.");
      return true;
    }
  }
  return skip;
}

export function processes(s: System): Map<number, string> {
  const { cli, reader, proxy, funnel } = s.layout;
  const matches = new Map<number, string>();
  for (const line of s.processes.list().split("\n")) {
    const row = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!row) continue;
    const pid = Number(row[1]);
    if (pid <= 1 || pid === s.pid || pid === s.ppid || !Number.isSafeInteger(pid)) continue;
    const args = row[2]!;
    const script = args.replace(/^(?:\/\S*\/)?node\s+/, "");
    const starts = (cmd: string, path: string) => cmd === path || cmd.startsWith(path + " ");
    if (starts(args, reader) || (script !== args && [cli + " service serve", cli + " web serve", proxy, funnel]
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
