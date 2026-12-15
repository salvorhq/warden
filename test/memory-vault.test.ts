import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteAuditLog } from "../src/audit.js";
import { openDb } from "../src/db.js";
import { contentHmac } from "../src/memory/hmac-key.js";
import { machineIdPath, resolveMachine } from "../src/memory/machine.js";
import { classify, encodeProject } from "../src/memory/paths.js";
import { parseCodexSession, prepareWorkDir } from "../src/memory/sources.js";
import { FORGOTTEN, MemoryStore } from "../src/memory/store.js";
import { MemoryWatcher } from "../src/memory/watcher.js";

// Every test uses a temp home folder, a temp Warden home and fictional data only.

let home: string;
let wardenHome: string;
let db: Database.Database;
let audit: SqliteAuditLog;
let store: MemoryStore;
let logs: string[];
const KEY = Buffer.alloc(32, 9);
const watchers: MemoryWatcher[] = [];
const P = "projects/-Users-alex-code-demo/memory";
const j = (...parts: string[]) => parts.join("");
// A fictional leftover that no redaction rule knows.
const LEAK = j("walrus", "-copper-", "eleven11");

const write = (rel: string, text: string | Buffer) => {
  const path = join(home, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const newWatcher = (opts: Partial<ConstructorParameters<typeof MemoryWatcher>[0]> = {}) => {
  const w = new MemoryWatcher({ home, store, log: (l) => logs.push(l), rescanMs: 0, watch: false, debounceMs: 50, workDir: join(wardenHome, "tmp"), ...opts });
  watchers.push(w);
  return w;
};
const health = (source: string) => store.health().find((h) => h.source === source)!;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "warden-vault-home-")));
  wardenHome = join(home, ".config", "warden");
  mkdirSync(wardenHome, { recursive: true, mode: 0o700 });
  db = openDb(":memory:");
  audit = new SqliteAuditLog(db);
  store = new MemoryStore(db, audit, { id: "m_00000000000000aa", label: "alex-mac" }, KEY);
  logs = [];
});
afterEach(() => {
  for (const w of watchers.splice(0)) w.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

describe("scan health and source gaps", () => {
  it("records the state, the counts and the last healthy scan of each source", () => {
    write(".claude/CLAUDE.md", "- Alex likes short PRs\n");
    write(`.claude/${P}/MEMORY.md`, "- the demo app uses vitest\n");
    write(`.claude/${P}/big.md`, "x".repeat(1024 * 1024 + 1));
    write(".codex/AGENTS.md", "- run the tests first\n");
    const r = newWatcher().scan();
    expect(r).toMatchObject({ captured: 3, skipped: 1, errors: 0 });
    const claude = health("claude-code");
    expect(claude).toMatchObject({ state: "ok", counts: { seen: 3, captured: 2, skipped: 1, errors: 0 } });
    expect(claude.last_success_at).toBe(claude.last_scan_at);
    expect(claude.skips).toEqual([{ reason: "larger than 1 MiB", count: 1, examples: [`.claude/${P}/big.md`] }]);
    expect(health("codex-files")).toMatchObject({ state: "ok", counts: { seen: 1, captured: 1 } });
    // No Grok Build folder and no Codex memory store: "empty", not "ok".
    expect(health("grok-build").state).toBe("empty");
    expect(health("codex-memory-db").state).toBe("empty");
    // Codex sessions are off by default. Muse Code is a visible gap.
    expect(health("codex-sessions")).toMatchObject({ state: "off" });
    expect(health("muse-code")).toMatchObject({ state: "unsupported" });
    expect(health("muse-code").detail).toMatch(/Not supported yet/);
    // Counts, reasons and paths only. No content in the health rows.
    expect(JSON.stringify(db.prepare("SELECT * FROM memory_source_health").all())).not.toContain("short PRs");
  });

  it("a rescan records a healthy scan also when nothing changed, so last capture is not the health signal", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-10T10:00:00Z"));
    write(".claude/CLAUDE.md", "- rule\n");
    const w = newWatcher();
    w.scan();
    vi.setSystemTime(new Date("2026-11-10T10:10:00Z"));
    expect(w.scan()).toMatchObject({ captured: 0, unchanged: 1 });
    expect(health("claude-code")).toMatchObject({ state: "ok", last_scan_at: "2026-11-10T10:10:00.000Z", last_success_at: "2026-11-10T10:10:00.000Z" });
    expect(store.status().last_capture).toBe("2026-11-10T10:00:00.000Z");
  });

  it("shows a folder that cannot be read as inaccessible", () => {
    write(".claude/rules/r.md", "- rule\n");
    const real = fs.readdirSync;
    vi.spyOn(fs, "readdirSync").mockImplementation(((path: fs.PathLike, opts?: unknown) => {
      if (String(path) === join(home, ".claude", "rules")) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return (real as (p: fs.PathLike, o?: unknown) => unknown)(path, opts);
    }) as typeof fs.readdirSync);
    newWatcher().scan();
    const h = health("claude-code");
    expect(h.state).toBe("inaccessible");
    expect(h.errors[0]).toMatchObject({ path: ".claude/rules" });
    expect(h.errors[0]!.error).toContain("EACCES");
    expect(h.errors[0]!.error).not.toContain(home);
    expect(h.last_success_at).toBeNull();
  });
});

describe("failure isolation and retries", () => {
  it("one file error does not end the scan; the file is retried and then captured", () => {
    vi.useFakeTimers();
    write(".claude/rules/a.md", "- a\n");
    write(".claude/rules/b.md", "- b\n");
    write(".claude/rules/c.md", "- c\n");
    const real = store.capture.bind(store);
    let failB = 2;
    vi.spyOn(store, "capture").mockImplementation((info, raw, stat, method) => {
      if (info.path === ".claude/rules/b.md" && failB-- > 0) throw new Error("database is locked");
      return real(info, raw, stat, method);
    });
    const w = newWatcher({ debounceMs: 100 });
    const r = w.start();
    expect(r).toMatchObject({ captured: 2, errors: 1 });
    expect(store.livePaths()).toEqual([".claude/rules/a.md", ".claude/rules/c.md"]);
    const h = health("claude-code");
    expect(h.state).toBe("ok");
    expect(h.counts.errors).toBe(1);
    expect(h.errors).toEqual([expect.objectContaining({ path: ".claude/rules/b.md", error: "database is locked" })]);
    expect(h.last_success_at).toBeNull();
    // First retry after 200 ms fails again; the second after 400 ms more succeeds.
    vi.advanceTimersByTime(200);
    expect(store.livePaths()).not.toContain(".claude/rules/b.md");
    vi.advanceTimersByTime(400);
    expect(store.livePaths()).toContain(".claude/rules/b.md");
    expect(health("claude-code").errors).toHaveLength(2);
  });

  it("a source with errors and no item is inaccessible, not ok", () => {
    mkdirSync(join(home, ".codex", "memories_1.sqlite"), { recursive: true });
    newWatcher().scan();
    const h = health("codex-memory-db");
    expect(h).toMatchObject({ state: "inaccessible", last_success_at: null });
    expect(h.errors[0]!.error).toContain("not a regular file");
  });

  it("does not trust a copy of a Codex store that changed during each copy", () => {
    const live = join(home, ".codex", "memories_1.sqlite");
    mkdirSync(dirname(live), { recursive: true });
    const c = new Database(live);
    c.exec("CREATE TABLE stage1_outputs (thread_id TEXT PRIMARY KEY, source_updated_at INTEGER, raw_memory TEXT, rollout_summary TEXT, rollout_slug TEXT, generated_at INTEGER)");
    c.close();
    const real = fs.lstatSync;
    let bump = 0;
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, o?: unknown) => {
      const st = (real as (p: fs.PathLike, o?: unknown) => fs.Stats)(p, o);
      return String(p) === live ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mtimeMs: st.mtimeMs + ++bump }) : st;
    }) as typeof fs.lstatSync);
    newWatcher().scan();
    expect(health("codex-memory-db").errors[0]!.error).toMatch(/changed during each copy/);
  });

  it("does not read a skipped file again while its stat key stays the same", () => {
    const rel = ".codex/sessions/2026/10/02/rollout-2026-10-02T08-00-00-01dd.jsonl.zst";
    write(rel, "this is not zstd data");
    const w = newWatcher({ codexSessions: true });
    w.scan();
    expect(health("codex-sessions").skips[0]!.reason).toMatch(/compressed session is damaged/);
    const open = vi.spyOn(fs, "openSync");
    w.scan();
    expect(open.mock.calls.some(([p]) => String(p).endsWith("01dd.jsonl.zst"))).toBe(false);
    expect(health("codex-sessions").skips[0]!.count).toBe(1);
  });

  it("an error in the Codex memory store does not stop the file roots", () => {
    write(".claude/CLAUDE.md", "- rule\n");
    write(".codex/memories_1.sqlite", "not a database at all, just text");
    const r = newWatcher().scan();
    expect(r.captured).toBe(1);
    expect(health("codex-memory-db").errors.length + (health("codex-memory-db").state === "unsupported" ? 1 : 0)).toBeGreaterThan(0);
    expect(health("claude-code").state).toBe("ok");
  });
});

