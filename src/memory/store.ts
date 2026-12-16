import { statement } from "../store/sqlite/statements.js";
import type Database from "better-sqlite3";
import type { AuditLog, MemoryCapture } from "../audit.js";
import { contentHmac, suppressionCipher } from "./hmac-key.js";
import { machineName, type Machine } from "./machine.js";
import type { Classified, MemorySource } from "./paths.js";
import { redact, type Redaction } from "./redact.js";

/** append-only memory versions. The content is stored after redaction. */

export { machineName };

export interface MemoryFileRow {
  id: number; machine: string; path: string; tool: string; kind: string; is_index: number; root: string;
  project: string | null; first_seen_at: string; last_seen_at: string; deleted: number; stat_key: string | null; last_version: number;
}

export type CaptureMethod = "file" | "sqlite" | "session";

export interface MemoryVersionRow {
  id: number; file_id: number; version: number; event: "add" | "edit" | "delete"; content: string | null;
  content_hmac: string | null; size_bytes: number | null; file_mtime: string | null; captured_at: string;
  capture_method: CaptureMethod; category: "memory"; redactions: string; audit_seq: number; forgotten_at: string | null;
}

/** What "warden memory forget" targets. The filters combine: --path and --match forget the match in that file only. */
export interface ForgetOptions {
  ids?: number[];
  /** Home-relative. All machines. */
  path?: string;
  /** A literal text, or a regular expression with regex: true. */
  match?: string;
  regex?: boolean;
  ignoreCase?: boolean;
  /** Delete the versions. The default replaces the content (or each match) with [REDACTED:forgotten]. */
  delete?: boolean;
  dryRun?: boolean;
  reason?: string;
  /** also run VACUUM, so that SQLite rewrites the whole file. */
  vacuum?: boolean;
}

export interface ForgetResult {
  dry_run: boolean; action: "redact" | "delete"; files: number; versions: number; matches: number; version_ids: number[];
  audit_seq: number | null;
  /** B2: the owner notes that the run changed (or would change): redacted, or deleted with --delete. */
  notes: number; note_ids: number[];
  /** The rules that keep the forgotten material out of later captures. */
  suppressions: number;
  /** what the storage cleanup did. */
  cleanup: { secure_delete: boolean; wal_checkpoint: boolean; vacuum: boolean } | null;
}

export const FORGOTTEN = "[REDACTED:forgotten]";

/**
 * suppressed: the owner forgot this path or this exact content. stale: a read that is older than the
 * stored version (two overlapping scans). Neither stores anything.
 */
export type CaptureResult = "added" | "edited" | "unchanged" | "suppressed" | "stale";

/** the version state that owner views and recall show. */
export type VersionState = "current" | "superseded" | "deleted-source" | "forgotten";

export interface ItemFilter {
  project?: string;
  source?: string;
  /** Words that must all be in the current content (any case). */
  query?: string;
  includeHistory?: boolean;
  /** Items whose source file is gone. */
  includeDeleted?: boolean;
  /** Forgotten versions. Owner views only: recall never returns them. */
  includeForgotten?: boolean;
  limit?: number;
  /** the permission hook. Only items whose project holds one of these parts (any case). */
  projects?: string[];
  /** the permission hook. Only items from these tools or roots. */
  sources?: string[];
}

export interface ItemVersion {
  version_id: number; version: number; event: string; state: VersionState; captured_at: string; source_modified_at: string | null;
  capture_method: string; redactions: Redaction[]; content: string | null;
}

export interface MemoryItem {
  id: number; source_tool: string; kind: string; root: string; project: string | null; path: string; machine: string; machine_label: string;
  first_seen_at: string; last_seen_at: string; state: VersionState; owner_corrected: boolean;
  /** The newest version that matches the filter. */
  current: ItemVersion | null;
  history: ItemVersion[];
  notes: Array<{ id: number; note: string; created_at: string; version_id: number | null }>;
}

export interface SourceHealth {
  machine: string; source: MemorySource; state: "ok" | "empty" | "unsupported" | "inaccessible" | "off";
  last_scan_at: string | null; last_success_at: string | null;
  counts: Record<string, number>; skips: Array<{ reason: string; count: number; examples: string[] }>;
  errors: Array<{ path: string; error: string; at: string }>; detail: string | null;
}

interface SuppressionRow { kind: string; path: string | null; content_hmac: string | null; pattern_enc: string | null; regex: number; ignore_case: number }

const MAX_HEALTH_ERRORS = 10;
const STALE_WINDOW_MS = 60_000;

export class MemoryStore {
  readonly machine: string;
  readonly machineLabel: string;
  private suppressionCache: { stamp: string; paths: Set<string>; contents: Set<string>; encrypted: SuppressionRow[]; matches: RegExp[] | null } | null = null;

