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

/**
 * The step names for --skip. The redesigned setup shows five numbered steps ([1/5] to [5/5]) across install.sh and
 * setup. The names stay as before, so scripts that pass --skip keep working. "connect" skips the optional sources at the
 * end. "dashboard" keeps the dashboard service as it is.
 */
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

/** The old --skip numbers (1 to 6) keep their old meaning. Return a deprecation note when a --skip value uses one. */
export function skipNumberNote(values: readonly string[]): string | undefined {
  const numbers = values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter((v) => /^\d+$/.test(v));
  if (!numbers.length) return undefined;
  const meaning = numbers.map((n) => `${n} means ${STEPS[Number(n) - 1]?.id ?? "?"}`);
  return `Note: --skip with a number is deprecated. The numbers keep their old meaning (${meaning.join(", ")}). Use the step names instead: ${STEPS.map((s) => s.id).join(", ")}.`;
}

/** A yes or no answer. An empty answer takes the default. Anything else unknown gives null. */
export function parseYesNo(answer: string, fallback: boolean): boolean | null {
  const a = answer.trim().toLowerCase();
  if (!a) return fallback;
  if (["y", "yes"].includes(a)) return true;
  if (["n", "no"].includes(a)) return false;
  return null;
}

/** The options that select the older scripted setup. Each of them existed before the interactive flow. */
export const SCRIPTED_FLAGS = [
  "name", "agent", "api-key-file", "funnel-port", "no-install", "no-service", "no-prompt", "replace-command",
  "owner-approval", "bin-dir", "client-rules", "port", "alias", "no-tailscale",
] as const;

/** The options of the redesigned setup. Each of them selects the interactive flow, as --skip does. */
export const INTERACTIVE_FLAGS = [
  "use-shell-key", "connect", "google-address", "linger", "no-linger", "dashboard", "no-dashboard", "after-install", "no-path-edit",
] as const;

export interface ModeInput {
  flags: Record<string, unknown>;
  stdinTty: boolean;
  stdoutTty: boolean;
}

/**
 * Choose the setup mode. --no-interactive always wins. Then --interactive, --defaults, --skip or a flag of the redesigned setup selects the
 * interactive flow. Any scripted flag alone keeps the older flow, so scripts that call setup today behave as before. With no flags, a terminal
 * gets the interactive flow and anything else gets the older flow.
 */
export function setupMode({ flags, stdinTty, stdoutTty }: ModeInput): "interactive" | "scripted" {
  if (flags["no-interactive"] || flags["non-interactive"]) return "scripted";
  if (flags.interactive || flags.defaults || (Array.isArray(flags.skip) && flags.skip.length)) return "interactive";
  if (INTERACTIVE_FLAGS.some((f) => flags[f] !== undefined)) return "interactive";
  if (SCRIPTED_FLAGS.some((f) => flags[f] !== undefined)) return "scripted";
  return stdinTty && stdoutTty ? "interactive" : "scripted";
}

/** The parts to skip in both setups: --skip, and --no-service in every combination of flags. */
export function skippedSteps(flags: Record<string, unknown>): Set<StepId> {
  const skip = parseSkip(Array.isArray(flags.skip) ? flags.skip as string[] : []);
  if (flags["no-service"]) skip.add("services");
  return skip;
}

/** The scripted setup asks nothing about these and does not do them. The owner must know that a flag had no effect. */
export function scriptedNote(flags: Record<string, unknown>): string | undefined {
  const unused = ["connect", "google-address", "linger", "no-linger", "no-path-edit", "dashboard"].filter((f) => flags[f] !== undefined).map((f) => `--${f}`);
  if (parseSkip(Array.isArray(flags.skip) ? flags.skip as string[] : []).has("home")) unused.push("--skip home");
  if (!unused.length) return undefined;
  return `Note: the scripted setup does not use ${unused.join(", ")}.${flags.connect === undefined ? "" : " Connect a source later with warden google connect, warden granola connect, warden notion connect or warden superlist connect."}`;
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

/** A value for a POSIX shell: single quotes keep every character, also two spaces in a row. */
export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** A warden command to copy. home: the data folder when it is not the default. Without it, the command would use another install. */
export const wardenCommand = (args: string, home?: string): string => `${home === undefined ? "" : `WARDEN_HOME=${shellQuote(home)} `}warden ${args}`;

/** The line for a shell profile that selects this data folder. Double quotes, with ", \, $ and ` escaped. */
export function shellExportLine(home: string): string {
  return `export WARDEN_HOME="${home.replace(/(["\\$`])/g, "\\$1")}"`;
}

export interface ProfileTarget { shell: "bash" | "zsh" | "fish"; file: string }

/** The login shell's profile file. Only bash, zsh and fish are known. */
export function profileTarget(shellPath: string | undefined): ProfileTarget | undefined {
  const name = (shellPath ?? "").split("/").pop();
  if (name === "bash") return { shell: "bash", file: ".bashrc" };
  if (name === "zsh") return { shell: "zsh", file: ".zshrc" };
  if (name === "fish") return { shell: "fish", file: ".config/fish/config.fish" };
  return undefined;
}

/**
 * The line to add to the profile for a line such as: export PATH="$HOME/.local/bin:$PATH".
 * fish uses fish_add_path. Other lines stay as they are.
 */
export function profileLineFor(line: string, shell: ProfileTarget["shell"]): string {
  const m = /^export PATH="(.+):\$PATH"$/.exec(line.trim());
  if (shell === "fish" && m) return `fish_add_path ${m[1]!}`;
  return line.trim();
}