describe("recovery, overlap and watcher reattachment", () => {
  it("captures a file that was replaced by a new inode", () => {
    const rel = ".claude/rules/swap.md";
    write(rel, "- first\n");
    const w = newWatcher();
    w.scan();
    const tmp = write(".claude/rules/swap.md.tmp", "- second\n");
    renameSync(tmp, join(home, rel));
    w.scan();
    expect(store.versions(rel).map((v) => [v.event, v.content])).toEqual([["add", "- first\n"], ["edit", "- second\n"]]);
  });

  it("a removed and re-created folder gives tombstones, then new versions in the same history", () => {
    write(".codex/memories/one.md", "- one\n");
    write(".codex/memories/two.md", "- two\n");
    const w = newWatcher();
    w.scan();
    rmSync(join(home, ".codex", "memories"), { recursive: true });
    expect(w.scan().tombstoned).toBe(2);
    write(".codex/memories/one.md", "- one again\n");
    w.scan();
    expect(store.versions(".codex/memories/one.md").map((v) => [v.version, v.event])).toEqual([[1, "add"], [2, "delete"], [3, "add"]]);
    expect(store.versions(".codex/memories/two.md").map((v) => v.event)).toEqual(["add", "delete"]);
  });

  it("a watch error closes the watch and the next scan attaches it again", () => {
    vi.useFakeTimers();
    mkdirSync(join(home, ".claude", "rules"), { recursive: true });
    const fakes: Array<EventEmitter & { close: () => void; dir: string }> = [];
    vi.spyOn(fs, "watch").mockImplementation(((dir: fs.PathLike) => {
      const f = Object.assign(new EventEmitter(), { close: vi.fn(), dir: String(dir) });
      fakes.push(f);
      return f as unknown as fs.FSWatcher;
    }) as unknown as typeof fs.watch);
    const w = newWatcher({ watch: true, debounceMs: 100 });
    w.start();
    const rules = join(home, ".claude", "rules");
    expect(w.watched()).toContain(rules);
    fakes.find((f) => f.dir === rules)!.emit("error", new Error("the folder went away"));
    expect(w.watched()).not.toContain(rules);
    expect(logs.join("\n")).toContain("watch error on .claude/rules");
    vi.advanceTimersByTime(150);
    expect(w.watched()).toContain(rules);
    expect(fakes.filter((f) => f.dir === rules)).toHaveLength(2);
  });

  it("a second scan during a scan does nothing, and an older read from an overlapping scan does not win", () => {
    const rel = ".claude/rules/race.md";
    write(rel, "- new\n");
    const w = newWatcher();
    // A log line during the scan asks for another scan. It must not run inside the first one.
    let inner: ReturnType<MemoryWatcher["scan"]> | null = null;
    (w as unknown as { log: (l: string) => void }).log = (l) => { logs.push(l); if (!inner) inner = w.scan(); };
    w.scan();
    expect(inner).toMatchObject({ busy: true });
    // Another process stored the newer file first. A read with an older mtime from an overlapping scan loses.
    const info = classify(join(home, rel), w.roots)!;
    expect(store.capture(info, "- old\n", { mtime: new Date(Date.now() - 60_000), key: "old" }).result).toBe("stale");
    expect(store.versions(rel).map((v) => v.content)).toEqual(["- new\n"]);
  });

  it("two watchers on one database file do not duplicate versions", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-vault-db-"));
    try {
      const path = join(dir, "warden.db");
      const one = openDb(path);
      const two = openDb(path);
      const machine = { id: "m_00000000000000bb", label: "alex-mac" };
      const s1 = new MemoryStore(one, new SqliteAuditLog(one), machine, KEY);
      const s2 = new MemoryStore(two, new SqliteAuditLog(two), machine, KEY);
      write(".claude/rules/both.md", "- shared\n");
      const w1 = new MemoryWatcher({ home, store: s1, log: () => {}, rescanMs: 0, watch: false, workDir: join(wardenHome, "tmp") });
      const w2 = new MemoryWatcher({ home, store: s2, log: () => {}, rescanMs: 0, watch: false, workDir: join(wardenHome, "tmp") });
      w1.scan();
      w2.scan();
      write(".claude/rules/both.md", "- shared, edited\n");
      w2.scan();
      w1.scan();
      expect(s1.versions(".claude/rules/both.md").map((v) => [v.version, v.content])).toEqual([[1, "- shared\n"], [2, "- shared, edited\n"]]);
      expect(new SqliteAuditLog(one).verify().ok).toBe(true);
      one.close();
      two.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stable machine identity", () => {
  it("keeps one history when the host name changes, and moves rows from before the stable id", () => {
    const path = machineIdPath(wardenHome);
    // Rows from before this fix hold the host name.
    const legacy = new MemoryStore(db, audit, "old-name", KEY);
    write(".claude/rules/r.md", "- one\n");
    new MemoryWatcher({ home, store: legacy, log: () => {}, rescanMs: 0, watch: false }).scan();
    const before = legacy.file(".claude/rules/r.md")!;
    const first = resolveMachine(db, "alex-mac.tail1234.ts.net", { path });
    expect(first.id).toMatch(/^m_[0-9a-f]{16}$/);
    expect(first.label).toBe("alex-mac");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const moved = db.prepare("SELECT id, machine FROM memory_files").all();
    expect(moved).toEqual([{ id: before.id, machine: first.id }]);
    // A rename: the same id, a new label, the same file row and version numbers.
    const renamed = resolveMachine(db, "alex-studio", { path });
    expect(renamed).toEqual({ id: first.id, label: "alex-studio" });
    const s = new MemoryStore(db, audit, renamed, KEY);
    write(".claude/rules/r.md", "- two\n");
    new MemoryWatcher({ home, store: s, log: () => {}, rescanMs: 0, watch: false }).scan();
    expect(s.versions(".claude/rules/r.md").map((v) => v.version)).toEqual([1, 2]);
    expect(s.file(".claude/rules/r.md")!.id).toBe(before.id);
    const labels = (db.prepare("SELECT label FROM memory_machine_labels ORDER BY label").all() as Array<{ label: string }>).map((r) => r.label);
    expect(labels).toEqual(["alex-mac", "alex-studio", "old-name"]);
    expect(s.items()[0]!.machine_label).toBe("alex-studio");
    // A lost id file comes back with the same id, because the database knows one machine.
    unlinkSync(path);
    expect(resolveMachine(db, "alex-studio", { path }).id).toBe(first.id);
  });

  it("with two old host names for the same path, the leftover row shows as deleted-source, not as a second current item", () => {
    const path = machineIdPath(wardenHome);
    write(".claude/rules/r.md", "- one\n");
    for (const name of ["first-name", "second-name"]) {
      new MemoryWatcher({ home, store: new MemoryStore(db, audit, name, KEY), log: () => {}, rescanMs: 0, watch: false }).scan();
    }
    const m = resolveMachine(db, "alex-mac", { path });
    const rows = db.prepare("SELECT machine, deleted FROM memory_files ORDER BY id").all() as Array<{ machine: string; deleted: number }>;
    expect(rows.filter((r) => r.machine === m.id && !r.deleted)).toHaveLength(1);
    expect(rows.filter((r) => r.machine !== m.id).every((r) => r.deleted === 1)).toBe(true);
    expect(new MemoryStore(db, audit, m, KEY).items().map((i) => i.path)).toEqual([".claude/rules/r.md"]);
  });

  it("refuses a damaged id file", () => {
    const path = machineIdPath(wardenHome);
    writeFileSync(path, "not-an-id\n", { mode: 0o600 });
    expect(() => resolveMachine(db, "alex-mac", { path })).toThrow(/not valid/);
  });
});

describe("schema rebuild for the new sources", () => {
  it("rebuilds old memory tables with the new CHECK lists and keeps ids, the sequence and the triggers", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-vault-mig-"));
    try {
      const path = join(dir, "warden.db");
      const old = new Database(path);
      // The older tables, as an older build made them.
      old.exec(`CREATE TABLE memory_files (id INTEGER PRIMARY KEY AUTOINCREMENT, machine TEXT NOT NULL, path TEXT NOT NULL,
          tool TEXT NOT NULL CHECK (tool IN ('claude-code','codex')), kind TEXT NOT NULL CHECK (kind IN ('rules','notes')),
          is_index INTEGER NOT NULL DEFAULT 0 CHECK (is_index IN (0,1)), root TEXT NOT NULL, project TEXT, first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0,1)), stat_key TEXT,
          last_version INTEGER NOT NULL DEFAULT 0, UNIQUE (machine, path));
        CREATE TABLE memory_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL REFERENCES memory_files(id),
          version INTEGER NOT NULL, event TEXT NOT NULL CHECK (event IN ('add','edit','delete')), content TEXT, content_hmac TEXT,
          size_bytes INTEGER, file_mtime TEXT, captured_at TEXT NOT NULL, capture_method TEXT NOT NULL CHECK (capture_method IN ('file')),
          category TEXT NOT NULL DEFAULT 'memory' CHECK (category IN ('memory')), redactions TEXT NOT NULL DEFAULT '[]',
          audit_seq INTEGER NOT NULL, forgotten_at TEXT, CHECK ((event = 'delete') = (content IS NULL)), UNIQUE (file_id, version));
        INSERT INTO memory_files (id, machine, path, tool, kind, root, first_seen_at, last_seen_at, last_version)
          VALUES (7, 'old-host', '.codex/AGENTS.md', 'codex', 'rules', 'codex-agents-md', 't', 't', 3);
        INSERT INTO memory_versions (id, file_id, version, event, content, captured_at, capture_method, audit_seq)
          VALUES (40, 7, 3, 'add', '- keep me', 't', 'file', 1);
        UPDATE sqlite_sequence SET seq = 55 WHERE name = 'memory_versions';`);
      old.close();
      const next = openDb(path);
      expect(next.prepare("SELECT id, file_id, version, content FROM memory_versions").all()).toEqual([{ id: 40, file_id: 7, version: 3, content: "- keep me" }]);
      expect((next.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'memory_versions'").get() as { seq: number }).seq).toBe(55);
      expect(() => next.prepare("UPDATE memory_versions SET content = 'x'").run()).toThrow(/append-only/);
      expect(next.pragma("foreign_keys", { simple: true })).toBe(1);
      next.prepare(`INSERT INTO memory_files (machine, path, tool, kind, root, first_seen_at, last_seen_at)
        VALUES ('m', '.grok/rules/a.md', 'grok-build', 'rules', 'grok-rules', 't', 't')`).run();
      const id = (next.prepare("SELECT id FROM memory_files WHERE tool = 'grok-build'").get() as { id: number }).id;
      next.prepare(`INSERT INTO memory_versions (file_id, version, event, content, captured_at, capture_method, audit_seq)
        VALUES (?, 1, 'add', 'x', 't', 'session', 2)`).run(id);
      expect((next.prepare("SELECT MAX(id) AS id FROM memory_versions").get() as { id: number }).id).toBe(56);
      next.close();
      // A second open changes nothing.
      openDb(path).close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("forget: the copy only, no recapture, storage cleanup", () => {
  it("never touches the source file", () => {
    const rel = ".claude/rules/leak.md";
    const path = write(rel, `- token ${LEAK}\n`);
    newWatcher().scan();
    const before = { bytes: readFileSync(path), stat: statSync(path) };
    store.forget({ path: rel, reason: "fake leak" });
    store.forget({ match: LEAK, reason: "fake leak" });
    store.forget({ path: rel, delete: true, reason: "fake leak" });
    expect(readFileSync(path)).toEqual(before.bytes);
    const after = statSync(path);
    expect([after.mtimeMs, after.ino, after.mode]).toEqual([before.stat.mtimeMs, before.stat.ino, before.stat.mode]);
  });

  it("a match forget keeps the text out of later captures: rescan, event, re-created file and a new watcher", () => {
    vi.useFakeTimers();
    const rel = `.claude/${P}/MEMORY.md`;
    const path = write(rel, `- the vpn word is ${LEAK}\n`);
    const w = newWatcher({ debounceMs: 100 });
    w.start();
    store.forget({ match: LEAK, reason: "fake leak" });
    // Rescan of an unchanged file.
    w.scan();
    // An edit and an event.
    writeFileSync(path, `- the vpn word is ${LEAK}\n- more\n`);
    w.notify(path);
    vi.advanceTimersByTime(150);
    // A re-created file (new inode) and a fresh watcher with no stat keys (the fallback path).
    unlinkSync(path);
    w.scan();
    write(rel, `- again ${LEAK}\n`);
    db.prepare("UPDATE memory_files SET stat_key = NULL").run();
    newWatcher().scan();
    const stored = JSON.stringify(db.prepare("SELECT * FROM memory_versions").all()) + JSON.stringify(db.prepare("SELECT * FROM audit").all());
    expect(stored).not.toContain(LEAK);
    expect(store.versions(rel).filter((v) => v.content).map((v) => v.content)).toEqual([
      `- the vpn word is ${FORGOTTEN}\n`, `- the vpn word is ${FORGOTTEN}\n- more\n`, `- again ${FORGOTTEN}\n`,
    ]);
    // The rule is encrypted: the database holds neither the text nor its plain form.
    expect(JSON.stringify(db.prepare("SELECT * FROM memory_suppressions").all())).not.toContain(LEAK);
  });

  it("an id forget keeps that exact content out, and a path forget stops the path until resume", () => {
    const a = ".claude/rules/a.md";
    const b = ".claude/rules/b.md";
    const pa = write(a, "- private A\n");
    write(b, "- private B\n");
    const w = newWatcher();
    w.scan();
    store.forget({ ids: [store.versions(a)[0]!.id], reason: "x" });
    // The same content again after a new inode: not captured. Other content: captured.
    unlinkSync(pa);
    w.scan();
    write(a, "- private A\n");
    w.scan();
    expect(store.versions(a).map((v) => v.content)).toEqual([FORGOTTEN, null]);
    writeFileSync(pa, "- new A\n");
    w.scan();
    expect(store.versions(a).at(-1)!.content).toBe("- new A\n");
    store.forget({ path: b, reason: "stop b" });
    write(b, "- private B, edited\n");
    expect(w.scan().suppressed).toBe(1);
    expect(health("claude-code").counts.suppressed).toBe(1);
    expect(store.versions(b).map((v) => v.content)).toEqual([FORGOTTEN]);
    store.resumePath(b, "it is clean");
    w.scan();
    expect(store.versions(b).at(-1)!.content).toBe("- private B, edited\n");
  });

  it("a rule that the key cannot read stops every capture (fail closed)", () => {
    write(".claude/rules/a.md", `- ${LEAK}\n`);
    newWatcher().scan();
    store.forget({ match: LEAK, reason: "x" });
    const other = new MemoryStore(db, audit, { id: "m_00000000000000aa", label: "alex-mac" }, Buffer.alloc(32, 1));
    write(".claude/rules/b.md", `- ${LEAK}\n`);
    const r = new MemoryWatcher({ home, store: other, log: () => {}, rescanMs: 0, watch: false }).scan();
    expect(r.errors).toBeGreaterThan(0);
    expect(r.captured).toBe(0);
    expect(JSON.stringify(db.prepare("SELECT content FROM memory_versions").all())).not.toContain(LEAK);
  });

  it("removes the old bytes from the database file and the WAL file", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-vault-clean-"));
    try {
      const path = join(dir, "warden.db");
      const file = openDb(path);
      const s = new MemoryStore(file, new SqliteAuditLog(file), { id: "m_00000000000000cc", label: "alex-mac" }, KEY);
      write(".claude/rules/leak.md", `- ${LEAK} ${"padding ".repeat(50)}\n`);
      new MemoryWatcher({ home, store: s, log: () => {}, rescanMs: 0, watch: false }).scan();
      file.pragma("wal_checkpoint(TRUNCATE)");
      const raw = () => Buffer.concat([readFileSync(path), ...(fs.existsSync(`${path}-wal`) ? [readFileSync(`${path}-wal`)] : [])]).toString("latin1");
      expect(raw()).toContain(LEAK);
      const r = s.forget({ match: LEAK, reason: "fake leak" });
      expect(r.cleanup).toEqual({ secure_delete: true, wal_checkpoint: true, vacuum: false });
      expect(raw()).not.toContain(LEAK);
      expect(s.forget({ match: "padding", reason: "x", vacuum: true }).cleanup?.vacuum).toBe(true);
      // A deleted version leaves a free cell in the page. secure_delete overwrites it.
      const OTHER = j("heron", "-slate-", "twelve12");
      write(".claude/rules/other.md", `- ${OTHER} ${"filler ".repeat(40)}\n`);
      write(".claude/rules/keep.md", `- keep ${"words ".repeat(40)}\n`);
      new MemoryWatcher({ home, store: s, log: () => {}, rescanMs: 0, watch: false }).scan();
      file.pragma("wal_checkpoint(TRUNCATE)");
      expect(raw()).toContain(OTHER);
      s.forget({ path: ".claude/rules/other.md", delete: true, reason: "fake leak" });
      expect(raw()).not.toContain(OTHER);
      file.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Codex memory store", () => {
  /** A fictional Codex memory store with the stage1_outputs table. The schema follows ~/.codex/memories_1.sqlite. */
  const codexDb = (rows: Array<{ id: string; memory: string; summary?: string; slug?: string; updated: number }>, wal = false) => {
    const path = join(home, ".codex", "memories_1.sqlite");
    mkdirSync(dirname(path), { recursive: true });
    const c = new Database(path);
    if (wal) c.pragma("journal_mode = WAL");
    c.exec(`CREATE TABLE IF NOT EXISTS stage1_outputs (thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL, raw_memory TEXT NOT NULL,
      rollout_summary TEXT NOT NULL, rollout_slug TEXT, generated_at INTEGER NOT NULL, usage_count INTEGER, last_usage INTEGER,
      selected_for_phase2 INTEGER NOT NULL DEFAULT 0, selected_for_phase2_source_updated_at INTEGER); DELETE FROM stage1_outputs;`);
    const insert = c.prepare("INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)");
    for (const r of rows) insert.run(r.id, r.updated, r.memory, r.summary ?? "", r.slug ?? null, r.updated + 5);
    return { path, close: () => c.close() };
  };

  it("captures each row from a private copy and never opens the live file", () => {
    const fixture = codexDb([
      { id: "01aa-thread-one", memory: "- The demo repo deploys with make ship", summary: "Fixed the deploy script", slug: "deploy-fix", updated: 1_790_000_000 },
      { id: "01aa-thread-two", memory: "- Alex prefers tabs", updated: 1_790_000_100 },
    ], true);
    const live = join(home, ".codex", "memories_1.sqlite");
    // The writer keeps its connection open, so the newest rows sit in the WAL file.
    expect(fs.existsSync(`${live}-wal`)).toBe(true);
    const before = { main: readFileSync(live), wal: readFileSync(`${live}-wal`), mtime: statSync(live).mtimeMs };
    const w = newWatcher();
    const r = w.scan();
    expect(r.captured).toBe(2);
    const one = store.versions(".codex/memories_1.sqlite/01aa-thread-one");
    expect(one[0]).toMatchObject({ event: "add", capture_method: "sqlite", file_mtime: new Date(1_790_000_000 * 1000).toISOString() });
    expect(one[0]!.content).toBe("# deploy-fix\n\n- The demo repo deploys with make ship\n\n## Session summary\n\nFixed the deploy script\n");
    expect(health("codex-memory-db")).toMatchObject({ state: "ok", counts: { seen: 2, captured: 2 } });
    // The live files did not change, and the copy is gone.
    expect(readFileSync(live)).toEqual(before.main);
    expect(readFileSync(`${live}-wal`)).toEqual(before.wal);
    expect(statSync(live).mtimeMs).toBe(before.mtime);
    expect(fs.readdirSync(join(wardenHome, "tmp"))).toEqual([]);
    fixture.close();
    // An edit of one row, and a removed row.
    codexDb([{ id: "01aa-thread-one", memory: "- The demo repo deploys with make release", updated: 1_790_000_500 }]).close();
    w.scan();
    expect(store.versions(".codex/memories_1.sqlite/01aa-thread-one").map((v) => v.event)).toEqual(["add", "edit"]);
    expect(store.versions(".codex/memories_1.sqlite/01aa-thread-two").map((v) => v.event)).toEqual(["add", "delete"]);
  });

  it("reports an unknown schema as unsupported and reads nothing", () => {
    const path = join(home, ".codex", "memories_1.sqlite");
    mkdirSync(dirname(path), { recursive: true });
    const c = new Database(path);
    c.exec("CREATE TABLE stage1_outputs (thread_id TEXT PRIMARY KEY, body TEXT)");
    c.close();
    newWatcher().scan();
    expect(health("codex-memory-db")).toMatchObject({ state: "unsupported" });
    expect(health("codex-memory-db").detail).toContain("raw_memory");
  });

  it("redacts the rows and applies forget rules to them", () => {
    const secret = j("sk-", "proj-", "AbCdEfGhIjKlMnOpQrStUvWx", "0123456789");
    codexDb([{ id: "t1", memory: `- the key is ${secret}\n- word ${LEAK}`, updated: 1_790_000_000 }]).close();
    const w = newWatcher();
    w.scan();
    const rel = ".codex/memories_1.sqlite/t1";
    expect(store.versions(rel)[0]!.content).not.toContain(secret);
    store.forget({ match: LEAK, reason: "x" });
    codexDb([{ id: "t1", memory: `- word ${LEAK} changed`, updated: 1_790_000_900 }]).close();
    w.scan();
    expect(store.versions(rel).at(-1)!.content).toContain(`word ${FORGOTTEN} changed`);
    store.forget({ path: rel, reason: "stop" });
    codexDb([{ id: "t1", memory: "- something new", updated: 1_790_001_000 }]).close();
    w.scan();
    expect(store.versions(rel).at(-1)!.content).toBe(FORGOTTEN);
    expect(health("codex-memory-db").counts.suppressed).toBe(1);
  });
});

describe("Codex sessions", () => {
  const line = (o: unknown) => JSON.stringify(o);
  const rollout = (cwd: string, turns: Array<[string, string]>) => [
    line({ timestamp: "2026-11-10T09:00:00Z", type: "session_meta", payload: { id: "01bb-session", cwd, cli_version: "0.0.0-test" } }),
    line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n<cwd>/x</cwd>\n</environment_context>" }] } }),
    line({ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "system rules" }] } }),
    ...turns.map(([role, text]) => line({ type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } })),
    line({ type: "response_item", payload: { type: "function_call", name: "shell", arguments: "{\"command\":[\"cat\",\"secret.txt\"]}" } }),
    line({ type: "response_item", payload: { type: "function_call_output", output: "TOOL OUTPUT TEXT" } }),
    line({ type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "REASONING TEXT" }] } }),
    line({ type: "event_msg", payload: { type: "user_message", message: "dup" } }),
  ].join("\n") + "\n";
  const sessionRel = ".codex/sessions/2026/11/10/rollout-2026-11-10T09-00-00-01bb-session.jsonl";

  it("parses only user and assistant text, with the project from cwd", () => {
    const parsed = parseCodexSession(rollout("/Users/alex/code/demo", [["user", "Please fix the build"], ["assistant", "I changed the config."]]))!;
    expect(parsed).toMatchObject({ id: "01bb-session", cwd: "/Users/alex/code/demo", project: "-Users-alex-code-demo", messages: 2, truncated: false });
    expect(parsed.text).toContain("## user\n\nPlease fix the build");
    expect(parsed.text).toContain("## assistant\n\nI changed the config.");
    for (const dropped of ["environment_context", "system rules", "TOOL OUTPUT TEXT", "REASONING TEXT", "secret.txt"]) expect(parsed.text).not.toContain(dropped);
    expect(encodeProject("/Users/alex/code/demo")).toBe("-Users-alex-code-demo");
    expect(parseCodexSession("not json\n")).toBeNull();
  });

  it("is off by default and reads no session file", () => {
    write(sessionRel, rollout("/Users/alex/code/demo", [["user", "hello there"]]));
    const open = vi.spyOn(fs, "openSync");
    newWatcher().scan();
    expect(open.mock.calls.some(([p]) => String(p).includes(".codex/sessions"))).toBe(false);
    expect(store.livePaths()).toEqual([]);
    expect(health("codex-sessions").state).toBe("off");
  });

  it("with the switch on, captures a quiet session with redaction, project attribution and forget rules", () => {
    const secret = j("gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    const path = write(sessionRel, rollout("/Users/alex/code/demo", [["user", `use token ${secret} and word ${LEAK}`], ["assistant", "Done."]]));
    let now = Date.now();
    const w = newWatcher({ codexSessions: true, sessionSettleMs: 10 * 60_000, now: () => new Date(now) });
    // An active session waits.
    expect(w.scan()).toMatchObject({ captured: 0 });
    expect(health("codex-sessions").counts.waiting).toBe(1);
    now += 11 * 60_000;
    w.scan();
    const [v] = store.versions(sessionRel);
    expect(v).toMatchObject({ capture_method: "session", event: "add" });
    expect(v!.content).not.toContain(secret);
    expect(store.file(sessionRel)).toMatchObject({ tool: "codex", kind: "session", root: "codex-sessions", project: "-Users-alex-code-demo" });
    expect(store.sessionProject("01bb-session")).toBe("-Users-alex-code-demo");
    store.forget({ match: LEAK, reason: "x" });
    fs.appendFileSync(path, line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `again ${LEAK}` }] } }) + "\n");
    now += 11 * 60_000;
    fs.utimesSync(path, new Date(now - 11 * 60_000), new Date(now - 11 * 60_000));
    w.scan();
    expect(store.versions(sessionRel)).toHaveLength(2);
    expect(JSON.stringify(db.prepare("SELECT content FROM memory_versions").all())).not.toContain(LEAK);
  });

  it("reads a zstd-compressed session", () => {
    const rel = ".codex/sessions/2026/10/01/rollout-2026-10-01T08-00-00-01cc.jsonl.zst";
    write(rel, zstdCompressSync(Buffer.from(rollout("/Users/alex/code/other", [["user", "compressed hello"]]))));
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(join(home, rel), old, old);
    newWatcher({ codexSessions: true }).scan();
    expect(store.versions(rel)[0]!.content).toContain("compressed hello");
  });

  it("gives Codex memory rows the project of their captured session", () => {
    write(sessionRel, rollout("/Users/alex/code/demo", [["user", "hello"]]));
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(join(home, sessionRel), old, old);
    const c = new Database(join(home, ".codex", "memories_1.sqlite"));
    c.exec(`CREATE TABLE stage1_outputs (thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL, raw_memory TEXT NOT NULL,
      rollout_summary TEXT NOT NULL, rollout_slug TEXT, generated_at INTEGER NOT NULL)`);
    c.prepare("INSERT INTO stage1_outputs VALUES ('01bb-session', 1790000000, '- demo uses pnpm', '', NULL, 1790000001)").run();
    c.close();
    newWatcher({ codexSessions: true }).scan();
    expect(store.file(".codex/memories_1.sqlite/01bb-session")!.project).toBe("-Users-alex-code-demo");
  });
});

