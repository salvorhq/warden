/**
 * Pure logic for the interactive "warden setup": OS detection, Node checks, step selection and answers.
 * No function here reads the disk or runs a command, so tests can call each one directly. (node:path only joins strings.)
 */

import { resolve as pathResolve } from "node:path";

export const MIN_NODE_MAJOR = 24;

export type OsKind = "macos" | "linux" | "other";
export interface OsInfo {
  kind: OsKind;
  /** ID from /etc/os-release, such as "arch" or "ubuntu". Empty on macOS. */
  distro: string;
  /** ID_LIKE from /etc/os-release, split on spaces. */
  like: string[];
  /** Arch Linux or a distro based on it, such as Omarchy. */
  arch: boolean;
}

/** Parse /etc/os-release (KEY=value lines, values may use quotes). */
export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at < 1) continue;
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]!)) value = value.slice(1, -1);
    out[line.slice(0, at)] = value;
  }
  return out;
}

export function detectOs(platform: string, osRelease = ""): OsInfo {
  if (platform === "darwin") return { kind: "macos", distro: "", like: [], arch: false };
  if (platform !== "linux") return { kind: "other", distro: "", like: [], arch: false };
  const fields = parseOsRelease(osRelease);
  const distro = (fields.ID ?? "").toLowerCase();
  const like = (fields.ID_LIKE ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return { kind: "linux", distro, like, arch: distro === "arch" || like.includes("arch") };
}

/** The major version of a Node version string such as "v24.3.0" or "24.3.0". NaN when it does not parse. */
export function nodeMajor(version: string): number {
  const match = /^v?(\d+)\./.exec(version.trim());
  return match ? Number(match[1]) : Number.NaN;
}

export function nodeSuitable(version: string): boolean {
  return nodeMajor(version) >= MIN_NODE_MAJOR;
}

export const STEPS = [
  { id: "node", title: "Node.js" },
  { id: "home", title: "Data location" },
  { id: "services", title: "Background services" },
  { id: "connect", title: "Connect sources" },
  { id: "agent", title: "First agent token" },
  { id: "dashboard", title: "Dashboard" },
] as const;
export type StepId = (typeof STEPS)[number]["id"];

/** Parse --skip values. Each value can hold several names or numbers, split on commas. */
export function parseSkip(values: readonly string[]): Set<StepId> {
  const out = new Set<StepId>();
  for (const value of values.flatMap((v) => v.split(",")).map((v) => v.trim().toLowerCase()).filter(Boolean)) {
    const byNumber = /^\d+$/.test(value) ? STEPS[Number(value) - 1] : undefined;
    const step = byNumber ?? STEPS.find((s) => s.id === value);
    if (!step) throw new Error(`Unknown setup step "${value}". Use one of: ${STEPS.map((s) => s.id).join(", ")} (or 1 to ${STEPS.length}).`);
    out.add(step.id);
  }
  return out;
}

export type Choice = "do" | "skip" | "quit";

/** The answer to "do, skip or quit". An empty answer takes the default. Anything else unknown gives null. */
export function parseChoice(answer: string, fallback: Choice): Choice | null {
  const a = answer.trim().toLowerCase();
  if (!a) return fallback;
  if (["d", "do", "y", "yes"].includes(a)) return "do";
  if (["s", "skip", "n", "no"].includes(a)) return "skip";
  if (["q", "quit", "exit"].includes(a)) return "quit";
  return null;
}

/** A yes or no answer. An empty answer takes the default. Anything else unknown gives null. */
export function parseYesNo(answer: string, fallback: boolean): boolean | null {
  const a = answer.trim().toLowerCase();
  if (!a) return fallback;
  if (["y", "yes"].includes(a)) return true;
  if (["n", "no"].includes(a)) return false;
  return null;
}

/** A step that is already complete defaults to skip. A step with work left defaults to do. */
export function defaultChoice(complete: boolean): Choice {
  return complete ? "skip" : "do";
}

/** The options that select the older scripted setup. Each of them existed before the interactive flow. */
export const SCRIPTED_FLAGS = [
  "name", "agent", "api-key-file", "funnel-port", "no-install", "no-service", "no-prompt", "replace-command",
  "owner-approval", "bin-dir", "client-rules", "port", "alias", "no-tailscale",
] as const;

export interface ModeInput {
  flags: Record<string, unknown>;
  stdinTty: boolean;
  stdoutTty: boolean;
}

/**
 * Choose the setup mode. --interactive, --defaults or --skip always selects the interactive flow. --no-interactive and any
 * scripted flag keep the older flow, so scripts that call setup today behave as before. With no flags, a terminal
 * gets the interactive flow and anything else gets the older flow.
 */
export function setupMode({ flags, stdinTty, stdoutTty }: ModeInput): "interactive" | "scripted" {
  if (flags.interactive || flags.defaults || (Array.isArray(flags.skip) && flags.skip.length)) return "interactive";
  if (flags["no-interactive"]) return "scripted";
  if (SCRIPTED_FLAGS.some((f) => flags[f] !== undefined)) return "scripted";
  return stdinTty && stdoutTty ? "interactive" : "scripted";
}

/** True for a package install (npm install -g): compiled code is present and the TypeScript source is not. */
export function isPackagedInstall(has: { src: boolean; distCli: boolean }): boolean {
  return has.distCli && !has.src;
}

/**
 * The data folder from an answer to the step 2 question. An empty answer keeps the default. "~" and "~/" expand to the
 * user's home folder. A relative path resolves against the current folder. The result is absolute, without a trailing slash.
 */
export function resolveHomeInput(answer: string, ctx: { cwd: string; userHome: string; fallback: string }): string {
  const a = answer.trim();
  if (!a) return pathResolve(ctx.fallback);
  if (a === "~") return pathResolve(ctx.userHome);
  if (a.startsWith("~/")) return pathResolve(ctx.userHome, a.slice(2));
  return pathResolve(ctx.cwd, a);
}

/** What the disk says about a candidate data folder. src/setup/home.ts collects it. */
export interface HomeFacts {
  path: string;
  kind: "missing" | "dir" | "file";
  /** The names in the folder, when it is a folder. */
  entries: string[];
  hasConfig: boolean;
  writable: boolean;
  /** For a missing folder: the nearest part of the path that exists. */
  ancestor?: { path: string; kind: "dir" | "file"; writable: boolean };
}

export type HomeVerdict =
  | { kind: "error"; message: string }
  /** The folder holds a Warden install. Setup reuses it and does not change its config. */
  | { kind: "reuse" }
  /** The folder holds other files. The owner must confirm. */
  | { kind: "confirm"; message: string }
  /** A new or empty folder. */
  | { kind: "new" };

/** Files that do not make a folder "non-empty". */
const IGNORED_ENTRIES = new Set([".DS_Store"]);

export function judgeHome(f: HomeFacts): HomeVerdict {
  if (f.kind === "file") return { kind: "error", message: `${f.path} is a file, not a folder.` };
  if (f.kind === "dir") {
    if (f.hasConfig) return { kind: "reuse" };
    if (!f.writable) return { kind: "error", message: `${f.path} is not writable.` };
    const other = f.entries.filter((e) => !IGNORED_ENTRIES.has(e));
    if (other.length) return { kind: "confirm", message: `${f.path} is not empty (${other.length} item${other.length === 1 ? "" : "s"}) and holds no Warden config.` };
    return { kind: "new" };
  }
  const up = f.ancestor;
  if (!up) return { kind: "error", message: `Setup cannot create ${f.path}.` };
  if (up.kind === "file") return { kind: "error", message: `Setup cannot create ${f.path}: ${up.path} is a file.` };
  if (!up.writable) return { kind: "error", message: `Setup cannot create ${f.path}: ${up.path} is not writable.` };
  return { kind: "new" };
}

/** The line for a shell profile that selects this data folder. Double quotes, with ", \, $ and ` escaped. */
export function shellExportLine(home: string): string {
  return `export WARDEN_HOME="${home.replace(/(["\\$`])/g, "\\$1")}"`;
}