/** The number of progress steps across install.sh and setup: Node.js, the package, the data folder, the service, the token. */
export const PROGRESS_TOTAL = 5;

/** "[3/5] Setting up your data folder..." */
export function progress(step: number, text: string): string {
  return `[${step}/${PROGRESS_TOTAL}] ${text}...`;
}

/**
 * The OpenRouter API key for the screen: never more than the last 4 characters. A key shorter than 5 characters
 * shows no characters at all.
 */
export function maskKey(key: string): string {
  const k = key.trim();
  return k.length < 5 ? "****" : `****${k.slice(-4)}`;
}

/** The full name from a passwd line (name:pw:uid:gid:gecos:home:shell). The gecos field can hold more parts after commas. */
export function gecosName(passwdLine: string): string {
  const gecos = passwdLine.split(":")[4] ?? "";
  return gecos.split(",")[0]!.trim();
}

/**
 * The default owner name: the full name of the account (macOS: "id -F", Linux: the gecos field), or else the user name.
 * The caller reads the system facts. An empty fact counts as missing.
 */
export function ownerNameDefault(facts: { fullName?: string | null; username: string }): string {
  const full = facts.fullName?.trim();
  return full ? full : facts.username.trim();
}

/** Where the OpenRouter API key comes from, or why there is none. */
export type KeyPlan =
  | { kind: "saved" }
  | { kind: "file"; path: string }
  /** The shell has OPENROUTER_API_KEY. Setup shows it masked and asks before it saves it. */
  | { kind: "shell"; masked: string }
  | { kind: "ask" };

export function keyPlan(facts: { saved: boolean; file?: string; shellKey?: string }): KeyPlan {
  if (facts.saved) return { kind: "saved" };
  if (facts.file) return { kind: "file", path: facts.file };
  if (facts.shellKey?.trim()) return { kind: "shell", masked: maskKey(facts.shellKey) };
  return { kind: "ask" };
}

export type ServiceAction =
  /** Write the service file and start it. */
  | "install-and-start"
  /** Write the service file. Do not start it (launchd: no bootstrap; systemd: no enable, no start). */
  | "install-only"
  /** Nothing to do: it runs, or it waits for the API key. */
  | "none"
  /** Another install owns the label. */
  | "refuse";

/**
 * The decision for one background service. The server needs the OpenRouter API key, so without a key it is installed
 * but not started. A service that is already ours and running stays as it is.
 */
export function serviceAction(s: { owner: "free" | "ours" | "other"; running: boolean; needsKey: boolean; hasKey: boolean }): ServiceAction {
  if (s.owner === "other") return "refuse";
  const mayStart = !s.needsKey || s.hasKey;
  if (s.owner === "ours") {
    if (s.running) return "none";
    return mayStart ? "install-and-start" : "none";
  }
  return mayStart ? "install-and-start" : "install-only";
}

/** The optional sources at the end of setup. WhatsApp is macOS only. */
export interface Source { id: "google" | "granola" | "notion" | "superlist" | "whatsapp"; label: string }

export function sourceList(os: OsKind, readerBuilt: boolean): Source[] {
  const list: Source[] = [{ id: "google", label: "Google" }, { id: "granola", label: "Granola" }, { id: "notion", label: "Notion" }, { id: "superlist", label: "Superlist" }];
  if (os === "macos") list.push({ id: "whatsapp", label: readerBuilt ? "WhatsApp" : "WhatsApp (builds a reader, needs Rust, takes a few minutes)" });
  return list;
}

/**
 * The sources in the order of their numbers in `--connect`. The order of the menu does not matter here, and the numbers are the
 * same on each OS. Add a new source at the end: a setup command that uses a number must keep its meaning.
 */
const CONNECT_NUMBERS: readonly Source[] = [{ id: "google", label: "Google" }, { id: "granola", label: "Granola" }, { id: "notion", label: "Notion" },
  { id: "whatsapp", label: "WhatsApp" }, { id: "superlist", label: "Superlist" }];
/** Every source for `--connect`. A source that this computer offers comes from `offered`. */
export const connectSources = (offered: readonly Source[]): Source[] => CONNECT_NUMBERS.map((source) => offered.find((s) => s.id === source.id) ?? source);

/**
 * The answer to "Which ones?": numbers or names, split on spaces or commas. Empty means none. An unknown entry gives null,
 * so setup can ask again. Duplicates count once, in list order.
 */
export function parseSourcePicks(answer: string, list: readonly Source[]): Source[] | null {
  const words = answer.toLowerCase().split(/[\s,]+/).filter(Boolean);
  const picked = new Set<Source["id"]>();
  for (const word of words) {
    const byNumber = /^\d+$/.test(word) ? list[Number(word) - 1] : undefined;
    const source = byNumber ?? list.find((s) => s.id === word);
    if (!source) return null;
    picked.add(source.id);
  }
  return list.filter((s) => picked.has(s.id));
}

/** The header above the grouped questions. */
export function questionsHeader(count: number): string {
  const words = ["One quick question:", "Two quick questions:", "Three quick questions:", "Four quick questions:"];
  return words[count - 1] ?? "A few quick questions:";
}

/** The Account ID for a Google address, as the old prompt suggested it. An ID starts with a letter or a digit. */
export function googleAccountId(address: string): string {
  return (address.split("@")[0] ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+/, "").slice(0, 32);
}

/** The note about Linux in the installer output and the docs. */
export const LINUX_NOTE = "Warden on Linux is new. Please report problems at https://github.com/salvorhq/warden/issues.";
