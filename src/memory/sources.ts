import { statement } from "../store/sqlite/statements.js";
import fs from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { openDb } from "../db.js";
import type { LiveDbGuard } from "../live-db-guard.js";
import { excludeFromTimeMachine, type BackupExclusion } from "./hmac-key.js";
import { CODEX_MEMORY_DB, encodeProject, mayTouch, MISSING, safeRealpath, type MemoryRoots } from "./paths.js";

/**
 * readers for the sources that are not plain memory files: the Codex memory store (SQLite) and Codex session
 * transcripts (JSONL). Both only read. The store is copied first, so Warden never opens the live Codex database.
 */

export type BytesResult =
  | { status: "ok"; bytes: Buffer; mtime: Date; key: string }
  | { status: "missing" }
  | { status: "skip"; reason: string };

/**
 * macOS 11+: O_NOFOLLOW_ANY refuses a symlink in any part of the path. macOS rejects it together with O_NOFOLLOW
 * (EINVAL), and it covers the last part too. Other systems: O_NOFOLLOW guards the last part only.
 */
export const NO_SYMLINKS = process.platform === "darwin" ? 0x20000000 : fs.constants.O_NOFOLLOW;

export const statKey = (s: fs.Stats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

/**
 * Read one file with the safe-read checks: the real path must pass `allowed`, no symlink in the path at open time, a
 * regular file with one link, and at most `maxBytes`. The path must still name the same file after the read.
 */
export function safeReadBytes(path: string, roots: MemoryRoots, maxBytes: number, allowed: (real: string) => boolean): BytesResult {
  const real = safeRealpath(path, (p) => mayTouch(p, roots));
  if (real === MISSING) return { status: "missing" };
  if (real === null || !allowed(real)) return { status: "skip", reason: "the real path leaves the allowlist" };
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO with a .md name must not block the watcher. O_NOFOLLOW_ANY (macOS 11+): the open fails
    // if any part of the path became a symlink after the check, so a swapped parent folder cannot lead outside.
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NO_SYMLINKS);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    if (code === "ELOOP") return { status: "skip", reason: "a symlink appeared in the path" };
    return { status: "skip", reason: `open failed (${code ?? "error"})` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { status: "skip", reason: "not a regular file" };
    const limit = `larger than ${maxBytes >= 1024 * 1024 ? `${maxBytes / (1024 * 1024)} MiB` : `${maxBytes} bytes`}`;
    if (stat.size > maxBytes) return { status: "skip", reason: limit };
    // A hard link can bring in a file from outside the allowlist without a symlink.
    if (stat.nlink > 1) return { status: "skip", reason: "a hard link" };
    const buffer = Buffer.alloc(Math.min(maxBytes + 1, Math.max(stat.size + 1, 4096)));
    let length = 0;
    for (;;) {
      if (length === buffer.length) return { status: "skip", reason: limit };
      const n = fs.readSync(fd, buffer, length, buffer.length - length, length);
      if (n === 0) break;
      length += n;
      if (length > maxBytes) return { status: "skip", reason: limit };
    }
    // The path must still name the file that Warden read. A swap during the read waits for the next event.
    const again = safeRealpath(path, (p) => mayTouch(p, roots));
    if (again !== real) return { status: "skip", reason: "the file changed during the read" };
    const now = fs.lstatSync(real);
    if (now.dev !== stat.dev || now.ino !== stat.ino) return { status: "skip", reason: "the file changed during the read" };
    return { status: "ok", bytes: buffer.subarray(0, length), mtime: stat.mtime, key: statKey(stat) };
  } finally {
    fs.closeSync(fd);
  }
}

// The Codex memory store.

/** The largest Codex memory store (and WAL file) that Warden copies. */
export const MAX_CODEX_DB_BYTES = 64 * 1024 * 1024;
/** One memory row is stored like one memory file: 1 MiB at most. */
export const MAX_RECORD_BYTES = 1024 * 1024;
/** The columns that Warden reads. Codex can change its schema; then the source reports "unsupported". */
export const CODEX_MEMORY_COLUMNS = ["thread_id", "source_updated_at", "raw_memory", "rollout_summary", "rollout_slug", "generated_at"];

export interface MemoryRecord { path: string; threadId: string; text: string; mtime: Date; key: string }

export type DbReadResult =
  | { status: "ok"; records: MemoryRecord[]; skipped: Array<{ path: string; reason: string }> }
  | { status: "missing" }
  | { status: "unsupported"; reason: string }
  | { status: "error"; reason: string; inaccessible?: boolean };

/** Codex stores times as Unix seconds. A value in milliseconds is also accepted. */
const toDate = (value: unknown) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return new Date(0);
  return new Date(n < 1e12 ? n * 1000 : n);
};

/** The item path of one Codex memory row. It is a label, not a file: the watcher never opens it. */
export const codexRecordPath = (threadId: string) => `${CODEX_MEMORY_DB}/${threadId}`;

