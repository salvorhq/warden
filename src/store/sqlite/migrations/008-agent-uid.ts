import type { SqlDatabase } from "../../../ports/sql.js";
import { addWriteKeys } from "./007-write-keys.js";

/**
 * Whose a request is, also after a rename or a new agent with the same ID.
 *  - agents.uid: random. A rename keeps it.
 *  - pending_requests.agent_uid: the uid of the agent that asked. A request from before gets it only when the agent that has the ID now
 *    is older than the request. A rename always moved the requests with the agent, so that agent then asked for it. NULL: not known.
 *    Self-hosted Warden never delivers such a request, and it ends the open ones (Lifecycle.nameStored).
 *  - pending_requests.satisfied_by: the command of another request that made the same change (PendingStore.useUp).
 * A write key now names the agent by its uid. Only a test build has rows in write_keys, and their keys do not fit. No release had
 * version 7. So the table starts empty again, and the keys come back from the stored requests.
 */
export function addAgentUid(db: SqlDatabase): void {
  const add = (table: string, column: string) => {
    const columns = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
    if (!columns.some(({ name }) => name.toLowerCase() === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
  };
  add("agents", "uid"); add("pending_requests", "agent_uid"); add("pending_requests", "satisfied_by");
  db.exec(`
    UPDATE agents SET uid = 'agt_' || lower(hex(randomblob(16))) WHERE uid IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS agents_uid ON agents(uid) WHERE uid IS NOT NULL;
    UPDATE pending_requests SET agent_uid = (SELECT a.uid FROM agents a WHERE a.id = pending_requests.agent AND a.created_at < pending_requests.created_at)
      WHERE agent_uid IS NULL;
    DROP TABLE IF EXISTS write_keys;
  `);
  addWriteKeys(db);
}
