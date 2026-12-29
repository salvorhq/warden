import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync, closeSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { assertSchemaSupported, migrateSchema } from "./store/sqlite/migrations/index.js";
export { MEMORY_TOOLS, MEMORY_KINDS, MEMORY_CAPTURE_METHODS } from "./store/sqlite/migrations/001-adopt-legacy.js";
import { assertLiveDbAllowed, type LiveDbGuard } from "./live-db-guard.js";
import { filePresent } from "./ports/secret-files.js";
import type { SqlDatabase, SqlStatement } from "./ports/sql.js";

// Compile-time checks: a better-sqlite3 Database and Statement keep the SqlDatabase port (src/ports/sql.ts).
// tsc fails on these two lines when the driver types stop matching the port.
type AssertSqlDatabase<T extends SqlDatabase> = T;
type AssertSqlStatement<T extends SqlStatement> = T;
export type LocalSqlDatabase = AssertSqlDatabase<Database.Database>;
export type LocalSqlStatement = AssertSqlStatement<Database.Statement>;

export interface OpenOptions {
  /**
   * open a private copy of another tool's SQLite file (such as the Codex memory store). Warden applies no schema
   * and no migration to it. The guard still runs first.
   */
  foreign?: boolean;
}

/**
 * Runs work under the write lock of the database, which covers every process that uses it. A disconnect holds the same lock.
 * It waits as long as busy_timeout, then it throws and the work does not run.
 */
export const underWriteLock = (db: Database.Database) => <T>(work: () => T): T => db.transaction(work).immediate();

export function openDb(path: string, guard?: LiveDbGuard, options: OpenOptions = {}): Database.Database {
  // Check before any file operation, so a refusal leaves the live database untouched.
  assertLiveDbAllowed(path, guard);
  if (options.foreign) {
    if (!existsSync(path)) throw new Error("The database copy does not exist.");
  } else if (path !== ":memory:") {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Set permissions before SQLite creates journal files or writes data.
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
  }
  const db = new Database(path);
  if (options.foreign) {
    db.pragma("query_only = ON");
    return db;
  }
  try {
    db.pragma("busy_timeout = 5000");
    // SQLite overwrites deleted content with zeros, so the cleared content of a finished request does not stay in free pages.
    db.pragma("secure_delete = ON");
    assertSchemaSupported(db);
    db.pragma("journal_mode = WAL");
    migrateSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Never create or migrate the database. Without a WAL, immutable mode avoids sidecar files.
 * An active or leftover WAL can contain committed changes. Use normal SQLite locks to read it.
 * SQLite may create or rebuild the -shm index even on a read-only connection.
 * undefined: the file is confirmed absent. It throws when Warden cannot tell, such as for a folder without access.
 */
export async function openDiagnosticDb(path: string, guard?: LiveDbGuard) {
  assertLiveDbAllowed(path, guard);
  if (!filePresent(path)) return;
  const { DatabaseSync } = await import("node:sqlite");
  const uri = pathToFileURL(path);
  if (!filePresent(path + "-wal")) uri.searchParams.set("immutable", "1");
  const db = new DatabaseSync(uri.href, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    assertSchemaSupported(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