  constructor(
    private readonly db: Database.Database,
    private readonly audit: AuditLog,
    machine: string | Machine,
    /** the key of the content HMAC. Only capture (and forget --match) needs it, so status runs without it. */
    private readonly hmacKey: Buffer | null,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.machine = typeof machine === "string" ? machine : machine.id;
    this.machineLabel = typeof machine === "string" ? machine : machine.label;
  }

  file(path: string): MemoryFileRow | undefined {
    return statement(this.db, "SELECT * FROM memory_files WHERE machine = ? AND path = ?").get(this.machine, path) as MemoryFileRow | undefined;
  }

  versions(path: string): MemoryVersionRow[] {
    return statement(this.db, `SELECT v.* FROM memory_versions v JOIN memory_files f ON f.id = v.file_id
      WHERE f.machine = ? AND f.path = ? ORDER BY v.version`).all(this.machine, path) as MemoryVersionRow[];
  }

  /** Home-relative paths of the files that are not deleted on this machine. */
  livePaths(): string[] {
    return (statement(this.db, "SELECT path FROM memory_files WHERE machine = ? AND deleted = 0 ORDER BY path").all(this.machine) as Array<{ path: string }>)
      .map((r) => r.path);
  }

  /** The stat key of the last read. A scan skips the read when the key did not change. */
  statKey(path: string): string | null {
    const row = this.file(path);
    return row && !row.deleted ? row.stat_key : null;
  }

  /** the project of a captured Codex session, by its thread id. Codex memory rows name the thread only. */
  sessionProject(threadId: string): string | null {
    const row = statement(this.db, `SELECT project FROM memory_files WHERE machine = ? AND root = 'codex-sessions' AND project IS NOT NULL
      AND instr(path, ?) > 0 ORDER BY id DESC LIMIT 1`).get(this.machine, threadId) as { project: string } | undefined;
    return row?.project ?? null;
  }

  /**
   * true when the owner forgot this path. The watcher then does not read the file at all.
   * A path rule is not encrypted, so this check needs no HMAC key (forget --path, the owner views).
   */
  pathSuppressed(path: string): boolean {
    return this.suppressions().paths.has(path);
  }

  /** Redact, HMAC and store a new version. The same content as the latest version (the same HMAC) adds nothing. */
  capture(info: Classified, raw: string, stat: { mtime: Date; key: string }, method: CaptureMethod = "file"):
  { result: CaptureResult; redactions: Redaction[] } {
    if (!this.hmacKey) throw new Error("memory capture needs the HMAC key.");
    const rules = this.suppressions();
    if (rules.paths.has(info.path)) return { result: "suppressed", redactions: [] };
    const matches = this.matchRules();
    const redacted = redact(raw);
    let text = redacted.text;
    const redactions = [...redacted.redactions];
    // text that the owner forgot with --match goes from every later capture too, before the HMAC and the store.
    let forgotten = 0;
    for (const pattern of matches) {
      text = text.replace(pattern, () => { forgotten++; return FORGOTTEN; });
    }
    if (forgotten) redactions.push({ type: "forgotten", count: forgotten });
    const hash = contentHmac(this.hmacKey, text);
    if (rules.contents.has(`${info.path}\u0000${hash}`)) return { result: "suppressed", redactions };
    const now = this.now().toISOString();
    return this.db.transaction(() => {
      const file = this.ensureFile(info, now);
      const latest = this.latest(file.id);
      // two scans can overlap (the service and a manual scan). A read with an older mtime than a version that was
      // stored in the last minute lost that race. After the minute, an older mtime (a restore from a backup) counts again.
      if (latest && latest.event !== "delete" && latest.file_mtime && stat.mtime.toISOString() < latest.file_mtime
        && this.now().getTime() - Date.parse(latest.captured_at) < STALE_WINDOW_MS) {
        return { result: "stale" as const, redactions };
      }
      statement(this.db, "UPDATE memory_files SET last_seen_at = ?, stat_key = ?, deleted = 0, project = COALESCE(?, project) WHERE id = ?")
        .run(now, stat.key, info.project, file.id);
      if (latest && latest.event !== "delete" && latest.content_hmac === hash) return { result: "unchanged" as const, redactions };
      const event = latest && latest.event !== "delete" ? "edit" : "add";
      const size = Buffer.byteLength(text, "utf8");
      this.append(file, info, { event, content: text, hash, size, mtime: stat.mtime.toISOString(), redactions, now, method }, this.nextVersion(file, latest));
      return { result: event === "add" ? "added" as const : "edited" as const, redactions };
    }).immediate();
  }

