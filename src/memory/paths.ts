import fs from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** the explicit allowlist of memory paths under the home folder. Warden reads nothing outside it. */

export type MemoryTool = "claude-code" | "codex" | "grok-build";
/**
 * rules: written by the owner (CLAUDE.md, rules/, AGENTS.md). notes: auto memory that the tool writes.
 * session: a Codex session transcript (user and assistant text only).
 */
export type MemoryKind = "rules" | "notes" | "session";
export type MemoryRoot =
  | "claude-md" | "claude-rules" | "claude-project-memory" | "claude-agent-memory" | "claude-moved-memory"
  | "codex-agents-md" | "codex-memories" | "codex-memory-db" | "codex-sessions"
  | "grok-agents-md" | "grok-rules" | "grok-memory" | "grok-memory-v2";

/**
 * the sources that "warden memory status" reports on. muse-code is listed so that the gap is visible:
 * Warden has no confirmed Muse Code memory location, so it reads nothing for it.
 */
export type MemorySource = "claude-code" | "codex-files" | "codex-memory-db" | "codex-sessions" | "grok-build" | "muse-code";
export const MEMORY_SOURCES: MemorySource[] = ["claude-code", "codex-files", "codex-memory-db", "codex-sessions", "grok-build", "muse-code"];

export function sourceOf(root: MemoryRoot): MemorySource {
  if (root.startsWith("claude-")) return "claude-code";
  if (root.startsWith("grok-")) return "grok-build";
  if (root === "codex-memory-db" || root === "codex-sessions") return root;
  return "codex-files";
}

/** the Codex memory store. Warden reads a private copy, never the live file. */
export const CODEX_MEMORY_DB = ".codex/memories_1.sqlite";

export interface Classified {
  root: MemoryRoot;
  tool: MemoryTool;
  kind: MemoryKind;
  /** MEMORY.md is the index file of a Claude Code memory folder. */
  index: boolean;
  /** Claude Code: the encoded folder name under ~/.claude/projects. Codex and the other roots: null. */
  project: string | null;
  /** Home-relative, with "/" separators. */
  path: string;
}

/**
 * Real paths. `moved` is the Claude Code autoMemoryDirectory after the checks in resolveMovedMemory.
 * `codexSessions`: the owner turned on Codex session capture in config.yaml. Off by default.
 */
export interface MemoryRoots { home: string; moved: string | null; codexSessions?: boolean }

export const TEXT_EXTENSIONS = new Set([".md", ".txt", ".json", ".jsonl"]);
export const MAX_FILE_BYTES = 1024 * 1024;
/** Claude Code reads this setting to move its auto memory folder. Only the user settings file counts. */
export const MOVED_MEMORY_SETTING = "autoMemoryDirectory";

/** The relative path of `path` inside `dir`, or null. `dir` itself gives "". */
export function inside(path: string, dir: string): string | null {
  if (path === dir) return "";
  return path.startsWith(dir.endsWith(sep) ? dir : dir + sep) ? path.slice(dir.length + (dir.endsWith(sep) ? 0 : 1)) : null;
}

const textName = (name: string) => !name.startsWith(".") && TEXT_EXTENSIONS.has(extname(name).toLowerCase());
const mdName = (name: string) => !name.startsWith(".") && extname(name).toLowerCase() === ".md";
/** a Codex rollout file. Codex compresses older ones with zstd. */
export const SESSION_FILE = /^rollout-[A-Za-z0-9T:._-]+\.jsonl(?:\.zst)?$/;
/** Claude Code names a project folder after its path, with each other character as "-". Codex sessions use the same form. */
export const encodeProject = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

/** the Grok Build memory v2 layout: <scope>/MEMORY.md, <scope>/topics/** and <scope>/observations/**. */
function grokV2(parts: string[]): { project: string | null } | null {
  let scope: number;
  let project: string | null = null;
  if (parts[2] === "global") scope = 3;
  else if (parts[2] === "workspaces" && parts.length >= 5) { scope = 4; project = parts[3]!; }
  else return null;
  const rest = parts.slice(scope);
  if (rest.length === 1 && rest[0] === "MEMORY.md") return { project };
  if ((rest[0] === "topics" || rest[0] === "observations") && rest.length >= 2) return { project };
  return null;
}

