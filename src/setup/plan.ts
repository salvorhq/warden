/**
 * Pure logic for the interactive "warden setup": OS detection, Node checks, step selection and answers.
 * No function here reads the disk or runs a command, so tests can call each one directly.
 */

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
  "owner-approval", "bin-dir", "client-rules", "port",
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