describe("Grok Build files", () => {
  it("classifies the documented paths only", () => {
    const roots = { home, moved: null };
    const c = (rel: string) => classify(join(home, rel), roots);
    expect(c(".grok/AGENTS.md")).toMatchObject({ tool: "grok-build", root: "grok-agents-md", kind: "rules" });
    expect(c(".grok/rules/00-writing.md")).toMatchObject({ root: "grok-rules", kind: "rules" });
    expect(c(".grok/rules/sub/deep.md")).toBeNull();
    expect(c(".grok/memory/MEMORY.md")).toMatchObject({ root: "grok-memory", kind: "notes", project: null, index: true });
    expect(c(".grok/memory/ws-1a2b/MEMORY.md")).toMatchObject({ root: "grok-memory", project: "ws-1a2b" });
    expect(c(".grok/memory-v2/global/MEMORY.md")).toMatchObject({ root: "grok-memory-v2", project: null });
    expect(c(".grok/memory-v2/global/topics/prefs.md")).toMatchObject({ root: "grok-memory-v2", project: null });
    expect(c(".grok/memory-v2/workspaces/demo-1a2b3c4d/topics/build.md")).toMatchObject({ project: "demo-1a2b3c4d" });
    expect(c(".grok/memory-v2/workspaces/demo-1a2b3c4d/observations/_inbox/obs.md")).toMatchObject({ project: "demo-1a2b3c4d" });
    for (const no of [".grok/memory-v2/global/index.sqlite", ".grok/memory-v2/global/archive/old.md", ".grok/memory-v2/workspaces/demo/notes.md",
      ".grok/auth.json", ".grok/config.toml", ".grok/sessions/s.md", ".grok/memtrace/1.jsonl", ".grok/rules/notes.txt"]) expect(c(no), no).toBeNull();
  });

  it("captures Grok Build rules and memory with the workspace as the project", () => {
    write(".grok/AGENTS.md", "- answer briefly\n");
    write(".grok/rules/01-docs.md", "- docs in plain English\n");
    write(".grok/memory-v2/workspaces/demo-1a2b3c4d/topics/build.md", "- demo builds with make\n");
    write(".grok/memory-v2/workspaces/demo-1a2b3c4d/index.sqlite", "binary");
    write(".grok/auth.json", "{\"token\":\"fictional\"}");
    const r = newWatcher().scan();
    expect(r.captured).toBe(3);
    expect(store.livePaths()).toEqual([".grok/AGENTS.md", ".grok/memory-v2/workspaces/demo-1a2b3c4d/topics/build.md", ".grok/rules/01-docs.md"]);
    expect(store.file(".grok/memory-v2/workspaces/demo-1a2b3c4d/topics/build.md")).toMatchObject({ tool: "grok-build", project: "demo-1a2b3c4d" });
    expect(health("grok-build")).toMatchObject({ state: "ok", counts: { seen: 3, captured: 3 } });
  });
});