/** Map an absolute, normalized path to its memory root, or null when the allowlist does not cover it. */
export function classify(path: string, roots: MemoryRoots): Classified | null {
  const rel = inside(path, roots.home);
  if (!rel) return null;
  const parts = rel.split(sep);
  const home = parts.join("/");
  // Codex sessions live at ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]. Only with the owner's switch.
  if (roots.codexSessions && parts[0] === ".codex" && parts[1] === "sessions" && parts.length === 6 && SESSION_FILE.test(parts[5]!)) {
    return { root: "codex-sessions", tool: "codex", kind: "session", index: false, project: null, path: home };
  }
  if (!textName(basename(path))) return null;
  const index = basename(path) === "MEMORY.md";
  const claude = (root: MemoryRoot, kind: MemoryKind, project: string | null = null): Classified =>
    ({ root, tool: "claude-code", kind, index, project, path: home });
  if (parts[0] === ".claude") {
    if (parts.length === 2 && parts[1] === "CLAUDE.md") return claude("claude-md", "rules");
    if (parts[1] === "rules" && parts.length >= 3) return claude("claude-rules", "rules");
    if (parts[1] === "projects" && parts[3] === "memory" && parts.length >= 5) return claude("claude-project-memory", "notes", parts[2]!);
    if (parts[1] === "agent-memory" && parts.length >= 4) return claude("claude-agent-memory", "notes");
  }
  if (parts[0] === ".codex") {
    if (parts.length === 2 && parts[1] === "AGENTS.md") return { root: "codex-agents-md", tool: "codex", kind: "rules", index, project: null, path: home };
    if (parts[1] === "memories" && parts.length >= 3) return { root: "codex-memories", tool: "codex", kind: "notes", index, project: null, path: home };
  }
  // Grok Build. The paths come from its user guide (Project Rules and Cross-Session Memory). Markdown only.
  if (parts[0] === ".grok" && mdName(basename(path))) {
    const grok = (root: MemoryRoot, kind: MemoryKind, project: string | null = null): Classified =>
      ({ root, tool: "grok-build", kind, index, project, path: home });
    if (parts.length === 2 && parts[1] === "AGENTS.md") return grok("grok-agents-md", "rules");
    // Grok loads every *.md directly inside rules/. Subfolders are not scanned.
    if (parts[1] === "rules" && parts.length === 3) return grok("grok-rules", "rules");
    if (parts[1] === "memory" && parts.length >= 3) return grok("grok-memory", "notes", parts.length >= 4 ? parts[2]! : null);
    if (parts[1] === "memory-v2") {
      const v2 = grokV2(parts);
      if (v2) return grok("grok-memory-v2", "notes", v2.project);
    }
  }
  // Claude Code auto memory is Markdown. A moved folder is chosen by a setting, so Warden reads only .md files in it.
  if (roots.moved && inside(path, roots.moved) && extname(path).toLowerCase() === ".md") return claude("claude-moved-memory", "notes");
  return null;
}

/** The folders that hold memory files. Project memory folders come from a listing of ~/.claude/projects. */
export function memoryDirs(roots: MemoryRoots, onError?: (dir: string, error: unknown) => void): string[] {
  const { home } = roots;
  const dirs = [join(home, ".claude", "rules"), join(home, ".claude", "agent-memory"), join(home, ".codex", "memories"),
    join(home, ".grok", "rules"), join(home, ".grok", "memory"), join(home, ".grok", "memory-v2")];
  const projects = join(home, ".claude", "projects");
  if (realDir(projects, roots)) {
    try {
      for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.push(join(projects, entry.name, "memory"));
      }
    } catch (error) {
      // the other roots still go on. The caller reports the gap.
      if (!onError) throw error;
      onError(projects, error);
    }
  }
  if (roots.moved) dirs.push(roots.moved);
  // Last: a large session tree must not use up the scan limit before the memory folders.
  if (roots.codexSessions) dirs.push(join(home, ".codex", "sessions"));
  return dirs;
}