  /** Record a delete. History stays. A file that is unknown or already deleted adds nothing. */
  tombstone(path: string): boolean {
    const now = this.now().toISOString();
    return this.db.transaction(() => {
      const file = this.file(path);
      if (!file || file.deleted) return false;
      const latest = this.latest(file.id);
      statement(this.db, "UPDATE memory_files SET deleted = 1, stat_key = NULL, last_seen_at = ? WHERE id = ?").run(now, file.id);
      const info: Classified = { root: file.root as Classified["root"], tool: file.tool as Classified["tool"], kind: file.kind as Classified["kind"],
        index: file.is_index === 1, project: file.project, path: file.path };
      this.append(file, info, { event: "delete", content: null, hash: null, size: null, mtime: null, redactions: [], now, method: latest?.capture_method ?? "file" },
        this.nextVersion(file, latest));
      return true;
    }).immediate();
  }

  status(): {
    files: number; deleted: number; versions: number; tombstones: number; redactions: number; last_capture: string | null;
    by_source: Array<{ tool: string; kind: string; files: number }>;
  } {
    const one = <T>(sql: string) => statement(this.db, sql).get(this.machine) as T;
    const files = one<{ live: number | null; gone: number | null }>("SELECT SUM(deleted = 0) AS live, SUM(deleted = 1) AS gone FROM memory_files WHERE machine = ?");
    const versions = one<{ n: number; tomb: number | null; last: string | null }>(`SELECT COUNT(*) AS n, SUM(v.event = 'delete') AS tomb, MAX(v.captured_at) AS last
      FROM memory_versions v JOIN memory_files f ON f.id = v.file_id WHERE f.machine = ?`);
    const redactions = (statement(this.db, `SELECT v.redactions FROM memory_versions v JOIN memory_files f ON f.id = v.file_id
      WHERE f.machine = ? AND v.redactions != '[]'`).all(this.machine) as Array<{ redactions: string }>)
      .reduce((sum, r) => sum + (JSON.parse(r.redactions) as Redaction[]).reduce((s, x) => s + x.count, 0), 0);
    const bySource = statement(this.db, `SELECT tool, kind, COUNT(*) AS files FROM memory_files WHERE machine = ? AND deleted = 0
      GROUP BY tool, kind ORDER BY tool, kind`).all(this.machine) as Array<{ tool: string; kind: string; files: number }>;
    return { files: files.live ?? 0, deleted: files.gone ?? 0, versions: versions.n, tombstones: versions.tomb ?? 0, redactions,
      last_capture: versions.last, by_source: bySource };
  }

  /** The newest versions on this machine, without content. */
  recent(limit: number): Array<{ id: number; path: string; tool: string; kind: string; version: number; event: string; captured_at: string; redactions: string }> {
    return statement(this.db, `SELECT v.id, f.path, f.tool, f.kind, v.version, v.event, v.captured_at, v.redactions
      FROM memory_versions v JOIN memory_files f ON f.id = v.file_id WHERE f.machine = ? ORDER BY v.id DESC LIMIT ?`)
      .all(this.machine, limit) as Array<{ id: number; path: string; tool: string; kind: string; version: number; event: string; captured_at: string; redactions: string }>;
  }

  // scan health.

  /** Store the result of one scan of one source. */
  recordHealth(h: Omit<SourceHealth, "machine" | "errors"> & { errors: SourceHealth["errors"] }): void {
    statement(this.db, `INSERT INTO memory_source_health (machine, source, state, last_scan_at, last_success_at, counts, skips, errors, detail)
      VALUES (@machine, @source, @state, @last_scan_at, @last_success_at, @counts, @skips, @errors, @detail)
      ON CONFLICT (machine, source) DO UPDATE SET state = excluded.state, last_scan_at = excluded.last_scan_at,
        last_success_at = COALESCE(excluded.last_success_at, memory_source_health.last_success_at), counts = excluded.counts,
        skips = excluded.skips, errors = excluded.errors, detail = excluded.detail`)
      .run({
        machine: this.machine, source: h.source, state: h.state, last_scan_at: h.last_scan_at, last_success_at: h.last_success_at,
        counts: JSON.stringify(h.counts), skips: JSON.stringify(h.skips), errors: JSON.stringify(h.errors.slice(-MAX_HEALTH_ERRORS)), detail: h.detail,
      });
  }

  /** Add one error from an event (outside a scan). The list keeps the newest ten. */
  noteError(source: MemorySource, error: { path: string; error: string; at: string }): void {
    const row = statement(this.db, "SELECT errors FROM memory_source_health WHERE machine = ? AND source = ?").get(this.machine, source) as { errors: string } | undefined;
    if (!row) return;
    const errors = [...(JSON.parse(row.errors) as SourceHealth["errors"]), error].slice(-MAX_HEALTH_ERRORS);
    statement(this.db, "UPDATE memory_source_health SET errors = ? WHERE machine = ? AND source = ?").run(JSON.stringify(errors), this.machine, source);
  }

