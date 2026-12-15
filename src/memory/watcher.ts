import fs from "node:fs";
import { join } from "node:path";
import type { LiveDbGuard } from "../live-db-guard.js";
import {
  affectsMemory, classify, CODEX_MEMORY_DB, MAX_FILE_BYTES, mayTouch, MEMORY_SOURCES, memoryDirs, memoryFiles, MISSING, realDir,
  resolveMovedMemory, safeRealpath, sourceOf, type Classified, type MemoryRoots, type MemorySource,
} from "./paths.js";
import { codexRecordPath, readCodexMemoryDb, readCodexSession, safeReadBytes, statKey } from "./sources.js";
import type { MemoryStore, SourceHealth } from "./store.js";

/**
 * the memory watcher. It copies Claude Code, Codex and Grok Build memory into GAIA.
 * It only reads: no write, rename, chmod or lock on a watched file. O_RDONLY opens never change a file.
 */

export type ReadResult =
  | { status: "ok"; text: string; mtime: Date; key: string }
  | { status: "missing" }
  | { status: "skip"; reason: string };

const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Read one memory file. The real path must stay inside the allowlist. Symlinks are resolved one part at a time,
 * and Warden never touches a part outside the allowlist. Only regular UTF-8 text files up to 1 MiB.
 */
export function readMemoryFile(path: string, roots: MemoryRoots): ReadResult {
  const read = safeReadBytes(path, roots, MAX_FILE_BYTES, (real) => classify(real, roots) !== null);
  if (read.status !== "ok") return read;
  let text: string;
  try {
    text = decoder.decode(read.bytes);
  } catch {
    return { status: "skip", reason: "not UTF-8 text" };
  }
  if (text.includes("\u0000")) return { status: "skip", reason: "not UTF-8 text" };
  return { status: "ok", text, mtime: read.mtime, key: read.key };
}

export interface WatcherOptions {
  /** The home folder. The watcher uses its real path. */
  home: string;
  store: MemoryStore;
  log?: (line: string) => void;
  /** One version for a burst of changes to one file. Default 1000 ms. */
  debounceMs?: number;
  /** A full scan at this interval catches events that the OS dropped. 0 turns it off. Default 10 minutes. */
  rescanMs?: number;
  /** false: no OS watches. Tests send events with notify(). Default true. */
  watch?: boolean;
  /** capture Codex session transcripts. Off unless the owner sets memory.codex_sessions in config.yaml. */
  codexSessions?: boolean;
  /** a session is captured only after it was quiet this long, so an active session does not make a version per turn. */
  sessionSettleMs?: number;
  /** the private folder for the copy of the Codex memory store. Default: <WARDEN_HOME>/tmp. */
  workDir?: string;
  guard?: LiveDbGuard;
  /** retries for a file that failed with an error, before the next full scan. Default 3. */
  retries?: number;
  now?: () => Date;
}

export interface ScanResult {
  files: number; captured: number; unchanged: number; tombstoned: number; skipped: number;
  /** files that failed with an error. The scan goes on with the next file. */
  errors: number;
  /** files or content that the owner forgot. Nothing is stored. */
  suppressed: number;
  /** true when a scan was already running. This call did nothing. */
  busy?: boolean;
}

type Outcome = "captured" | "unchanged" | "tombstoned" | "skipped" | "suppressed" | "waiting";

/** what one scan saw for one source. */
class Tally {
  seen = 0;
  readonly counts: Record<Outcome | "errors", number> = { captured: 0, unchanged: 0, tombstoned: 0, skipped: 0, suppressed: 0, waiting: 0, errors: 0 };
  readonly skips = new Map<string, { count: number; examples: string[] }>();
  readonly errors: SourceHealth["errors"] = [];
  state: SourceHealth["state"] | null = null;
  detail: string | null = null;
  skip(path: string, reason: string): void {
    const s = this.skips.get(reason) ?? { count: 0, examples: [] };
    s.count++;
    if (s.examples.length < 3) s.examples.push(path);
    this.skips.set(reason, s);
  }
}