export const memoryFiles = (roots: MemoryRoots) => [
  join(roots.home, ".claude", "CLAUDE.md"), join(roots.home, ".codex", "AGENTS.md"), join(roots.home, ".grok", "AGENTS.md"),
];

/**
 * True when a change at `path` can add or remove memory files: a memory folder, a folder inside one,
 * or a parent of one (such as a new ~/.claude/projects/<name> folder).
 */
export function affectsMemory(path: string, roots: MemoryRoots): boolean {
  const rel = inside(path, roots.home);
  if (rel === null) return false;
  const parts = rel.split(sep);
  if (roots.moved && (inside(path, roots.moved) !== null || inside(roots.moved, path) !== null)) return true;
  if (parts[0] === ".codex") return parts.length === 1 || parts[1] === "memories" || (!!roots.codexSessions && parts[1] === "sessions");
  if (parts[0] === ".grok") return parts.length === 1 || parts[1] === "rules" || parts[1] === "memory" || parts[1] === "memory-v2";
  if (parts[0] !== ".claude") return rel === "";
  if (parts.length === 1) return true;
  if (parts[1] === "rules" || parts[1] === "agent-memory") return true;
  if (parts[1] === "projects") return parts.length <= 3 || parts[3] === "memory";
  return false;
}

/**
 * True for a path that Warden may lstat or open: the home folder and its parents, and the paths on the way
 * to a memory root or inside one. Symlink resolution stops before any other path, so Warden never touches it.
 */
export function mayTouch(path: string, roots: MemoryRoots): boolean {
  if (inside(roots.home, path) !== null) return true;
  const rel = inside(path, roots.home);
  if (rel === null) return false;
  if (roots.moved && (inside(path, roots.moved) !== null || inside(roots.moved, path) !== null)) return true;
  const parts = rel.split(sep);
  if (parts[0] === ".claude") {
    if (parts.length === 1) return true;
    if (parts.length === 2 && (parts[1] === "CLAUDE.md" || parts[1] === "settings.json")) return true;
    if (parts[1] === "rules" || parts[1] === "agent-memory") return true;
    if (parts[1] === "projects") return parts.length <= 3 || parts[3] === "memory";
    return false;
  }
  if (parts[0] === ".codex") {
    if (parts.length === 1 || (parts.length === 2 && parts[1] === "AGENTS.md") || parts[1] === "memories") return true;
    // the Codex memory store and its WAL file. Warden copies them; it never opens the live files with SQLite.
    if (parts.length === 2 && (parts[1] === "memories_1.sqlite" || parts[1] === "memories_1.sqlite-wal")) return true;
    return !!roots.codexSessions && parts[1] === "sessions";
  }
  if (parts[0] === ".grok") {
    if (parts.length === 1 || (parts.length === 2 && parts[1] === "AGENTS.md")) return true;
    return parts[1] === "rules" || parts[1] === "memory" || parts[1] === "memory-v2";
  }
  return false;
}

/**
 * Home folders that macOS protects with a privacy prompt (TCC), or that hold app data. Warden never follows
 * a path into them, so the watcher needs no Full Disk Access and causes no prompt.
 */
export const PROTECTED_HOME_FOLDERS = ["Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures", "Public", ".Trash"];

/** The default APFS volume ignores case, so the deny checks compare without case. */
const fold = (path: string) => path.normalize("NFC").toLowerCase();
const insideFolded = (path: string, dir: string) => inside(fold(path), fold(dir));

export function protectedPath(path: string, home: string): boolean {
  const rel = insideFolded(path, home);
  return rel !== null && rel !== "" && PROTECTED_HOME_FOLDERS.map(fold).includes(rel.split(sep)[0]!);
}

/**
 * A moved memory folder must not hold or sit inside these folders. They hold transcripts, settings, keys or
 * Warden's own data. A folder inside ~/.claude/projects/<name>/memory or ~/.claude/agent-memory is allowed.
 */
export const SENSITIVE_HOME_FOLDERS = [".claude", ".codex", ".grok", ".config", ".local", ".ssh", ".gnupg", ".aws", ".docker", ".kube", ".npmrc", ".netrc"];

