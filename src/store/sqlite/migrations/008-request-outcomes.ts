import type { SqlDatabase } from "../../../ports/sql.js";

const hasColumn = (db: SqlDatabase, table: "agents" | "pending_requests", column: string): boolean =>
  (db.pragma(`table_info(${table})`) as Array<{ name: string }>).some(({ name }) => name === column);

/**
 * HAR-144: the short hold of an agent, the key of an identical waiting read, the webhook of an agent and the outbox of the request outcomes.
 * Old rows get NULL, so no old request makes an event or takes part in the reuse. It is safe to run again.
 * Hosted Warden has the columns and the tables too, because every host runs the same schema. It never writes to them.
 */
export function addRequestOutcomes(db: SqlDatabase): void {
  // NULL: the default hold (src/approval-hold.ts).
  if (!hasColumn(db, "agents", "approval_hold_s")) db.exec("ALTER TABLE agents ADD COLUMN approval_hold_s INTEGER");
  // NULL: no later call can take this request.
  if (!hasColumn(db, "pending_requests", "read_key")) db.exec("ALTER TABLE pending_requests ADD COLUMN read_key TEXT");
  // The events that the outbox did not take, as JSON. The dispatcher moves them later. NULL: none.
  if (!hasColumn(db, "pending_requests", "outcome_backlog")) db.exec("ALTER TABLE pending_requests ADD COLUMN outcome_backlog TEXT");
  db.exec(`
    CREATE INDEX IF NOT EXISTS pending_read_key ON pending_requests (agent, read_key) WHERE read_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pending_outcome_backlog ON pending_requests (id) WHERE outcome_backlog IS NOT NULL;
    CREATE TABLE IF NOT EXISTS agent_webhooks (
      agent TEXT PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      sealed TEXT NOT NULL,
      allow_private INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS request_outcomes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      request_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('approved','denied','expired')),
      body TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      webhook_id TEXT,
      webhook_state TEXT NOT NULL CHECK (webhook_state IN ('none','waiting','delivered','failed','cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      lease_until TEXT
    );
    CREATE INDEX IF NOT EXISTS request_outcomes_waiting ON request_outcomes (seq) WHERE webhook_state = 'waiting';
  `);
}