const MAX_DEPTH = 12;
const MAX_SCAN_FILES = 20_000;
const SESSION_ROOT = ".codex/sessions";

/** An error line without the home folder and at most 160 characters. Error text never holds file content. */
const describe = (error: unknown, home: string) => {
  const e = error as NodeJS.ErrnoException;
  const text = `${e.code ? `${e.code}: ` : ""}${e.message ?? String(error)}`.split(home).join("~");
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
};

export class MemoryWatcher {
  readonly home: string;
  roots: MemoryRoots;
  private readonly store: MemoryStore;
  private readonly log: (line: string) => void;
  private readonly debounceMs: number;
  private readonly rescanMs: number;
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly skipped = new Map<string, string>();
  /** The stat key of each skipped file. An unchanged skipped file is not read again (such as a damaged session). */
  private readonly skippedKeys = new Map<string, string>();
  private readonly failures = new Map<string, number>();
  private scanTimer: NodeJS.Timeout | null = null;
  private dbTimer: NodeJS.Timeout | null = null;
  private rescanTimer: NodeJS.Timeout | null = null;
  private movedLog = "";
  private running = false;
  private scanning = false;
  private readonly osWatch: boolean;
  private readonly codexSessions: boolean;
  private readonly sessionSettleMs: number;
  private readonly workDir: string | null;
  private readonly guard: LiveDbGuard | undefined;
  private readonly retries: number;
  private readonly now: () => Date;

  constructor(options: WatcherOptions) {
    this.home = fs.realpathSync(options.home);
    this.store = options.store;
    this.log = options.log ?? ((line) => console.log(line));
    this.debounceMs = options.debounceMs ?? 1000;
    this.rescanMs = options.rescanMs ?? 10 * 60_000;
    this.osWatch = options.watch ?? true;
    this.codexSessions = options.codexSessions ?? false;
    this.sessionSettleMs = options.sessionSettleMs ?? 10 * 60_000;
    this.workDir = options.workDir ?? null;
    this.guard = options.guard;
    this.retries = options.retries ?? 3;
    this.now = options.now ?? (() => new Date());
    this.roots = { home: this.home, moved: null, codexSessions: this.codexSessions };
  }

  /** The startup scan, then the watches. */
  start(): ScanResult {
    this.running = true;
    const result = this.scan();
    if (this.rescanMs > 0) {
      this.rescanTimer = setInterval(() => this.safely(() => this.scan()), this.rescanMs);
    }
    return result;
  }

  stop(): void {
    this.running = false;
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    if (this.scanTimer) clearTimeout(this.scanTimer);
    if (this.dbTimer) clearTimeout(this.dbTimer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    this.scanTimer = this.dbTimer = this.rescanTimer = null;
  }

  /** The folders that the watcher watches now. */
  watched(): string[] {
    return [...this.watchers.keys()].sort();
  }

  /**
   * Capture the current state: a new version for each changed file, and a tombstone for each known file that is gone.
   * A file whose stat did not change since the last read is not read again.
   * an error in one file does not end the scan. Each source gets a health record with counts, skip reasons and
   * errors. A second scan that starts while one runs does nothing.
   */
  scan(): ScanResult {
    if (this.scanning) return { files: 0, captured: 0, unchanged: 0, tombstoned: 0, skipped: 0, errors: 0, suppressed: 0, busy: true };
    this.scanning = true;
    try {
      return this.fullScan();
    } finally {
      this.scanning = false;
    }
  }

  private fullScan(): ScanResult {
    const started = this.now().toISOString();
    const tallies = new Map<MemorySource, Tally>(MEMORY_SOURCES.map((s) => [s, new Tally()]));
    const tally = (info: Classified) => tallies.get(sourceOf(info.root))!;
    this.refreshRoots();
    if (this.running && this.osWatch) this.safely(() => this.refreshWatches());
    const result: ScanResult = { files: 0, captured: 0, unchanged: 0, tombstoned: 0, skipped: 0, errors: 0, suppressed: 0 };
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const file of memoryFiles(this.roots)) if (this.lookup(file) !== "missing") paths.push(file);
    // ~/.claude/projects can fail to list. The other roots still go on.
    const dirs = memoryDirs(this.roots, (_dir, e) =>
      tallies.get("claude-code")!.errors.push({ path: ".claude/projects", error: describe(e, this.home), at: started }));
    for (const dir of dirs) this.walk(dir, 0, paths, tallies);
    for (const path of paths) {
      const info = classify(path, this.roots)!;
      if (seen.has(info.path)) continue;
      seen.add(info.path);
      tally(info).seen++;
      this.count(result, tally(info), info, this.attempt(path, true, tally(info)));
    }
    for (const rel of this.store.livePaths()) {
      if (seen.has(rel)) continue;
      const path = join(this.home, rel);
      // A file of a root that is not watched now (such as a moved folder that the owner reset) keeps its history.
      const info = classify(path, this.roots);
      if (!info) continue;
      this.count(result, tally(info), info, this.attempt(path, false, tally(info)));
    }
    result.files = seen.size;
    this.scanCodexDb(tallies.get("codex-memory-db")!, result);
    if (!this.codexSessions) {
      const t = tallies.get("codex-sessions")!;
      t.state = "off";
      t.detail = "Off. Set memory.codex_sessions: true in config.yaml to capture Codex sessions.";
    }
    const muse = tallies.get("muse-code")!;
    muse.state = "unsupported";
    muse.detail = "Not supported yet: no confirmed Muse Code memory location. On the roadmap.";
    this.recordHealth(tallies, started);
    return result;
  }