  /** all: every machine (the owner web view). Default: this machine. */
  health(all = false): SourceHealth[] {
    return (statement(this.db, `SELECT * FROM memory_source_health ${all ? "" : "WHERE machine = ?"} ORDER BY source, machine`)
      .all(...(all ? [] : [this.machine])) as Array<Record<string, string | null>>)
      .map((r) => ({
        machine: r.machine!, source: r.source as MemorySource, state: r.state as SourceHealth["state"], last_scan_at: r.last_scan_at ?? null,
        last_success_at: r.last_success_at ?? null, counts: JSON.parse(r.counts!), skips: JSON.parse(r.skips!), errors: JSON.parse(r.errors!), detail: r.detail ?? null,
      }));
  }

  // owner inspection and correction. These read all machines: the owner sees everything that GAIA holds.

  items(filter: ItemFilter = {}): MemoryItem[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.project) { where.push("instr(lower(COALESCE(f.project, '')), lower(?)) > 0"); params.push(filter.project); }
    if (filter.source) { where.push("(f.tool = ? OR f.root = ?)"); params.push(filter.source, filter.source); }
    if (!filter.includeDeleted) where.push("f.deleted = 0");
    if (filter.projects) {
      where.push(filter.projects.length ? `(${filter.projects.map(() => "instr(lower(COALESCE(f.project, '')), lower(?)) > 0").join(" OR ")})` : "0");
      params.push(...filter.projects);
    }
    if (filter.sources) {
      where.push(filter.sources.length ? `(f.tool IN (${filter.sources.map(() => "?").join(",")}) OR f.root IN (${filter.sources.map(() => "?").join(",")}))` : "0");
      params.push(...filter.sources, ...filter.sources);
    }
    const files = statement(this.db, `SELECT f.*, COALESCE(m.label, f.machine) AS machine_label FROM memory_files f
      LEFT JOIN memory_machines m ON m.id = f.machine ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY f.last_seen_at DESC, f.id DESC`)
      .all(...params) as Array<MemoryFileRow & { machine_label: string }>;
    const words = (filter.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const out: MemoryItem[] = [];
    for (const f of files) {
      const item = this.toItem(f, filter);
      if (!item.current && !item.history.length) continue;
      if (words.length) {
        const hay = [item.current?.content ?? "", ...(filter.includeHistory ? item.history.map((v) => v.content ?? "") : []), f.path].join("\n").toLowerCase();
        if (!words.every((w) => hay.includes(w))) continue;
      }
      out.push(item);
      if (filter.limit && out.length >= filter.limit) break;
    }
    return out;
  }

  item(id: number, filter: ItemFilter = { includeHistory: true, includeDeleted: true, includeForgotten: true }): MemoryItem | null {
    const f = statement(this.db, `SELECT f.*, COALESCE(m.label, f.machine) AS machine_label FROM memory_files f
      LEFT JOIN memory_machines m ON m.id = f.machine WHERE f.id = ?`).get(id) as (MemoryFileRow & { machine_label: string }) | undefined;
    return f ? this.toItem(f, filter) : null;
  }

  /**
   * an owner correction. It sits next to the item and never changes the captured text or the source file.
   * B2: the forget rules apply to notes too. Text that the owner forgot with --match goes from the note before
   * Warden stores it, and a forgotten path or version takes no new note. So a note cannot bring forgotten text back.
   */
  correct(fileId: number, note: string, versionId: number | null = null): { id: number; audit_seq: number; forgotten: number } {
    let text = note.trim();
    if (!text) throw new Error("The correction note must not be empty.");
    if (text.length > 4000) throw new Error("The correction note must be 4000 characters or less.");
    const file = statement(this.db, "SELECT * FROM memory_files WHERE id = ?").get(fileId) as MemoryFileRow | undefined;
    if (!file) throw new Error(`No memory item with id ${fileId}.`);
    if (versionId !== null) {
      const v = statement(this.db, "SELECT content, forgotten_at FROM memory_versions WHERE id = ? AND file_id = ?").get(versionId, fileId) as
        { content: string | null; forgotten_at: string | null } | undefined;
      if (!v) throw new Error(`Version ${versionId} is not a version of item ${fileId}.`);
      if (v.forgotten_at && v.content === FORGOTTEN) throw new Error(`Version ${versionId} is forgotten. It takes no new note.`);
    }
    if (this.pathSuppressed(file.path)) {
      throw new Error(`Warden forgot ${file.path}. It takes no new note until you run warden memory resume --path ${file.path} --reason <why>.`);
    }
    // Fail closed, as in capture: with a match rule and no key, Warden cannot check the note, so it stores nothing.
    let forgotten = 0;
    for (const pattern of this.matchRules()) text = text.replace(pattern, () => { forgotten++; return FORGOTTEN; });
    const now = this.now().toISOString();
    return this.db.transaction(() => {
      // The audit entry holds the ids and the length, not the note: the note can repeat the private fact that it corrects.
      const { seq } = this.audit.append({
        ts: now, agent: "owner", tool: "memory_correct", question: null, purpose: null, task_id: null, jev: null, items: [],
        approval_path: "owner", weak: false, status: "ok", request_id: null, source: "memory",
        memory_note: { file_id: fileId, version_id: versionId, chars: text.length },
      });
      const r = statement(this.db, "INSERT INTO memory_annotations (file_id, version_id, note, created_at, audit_seq) VALUES (?, ?, ?, ?, ?)")
        .run(fileId, versionId, text, now, seq);
      return { id: Number(r.lastInsertRowid), audit_seq: seq, forgotten };
    }).immediate();
  }

