/** Read the disk facts about a candidate data folder. judgeHome in plan.ts decides what they mean. */
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { paths } from "./paths.js";
import type { HomeFacts } from "./plan.js";

/** "~/.config/warden" for a path in the home folder. */
export function tilde(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}

function writable(path: string): boolean {
  try { accessSync(path, constants.W_OK | constants.X_OK); return true; } catch { return false; }
}

function kindOf(path: string): "missing" | "dir" | "file" {
  try { return statSync(path).isDirectory() ? "dir" : "file"; } catch { return "missing"; }
}

/** path must be absolute (resolveHomeInput gives that). */
export function probeHome(path: string): HomeFacts {
  const kind = kindOf(path);
  if (kind === "file") return { path, kind, entries: [], hasConfig: false, writable: false };
  if (kind === "dir") {
    let entries: string[] = [];
    try { entries = readdirSync(path); } catch { /* an unreadable folder counts as not writable below */ }
    return { path, kind, entries, hasConfig: existsSync(paths.config(path)), writable: writable(path) };
  }
  let up = dirname(path);
  while (kindOf(up) === "missing" && dirname(up) !== up) up = dirname(up);
  const upKind = kindOf(up);
  return {
    path, kind, entries: [], hasConfig: false, writable: false,
    ...(upKind === "missing" ? {} : { ancestor: { path: up, kind: upKind, writable: upKind === "dir" && writable(up) } }),
  };
}
