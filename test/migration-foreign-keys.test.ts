import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SqlDatabase } from "../src/ports/sql.js";
import { memoryTablesOutdated } from "../src/store/sqlite/migrations/001-adopt-legacy.js";
import { initSchema } from "../src/store/sqlite/migrations/index.js";

// Review B-MAJ-3: a failed legacy rebuild must give the caller its own foreign_keys setting back.
const ddl = readFileSync(new URL("./fixtures/schema-2c5b855.sql", import.meta.url), "utf8")
  // An older CHECK list (no grok-build tool), so the open rebuilds the memory tables with foreign keys off.
  .replace("CHECK (tool IN ('claude-code','codex','grok-build'))", "CHECK (tool IN ('claude-code','codex'))");

/** A legacy database that needs the memory table rebuild. Fictional rows only. */
function legacy(foreignKeys: boolean): Database.Database {
  const db = new Database(":memory:");
  db.exec(ddl);
  db.exec(`
    INSERT INTO memory_files (id, machine, path, tool, kind, root, first_seen_at, last_seen_at, last_version)
      VALUES (10, 'fixture', 'fixture.txt', 'codex', 'notes', '.', '2026-01-01', '2026-01-01', 1);
    INSERT INTO memory_versions (id, file_id, version, event, content, content_hmac, captured_at, capture_method, audit_seq)
      VALUES (20, 10, 1, 'add', 'Fixture', 'synthetic-hmac', '2026-01-01', 'file', 1);
  `);
  db.pragma(`foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
  expect(memoryTablesOutdated(db)).toBe(true);
  return db;
}

/** Every schema object and every row. */
function snapshot(db: Database.Database) {
  const objects = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all() as Array<{ type: string; name: string }>;
  const tables = objects.filter((o) => o.type === "table").map((o) => o.name);
  return { objects, rows: Object.fromEntries(tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()])) };
}

/** The same database, with one injected failure. The migration code sees only the SqlDatabase port. */
function failing(db: Database.Database, fail: { exec?: RegExp; pragma?: RegExp; restore?: boolean }) {
  const injected = new Error("injected migration failure");
  let failed = false;
  const wrapper: SqlDatabase = {
    prepare: (source) => db.prepare(source),
    exec(source) {
      if (fail.exec?.test(source)) { failed = true; throw injected; }
      db.exec(source);
      return this;
    },
    pragma(source, options) {
      if (fail.pragma?.test(source)) { failed = true; throw injected; }
      if (fail.restore && failed && /^foreign_keys = /.test(source)) throw new Error("injected restore failure");
      return db.pragma(source, options);
    },
    transaction: (fn) => db.transaction(fn),
    get inTransaction() { return db.inTransaction; },
    get open() { return db.open; },
    close() { db.close(); return this; },
  };
  return { wrapper, injected };
}

const steps = [
  { step: "the table copy", fail: { exec: /INSERT INTO memory_versions_next/ } },
  { step: "the foreign key validation", fail: { pragma: /^foreign_key_check\(memory_versions\)$/ } },
];

describe("initSchema restores foreign_keys after a failed legacy rebuild (review B-MAJ-3)", () => {
  for (const prior of [true, false]) {
    for (const { step, fail } of steps) {
      it(`fails in ${step}: the original error, a full rollback, and foreign_keys ${prior ? "ON" : "OFF"} again`, () => {
        const db = legacy(prior);
        const before = snapshot(db);
        const { wrapper, injected } = failing(db, fail);
        let thrown: unknown;
        try { initSchema(wrapper); } catch (error) { thrown = error; }
        expect(thrown).toBe(injected);
        expect(db.inTransaction).toBe(false);
        expect(snapshot(db)).toEqual(before);
        expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'schema_version'").get()).toBeUndefined();
        expect(db.pragma("foreign_keys", { simple: true })).toBe(prior ? 1 : 0);
        db.close();
      });
    }
  }

  it("says the connection must be discarded when the restore fails too, and keeps the migration error as the cause", () => {
    const db = legacy(true);
    const { wrapper, injected } = failing(db, { exec: /INSERT INTO memory_versions_next/, restore: true });
    let thrown: unknown;
    try { initSchema(wrapper); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/Discard this database connection/);
    expect((thrown as Error).cause).toBe(injected);
    db.close();
  });

  it("the success path is unchanged: the rebuild runs and foreign_keys ends ON, also when it was OFF before", () => {
    for (const prior of [true, false]) {
      const db = legacy(prior);
      initSchema(db);
      expect(memoryTablesOutdated(db)).toBe(false);
      expect(db.prepare("SELECT id FROM memory_versions").all()).toEqual([{ id: 20 }]);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      db.close();
    }
  });
});
