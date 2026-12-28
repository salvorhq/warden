import type { SqlDatabase } from "../../../ports/sql.js";
import { updateRuleOperations } from "./001-adopt-legacy.js";
import { addQueryIndexes } from "./002-query-indexes.js";

/**
 * Lets a rule name `copy` and `restore`, the opt-ins for Google Drive. SQLite cannot change a CHECK list in place, so this
 * copies the rules into a new table. Every rule keeps its ID and its values, and no rule gets a new operation.
 */
export function addDriveOptInRules(db: SqlDatabase): void {
  updateRuleOperations(db);
  addQueryIndexes(db);
}