  /** lift a path rule, so that the watcher captures the file again. */
  resumePath(path: string, reason: string): number {
    const why = reason.trim();
    if (!why) throw new Error("resume needs --reason.");
    if (why.length > 500) throw new Error("--reason must be 500 characters or less.");
    const now = this.now().toISOString();
    return this.db.transaction(() => {
      const r = statement(this.db, "UPDATE memory_suppressions SET lifted_at = ? WHERE kind = 'path' AND path = ? AND lifted_at IS NULL").run(now, path);
      if (!r.changes) return 0;
      this.audit.append({
        ts: now, agent: "owner", tool: "memory_forget", question: null, purpose: null, task_id: null, jev: null, items: [],
        approval_path: "owner", weak: false, status: "ok", request_id: null, source: "memory",
        forget: { action: "resume", reason: why, by: ["path"], path, version_ids: [], file_ids: [], versions: 0, matches: 0 },
      });
      // The stat keys go, so the next scan reads the files again.
      statement(this.db, "UPDATE memory_files SET stat_key = NULL WHERE path = ?").run(path);
      this.suppressionCache = null;
      return r.changes;
    }).immediate();
  }

  /**
   * forget content that the redaction missed. One transaction opens the gate past the append-only triggers,
   * changes only the targeted rows, writes one audit entry and closes the gate before the commit. The audit entry
   * holds the version ids, the counts and the reason, never the content or the match text.
   * the run also adds a suppression rule, so that a rescan, an event or a re-read does not capture the
   * forgotten material again, and it cleans the storage (secure_delete, a WAL checkpoint, VACUUM on request).
   */
  forget(opts: ForgetOptions): ForgetResult {
    const ids = opts.ids ?? [];
    if (!ids.length && opts.path === undefined && opts.match === undefined) throw new Error("forget needs --id, --path or --match.");
    if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) throw new Error("--id must be a positive integer.");
    const reason = opts.reason?.trim() ?? "";
    if (!opts.dryRun && !reason) throw new Error("forget needs --reason.");
    if (reason.length > 500) throw new Error("--reason must be 500 characters or less.");
    let pattern: RegExp | null = null;
    if (opts.match !== undefined) {
      if (!opts.match) throw new Error("--match must not be empty.");
      const source = opts.regex ? opts.match : opts.match.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      try {
        pattern = new RegExp(source, opts.ignoreCase ? "gi" : "g");
      } catch {
        // The error text can quote the pattern. The pattern can be the secret.
        throw new Error("--match is not a valid regular expression.");
      }
      if (new RegExp(pattern.source, pattern.flags.replace("g", "")).test("")) throw new Error("--match must not match empty text.");
      // the match rule is stored encrypted under a key from memory-hmac.key. Without the key there is no rule.
      if (!opts.dryRun && !this.hmacKey) throw new Error("forget --match needs the memory HMAC key.");
    }
    // The rows are read inside the same IMMEDIATE transaction that changes them, so a capture cannot slip in between.
    const plan = () => {
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (ids.length) { where.push(`v.id IN (${ids.map(() => "?").join(",")})`); params.push(...ids); }
      if (opts.path !== undefined) { where.push("f.path = ?"); params.push(opts.path); }
      const rows = statement(this.db, `SELECT v.id, v.file_id, v.event, v.content, v.content_hmac, v.redactions, f.path FROM memory_versions v
        JOIN memory_files f ON f.id = v.file_id ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY v.id`)
        .all(...params) as Array<Pick<MemoryVersionRow, "id" | "file_id" | "event" | "content" | "content_hmac" | "redactions"> & { path: string }>;
      const missing = ids.filter((id) => !rows.some((r) => r.id === id));
      if (missing.length) throw new Error(`No memory version with id ${missing.join(", ")}.`);
      if (opts.path !== undefined && !rows.length) throw new Error(`No memory file at ${opts.path}.`);

      const action = opts.delete ? "delete" as const : "redact" as const;
      const changes: Array<{ id: number; file_id: number; path: string; content: string | null; content_hmac: string | null; redactions: string; count: number }> = [];
      for (const row of rows) {
        if (pattern) {
          // A tombstone has no content to match.
          if (row.content === null) continue;
          const count = row.content.match(pattern)?.length ?? 0;
          if (!count) continue;
          changes.push({ ...row, content: row.content.replace(pattern, FORGOTTEN), count });
        } else if (action === "delete") {
          // --delete --path takes the whole history, tombstones too.
          changes.push({ ...row, count: 1 });
        } else if (row.content !== null && row.content !== FORGOTTEN) {
          changes.push({ ...row, content: FORGOTTEN, count: 1 });
        }
      }
      // the rules. --match: the text. --path without --match: the whole path. --id: the exact content of each version.
      const rules: Array<{ kind: "path" | "content" | "match"; path: string | null; content_hmac: string | null; pattern_enc: string | null }> = [];
      if (pattern) {
        rules.push({ kind: "match", path: null, content_hmac: null, pattern_enc: opts.dryRun ? null : suppressionCipher(this.hmacKey!).encrypt(opts.match!) });
      } else if (opts.path !== undefined) {
        if (!this.pathSuppressed(opts.path)) rules.push({ kind: "path", path: opts.path, content_hmac: null, pattern_enc: null });
      } else {
        for (const c of changes) if (c.content_hmac) rules.push({ kind: "content", path: c.path, content_hmac: c.content_hmac, pattern_enc: null });
      }
      // B2: owner notes. A match rule applies to every note, as it applies to every later capture and every later note.
      // Without a match: the notes on a forgotten version, and with --path alone all the notes on that path.
      const changedIds = new Set(rows.map((r) => r.id));
      const pathOnly = opts.path !== undefined && !ids.length;
      const noteRows = statement(this.db, `SELECT a.id, a.note, a.version_id, f.path FROM memory_annotations a JOIN memory_files f ON f.id = a.file_id ORDER BY a.id`)
        .all() as Array<{ id: number; note: string; version_id: number | null; path: string }>;
      const noteChanges: Array<{ id: number; note: string }> = [];
      for (const n of noteRows) {
        if (pattern) {
          if (n.note.match(pattern)) noteChanges.push({ id: n.id, note: n.note.replace(pattern, FORGOTTEN) });
        } else if ((pathOnly && n.path === opts.path) || (n.version_id !== null && changedIds.has(n.version_id))) {
          if (action === "delete" || n.note !== FORGOTTEN) noteChanges.push({ id: n.id, note: FORGOTTEN });
        }
      }
      const result: ForgetResult = {
        dry_run: !!opts.dryRun, action, files: new Set(changes.map((c) => c.file_id)).size, versions: changes.length,
        matches: changes.reduce((sum, c) => sum + c.count, 0), version_ids: changes.map((c) => c.id), audit_seq: null,
        notes: noteChanges.length, note_ids: noteChanges.map((n) => n.id), suppressions: rules.length, cleanup: null,
      };
      return { action, changes, noteChanges, rules, result };
    };
    if (opts.dryRun) return plan().result;

