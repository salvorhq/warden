import { readFileSync, readlinkSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { stat, type System } from "./ports.js";
import { shellPath } from "./redact.js";
import type { Report } from "./services.js";

const pkg = "@salvorhq/warden";
const suffix = "/lib/node_modules/" + pkg;

function ownCommand(s: System, path: string): boolean {
  const entry = stat(path);
  if (entry?.isSymbolicLink()) {
    const target = resolve(dirname(path), readlinkSync(path));
    return target.includes(`/${pkg}/`) || target === s.layout.cli;
  }
  return !!entry?.isFile() && readFileSync(path, "utf8").split(/\r?\n/).includes("# Warden MCP command");
}

export function program(s: System, kept: string[], failures: string[], warnings: string[],
  canChange: (path: string, recursive?: boolean) => boolean) {
  const { root, command } = s.layout;
  const real = stat(root) ? realpathSync.native(root) : root;
  const configured = s.env.npm_config_prefix;
  const global = configured && isAbsolute(configured) ? configured : s.layout.nodePrefix;
  const known = isAbsolute(global) && !/[\r\n]/.test(global);
  if (!known) warnings.push("Warning: the default npm prefix is not an absolute path.");
  const prefixes = new Map<string, { args: string[]; display: string }>();
  const bins = new Set([command]);
  const add = (prefix: string, defaultPrefix: boolean) => {
    try {
      const dir = join(prefix, suffix);
      if (!stat(dir)) return;
      const bin = join(prefix, "bin/warden");
      if (!canChange(dir, true) || !canChange(bin)) return;
      const key = realpathSync.native(prefix);
      bins.add(bin);
      if (!defaultPrefix && prefixes.has(key)) return;
      const option = defaultPrefix ? [] : ["--prefix", prefix];
      const shown = defaultPrefix ? "" : ` --prefix ${shellPath(prefix, s.home)}`;
      prefixes.set(key, { args: ["uninstall", "-g", ...option, pkg], display: `npm uninstall -g${shown} ${pkg}` });
    } catch { failures.push(`Cannot inspect the npm prefix ${prefix}.`); }
  };
  if (real.endsWith(suffix)) {
    const prefix = real.slice(0, -suffix.length) || "/";
    const original = root.slice(0, -suffix.length) || "/";
    // Keep the user's spelling of the prefix when only a parent is a symlink.
    add(root.endsWith(suffix) && realpathSync.native(original) === prefix ? original : prefix, false);
  } else kept.push(`Git checkout ${root}`);
  if (known) add(global, true);
  add(join(s.home, ".local"), false);
  const commands: string[] = [];
  for (const path of bins) {
    try {
      if (!stat(path) || !canChange(path)) continue;
      if (ownCommand(s, path)) commands.push(path);
      else kept.push(`${path} is not a Warden command.`);
    } catch { failures.push(`Cannot inspect ${path}.`); }
  }
  for (const path of [command + "-map", command + ".previous-link"]) {
    try { if (stat(path)) kept.push(path); }
    catch { failures.push(`Cannot inspect ${path}.`); }
  }
  return { packages: [...prefixes.values()], commands };
}

export function removeProgram(s: System, plan: ReturnType<typeof program>, report: Report) {
  for (const { args, display } of plan.packages) {
    if (s.run("npm", args).status !== 0) report.fail(`npm failed. Run by hand: ${display}`);
    else report.out(`Completed: ${display}`);
  }
  for (const path of plan.commands) {
    try {
      if (stat(path)) {
        if (!ownCommand(s, path)) { report.out(`Kept changed command ${path}`); continue; }
        unlinkSync(path);
      }
      report.out(`Removed ${path}`);
    } catch { report.fail(`Could not remove ${path}.`); }
  }
  for (const dir of new Set(s.env.PATH?.split(":"))) {
    const path = resolve(dir, "warden");
    try {
      if (stat(path)) report.out(`Warning: another warden command remains on PATH at ${path}`);
    } catch { report.out(`Warning: could not check ${path}`); }
  }
}