  /** Handle one file system event. Public so that tests can send events without the OS. */
  notify(path: string): void {
    if (!this.running) return;
    // the Codex memory store changed. Read the copy again after the debounce.
    if (path === join(this.home, CODEX_MEMORY_DB) || path === join(this.home, `${CODEX_MEMORY_DB}-wal`)) return this.scheduleDb();
    const info = classify(path, this.roots);
    // a session changes with each turn. Only a scan captures it, after it is quiet.
    if (info && info.root !== "codex-sessions") this.debounce(path);
    if (path === join(this.home, ".claude", "settings.json")) return this.scheduleScan();
    // A new or removed folder can add or remove memory files. A plain file (such as a transcript) does not.
    if (affectsMemory(path, this.roots) && !info) {
      const found = this.lookup(path);
      if (found === "missing" || found === "dir") this.scheduleScan();
    }
  }

  /** What is at a path. Symlinks are resolved inside the allowlist only (no lstat through a symlinked parent). */
  private lookup(path: string): "missing" | "dir" | "file" | "refused" {
    const real = safeRealpath(path, (p) => mayTouch(p, this.roots));
    if (real === MISSING) return "missing";
    if (real === null) return "refused";
    try {
      return fs.statSync(real).isDirectory() ? "dir" : "file";
    } catch {
      return "missing";
    }
  }

  /** Run every pending debounce now. For tests and for a clean stop. */
  flush(): void {
    for (const [path, timer] of [...this.timers]) {
      clearTimeout(timer);
      this.timers.delete(path);
      this.eventProcess(path);
    }
    if (this.dbTimer) {
      clearTimeout(this.dbTimer);
      this.dbTimer = null;
      this.eventDb();
    }
  }

  private debounce(path: string, delay = this.debounceMs): void {
    const old = this.timers.get(path);
    if (old) clearTimeout(old);
    this.timers.set(path, setTimeout(() => {
      this.timers.delete(path);
      this.eventProcess(path);
    }, delay));
  }

  /** An event for one file. An error schedules a retry with a longer wait, up to `retries` times. */
  private eventProcess(path: string): void {
    const info = classify(path, this.roots);
    if (!info) return;
    const t = new Tally();
    this.attempt(path, false, t);
    for (const e of t.errors) this.safely(() => this.store.noteError(sourceOf(info.root), e));
  }