    // SQLite overwrites freed space with zeros on this connection, so the old text does not stay in free pages.
    this.db.pragma("secure_delete = ON");
    const now = this.now().toISOString();
    const done = this.db.transaction(() => {
      const { action, changes, noteChanges, rules, result } = plan();
      if (!changes.length && !rules.length && !noteChanges.length) return result;
      const gate = statement(this.db, "UPDATE memory_forget_gate SET open = ? WHERE id = 1");
      gate.run(1);
      // The HMAC and the size describe the old content, so they go too.
      const update = statement(this.db, `UPDATE memory_versions SET content = ?, content_hmac = NULL, size_bytes = NULL, redactions = ?,
        forgotten_at = ? WHERE id = ?`);
      const remove = statement(this.db, "DELETE FROM memory_versions WHERE id = ?");
      for (const c of changes) {
        if (action === "delete") { remove.run(c.id); continue; }
        const counts = JSON.parse(c.redactions) as Redaction[];
        const old = counts.find((r) => r.type === "forgotten");
        if (old) old.count += c.count; else counts.push({ type: "forgotten", count: c.count });
        counts.sort((a, b) => a.type.localeCompare(b.type));
        update.run(c.content, JSON.stringify(counts), now, c.id);
      }
      // Dedup proposals keep no copy of forgotten text. A proposal with one member left is gone too.
      for (const c of changes) statement(this.db, "DELETE FROM memory_dedup_members WHERE version_id = ?").run(c.id);
      statement(this.db, `DELETE FROM memory_dedup_members WHERE group_id IN
        (SELECT group_id FROM memory_dedup_members GROUP BY group_id HAVING COUNT(*) < 2)`).run();
      statement(this.db, "DELETE FROM memory_dedup_groups WHERE id NOT IN (SELECT group_id FROM memory_dedup_members)").run();
      // B2: the owner notes. --delete removes the row. The default keeps the row with the text replaced.
      const noteUpdate = statement(this.db, "UPDATE memory_annotations SET note = ? WHERE id = ?");
      const noteRemove = statement(this.db, "DELETE FROM memory_annotations WHERE id = ?");
      for (const n of noteChanges) if (action === "delete") noteRemove.run(n.id); else noteUpdate.run(n.note, n.id);
      const { seq } = this.audit.append({
        ts: now, agent: "warden-memory", tool: "memory_forget", question: null, purpose: null, task_id: null, jev: null, items: [],
        approval_path: "owner", weak: false, status: "ok", request_id: null, source: "memory",
        forget: {
          action, reason, by: [...(ids.length ? ["id" as const] : []), ...(opts.path !== undefined ? ["path" as const] : []),
            ...(pattern ? [opts.regex ? "regex" as const : "literal" as const] : [])],
          path: opts.path ?? null, version_ids: result.version_ids, file_ids: [...new Set(changes.map((c) => c.file_id))],
          versions: result.versions, matches: result.matches, suppressions: rules.map((r) => r.kind),
          ...(result.notes ? { note_ids: result.note_ids } : {}),
        },
      });
      const insert = statement(this.db, `INSERT INTO memory_suppressions (kind, path, content_hmac, pattern_enc, regex, ignore_case, created_at, audit_seq)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const r of rules) insert.run(r.kind, r.path, r.content_hmac, r.pattern_enc, opts.regex ? 1 : 0, opts.ignoreCase ? 1 : 0, now, seq);
      gate.run(0);
      // The gate must never commit open.
      if ((statement(this.db, "SELECT open FROM memory_forget_gate WHERE id = 1").get() as { open: number }).open !== 0) {
        throw new Error("the forget gate did not close");
      }
      return { ...result, audit_seq: seq };
    }).immediate();
    if (done.audit_seq === null) return done;
    this.suppressionCache = null;
    return { ...done, cleanup: this.cleanStorage(!!opts.vacuum) };
  }

  /**
   * push the change out of the WAL file into the main file, and truncate the WAL. VACUUM rewrites the whole file.
   * Old bytes can still exist outside this file: backups, other copies, and blocks that the disk has not reused.
   */
  private cleanStorage(vacuum: boolean): ForgetResult["cleanup"] {
    const memory = this.db.name === ":memory:";
    let checkpoint = false;
    if (!memory) {
      try {
        const [row] = this.db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
        checkpoint = row?.busy === 0;
      } catch { /* Another connection holds the WAL. The next checkpoint moves the change. */ }
    }
    let vacuumed = false;
    if (vacuum && !memory) {
      this.db.exec("VACUUM");
      vacuumed = true;
      try { this.db.pragma("wal_checkpoint(TRUNCATE)"); } catch { /* As above. */ }
    }
    return { secure_delete: true, wal_checkpoint: checkpoint, vacuum: vacuumed };
  }

  /** the rules without decryption. Path and content rules are plain, so a read without the HMAC key works. */
  private suppressions(): { paths: Set<string>; contents: Set<string> } {
    const stamp = JSON.stringify(statement(this.db, "SELECT COUNT(*) AS n, MAX(id) AS last, COUNT(lifted_at) AS lifted FROM memory_suppressions").get());
    if (this.suppressionCache?.stamp === stamp) return this.suppressionCache;
    const rows = statement(this.db, "SELECT * FROM memory_suppressions WHERE lifted_at IS NULL").all() as SuppressionRow[];
    const paths = new Set<string>();
    const contents = new Set<string>();
    for (const r of rows) {
      if (r.kind === "path" && r.path) paths.add(r.path);
      if (r.kind === "content" && r.path && r.content_hmac) contents.add(`${r.path}\u0000${r.content_hmac}`);
    }
    this.suppressionCache = { stamp, paths, contents, encrypted: rows.filter((r) => r.kind === "match" && r.pattern_enc), matches: null };
    return this.suppressionCache;
  }

  /** the match rules. They are encrypted, so only a store with the HMAC key reads them (capture, a new note). */
  private matchRules(): RegExp[] {
    this.suppressions();
    const cache = this.suppressionCache!;
    if (cache.matches) return cache.matches;
    const matches: RegExp[] = [];
    for (const r of cache.encrypted) {
      // Fail closed: a rule that Warden cannot read (such as after a new HMAC key) stops every capture and every new note.
      if (!this.hmacKey) throw new Error("Warden needs the memory HMAC key to apply the forget rules.");
      let text: string;
      try {
        text = suppressionCipher(this.hmacKey).decrypt(r.pattern_enc!);
      } catch {
        throw new Error("A forget rule cannot be read with this memory key. Warden captures nothing until the owner fixes the key.");
      }
      const source = r.regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      matches.push(new RegExp(source, r.ignore_case ? "gi" : "g"));
    }
    cache.matches = matches;
    return matches;
  }

  private toItem(f: MemoryFileRow & { machine_label: string }, filter: ItemFilter): MemoryItem {
    // Without history, only the newest version with content is needed. That keeps recall cheap on large items.
    const rows = (filter.includeHistory
      ? statement(this.db, "SELECT * FROM memory_versions WHERE file_id = ? ORDER BY version DESC")
      : statement(this.db, "SELECT * FROM memory_versions WHERE file_id = ? AND event != 'delete' ORDER BY version DESC LIMIT 1"))
      .all(f.id) as MemoryVersionRow[];
    const latestContent = rows.find((r) => r.event !== "delete");
    const state = (r: MemoryVersionRow): VersionState => {
      // A version that forget --match changed keeps its state: only the match is gone. A whole forgotten version is "forgotten".
      if (r.forgotten_at && r.content === FORGOTTEN) return "forgotten";
      if (r.event === "delete") return "deleted-source";
      if (r.id !== latestContent?.id) return "superseded";
      return f.deleted ? "deleted-source" : "current";
    };
    const view = (r: MemoryVersionRow): ItemVersion => ({
      version_id: r.id, version: r.version, event: r.event, state: state(r), captured_at: r.captured_at, source_modified_at: r.file_mtime,
      capture_method: r.capture_method, redactions: JSON.parse(r.redactions) as Redaction[], content: r.content,
    });
    const visible = rows.map(view).filter((v) => filter.includeForgotten || v.state !== "forgotten");
    const top = visible.find((v) => v.version_id === latestContent?.id);
    const current = top && (top.state === "current" || (top.state === "deleted-source" && filter.includeDeleted)
      || (top.state === "forgotten" && filter.includeForgotten)) ? top : null;
    // B2: a note that forget replaced as a whole is shown in owner views with forgotten versions only. Recall never shows it.
    const notes = (statement(this.db, "SELECT id, note, created_at, version_id FROM memory_annotations WHERE file_id = ? ORDER BY id").all(f.id) as MemoryItem["notes"])
      .filter((n) => filter.includeForgotten || n.note !== FORGOTTEN);
    return {
      id: f.id, source_tool: f.tool, kind: f.kind, root: f.root, project: f.project, path: f.path, machine: f.machine, machine_label: f.machine_label,
      first_seen_at: f.first_seen_at, last_seen_at: f.last_seen_at, state: latestContent ? state(latestContent) : "deleted-source",
      owner_corrected: notes.length > 0, current,
      history: filter.includeHistory ? visible.filter((v) => v !== current) : [],
      notes,
    };
  }

  /** The next version number. It never repeats a number that forget --delete removed. */
  private nextVersion(file: MemoryFileRow, latest: MemoryVersionRow | undefined): number {
    return Math.max(latest?.version ?? 0, file.last_version ?? 0) + 1;
  }

  private latest(fileId: number): MemoryVersionRow | undefined {
    return statement(this.db, "SELECT * FROM memory_versions WHERE file_id = ? ORDER BY version DESC LIMIT 1").get(fileId) as MemoryVersionRow | undefined;
  }

  private ensureFile(info: Classified, now: string): MemoryFileRow {
    const existing = this.file(info.path);
    if (existing) return existing;
    statement(this.db, `INSERT INTO memory_files (machine, path, tool, kind, is_index, root, project, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(this.machine, info.path, info.tool, info.kind, info.index ? 1 : 0, info.root, info.project, now, now);
    return this.file(info.path)!;
  }

  /**
   * The audit entry and the version row are written in one transaction. The version row names the audit entry.
   * The audit entry holds the HMAC but not the size: it is immutable, and an exact size narrows a short secret.
   */
  private append(file: MemoryFileRow, info: Classified, v: {
    event: MemoryCapture["event"]; content: string | null; hash: string | null; size: number | null; mtime: string | null;
    redactions: Redaction[]; now: string; method: CaptureMethod;
  }, version: number): void {
    const memory: MemoryCapture = {
      event: v.event, category: "memory", tool: info.tool, kind: info.kind, index: info.index, root: info.root, path: info.path, project: info.project,
      machine: this.machine, ...(this.machineLabel !== this.machine ? { machine_label: this.machineLabel } : {}), version, capture_method: v.method,
      content_hmac: v.hash, file_mtime: v.mtime, redactions: v.redactions,
    };
    const { seq } = this.audit.append({
      ts: v.now, agent: "warden-memory", tool: "memory_capture", question: null, purpose: null, task_id: null, jev: null, items: [],
      approval_path: "none", weak: false, status: "ok", request_id: null, source: "memory", memory,
    });
    statement(this.db, `INSERT INTO memory_versions (file_id, version, event, content, content_hmac, size_bytes, file_mtime, captured_at,
      capture_method, redactions, audit_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(file.id, version, v.event, v.content, v.hash, v.size, v.mtime, v.now, v.method, JSON.stringify(v.redactions), seq);
    statement(this.db, "UPDATE memory_files SET last_version = MAX(last_version, ?) WHERE id = ?").run(version, file.id);
  }
}
