import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { SqliteAuditLog } from "../src/audit.js";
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

/**
 * Version 7 adds four new, empty tables for the paired iPhones. Version 8 adds two empty tables for the request outcomes, and three empty
 * columns. Version 9 adds one empty table for the push credentials of the iPhones. The other tables stay as they were.
 */
function withoutDevices({ device_instance_meta: meta, device_pairing_sessions: sessions, paired_devices: devices, device_nonces: nonces,
  agent_webhooks: webhooks, request_outcomes: outcomes, device_push_credentials: pushes, ...kept }: ReturnType<typeof snapshot>) {
  expect([meta, sessions, devices, nonces, webhooks, outcomes, pushes]).toEqual([[], [], [], [], [], [], []]);
  const drop = (table: string, columns: string[]) => {
    kept[table] = kept[table]!.map((row) => {
      const rest = { ...row as Record<string, unknown> };
      for (const column of columns) { expect(rest[column]).toBeNull(); delete rest[column]; }
      return rest;
    });
  };
  drop("agents", ["approval_hold_s"]);
  drop("pending_requests", ["read_key", "outcome_backlog"]);
  return kept;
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
        // Version 3 adds one new, empty table, and version 4 two empty columns. Every table of the old file keeps its rows.
        const { write_executions: added, ...kept } = withoutDevices(snapshot(db));
        expect(added).toEqual([]);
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
        const { write_executions: added, ...kept } = withoutDevices(snapshot(db));
        expect(added).toEqual([]);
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

  it("upgrades version seven, and a second run changes nothing", () => {
    const { path } = fixture();
    const old = openDb(path);
    old.exec(`DROP TABLE device_push_credentials; DROP TABLE agent_webhooks; DROP TABLE request_outcomes; DROP INDEX pending_read_key; DROP INDEX pending_outcome_backlog;
      ALTER TABLE agents DROP COLUMN approval_hold_s; ALTER TABLE pending_requests DROP COLUMN read_key; ALTER TABLE pending_requests DROP COLUMN outcome_backlog;
      INSERT INTO agents (id, token_hash, approval_mode, native_approval, chat_approval, created_at) VALUES ('fixture', 'synthetic-hash', 'owner', 0, 0, '2026-01-01');
      INSERT INTO pending_requests (id, agent, approval_mode, native_approval, purpose, created_at, expires_at) VALUES ('req_fixture', 'fixture', 'owner', 0, 'Fixture', '2026-01-01', '2099-01-01');
      UPDATE schema_version SET version = 7;`);
    const before = snapshot(old); old.close();
    let first: unknown;
    for (let pass = 0; pass < 3; pass++) {
      // The last pass repeats the step on a file that already has it, as after a stop between two versions.
      if (pass === 2) { const again = new Database(path); again.exec("UPDATE schema_version SET version = 7"); again.close(); }
      const db = openDb(path);
      try {
        expect(withoutDevices(snapshot(db))).toEqual(withoutDevices({ ...before, agent_webhooks: [], request_outcomes: [], device_push_credentials: [],
          agents: before.agents!.map((row) => ({ ...row as object, approval_hold_s: null })),
          pending_requests: before.pending_requests!.map((row) => ({ ...row as object, read_key: null, outcome_backlog: null })) }));
        const schema = db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
        expect(schema).toEqual(first ??= schema);
        expect(db.prepare("SELECT version FROM schema_version").get()).toEqual({ version: 9 });
      } finally { db.close(); }
    }
  });

  it("upgrades version eight with its paired iPhones, and removes a shared push credential", () => {
    const { path } = fixture();
    const old = openDb(path);
    old.exec(`DROP TABLE device_push_credentials;
      INSERT INTO device_instance_meta VALUES (1, 'inst_fixture', x'01', x'02', 'fingerprint', '2026-01-01', 'https://app.salvorsecurity.com', 'inst_fixture', 'fictional');
      INSERT INTO paired_devices VALUES ('dev_fixture', 'Fictional iPhone', 'key', 'hash', 'owner', '2026-01-01', NULL, NULL);
      INSERT INTO device_nonces VALUES ('nonce_fixture', 'dev_fixture', 'req_fixture', '2026-01-01', NULL);
      UPDATE schema_version SET version = 8;`);
    const before = snapshot(old); old.close();
    let first: unknown;
    for (let pass = 0; pass < 3; pass++) {
      if (pass === 2) { const again = new Database(path); again.exec("UPDATE schema_version SET version = 8"); again.close(); }
      const db = openDb(path);
      try {
        expect(snapshot(db)).toEqual({ ...before, device_push_credentials: [],
          device_instance_meta: before.device_instance_meta!.map((row) => ({ ...row as object, push_relay_url: null, push_instance_id: null, push_credential: null })) });
        const schema = db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
        expect(schema).toEqual(first ??= schema);
        expect(db.prepare("SELECT version FROM schema_version").get()).toEqual({ version: 9 });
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
