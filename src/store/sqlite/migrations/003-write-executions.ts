import type { SqlDatabase } from "../../../ports/sql.js";

/**
 * One row for each external write (Drive, Calendar, Notion) that Warden started. The row is new data only:
 * no existing table or row changes. `state` is the last known fact about the provider call.
 */
export function addWriteExecutions(db: SqlDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS write_executions (
      command_id TEXT PRIMARY KEY,
      request_id TEXT,
      agent TEXT NOT NULL,
      source TEXT NOT NULL,
      tool TEXT NOT NULL,
      resource TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('intent','succeeded','failed_before_send','outcome_unknown','reconciled')),
      attempts INTEGER NOT NULL DEFAULT 1,
      intent_seq INTEGER NOT NULL,
      result_seq INTEGER,
      resolution TEXT CHECK (resolution IS NULL OR resolution IN ('applied','not_applied')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS write_executions_request ON write_executions(request_id);
    CREATE INDEX IF NOT EXISTS write_executions_state ON write_executions(state, updated_at);
  `);
}