function memoryFolderOf(dir: string, home: string): boolean {
  // Exact case: a memory folder is allowed only under its real name.
  const parts = (inside(dir, home) ?? "").split(sep);
  return parts[0] === ".claude" && ((parts[1] === "projects" && parts[3] === "memory") || parts[1] === "agent-memory" || parts[1] === "rules");
}

export const MISSING = Symbol("missing");

/**
 * The real path of an absolute path, resolved one part at a time with lstat and readlink.
 * Before Warden touches a part, `may` must accept it. Returns null when a symlink leads to a refused path,
 * and MISSING when a part does not exist.
 */
export function safeRealpath(path: string, may: (path: string) => boolean): string | null | typeof MISSING {
  const queue = resolve(path).split(sep).filter(Boolean);
  let current: string = sep;
  let links = 0;
  while (queue.length) {
    const name = queue.shift()!;
    if (name === ".") continue;
    if (name === "..") { current = dirname(current); continue; }
    const next = join(current, name);
    if (!may(next)) return null;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return MISSING;
      return null;
    }
    if (stat.isSymbolicLink()) {
      if (++links > 16) return null;
      const target = fs.readlinkSync(next);
      if (isAbsolute(target)) current = sep;
      queue.unshift(...target.split(sep).filter(Boolean));
      continue;
    }
    current = next;
  }
  return current;
}

/** A folder whose real path is the path itself: no symlink anywhere on the way. */
export function realDir(path: string, roots: MemoryRoots): boolean {
  try {
    return safeRealpath(path, (p) => mayTouch(p, roots)) === path && fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * follow a moved Claude Code memory folder only when it is inside the home folder, outside the protected
 * folders, and not inside a git repo. Warden reads only this key of ~/.claude/settings.json and never stores the file.
 * It checks only whether a `.git` entry exists in each parent up to the home folder.
 */
export function resolveMovedMemory(home: string, log: (line: string) => void): string | null {
  const base: MemoryRoots = { home, moved: null };
  const settings = join(home, ".claude", "settings.json");
  const real = safeRealpath(settings, (p) => mayTouch(p, base));
  if (real !== settings) return null;
  let value: unknown;
  try {
    const stat = fs.statSync(settings);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    value = (JSON.parse(fs.readFileSync(settings, "utf8")) as Record<string, unknown> | null)?.[MOVED_MEMORY_SETTING];
  } catch {
    log("memory: ~/.claude/settings.json is not valid JSON; no moved memory folder");
    return null;
  }
  if (value === undefined || value === null || value === "") return null;
  const skip = (why: string) => { log(`memory: skip ${MOVED_MEMORY_SETTING}: ${why}`); return null; };
  if (typeof value !== "string") return skip("the value is not a path");
  const expanded = value === "~" ? home : value.startsWith("~/") ? join(home, value.slice(2)) : value;
  if (!isAbsolute(expanded)) return skip("the path is not absolute");
  const lexical = resolve(expanded);
  const allowed = (p: string) => inside(home, p) !== null || (inside(p, home) !== null && !protectedPath(p, home));
  if (!allowed(lexical) || insideFolded(lexical, home) === "") return skip("the folder is not inside the home folder, or is in a protected folder");
  const sensitive = SENSITIVE_HOME_FOLDERS.map((name) => join(home, name));
  const overlaps = (dir: string) => sensitive.some((s) => insideFolded(s, dir) !== null || (insideFolded(dir, s) !== null && !memoryFolderOf(dir, home)));
  if (overlaps(lexical)) return skip("the folder holds or is inside a folder with other data (such as ~/.claude or ~/.ssh)");
  const target = safeRealpath(lexical, allowed);
  if (target === MISSING) return skip("the folder does not exist (yet)");
  if (target === null || !allowed(target) || insideFolded(target, home) === "") {
    return skip("the folder is not inside the home folder, or is in a protected folder");
  }
  if (overlaps(target)) return skip("the folder holds or is inside a folder with other data (such as ~/.claude or ~/.ssh)");
  if (!fs.statSync(target).isDirectory()) return skip("the path is not a folder");
  for (let dir = target; ; dir = dirname(dir)) {
    if (fs.existsSync(join(dir, ".git"))) return skip(`the folder is inside a git repo (${relative(home, dir) || "~"})`);
    if (dir === home) break;
  }
  return target;
}
