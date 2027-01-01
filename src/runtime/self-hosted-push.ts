/**
 * The push of a self-hosted Warden (docs/devices.md): it asks Warden Cloud to wake the paired iPhones for a new request. It sends the ID
 * of this instance and the ID of the request, and no content. Without a credential it does nothing.
 */
import { DeviceStore, PUSH_RELAY_URL } from "../device-pairing.js";
import type { SqlDatabase } from "../ports/sql.js";
import { statement } from "../store/sqlite/statements.js";

const NOTIFY_URL = `${PUSH_RELAY_URL}/api/mobile/self-hosted/notify`;
const TIMEOUT_MS = 5_000;
/** The form that Warden Cloud accepts. */
const EVENT_ID = /^req_[A-Za-z0-9_-]{1,64}$/;

export interface SelfHostedPushDeps {
  db: SqlDatabase;
  /** Reads the token file at each call, as for DeviceStore. */
  ownerToken: () => string;
  fetchImpl: typeof fetch;
}

/** The answer takes the ID of a new request. It never throws and never waits. */
export function selfHostedPush({ db, ownerToken, fetchImpl }: SelfHostedPushDeps): (requestId: string) => void {
  const devices = new DeviceStore(db, ownerToken);
  const waits = (id: string) => statement(db, "SELECT 1 FROM pending_items WHERE request_id = ? AND state = 'pending' LIMIT 1").get(id) !== undefined;
  async function send(id: string): Promise<void> {
    try {
      const push = devices.push();
      // After a rollback the request is not there.
      if (!push || !devices.hasUsableDevice() || !waits(id)) return;
      const answer = await fetchImpl(NOTIFY_URL, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${push.credential}`, "Content-Type": "application/json" },
        body: JSON.stringify({ instance_id: push.instance_id, event_id: id }),
      });
      await answer.body?.cancel();
    } catch { /* One attempt, and no log: an error can name the request. The iPhone shows the approval when the owner opens the app. */ }
  }
  return (id) => {
    // Every transaction of this process is synchronous, so it is over before this runs.
    if (EVENT_ID.test(id)) setImmediate(() => { void send(id); });
  };
}
