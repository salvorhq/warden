import type { SqlDatabase } from "../../../ports/sql.js";

/**
 * The tables of the paired iPhones (docs/devices.md). They are new and empty, and no existing table changes.
 * Hosted Warden has the tables too, because every host runs the same schema. It never writes to them.
 */
export function addPairedDevices(db: SqlDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_instance_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      instance_id TEXT NOT NULL,
      public_key_spki BLOB NOT NULL,
      private_key_pkcs8 BLOB NOT NULL,
      instance_fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      push_relay_url TEXT,
      push_instance_id TEXT,
      push_credential TEXT
    );
    CREATE TABLE IF NOT EXISTS device_pairing_sessions (
      session_id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('open','awaiting_confirm','confirmed','rejected','expired')),
      device_id TEXT,
      device_name TEXT,
      public_key_x963_b64 TEXT,
      confirm_code TEXT,
      poll_secret_hash TEXT,
      pending_token_plaintext_once TEXT,
      owner_token_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS paired_devices (
      device_id TEXT PRIMARY KEY,
      device_name TEXT NOT NULL,
      public_key_x963_b64 TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      owner_token_hash TEXT NOT NULL,
      paired_at TEXT NOT NULL,
      last_seen_at TEXT,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS device_nonces (
      nonce TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS device_nonces_expiry ON device_nonces (expires_at);
  `);
}
