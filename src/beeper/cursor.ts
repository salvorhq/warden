/**
 * The next_cursor of every read. A cursor of Beeper is a position in all results, also in the ones that the agent may not see,
 * and it can hold the time of a hidden message. So the agent gets it encrypted. It works only for the same agent and the same
 * query on the same accounts: in another query, its position could tell how many results Warden hid.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

/** The place of the next permitted result: the cursor of its page in Beeper, and its index on that page. */
export interface PagePlace { cursor: string | null; skip: number }

const keyOf = (token: string): Buffer => createHmac("sha256", token).update("warden-beeper-cursor").digest();

/** `scope`: what the cursor belongs to. It opens only with the same scope. */
export function sealCursor(token: string, scope: string, place: PagePlace): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyOf(token), iv);
  cipher.setAAD(Buffer.from(scope));
  const json = JSON.stringify([place.cursor, place.skip]);
  // The spaces hide the length of the content.
  const data = Buffer.concat([cipher.update(json.padEnd(Math.ceil(json.length / 64) * 64), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

/** null: Warden did not make this cursor with this token and this scope. */
export function openCursor(token: string, scope: string, sealed: string | null): PagePlace | null {
  if (sealed === null) return { cursor: null, skip: 0 };
  try {
    const raw = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", keyOf(token), raw.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(scope));
    decipher.setAuthTag(raw.subarray(12, 28));
    const [cursor, skip] = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as [string | null, number];
    return { cursor, skip };
  } catch { return null; }
}