describe("content HMAC of suppressed content", () => {
  it("uses the same keyed HMAC as the capture", () => {
    write(".claude/rules/a.md", "- x\n");
    newWatcher().scan();
    expect(store.versions(".claude/rules/a.md")[0]!.content_hmac).toBe(contentHmac(KEY, "- x\n"));
  });
});

describe("the temp folder for Codex store copies", () => {
  it("removes copies that a crashed run left, keeps a fresh copy, and asks for one Time Machine exclusion", () => {
    const work = join(wardenHome, "tmp-copies");
    mkdirSync(join(work, "codex-memory-old"), { recursive: true });
    writeFileSync(join(work, "codex-memory-old", "memories.sqlite"), "fictional");
    mkdirSync(join(work, "codex-memory-new"));
    mkdirSync(join(work, "other-old"));
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    fs.utimesSync(join(work, "codex-memory-old"), old, old);
    fs.utimesSync(join(work, "other-old"), old, old);
    const calls: string[][] = [];
    const backup = { platform: "darwin" as const, hasTmutil: () => true, run: (_f: string, args: string[]) => { calls.push(args); } };
    prepareWorkDir(work, Date.now(), backup);
    prepareWorkDir(work, Date.now(), backup);
    expect(fs.readdirSync(work).sort()).toEqual(["codex-memory-new", "other-old"]);
    expect(calls).toEqual([["addexclusion", work]]);
  });
});