/**
 * read the Codex memory store (~/.codex/memories_1.sqlite, table stage1_outputs). Warden copies the database and
 * its WAL file into a private temp folder (0700) with the safe-read checks, opens the copy, reads the rows and removes
 * the copy. It never opens the live file with SQLite, so it never takes a lock or writes a -shm file next to it.
 */
export function readCodexMemoryDb(roots: MemoryRoots, workDir: string, guard?: LiveDbGuard): DbReadResult {
  const live = join(roots.home, CODEX_MEMORY_DB);
  const allowed = (real: string) => real === live || real === `${live}-wal`;
  // Codex can write or checkpoint between the two reads. The copy counts only when neither file changed during it.
  const keyNow = (path: string) => { try { return statKey(fs.lstatSync(path)); } catch { return null; } };
  let main: BytesResult = { status: "missing" };
  let wal: BytesResult = { status: "missing" };
  let stable = false;
  for (let attempt = 0; attempt < 3 && !stable; attempt++) {
    main = safeReadBytes(live, roots, MAX_CODEX_DB_BYTES, allowed);
    if (main.status === "missing") return { status: "missing" };
    if (main.status === "skip") {
      return { status: "error", reason: main.reason, inaccessible: /open failed \((EACCES|EPERM)\)/.test(main.reason) };
    }
    wal = safeReadBytes(`${live}-wal`, roots, MAX_CODEX_DB_BYTES, allowed);
    if (wal.status === "skip") return { status: "error", reason: `WAL file: ${wal.reason}` };
    stable = keyNow(live) === main.key && keyNow(`${live}-wal`) === (wal.status === "ok" ? wal.key : null);
  }
  if (!stable || main.status !== "ok") return { status: "error", reason: "the store changed during each copy; the next change tries again" };
  prepareWorkDir(workDir);
  const dir = fs.mkdtempSync(join(workDir, "codex-memory-"));
  try {
    fs.chmodSync(dir, 0o700);
    const copy = join(dir, "memories.sqlite");
    fs.writeFileSync(copy, main.bytes, { mode: 0o600, flag: "wx" });
    if (wal.status === "ok") fs.writeFileSync(`${copy}-wal`, wal.bytes, { mode: 0o600, flag: "wx" });
    let db;
    try {
      db = openDb(copy, guard, { foreign: true });
    } catch (e) {
      return { status: "error", reason: `the copy did not open (${(e as { code?: string }).code ?? "error"})` };
    }
    try {
      let columns: Set<string>;
      try {
        columns = new Set((db.pragma("table_info(stage1_outputs)") as Array<{ name: string }>).map((c) => c.name));
      } catch {
        return { status: "unsupported", reason: "the database is not a Codex memory store" };
      }
      const absent = CODEX_MEMORY_COLUMNS.filter((c) => !columns.has(c));
      if (absent.length) return { status: "unsupported", reason: `the table stage1_outputs has no ${absent.join(", ")} column` };
      const rows = statement(db, `SELECT thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at
        FROM stage1_outputs ORDER BY thread_id`).all() as Array<{
        thread_id: unknown; source_updated_at: unknown; raw_memory: unknown; rollout_summary: unknown; rollout_slug: unknown; generated_at: unknown;
      }>;
      const records: MemoryRecord[] = [];
      const skipped: Array<{ path: string; reason: string }> = [];
      for (const r of rows) {
        if (typeof r.thread_id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(r.thread_id)) {
          skipped.push({ path: `${CODEX_MEMORY_DB}/?`, reason: "a thread id that Warden does not accept" });
          continue;
        }
        const path = codexRecordPath(r.thread_id);
        const parts = [
          typeof r.rollout_slug === "string" && r.rollout_slug ? `# ${r.rollout_slug}` : "# Codex memory",
          typeof r.raw_memory === "string" ? r.raw_memory.trim() : "",
          typeof r.rollout_summary === "string" && r.rollout_summary.trim() ? `## Session summary\n\n${r.rollout_summary.trim()}` : "",
        ].filter(Boolean);
        const text = `${parts.join("\n\n")}\n`;
        if (Buffer.byteLength(text, "utf8") > MAX_RECORD_BYTES) { skipped.push({ path, reason: "larger than 1 MiB" }); continue; }
        if (text.includes("\u0000")) { skipped.push({ path, reason: "not UTF-8 text" }); continue; }
        records.push({ path, threadId: r.thread_id, text, mtime: toDate(r.source_updated_at), key: `${String(r.source_updated_at)}:${String(r.generated_at)}` });
      }
      return { status: "ok", records, skipped };
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A copy older than this is from a run that crashed. A live read takes seconds, so a second scan never loses its copy. */
const STALE_COPY_MS = 60 * 60_000;
const excludedWorkDirs = new Set<string>();

/**
 * Make the folder for the temp copies. A copy holds Codex memory text, so the folder stays out of Time Machine (* once for each process), and copies that a crashed run left behind go.
 */
export function prepareWorkDir(workDir: string, now = Date.now(), backup?: BackupExclusion): void {
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  if (!excludedWorkDirs.has(workDir)) {
    excludedWorkDirs.add(workDir);
    excludeFromTimeMachine(workDir, backup);
  }
  for (const name of fs.readdirSync(workDir)) {
    if (!name.startsWith("codex-memory-")) continue;
    const path = join(workDir, name);
    try {
      const st = fs.lstatSync(path);
      if (st.isDirectory() && now - st.mtimeMs > STALE_COPY_MS) fs.rmSync(path, { recursive: true, force: true });
    } catch { /* Another run removed it. */ }
  }
}

// Codex session transcripts.

/** the largest session file that Warden reads, and the largest text after zstd. */
export const MAX_SESSION_BYTES = 32 * 1024 * 1024;
/** the most transcript text that Warden stores for one session. Longer sessions keep the end, the newest part. */
export const MAX_SESSION_TEXT_BYTES = 256 * 1024;

export interface ParsedSession {
  id: string | null; cwd: string | null; project: string | null; messages: number; truncated: boolean; text: string;
}

/** Text that Codex adds to the first user turn. It is context, not something the owner said. */
const INJECTED = /^\s*(?:<environment_context>|<user_instructions>|<INSTRUCTIONS>|# AGENTS\.md instructions|<permissions instructions>|<turn_aborted>)/;

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    const p = part as { type?: unknown; text?: unknown };
    return (p.type === "input_text" || p.type === "output_text" || p.type === "text") && typeof p.text === "string" ? p.text : "";
  }).filter(Boolean).join("\n");
};

/**
 * keep only what the owner and the assistant said. Tool calls, tool output, reasoning, developer and system
 * text, and the context that Codex injects are dropped. The format is the public Codex rollout format: one JSON
 * object per line, with type session_meta, turn_context, response_item or event_msg. Older files have bare items.
 */
export function parseCodexSession(raw: string): ParsedSession | null {
  let id: string | null = null;
  let cwd: string | null = null;
  let known = 0;
  const turns: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!row || typeof row !== "object") continue;
    const payload = (row.payload && typeof row.payload === "object" ? row.payload : null) as Record<string, unknown> | null;
    if (row.type === "session_meta" && payload) {
      known++;
      if (typeof payload.id === "string") id = payload.id;
      if (typeof payload.cwd === "string") cwd = payload.cwd;
      continue;
    }
    if (row.type === "turn_context" && payload) {
      known++;
      if (!cwd && typeof payload.cwd === "string") cwd = payload.cwd;
      continue;
    }
    if (row.type === "event_msg") { known++; continue; }
    const item = row.type === "response_item" ? payload : row.type === "message" ? row : null;
    if (!item) continue;
    known++;
    if (item.type !== "message" || (item.role !== "user" && item.role !== "assistant")) continue;
    const text = textOf(item.content).trim();
    if (!text || (item.role === "user" && INJECTED.test(text))) continue;
    turns.push(`## ${item.role}\n\n${text}`);
  }
  if (!known) return null;
  let text = turns.join("\n\n");
  let truncated = false;
  if (Buffer.byteLength(text, "utf8") > MAX_SESSION_TEXT_BYTES) {
    truncated = true;
    const buffer = Buffer.from(text, "utf8");
    // Keep the end. Drop a cut character at the start.
    text = buffer.subarray(buffer.length - MAX_SESSION_TEXT_BYTES).toString("utf8").replace(/^�+/, "");
    const cut = text.indexOf("\n## ");
    if (cut > 0) text = text.slice(cut + 1);
  }
  const header = [
    "# Codex session",
    ...(cwd ? [`Project folder: ${cwd}`] : []),
    `Messages: ${turns.length}${truncated ? " (Warden kept the newest part only)" : ""}`,
  ].join("\n");
  return { id, cwd, project: cwd ? encodeProject(cwd) : null, messages: turns.length, truncated, text: `${header}\n\n${text}\n` };
}

/** Read and parse one session file (.jsonl, or .jsonl.zst). */
export function readCodexSession(path: string, roots: MemoryRoots, allowed: (real: string) => boolean):
  | { status: "ok"; session: ParsedSession; mtime: Date; key: string } | { status: "missing" } | { status: "skip"; reason: string } {
  const read = safeReadBytes(path, roots, MAX_SESSION_BYTES, allowed);
  if (read.status !== "ok") return read;
  let bytes = read.bytes;
  if (path.endsWith(".zst")) {
    try {
      bytes = zstdDecompressSync(bytes, { maxOutputLength: MAX_SESSION_BYTES });
    } catch {
      return { status: "skip", reason: "the compressed session is damaged or larger than 32 MiB" };
    }
  }
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { status: "skip", reason: "not UTF-8 text" };
  }
  const session = parseCodexSession(raw);
  if (!session) return { status: "skip", reason: "not a Codex session in a known format" };
  return { status: "ok", session, mtime: read.mtime, key: read.key };
}