  private scheduleScan(): void {
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      this.safely(() => this.scan());
    }, this.debounceMs);
  }

  private scheduleDb(): void {
    if (this.dbTimer) clearTimeout(this.dbTimer);
    this.dbTimer = setTimeout(() => {
      this.dbTimer = null;
      this.eventDb();
    }, this.debounceMs);
  }

  /** The Codex memory store after an event. Errors go to the health record of the source. */
  private eventDb(): void {
    const t = new Tally();
    this.safely(() => this.scanCodexDb(t, null));
    for (const e of t.errors) this.safely(() => this.store.noteError("codex-memory-db", e));
  }

  /** one file, with failure isolation. An error is counted and logged, and the file is retried later. */
  private attempt(path: string, useStatKey: boolean, tally: Tally): Outcome | "error" {
    const info = classify(path, this.roots);
    try {
      const outcome = this.process(path, useStatKey, tally);
      this.failures.delete(path);
      return outcome;
    } catch (e) {
      const rel = info?.path ?? path;
      const error = describe(e, this.home);
      tally.errors.push({ path: rel, error, at: this.now().toISOString() });
      this.log(`memory: error: ${rel}: ${error}`);
      const n = (this.failures.get(path) ?? 0) + 1;
      this.failures.set(path, n);
      if (this.running && n <= this.retries) this.debounce(path, this.debounceMs * 2 ** n);
      return "error";
    }
  }

  private process(path: string, useStatKey: boolean, tally: Tally): Outcome {
    const info = classify(path, this.roots);
    if (!info) return "skipped";
    // the owner forgot this path. Warden does not even read it.
    if (this.store.pathSuppressed(info.path)) return "suppressed";
    let key: string | null = null;
    const real = safeRealpath(path, (p) => mayTouch(p, this.roots));
    if (typeof real === "string" && classify(real, this.roots)) {
      try {
        key = statKey(fs.statSync(real));
      } catch {
        // The read below reports the cause.
      }
    }
    if (useStatKey && key && key === this.store.statKey(info.path)) return "unchanged";
    const reason = this.skipped.get(info.path);
    if (key && reason && this.skippedKeys.get(info.path) === key) return this.skip(info, reason, tally);
    if (info.root === "codex-sessions") return this.processSession(path, info, tally, key);
    const read = readMemoryFile(path, this.roots);
    if (read.status === "missing") return this.gone(info);
    if (read.status === "skip") return this.skip(info, read.reason, tally, key);
    this.skipped.delete(info.path);
    return this.store_(info, read.text, read, "file");
  }

  /** a Codex session. User and assistant text only, after the settle time. */
  private processSession(path: string, info: Classified, tally: Tally, key: string | null): Outcome {
    const read = readCodexSession(path, this.roots, (real) => classify(real, this.roots)?.root === "codex-sessions");
    if (read.status === "missing") return this.gone(info);
    if (read.status === "skip") return this.skip(info, read.reason, tally, key);
    if (this.now().getTime() - read.mtime.getTime() < this.sessionSettleMs) return "waiting";
    this.skipped.delete(info.path);
    if (!read.session.messages) return this.skip(info, "no user or assistant text", tally, key);
    return this.store_({ ...info, project: read.session.project }, read.session.text, read, "session");
  }

  private gone(info: Classified): Outcome {
    if (!this.store.tombstone(info.path)) return "unchanged";
    this.log(`memory: delete ${info.path} (tombstone)`);
    return "tombstoned";
  }

  private skip(info: Classified, reason: string, tally: Tally, key: string | null = null): Outcome {
    if (this.skipped.get(info.path) !== reason) this.log(`memory: skip ${info.path}: ${reason}`);
    this.skipped.set(info.path, reason);
    if (key) this.skippedKeys.set(info.path, key); else this.skippedKeys.delete(info.path);
    tally.skip(info.path, reason);
    return "skipped";
  }

  private store_(info: Classified, text: string, read: { mtime: Date; key: string }, method: "file" | "sqlite" | "session"): Outcome {
    const { result, redactions } = this.store.capture(info, text, { mtime: read.mtime, key: read.key }, method);
    if (result === "suppressed") return "suppressed";
    if (result === "unchanged" || result === "stale") return "unchanged";
    const note = redactions.length ? ` redacted ${redactions.map((r) => `${r.type}x${r.count}`).join(",")}` : "";
    this.log(`memory: ${result === "added" ? "add" : "edit"} ${info.path} [${info.tool}/${info.kind}]${note}`);
    return "captured";
  }

  /** the Codex memory store. Each row is one item; a row that is gone gets a tombstone. */
  private scanCodexDb(t: Tally, result: ScanResult | null): void {
    const prefix = `${CODEX_MEMORY_DB}/`;
    const known = this.store.livePaths().filter((p) => p.startsWith(prefix));
    const workDir = this.workDir;
    if (!workDir) {
      t.state = "off";
      t.detail = "No work folder for the database copy.";
      return;
    }
    let read: ReturnType<typeof readCodexMemoryDb>;
    try {
      read = readCodexMemoryDb(this.roots, workDir, this.guard);
    } catch (e) {
      t.errors.push({ path: CODEX_MEMORY_DB, error: describe(e, this.home), at: this.now().toISOString() });
      if (result) result.errors++;
      return;
    }
    const add = (outcome: Outcome | "error") => {
      if (outcome === "error") { t.counts.errors++; if (result) result.errors++; return; }
      t.counts[outcome]++;
      if (result) {
        if (outcome === "waiting") result.skipped++;
        else result[outcome]++;
      }
    };
    if (read.status === "missing") {
      for (const p of known) add(this.store.tombstone(p) ? "tombstoned" : "unchanged");
      return;
    }
    if (read.status === "unsupported") {
      t.state = "unsupported";
      t.detail = `The Codex memory store has a format that Warden does not know: ${read.reason}.`;
      if (this.skipped.get(CODEX_MEMORY_DB) !== read.reason) this.log(`memory: skip ${CODEX_MEMORY_DB}: ${read.reason}`);
      this.skipped.set(CODEX_MEMORY_DB, read.reason);
      return;
    }
    if (read.status === "error") {
      if (read.inaccessible) t.state = "inaccessible";
      t.errors.push({ path: CODEX_MEMORY_DB, error: read.reason, at: this.now().toISOString() });
      if (result) result.errors++;
      return;
    }
    const seen = new Set<string>();
    for (const s of read.skipped) { t.skip(s.path, s.reason); add("skipped"); }
    for (const r of read.records) {
      seen.add(r.path);
      t.seen++;
      const info: Classified = { root: "codex-memory-db", tool: "codex", kind: "notes", index: false, project: this.store.sessionProject(r.threadId), path: r.path };
      try {
        if (this.store.pathSuppressed(r.path)) { add("suppressed"); continue; }
        if (this.store.statKey(r.path) === r.key) { add("unchanged"); continue; }
        add(this.store_(info, r.text, r, "sqlite"));
      } catch (e) {
        t.errors.push({ path: r.path, error: describe(e, this.home), at: this.now().toISOString() });
        this.log(`memory: error: ${r.path}: ${describe(e, this.home)}`);
        add("error");
      }
    }
    for (const p of known) if (!seen.has(p)) add(this.store.tombstone(p) ? "tombstoned" : "unchanged");
    if (result) result.files += seen.size;
  }

  private walk(dir: string, depth: number, out: string[], tallies: Map<MemorySource, Tally>): void {
    if (depth > MAX_DEPTH || out.length >= MAX_SCAN_FILES || !realDir(dir, this.roots)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      // a folder that exists but cannot be listed is a gap. The source shows it.
      const rel = dir.slice(this.home.length + 1);
      const source: MemorySource = rel.startsWith(".grok") ? "grok-build" : rel.startsWith(SESSION_ROOT) ? "codex-sessions"
        : rel.startsWith(".codex") ? "codex-files" : "claude-code";
      const t = tallies.get(source)!;
      const code = (e as NodeJS.ErrnoException).code;
      if (depth === 0 && (code === "EACCES" || code === "EPERM")) t.state = "inaccessible";
      t.errors.push({ path: rel, error: describe(e, this.home), at: this.now().toISOString() });
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) this.walk(path, depth + 1, out, tallies);
      else if (classify(path, this.roots)) {
        if (out.length >= MAX_SCAN_FILES) return this.log(`memory: scan stopped at ${MAX_SCAN_FILES} files`);
        out.push(path);
      }
    }
  }

  private recordHealth(tallies: Map<MemorySource, Tally>, started: string): void {
    for (const [source, t] of tallies) {
      const errors = t.errors.length;
      let state = t.state;
      if (!state) {
        if (t.seen === 0 && errors === 0) state = "empty";
        // Errors and no item, or every item failed: the source does not work, so it must not look "ok".
        else if (t.seen === 0 || t.counts.errors >= t.seen) state = "inaccessible";
        else state = "ok";
      }
      const healthy = (state === "ok" || state === "empty") && errors === 0;
      const { errors: _e, ...counts } = t.counts;
      this.safely(() => this.store.recordHealth({
        source, state: state!, last_scan_at: started, last_success_at: healthy ? started : null,
        counts: { seen: t.seen, ...counts, errors }, skips: [...t.skips].map(([reason, s]) => ({ reason, ...s })), errors: t.errors, detail: t.detail,
      }));
    }
  }

  private refreshRoots(): void {
    const lines: string[] = [];
    const moved = resolveMovedMemory(this.home, (line) => lines.push(line));
    // Log a moved-folder decision once, not at every scan.
    const joined = lines.join("\n") + `|${moved ?? ""}`;
    if (joined !== this.movedLog) {
      for (const line of lines) this.log(line);
      if (moved) this.log(`memory: follow the moved Claude Code memory folder ${moved}`);
      this.movedLog = joined;
    }
    this.roots = { home: this.home, moved, codexSessions: this.codexSessions };
  }

  /** Watch the memory folders that exist, and the parents where a memory folder can appear. */
  private refreshWatches(): void {
    const h = this.home;
    // No watch on the home folder itself: on macOS its event stream covers all of it, protected folders too.
    // A new ~/.claude, ~/.codex or ~/.grok is found by the next rescan.
    const wanted = new Map<string, boolean>([
      [join(h, ".claude"), false], [join(h, ".codex"), false], [join(h, ".grok"), false],
      [join(h, ".claude", "rules"), true], [join(h, ".claude", "agent-memory"), true],
      // Recursive: new project folders and their memory folders. Events for transcripts are dropped by path.
      [join(h, ".claude", "projects"), true], [join(h, ".codex", "memories"), true],
      [join(h, ".grok", "rules"), false], [join(h, ".grok", "memory"), true], [join(h, ".grok", "memory-v2"), true],
    ]);
    if (this.roots.moved) wanted.set(this.roots.moved, true);
    for (const [dir, watcher] of this.watchers) {
      if (!wanted.has(dir) || !realDir(dir, this.roots)) {
        watcher.close();
        this.watchers.delete(dir);
      }
    }
    for (const [dir, recursive] of wanted) {
      if (this.watchers.has(dir) || !realDir(dir, this.roots)) continue;
      try {
        const watcher = fs.watch(dir, { recursive, persistent: true }, (_event, name) => {
          if (name === null) return this.scheduleScan();
          this.safely(() => this.notify(join(dir, name.toString())));
        });
        // a watch that fails (such as a removed folder) closes. The scan after the debounce attaches it again.
        watcher.on("error", () => {
          watcher.close();
          if (this.watchers.get(dir) === watcher) this.watchers.delete(dir);
          this.log(`memory: watch error on ${dir.slice(h.length + 1)}; it reattaches at the next scan`);
          this.scheduleScan();
        });
        this.watchers.set(dir, watcher);
      } catch (e) {
        this.log(`memory: cannot watch ${dir}: ${(e as Error).message}`);
      }
    }
  }

  private count(result: ScanResult, tally: Tally, _info: Classified, outcome: Outcome | "error"): void {
    if (outcome === "error") { result.errors++; tally.counts.errors++; return; }
    tally.counts[outcome]++;
    if (outcome === "waiting") result.skipped++;
    else result[outcome]++;
  }

  private safely(fn: () => unknown): void {
    try {
      fn();
    } catch (e) {
      this.log(`memory: error: ${describe(e, this.home)}`);
    }
  }
}
