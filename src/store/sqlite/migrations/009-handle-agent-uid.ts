import type { SqlDatabase } from "../../../ports/sql.js";

/**
 * attachment_handles.agent_uid: the uid of the agent that got the handle. NULL: not known, as for each handle from before.
 * Self-hosted Warden gives nothing for such a handle, so the agent must ask for the message again. A handle keeps the agent ID of its
 * time, and an agent of another age can have that ID now. So nothing in an old row proves whose it is, and this fills in no value.
 * The hosted profile compares the agent ID only, as before, so its handles keep working.
 */
export function addHandleAgentUid(db: SqlDatabase): void {
  const columns = db.pragma("table_info(attachment_handles)") as Array<{ name: string }>;
  if (!columns.some(({ name }) => name.toLowerCase() === "agent_uid")) db.exec("ALTER TABLE attachment_handles ADD COLUMN agent_uid TEXT");
}
