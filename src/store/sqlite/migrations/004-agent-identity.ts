import type { SqlDatabase } from "../../../ports/sql.js";

/**
 * The display name and the client of an agent. NULL: the owner gave none, and the pages read both from the agent ID.
 * No existing value changes. A column that exists stays, as in the migrations before this one. SQLite compares
 * column names without regard to case, so this check does too.
 */
export function addAgentIdentity(db: SqlDatabase): void {
  const columns = new Set((db.pragma("table_info(agents)") as Array<{ name: string }>).map((column) => column.name.toLowerCase()));
  for (const column of ["label", "client"]) {
    if (!columns.has(column)) db.exec(`ALTER TABLE agents ADD COLUMN ${column} TEXT`);
  }
}
