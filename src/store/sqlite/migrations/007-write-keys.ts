import type { SqlDatabase } from "../../../ports/sql.js";

/**
 * The key of each change that an agent asked for, with its request, its command, or both (src/write-keys.ts). A repeated call
 * finds the first one by this key. A row holds hashes and IDs only. The table is new: no existing table or row changes.
 * It starts empty. Only a connector can name the change of a stored request, so the first MCP call of the new Warden adds the
 * keys of the requests from before (Lifecycle.nameStored).
 * A test build of this version had a table without the column `sets`, and its keys do not fit. No release had it. That table
 * goes away, and the keys come back from the stored requests in the same way.
 */
export function addWriteKeys(db: SqlDatabase): void {
  const columns = db.pragma("table_info(write_keys)") as Array<{ name: string }>;
  if (columns.length && !columns.some(({ name }) => name === "sets")) db.exec("DROP TABLE write_keys");
  db.exec(`
    CREATE TABLE IF NOT EXISTS write_keys (
      id INTEGER PRIMARY KEY,
      agent TEXT NOT NULL,
      key TEXT NOT NULL,
      target TEXT,
      sets TEXT,
      adds INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      request_id TEXT UNIQUE,
      command_id TEXT UNIQUE
    );
    CREATE INDEX IF NOT EXISTS write_keys_key ON write_keys(key, agent);
    CREATE INDEX IF NOT EXISTS write_keys_target ON write_keys(target) WHERE target IS NOT NULL;
  `);
}
