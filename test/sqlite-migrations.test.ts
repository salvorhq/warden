import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { SqliteAuditLog, type AuditEntry } from "../src/audit.js";
import { SCHEMA_VERSION } from "../src/store/sqlite/migrations/index.js";

const ddl = readFileSync(new URL("./fixtures/schema-2c5b855.sql", import.meta.url), "utf8");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync("/tmp/warden-refactor-home."); dirs.push(dir);
  return { dir, path: join(dir, "fixture.db") };
}
function snapshot(db: Database.Database) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'schema_version' ORDER BY name").all() as { name: string }[];
  // Version 6 can copy the rules table, and SQLite then writes the ID counter of that table again. Its order, and a counter of 0, mean nothing.
  const order = (name: string) => name === "sqlite_sequence" ? "WHERE seq > 0 ORDER BY name" : "ORDER BY rowid";
  return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ${order(name)}`).all()]));
}

describe("numbered SQLite migrations", () => {
  it("adopts the 2c5b855 DDL without changing any stored row or audit byte", () => {
    const { dir, path } = fixture();
    const old = new Database(path);
    old.exec(ddl);
    old.exec(`
      INSERT INTO resources VALUES ('test', 'vault://test', 'Fixture', 'low', '"fiction"');
      INSERT INTO agents VALUES ('fixture', 'synthetic-hash', 'owner', 0, 0, NULL, '2026-01-01');
      INSERT INTO rules VALUES (7, '*', 'vault://test', '*', 'ask', 'owner', '2026-01-01', NULL, 'Fixture');
      INSERT INTO pending_requests VALUES ('req_fixture', 'fixture', 'owner', 0, NULL, 'Fixture', NULL, '2026-01-01', '2099-01-01', NULL);
      INSERT INTO pending_items VALUES ('req_fixture', 'vault://test', 'Fixture', 'Fixture', 'approved_always', 3);
      INSERT INTO labels VALUES ('fixture', '2026-01-01');
      INSERT INTO chat_labels VALUES ('fixture', 'test-chat', '2026-01-01');
      INSERT INTO email_accounts (id, address, path, created_at) VALUES ('fixture', 'fixture@example.test', 'api', '2026-01-01');
      INSERT INTO feedback VALUES ('fixture', 'fixture', 'Fixture', '2026-01-01');
      INSERT INTO memory_files (id, machine, path, tool, kind, root, first_seen_at, last_seen_at, last_version)
        VALUES (10, 'fixture', 'fixture.txt', 'codex', 'notes', '.', '2026-01-01', '2026-01-01', 1);
      INSERT INTO memory_versions (id, file_id, version, event, content, content_hmac, captured_at, capture_method, audit_seq)
        VALUES (20, 10, 1, 'add', 'Fixture', 'synthetic-hmac', '2026-01-01', 'file', 1);
      UPDATE sqlite_sequence SET seq = 100 WHERE name = 'rules';
    `);
    let prev = "0".repeat(64);
    for (let seq = 1; seq <= 3; seq++) {
      // Deliberately noncanonical bytes must remain intact.
      const json = `{ "ts": "2026-01-01", "agent": "fixture", "items": [], "note": "row ${seq}" }`;
      const hash = createHash("sha256").update(prev).update(json).digest("hex");
      old.prepare("INSERT INTO audit VALUES (?, ?, ?, ?, ?)").run(seq, "2026-01-01", json, prev, hash);
      prev = hash;
    }
    const before = snapshot(old); old.close();
    for (let pass = 0; pass < 2; pass++) {
      const db = openDb(path);
      try {
        // Versions 3 and 7 add new, empty tables, and version 4 two empty columns. Every table of the old file keeps its rows.
        const { write_executions, gmail_drafts, gmail_unresolved_saves, ...kept } = snapshot(db);
        expect([write_executions, gmail_drafts, gmail_unresolved_saves]).toEqual([[], [], []]);
        expect(kept).toEqual({ ...before, agents: before.agents!.map((row) => ({ ...row as object, label: null, client: null })) });
        expect(db.prepare("SELECT version FROM schema_version").get()).toEqual({ version: SCHEMA_VERSION });
        expect(new SqliteAuditLog(db).verify({ batch: 1 })).toEqual({ ok: true, lastVerifiedSeq: 3 });
        expect(new SqliteAuditLog(db).head()).toEqual({ seq: 3, hash: prev });
        expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
        expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      } finally { db.close(); }
    }
    expect(readdirSync(dir)).toEqual(["fixture.db"]);
  });

  it("refuses a newer version before changing the schema or journal mode", () => {
    const { path } = fixture();
    const old = new Database(path);
    old.exec(`CREATE TABLE schema_version (version INTEGER); INSERT INTO schema_version VALUES (${SCHEMA_VERSION + 1});
      CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('keep');`);
    old.close();
    expect(() => openDb(path)).toThrow(/newer.*Upgrade Warden/);
    const check = new Database(path);
    try {
      expect(check.pragma("journal_mode", { simple: true })).toBe("delete");
      expect(check.prepare("SELECT * FROM fixture").all()).toEqual([{ value: "keep" }]);
      expect(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toHaveLength(2);
    } finally { check.close(); }
  });

  it("upgrades version one and does not repeat the legacy repairs", () => {
    const { path } = fixture();
    const old = new Database(path);
    old.exec(ddl + "CREATE TABLE schema_version (version INTEGER); INSERT INTO schema_version VALUES (1);");
    old.close();
    const db = openDb(path);
    try {
      expect(db.prepare("SELECT version FROM schema_version").get()).toEqual({ version: SCHEMA_VERSION });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'pending_expiry'").get()).toBeDefined();
    } finally { db.close(); }
  });

  it("upgrades version two: adds the write_executions table and changes no stored row or audit byte", () => {
    const { path } = fixture();
    const old = new Database(path);
    old.exec(ddl + "CREATE TABLE schema_version (version INTEGER NOT NULL CHECK (version >= 1)); INSERT INTO schema_version VALUES (2);");
    old.exec(`INSERT INTO pending_requests VALUES ('req_fixture', 'fixture', 'owner', 0, NULL, 'Fixture', NULL, '2026-01-01', '2099-01-01', NULL);
      INSERT INTO pending_items VALUES ('req_fixture', 'vault://test', 'Fixture', 'Fixture', 'delivered', NULL);`);
    const json = `{ "ts": "2026-01-01", "agent": "fixture", "items": [], "note": "old row" }`;
    const hash = createHash("sha256").update("0".repeat(64)).update(json).digest("hex");
    old.prepare("INSERT INTO audit VALUES (?, ?, ?, ?, ?)").run(1, "2026-01-01", json, "0".repeat(64), hash);
    const before = snapshot(old); old.close();
    for (let pass = 0; pass < 2; pass++) {
      const db = openDb(path);
      try {
        const { write_executions, gmail_drafts, gmail_unresolved_saves, ...kept } = snapshot(db);
        expect([write_executions, gmail_drafts, gmail_unresolved_saves]).toEqual([[], [], []]);
        expect(kept).toEqual(before);
        expect(db.prepare("SELECT version FROM schema_version").get()).toEqual({ version: SCHEMA_VERSION });
        expect(new SqliteAuditLog(db).head()).toEqual({ seq: 1, hash });
        expect(new SqliteAuditLog(db).verify().ok).toBe(true);
      } finally { db.close(); }
    }
  });

  it("upgrades version four: adds the owner decision index, also when an entry is not valid JSON, and changes no audit byte", () => {
    const { path } = fixture();
    const old = openDb(path);
    const log = new SqliteAuditLog(old);
    const entry = { ts: "2026-01-01", agent: "fixture", tool: "owner_decision", question: null, purpose: null, task_id: null, jev: null,
      items: [], approval_path: "owner", weak: false, status: "decision_recorded", request_id: "req_fixture" } as const;
    log.append({ ...entry, items: [] });
    log.append({ ...entry, items: [], request_id: "req_broken" });
    old.exec("DROP INDEX audit_owner_decision; UPDATE audit SET entry = '{not json' WHERE seq = 2; UPDATE schema_version SET version = 4");
    const before = snapshot(old); old.close();
    const db = openDb(path);
    try {
      expect(snapshot(db)).toEqual(before);
      expect(db.prepare("SELECT version FROM schema_version").get()).toEqual({ version: SCHEMA_VERSION });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'audit_owner_decision'").get()).toBeDefined();
      expect(new SqliteAuditLog(db).ownerDecided("req_fixture", entry.ts)).toBe(true);
      expect(new SqliteAuditLog(db).ownerDecided("req_broken", entry.ts)).toBe(false);
      expect(new SqliteAuditLog(db).verify()).toEqual({ ok: false, brokenAt: 2 });
    } finally { db.close(); }
  });

  it("upgrades version five: a rule can name a copy or a restore, every rule keeps its row, and no rule gets a new operation", () => {
    const { path } = fixture();
    const old = openDb(path);
    old.exec(`DROP TABLE rules;
      CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, resource TEXT NOT NULL,
        operation TEXT NOT NULL DEFAULT '*' CHECK (operation IN ('*','search','read','digest','transcript','private_notes','create','update','move','comment','delete')),
        decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')), source TEXT NOT NULL CHECK (source IN ('owner','grant')),
        created_at TEXT NOT NULL, created_by_request TEXT, note TEXT, UNIQUE (agent, resource, source, operation));
      INSERT INTO rules VALUES (3, '*', 'gdrive:folder:F1', 'create', 'allow', 'owner', '2026-01-01', NULL, 'Fixture'),
        (9, 'fixture', 'gdrive:folder:F1', 'update', 'allow', 'owner', '2026-01-01', NULL, NULL);
      UPDATE sqlite_sequence SET seq = 40 WHERE name = 'rules';
      UPDATE schema_version SET version = 5;`);
    const before = snapshot(old); old.close();
    for (let pass = 0; pass < 2; pass++) {
      const db = openDb(path);
      try {
        expect(snapshot(db).rules).toEqual(before.rules);
        expect(db.prepare("SELECT version FROM schema_version").get()).toEqual({ version: SCHEMA_VERSION });
        expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'rules'").get()).toEqual({ seq: 40 });
        expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'rules_resource_agent'").get()).toBeDefined();
        const insert = db.prepare("INSERT INTO rules (agent, resource, operation, decision, source, created_at) VALUES ('*', 'gdrive:folder:F1', ?, 'allow', 'owner', 'x')");
        db.exec("SAVEPOINT try");
        for (const op of ["copy", "restore"]) expect(insert.run(op).changes).toBe(1);
        expect(() => insert.run("erase")).toThrow(/CHECK/);
        db.exec("ROLLBACK TO try; RELEASE try");
      } finally { db.close(); }
    }
  });

  it("upgrades version six: finds the drafts and the open saves of the earlier version, and changes no other row", () => {
    const { path } = fixture();
    const old = openDb(path);
    old.exec("DROP TABLE gmail_drafts; DROP TABLE gmail_unresolved_saves; UPDATE schema_version SET version = 6");
    const log = new SqliteAuditLog(old);
    let n = 0;
    const write = (tool: AuditEntry["tool"], state: string, args: Record<string, string | boolean>, resolution: string | null = null) => {
      const at = `2026-01-01T00:00:0${++n}.000Z`;
      const { seq } = log.append({ ts: at, agent: "fixture", tool, question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none", weak: false, status: "ok", request_id: null, source: "gmail", args });
      old.prepare("INSERT INTO write_executions VALUES (?, NULL, 'fixture', 'gmail', ?, 'x', ?, 1, ?, ?, ?, ?, ?)").run(`cmd${n}`, tool, state, seq, state === "intent" ? null : seq, resolution, at, at);
    };
    const done = { account: "work", written: true };
    write("gmail_send_message", "succeeded", { ...done, forward_message_id: "deep", message_id: "sent1" });
    write("gmail_create_draft", "succeeded", { ...done, forward_message_id: "sent1", draft_id: "d1", message_id: "m1", thread_id: "t1" });
    write("gmail_update_draft", "succeeded", { ...done, draft_id: "d1", message_id: "m2", thread_id: "t1" });
    write("gmail_update_draft", "succeeded", { ...done, draft_id: "d2", message_id: "m3", thread_id: "t2" });
    write("gmail_create_draft", "succeeded", { ...done, draft_id: "d3", message_id: "m4", thread_id: "t3" });
    write("gmail_delete_draft", "succeeded", { ...done, draft_id: "d3" });
    write("gmail_create_draft", "outcome_unknown", { account: "work", reply_to_message_id: "sent1", thread_id: "t9" });
    write("gmail_create_draft", "intent", { account: "home", forward_message_id: "o1" });
    write("gmail_create_draft", "outcome_unknown", { account: "work" });
    old.exec("INSERT INTO write_executions VALUES ('broken', NULL, 'fixture', 'gmail', 'gmail_create_draft', 'x', 'intent', 1, 99, NULL, NULL, 'x', 'x'); INSERT INTO audit VALUES (99, 'x', '{not json', 'x', 'x')");
    const before = snapshot(old); old.close();
    for (let pass = 0; pass < 2; pass++) {
      const db = openDb(path);
      try {
        const { gmail_drafts, gmail_unresolved_saves, ...kept } = snapshot(db);
        expect(kept).toEqual(before);
        const draft = (draft_id: string, created_by_warden: number, message_id: string, thread_id: string, origins: string[], state = "active") => ({ account: "work", draft_id, created_by_warden, message_id, thread_id, origins_json: JSON.stringify(origins), state });
        expect(gmail_drafts).toEqual([draft("d1", 1, "m2", "t1", ["sent1", "deep"]), draft("d2", 0, "m3", "t2", []), draft("d3", 1, "m4", "t3", [], "deleted")]);
        expect(gmail_unresolved_saves).toEqual([
          { id: "cmd7", account: "work", thread_id: "t9", origins_json: JSON.stringify(["sent1", "deep"]), started_at: "2026-01-01T00:00:07.000Z" },
          { id: "cmd8", account: "home", thread_id: null, origins_json: JSON.stringify(["o1"]), started_at: "2026-01-01T00:00:08.000Z" }]);
        expect(db.prepare("SELECT version FROM schema_version").get()).toEqual({ version: SCHEMA_VERSION });
      } finally { db.close(); }
    }
  });

  it("rolls back both migrations if an index cannot be created", () => {
    const { path } = fixture();
    const old = new Database(path);
    old.exec(ddl + "CREATE TABLE pending_owner (value TEXT);");
    const before = snapshot(old); old.close();
    expect(() => openDb(path)).toThrow(/pending_owner/);
    const check = new Database(path);
    try {
      expect(snapshot(check)).toEqual(before);
      expect(check.prepare("SELECT 1 FROM sqlite_master WHERE name = 'schema_version'").get()).toBeUndefined();
    } finally { check.close(); }
  });

  it.each([0, -1, 1.5, null])("refuses invalid version %s", (version) => {
    const { path } = fixture();
    const old = new Database(path);
    old.exec("CREATE TABLE schema_version (version)");
    old.prepare("INSERT INTO schema_version VALUES (?)").run(version); old.close();
    expect(() => openDb(path)).toThrow(/version is invalid/);
  });
});
