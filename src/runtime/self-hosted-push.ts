/**
 * The push of a self-hosted Warden (docs/devices.md): it asks Warden Cloud to wake each paired iPhone for a new request, with the
 * credential of that iPhone. It sends the ID of this instance and the ID of the request, and no content. An iPhone without a credential
 * gets no push.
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
  now?: () => number;
}

/** The answer takes the ID of a new request. It never throws and never waits. */
export function selfHostedPush({ db, ownerToken, fetchImpl, now }: SelfHostedPushDeps): (requestId: string) => void {
  const devices = new DeviceStore(db, ownerToken, now);
  const waits = (id: string) => statement(db, "SELECT 1 FROM pending_items WHERE request_id = ? AND state = 'pending' LIMIT 1").get(id) !== undefined;
  async function send(id: string, push: ReturnType<DeviceStore["pushes"]>[number]): Promise<void> {
    try {
      const answer = await fetchImpl(NOTIFY_URL, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${push.credential}`, "Content-Type": "application/json" },
        body: JSON.stringify({ instance_id: push.instance_id, event_id: id }),
      });
      // The credential ended in Warden Cloud. Without it, GET me tells the iPhone to register again.
      if (answer.status === 401) devices.dropRefusedPush(push.device_id, push.credential);
      await answer.body?.cancel();
    } catch { /* One attempt, and no log: an error can name the request. The iPhone shows the approval when the owner opens the app. */ }
  }
  function sendAll(id: string): void {
    try {
      // After a rollback the request is not there.
      if (waits(id)) for (const push of devices.pushes()) void send(id, push);
    } catch { /* As above. */ }
  }
  return (id) => {
    // Every transaction of this process is synchronous, so it is over before this runs.
    if (EVENT_ID.test(id)) setImmediate(() => { sendAll(id); });
  };
}
