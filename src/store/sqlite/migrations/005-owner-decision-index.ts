import type { SqlDatabase } from "../../../ports/sql.js";

/**
 * The request ID of an "owner_decision" audit entry, and NULL for each other entry. SQLite uses the index only when a query
 * has the same expression, so the query in src/audit.ts imports this text. Do not change it without a new migration.
 * An entry that is not valid JSON gives NULL. Such an entry must not stop the migration, and the audit check must still find it.
 */
export const OWNER_DECISION_REQUEST =
  "CASE WHEN json_valid(entry) THEN CASE WHEN json_extract(entry, '$.tool') = 'owner_decision' THEN json_extract(entry, '$.request_id') END END";

/** Finds the owner answer of a request without a scan of the audit table. It changes no stored row and no audit byte. */
export function addOwnerDecisionIndex(db: SqlDatabase): void {
  db.exec(`CREATE INDEX IF NOT EXISTS audit_owner_decision ON audit(${OWNER_DECISION_REQUEST}, ts)
    WHERE ${OWNER_DECISION_REQUEST} IS NOT NULL`);
}
