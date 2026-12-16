import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync, closeSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { assertSchemaSupported, migrateSchema } from "./store/sqlite/migrations/index.js";
export { MEMORY_TOOLS, MEMORY_KINDS, MEMORY_CAPTURE_METHODS } from "./store/sqlite/migrations/001-adopt-legacy.js";
import { assertLiveDbAllowed, type LiveDbGuard } from "./live-db-guard.js";

export interface OpenOptions {
  /**
   * open a private copy of another tool's SQLite file (such as the Codex memory store). Warden applies no schema
   * and no migration to it. The guard still runs first.
   */
  foreign?: boolean;
}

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
    assertSchemaSupported(db);
    db.pragma("journal_mode = WAL");
    migrateSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
