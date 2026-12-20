import type { SqlDatabase } from "../../../ports/sql.js";
import { statement } from "../statements.js";
import { adoptLegacy, memoryTablesOutdated } from "./001-adopt-legacy.js";
import { addQueryIndexes } from "./002-query-indexes.js";
import { addWriteExecutions } from "./003-write-executions.js";

export const SCHEMA_VERSION = 3;

export function assertSchemaSupported(db: SqlDatabase): number {
  if (!statement(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'").get()) return 0;
  const rows = statement(db, "SELECT version FROM schema_version").all() as Array<{ version: number }>;
  if (rows.some(({ version }) => version > SCHEMA_VERSION)) {
    throw new Error(`The database schema version is newer than supported version ${SCHEMA_VERSION}. Upgrade Warden.`);
  }
  if (rows.length !== 1 || !Number.isSafeInteger(rows[0]!.version) || rows[0]!.version < 1) {
    throw new Error("The database schema version is invalid.");
  }
  return rows[0]!.version;
}

export function migrateSchema(db: SqlDatabase): void {
  const version = assertSchemaSupported(db);
  // SQLite cannot change this pragma inside the migration transaction.
  const rebuild = version === 0 && memoryTablesOutdated(db);
  // initSchema takes a database that the caller owns. A failed migration gives the caller its own setting back.
  const prior = Number(db.pragma("foreign_keys", { simple: true })) === 1;
  let failure: { error: unknown } | null = null;
  try {
    db.pragma(`foreign_keys = ${rebuild ? "OFF" : "ON"}`);
    migrateInTransaction(db, rebuild);
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    if (failure) {
      try { db.pragma(`foreign_keys = ${prior ? "ON" : "OFF"}`); }
      catch {
        throw new Error("The schema migration failed and foreign_keys could not be restored. Discard this database connection.", { cause: failure.error });
      }
    }
  }
  if (rebuild) db.pragma("foreign_keys = ON");
}

function migrateInTransaction(db: SqlDatabase, rebuild: boolean): void {
  db.transaction(() => {
    // Recheck after the write lock. Another process can finish a migration first.
    let current = assertSchemaSupported(db);
    if (current === 0) {
      adoptLegacy(db, rebuild);
      db.exec("CREATE TABLE schema_version (version INTEGER NOT NULL CHECK (version >= 1)); INSERT INTO schema_version VALUES (1)");
      current = 1;
    }
    if (current === 1) {
      addQueryIndexes(db);
      db.exec("UPDATE schema_version SET version = 2");
      current = 2;
    }
    if (current === 2) {
      addWriteExecutions(db);
      db.exec("UPDATE schema_version SET version = 3");
    }
    // Keep the existing safety repair on every open, including versioned files.
    db.exec("UPDATE memory_forget_gate SET open = 0 WHERE open != 0");
  }).immediate();
}

/**
 * Applies the current schema to a database that is already open (hosted plan v3, item S1). It runs the same
 * migrations as openDb() and nothing else: no file, no chmod, no journal_mode, no busy_timeout and no user_version.
 * The schema version lives in the schema_version table, so a driver that refuses those pragmas still works.
 * The only pragma it runs is foreign_keys (and table_info and foreign_key_check on a legacy file).
 * It is safe to call again on a database with the current schema.
 */
export function initSchema(db: SqlDatabase): void {
  migrateSchema(db);
}
