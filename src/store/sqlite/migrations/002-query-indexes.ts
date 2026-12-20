import type { SqlDatabase } from "../../../ports/sql.js";

export function addQueryIndexes(db: SqlDatabase): void {
  // The existing UNIQUE index starts with agent and resource. It covers agent lookups.
  db.exec(`
    CREATE INDEX IF NOT EXISTS rules_resource_agent ON rules(resource, agent, source, operation);
    CREATE INDEX IF NOT EXISTS pending_owner ON pending_requests(approval_mode, created_at, id);
    CREATE INDEX IF NOT EXISTS pending_expiry ON pending_requests(expires_at, id);
    CREATE INDEX IF NOT EXISTS pending_state ON pending_items(state, request_id);
    CREATE INDEX IF NOT EXISTS pending_request_state ON pending_items(request_id, state);
  `);
}
