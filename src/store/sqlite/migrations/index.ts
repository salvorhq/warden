import type { SqlDatabase } from "../../../ports/sql.js";
import { statement } from "../statements.js";
import { adoptLegacy, memoryTablesOutdated } from "./001-adopt-legacy.js";
import { addQueryIndexes } from "./002-query-indexes.js";
import { addWriteExecutions } from "./003-write-executions.js";
import { addAgentIdentity } from "./004-agent-identity.js";
import { addOwnerDecisionIndex } from "./005-owner-decision-index.js";
import { addDriveOptInRules } from "./006-drive-opt-in-rules.js";
import { addPairedDevices } from "./007-paired-devices.js";
import { addRequestOutcomes } from "./008-request-outcomes.js";
import { addDevicePushCredentials } from "./009-device-push-credentials.js";

export const SCHEMA_VERSION = 9;

// Both the migration connection and the read-only diagnostic connection can run these queries.
interface SchemaReader {
  prepare(sql: string): { get(): unknown; all(): unknown[] };
}

export function assertSchemaSupported(db: SqlDatabase | SchemaReader): number {
  const query = (sql: string) => "transaction" in db ? statement(db, sql) : db.prepare(sql);
  if (!query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'").get()) return 0;
  const rows = query("SELECT version FROM schema_version").all() as Array<{ version: number }>;
  if (rows.some(({ version }) => version > SCHEMA_VERSION)) {
    throw new Error(`The database schema version is newer than supported version ${SCHEMA_VERSION}. Upgrade Warden.`);
  }
  if (rows.length !== 1 || !Number.isSafeInteger(rows[0]!.version) || rows[0]!.version < 1) {
    throw new Error("The database schema version is invalid.");
  }
  return rows[0]!.version;
}

const foreignKeysOn = (db: SqlDatabase): boolean => Number(db.pragma("foreign_keys", { simple: true })) === 1;
const DISCARD = "Discard this database connection.";

/**
 * The connection must be discarded (review RR-MIN-3). `cause` is the first error: the migration error, or the restore
 * error on the success path. `restoreError` is the error of the restoration after a failed migration, when it threw.
 */
export class MigrationDiscardError extends Error {
  constructor(message: string, cause: unknown, readonly restoreError?: unknown) {
    super(message, cause === null ? undefined : { cause });
    this.name = "MigrationDiscardError";
  }
}

export function migrateSchema(db: SqlDatabase): void {
  const version = assertSchemaSupported(db);
  // SQLite cannot change this pragma inside the migration transaction.
  const rebuild = version === 0 && memoryTablesOutdated(db);
  // initSchema takes a database that the caller owns. A failed migration gives the caller its own setting back.
  const prior = foreignKeysOn(db);
  // SQLite ignores a foreign_keys change inside an open transaction (review R-MAJ-5). A rebuild needs the change, and an
  // ordinary migration needs it when the setting is OFF. Refuse before anything changes. A port that cannot tell
  // (inTransaction is not a boolean) relies on the read-back check below.
  if (db.inTransaction === true && (rebuild || !prior)) {
    throw new Error("The schema migration must change foreign_keys, and SQLite ignores that change inside an open transaction. Commit or roll back the transaction first.");
  }
  let failure: { error: unknown } | null = null;
  try {
    db.pragma(`foreign_keys = ${rebuild ? "OFF" : "ON"}`);
    migrateInTransaction(db, rebuild);
    // In the same protected path: a failure here also restores the prior setting below.
    if (rebuild) db.pragma("foreign_keys = ON");
  } catch (error) {
    failure = { error };
  }
  // The one restoration path. Success must end ON; a failure must end at the prior setting. The value is read back,
  // because a pragma can have no effect without an error.
  const intended = failure ? prior : true;
  let effective: boolean | null = null;
  let restoreError: unknown = null;
  try {
    if (failure) db.pragma(`foreign_keys = ${prior ? "ON" : "OFF"}`);
    effective = foreignKeysOn(db);
  } catch (error) { restoreError = error; }
  if (effective !== intended) {
    const what = failure ? "The schema migration failed and foreign_keys could not be restored." : "The schema migration finished but foreign_keys is not ON.";
    // Both errors stay reachable: the migration error as the cause, and the restore error beside it.
    if (failure) throw new MigrationDiscardError(`${what} ${DISCARD}`, failure.error, restoreError === null ? undefined : restoreError);
    throw new MigrationDiscardError(`${what} ${DISCARD}`, restoreError);
  }
  if (failure) throw failure.error;
}

function migrateInTransaction(db: SqlDatabase, rebuild: boolean): void {
  db.transaction(() => {
    // Recheck after the write lock. Another process can finish a migration first.
    let current = assertSchemaSupported(db);
    if (current === 0) {
      adoptLegacy(db, rebuild);
      db.exec("CREATE TABLE schema_version (version INTEGER NOT NULL CHECK (version >= 1)); INSERT INTO schema_version VALUES (1)");
      current = 1;
    }
    if (current === 1) {
      addQueryIndexes(db);
      db.exec("UPDATE schema_version SET version = 2");
      current = 2;
    }
    if (current === 2) {
      addWriteExecutions(db);
      db.exec("UPDATE schema_version SET version = 3");
      current = 3;
    }
    if (current === 3) {
      addAgentIdentity(db);
      db.exec("UPDATE schema_version SET version = 4");
      current = 4;
    }
    if (current === 4) {
      addOwnerDecisionIndex(db);
      db.exec("UPDATE schema_version SET version = 5");
      current = 5;
    }
    if (current === 5) {
      addDriveOptInRules(db);
      db.exec("UPDATE schema_version SET version = 6");
      current = 6;
    }
    if (current === 6) {
      addPairedDevices(db);
      db.exec("UPDATE schema_version SET version = 7");
      current = 7;
    }
    if (current === 7) {
      addRequestOutcomes(db);
      db.exec("UPDATE schema_version SET version = 8");
      current = 8;
    }
    if (current === 8) {
      addDevicePushCredentials(db);
      db.exec("UPDATE schema_version SET version = 9");
    }
    // Keep the existing safety repair on every open, including versioned files.
    db.exec("UPDATE memory_forget_gate SET open = 0 WHERE open != 0");
  }).immediate();
}

/**
 * Applies the current schema to a database that is already open (hosted plan v3, item S1). It runs the same
 * migrations as openDb() and nothing else: no file, no chmod, no journal_mode, no busy_timeout and no user_version.
 * The schema version lives in the schema_version table, so a driver that refuses those pragmas still works.
 * The only pragma it runs is foreign_keys (and table_info and foreign_key_check on a legacy file).
 * It is safe to call again on a database with the current schema.
 */
export function initSchema(db: SqlDatabase): void {
  migrateSchema(db);
}
