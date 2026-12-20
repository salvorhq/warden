import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SqlDatabase } from "../src/ports/sql.js";
import { memoryTablesOutdated } from "../src/store/sqlite/migrations/001-adopt-legacy.js";
import { initSchema, MigrationDiscardError } from "../src/store/sqlite/migrations/index.js";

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

  it("says the connection must be discarded when the restore fails too, and keeps both errors (review RR-MIN-3)", () => {
    const db = legacy(true);
    const { wrapper, injected } = failing(db, { exec: /INSERT INTO memory_versions_next/, restore: true });
    let thrown: unknown;
    try { initSchema(wrapper); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(MigrationDiscardError);
    expect((thrown as Error).message).toMatch(/Discard this database connection/);
    expect((thrown as Error).cause).toBe(injected);
    expect((thrown as MigrationDiscardError).restoreError).toBeInstanceOf(Error);
    expect(((thrown as MigrationDiscardError).restoreError as Error).message).toBe("injected restore failure");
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

/** A database with the current schema. Fictional and empty. */
function current(foreignKeys: boolean): Database.Database {
  const db = new Database(":memory:");
  initSchema(db);
  db.pragma(`foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
  return db;
}

/** The same database through the port. `hideTransaction`: the port cannot tell whether a transaction is open. */
function wrap(db: Database.Database, o: { hideTransaction?: boolean; pragma?: (source: string) => "pass" | "ignore" | Error } = {}): SqlDatabase {
  return {
    prepare: (source) => db.prepare(source),
    exec(source) { db.exec(source); return this; },
    pragma(source, options) {
      const action = o.pragma?.(source) ?? "pass";
      if (action instanceof Error) throw action;
      if (action === "ignore") return [];
      return db.pragma(source, options);
    },
    transaction: (fn) => db.transaction(fn),
    get inTransaction() { return o.hideTransaction ? undefined as never : db.inTransaction; },
    get open() { return db.open; },
    close() { db.close(); return this; },
  };
}

const migrated = (db: Database.Database) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'schema_version'").get() !== undefined;

describe("initSchema checks foreign_keys after every migration (review R-MAJ-5)", () => {
  it("a failure of the final enable after a successful rebuild restores the prior setting and gives the error", () => {
    for (const prior of [true, false]) {
      const db = legacy(prior);
      const injected = new Error("injected enable failure");
      let thrown = false;
      // The first foreign_keys = ON after the commit throws. The restore after it works.
      const port = wrap(db, { pragma: (source) => source === "foreign_keys = ON" && migrated(db) && !thrown ? (thrown = true, injected) : "pass" });
      let error: unknown;
      try { initSchema(port); } catch (e) { error = e; }
      expect(error).toBe(injected);
      expect(migrated(db)).toBe(true);
      expect(db.inTransaction).toBe(false);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(prior ? 1 : 0);
      db.close();
    }
  });

  it("a failure of the final enable that the restore cannot repair says to discard the connection", () => {
    const db = legacy(true);
    const injected = new Error("injected enable failure");
    const port = wrap(db, { pragma: (source) => source === "foreign_keys = ON" && migrated(db) ? injected : "pass" });
    let error: unknown;
    try { initSchema(port); } catch (e) { error = e; }
    expect((error as Error).message).toMatch(/Discard this database connection/);
    expect((error as Error).cause).toBe(injected);
    db.close();
  });

  it("inside an open transaction, a legacy rebuild is refused before anything changes", () => {
    for (const prior of [true, false]) {
      const db = legacy(prior);
      const before = snapshot(db);
      db.exec("BEGIN");
      expect(() => initSchema(db)).toThrow(/inside an open transaction/);
      expect(db.inTransaction).toBe(true);
      db.exec("ROLLBACK");
      expect(snapshot(db)).toEqual(before);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(prior ? 1 : 0);
      db.close();
    }
  });

  it("inside an open transaction with foreign_keys OFF, an ordinary migration is refused; with ON it runs as before", () => {
    const off = current(false);
    off.exec("BEGIN");
    expect(() => initSchema(off)).toThrow(/inside an open transaction/);
    off.exec("ROLLBACK");
    expect(off.pragma("foreign_keys", { simple: true })).toBe(0);
    off.close();
    const on = current(true);
    on.exec("BEGIN");
    initSchema(on);
    expect(on.inTransaction).toBe(true);
    on.exec("COMMIT");
    expect(on.pragma("foreign_keys", { simple: true })).toBe(1);
    on.close();
  });

  it("a port that cannot tell about the outer transaction: SQLite ignores the pragma, and the read-back says to discard", () => {
    const db = current(false);
    db.exec("BEGIN");
    let error: unknown;
    try { initSchema(wrap(db, { hideTransaction: true })); } catch (e) { error = e; }
    expect((error as Error).message).toBe("The schema migration finished but foreign_keys is not ON. Discard this database connection.");
    // SQLite did ignore the change: the setting is still OFF.
    expect(db.pragma("foreign_keys", { simple: true })).toBe(0);
    db.exec("ROLLBACK");
    db.close();
  });

  it("a pragma that has no effect and no error is found by the read-back", () => {
    const db = legacy(false);
    let error: unknown;
    try { initSchema(wrap(db, { pragma: (source) => source === "foreign_keys = ON" ? "ignore" : "pass" })); } catch (e) { error = e; }
    expect((error as Error).message).toMatch(/foreign_keys is not ON\. Discard this database connection\./);
    expect((error as Error).cause).toBeUndefined();
    expect(db.pragma("foreign_keys", { simple: true })).toBe(0);
    db.close();
  });
});
