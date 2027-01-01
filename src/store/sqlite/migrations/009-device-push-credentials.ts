import type { SqlDatabase } from "../../../ports/sql.js";

/**
 * HAR-143: one push credential for each paired iPhone (docs/devices.md). The table is new and empty. The three push columns of
 * device_instance_meta held one credential for all iPhones in a draft. No code reads them now, and a value in them goes here.
 * It is safe to run again. Hosted Warden has the table too, because every host runs the same schema. It never writes to it.
 */
export function addDevicePushCredentials(db: SqlDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_push_credentials (
      device_id TEXT PRIMARY KEY REFERENCES paired_devices (device_id),
      registration_id TEXT NOT NULL UNIQUE,
      credential TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      nonce TEXT NOT NULL,
      signature_b64 TEXT NOT NULL
    );
    UPDATE device_instance_meta SET push_relay_url = NULL, push_instance_id = NULL, push_credential = NULL
      WHERE push_relay_url IS NOT NULL OR push_instance_id IS NOT NULL OR push_credential IS NOT NULL;
  `);
}
