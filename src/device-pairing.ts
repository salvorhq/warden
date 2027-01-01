/**
 * The paired iPhones of a self-hosted Warden (docs/devices.md): the identity of this instance, the pairing sessions,
 * the devices and the single-use nonces of their decisions. It keeps no state outside the database.
 *
 * A device works only while its row has no revoked_at and its owner_token_hash is the hash of the current owner token.
 * `ownerToken` reads the token file at each call, so a changed file stops every device at once, in every process.
 */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify, type KeyObject } from "node:crypto";
import type { SqlDatabase } from "./ports/sql.js";
import { statement } from "./store/sqlite/statements.js";
import { sameSecret } from "./web/same-secret.js";

export const PAIRING_TTL_MS = 5 * 60_000;
export const NONCE_TTL_MS = 120_000;
/** After the owner confirms, the phone has at least this long to collect its token. */
const COLLECT_MS = 2 * 60_000;
/** Old sessions and nonces go after this time. A used code or nonce is unknown after it, so it is still refused. */
const KEEP_MS = 24 * 3_600_000;
const SEEN_EVERY_MS = 30_000;
/** The one address of Warden Cloud for the push. No request and no config can change it. */
export const PUSH_RELAY_URL = "https://app.salvorsecurity.com";
/** The same forms as in Warden Cloud. A registration ID is the SHA-256 of the revocation token, and only the iPhone has that token. */
const PUSH_CREDENTIAL = /^warden_shpush_[A-Za-z0-9_-]{43}$/;
const PUSH_REGISTRATION = /^[0-9a-f]{64}$/;
const PUSH_REVOCATION = /^warden_shrev_[A-Za-z0-9_-]{43}$/;
/** Warden Cloud ends a credential after 7 days. One more day leaves room for the difference of two clocks. */
const PUSH_MAX_LEASE_MS = 8 * 24 * 3_600_000;
/** The subject of a nonce for the push. The ID of a request starts with req_, so no decision can use such a nonce. */
const PUSH_NONCE = "push";

export interface InstanceIdentity { instance_id: string; instance_fingerprint: string }
export type PairingStatus = "open" | "awaiting_confirm" | "confirmed" | "rejected" | "expired";
/** A pairing session for the owner pages. It has no secret and no hash. */
export interface PairingSession {
  session_id: string; status: PairingStatus; device_id: string | null; device_name: string | null; confirm_code: string | null; created_at: string; expires_at: string;
}
export interface PairedDevice { device_id: string; device_name: string; paired_at: string; last_seen_at: string | null }
/** What an iPhone signs to give Warden its push credential. */
export interface PushRegistration { registration_id: string; credential: string; expires_at: string; nonce: string; signature_b64: string }
/** The push of one device. It has no credential, so a client can get it. */
export interface PushState { registration_id: string; expires_at: string }
/** A device that passed the check of its token. */
export interface ActiveDevice extends PairedDevice { public_key_x963_b64: string }

/** A refusal of the device API: the HTTP status and the word in `error`. */
export class DeviceError extends Error {
  constructor(readonly status: 400 | 401 | 404 | 409 | 410 | 503, readonly code: string) {
    super(code);
    this.name = "DeviceError";
  }
}

interface SessionRow extends PairingSession {
  public_key_x963_b64: string | null; poll_secret_hash: string | null; pending_token_plaintext_once: string | null; owner_token_hash: string;
}
interface DeviceRow extends ActiveDevice { token_hash: string; owner_token_hash: string; revoked_at: string | null }

export const sha256Hex = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const random = (bytes: number): string => randomBytes(bytes).toString("base64url");

/** Standard base64 in its one canonical form, with exactly this many bytes. null: anything else. */
export function exactBase64(text: string, bytes: number): Buffer | null {
  const found = Buffer.from(text, "base64");
  return found.length === bytes && found.toString("base64") === text ? found : null;
}

/** The DER header of a P-256 SubjectPublicKeyInfo. The 65-byte uncompressed point follows it. */
const P256_SPKI = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
/** The key of an uncompressed P-256 point. null: the bytes are not a point of the curve. */
export function p256Key(x963Base64: string): KeyObject | null {
  const point = exactBase64(x963Base64, 65);
  if (!point || point[0] !== 4) return null;
  try { return createPublicKey({ key: Buffer.concat([P256_SPKI, point]), format: "der", type: "spki" }); } catch { return null; }
}

/** ECDSA P-256 with SHA-256. The signature is the 64 bytes r || s. */
export function verifySignature(x963Base64: string, message: string, signatureBase64: string): boolean {
  const key = p256Key(x963Base64);
  const signature = exactBase64(signatureBase64, 64);
  return key !== null && signature !== null && verify("sha256", Buffer.from(message, "utf8"), { key, dsaEncoding: "ieee-p1363" }, signature);
}

/** 32 characters, so one character is 5 bits. It has no O, 0, I and 1. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** The code that the owner compares on the phone and on the Mac: the first 30 bits of the hash, from the highest bit down. */
export function confirmCode(code: string, publicKey: string, fingerprint: string): string {
  const bits = createHash("sha256").update(`warden-pair-confirm-v1:${code}:${publicKey}:${fingerprint}`).digest().readUInt32BE(0);
  const text = Array.from({ length: 6 }, (_, i) => CODE_ALPHABET[(bits >>> (27 - 5 * i)) & 31]!).join("");
  return `${text.slice(0, 3)}-${text.slice(3)}`;
}

/** Control characters, line separators and the marks that change the direction of text. The owner reads this name before a confirmation. */
const UNSAFE_NAME = /[\p{Cc}\u2028\u2029\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/u;
/** null: the name is empty, longer than 80 characters or has a character that can mislead the owner. */
export function deviceName(value: string): string | null {
  const name = value.normalize("NFC").trim();
  return name && [...name].length <= 80 && !UNSAFE_NAME.test(name) ? name : null;
}

/** The signature of the pairing key covers this text. The domain is different from the one of a decision and from the one of Warden Cloud. */
const pushMessage = (instanceId: string, deviceId: string, p: Omit<PushRegistration, "signature_b64">): string =>
  ["warden-push-install-v1", instanceId, deviceId, p.registration_id, sha256Hex(p.credential), p.expires_at, p.nonce].join("\n");

const SESSION_VIEW = "session_id, status, device_id, device_name, confirm_code, created_at, expires_at";

export class DeviceStore {
  constructor(private readonly db: SqlDatabase, private readonly ownerToken: () => string, private readonly now: () => number = Date.now) {}

  private at(offset = 0): string { return new Date(this.now() + offset).toISOString(); }
  private ownerHash(): string { return sha256Hex(this.ownerToken()); }
  /** The write lock covers every process, so two requests cannot both take one code or one nonce. */
  locked<T>(work: () => T): T { return this.db.transaction(work).immediate(); }

  /** The identity of this instance. The first call makes it. */
  instance(): InstanceIdentity {
    const read = () => statement(this.db, "SELECT instance_id, instance_fingerprint FROM device_instance_meta WHERE id = 1").get() as InstanceIdentity | undefined;
    const found = read();
    if (found) return found;
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256",
      publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "der" } });
    // Another process can make it first. Its identity then stays.
    statement(this.db, `INSERT OR IGNORE INTO device_instance_meta (id, instance_id, public_key_spki, private_key_pkcs8, instance_fingerprint, created_at)
      VALUES (1, ?, ?, ?, ?, ?)`).run(`inst_${random(18)}`, publicKey, privateKey, sha256Hex(publicKey), this.at());
    return read()!;
  }

  /* ---------- The push credentials, one for each device ---------- */

  /**
   * The credentials that can be used now: of an active device, before their end, and signed by the key of that device. So a row that
   * names another device or a later end counts for nothing. Never log a credential and never return it to a client.
   */
  pushes(): Array<PushState & { device_id: string; instance_id: string; credential: string }> {
    let owner: string;
    // An owner token that Warden cannot read stops every device.
    try { owner = this.ownerHash(); } catch { return []; }
    const rows = statement(this.db, `SELECT p.*, d.public_key_x963_b64, m.instance_id FROM device_push_credentials p JOIN paired_devices d ON d.device_id = p.device_id
      JOIN device_instance_meta m ON m.id = 1 WHERE d.revoked_at IS NULL AND d.owner_token_hash = ? AND p.expires_at > ? ORDER BY p.rowid`)
      .all(owner, this.at()) as Array<PushRegistration & { device_id: string; public_key_x963_b64: string; instance_id: string }>;
    return rows.filter((row) => verifySignature(row.public_key_x963_b64, pushMessage(row.instance_id, row.device_id, row), row.signature_b64))
      .map(({ device_id, instance_id, registration_id, credential, expires_at }) => ({ device_id, instance_id, registration_id, credential, expires_at }));
  }

  /** The push of this device only. null: it has none that works. */
  pushOf(deviceId: string): PushState | null {
    const found = this.pushes().find((push) => push.device_id === deviceId);
    return found ? { registration_id: found.registration_id, expires_at: found.expires_at } : null;
  }

  issuePushNonce(deviceId: string): { nonce: string; expires_at: string } { return this.issueNonce(deviceId, PUSH_NONCE); }

  /** Uses the nonce and checks the values and the signature of this device. It stores nothing. Warden Cloud must confirm the credential before storePush. Call it in a transaction. */
  checkPush(device: ActiveDevice, instanceId: string, push: PushRegistration): void {
    this.useNonce(push.nonce, device.device_id, PUSH_NONCE, 0);
    if (instanceId !== this.instance().instance_id) throw new DeviceError(400, "instance_mismatch");
    if (!PUSH_CREDENTIAL.test(push.credential)) throw new DeviceError(400, "invalid_push_credential");
    if (!PUSH_REGISTRATION.test(push.registration_id)) throw new DeviceError(400, "invalid_registration_id");
    const until = Date.parse(push.expires_at);
    // One form only, because the store compares the text.
    if (!Number.isFinite(until) || new Date(until).toISOString() !== push.expires_at || until <= this.now() || until > this.now() + PUSH_MAX_LEASE_MS) throw new DeviceError(400, "invalid_expires_at");
    if (!verifySignature(device.public_key_x963_b64, pushMessage(instanceId, device.device_id, push), push.signature_b64)) throw new DeviceError(401, "invalid_signature");
  }

  /** Stores a credential after checkPush and the answer of Warden Cloud. It replaces an earlier one of this device only. Call it in a transaction. */
  storePush(device: ActiveDevice, push: PushRegistration): void {
    this.purgePushes();
    if (statement(this.db, "SELECT 1 FROM device_push_credentials WHERE device_id <> ? AND (credential = ? OR registration_id = ?)").get(device.device_id, push.credential, push.registration_id)) {
      throw new DeviceError(409, "push_credential_in_use");
    }
    statement(this.db, "INSERT OR REPLACE INTO device_push_credentials (device_id, registration_id, credential, expires_at, nonce, signature_b64) VALUES (?, ?, ?, ?, ?, ?)")
      .run(device.device_id, push.registration_id, push.credential, push.expires_at, push.nonce, push.signature_b64);
  }

  /** Removes this one registration of this device. A newer one and the one of another device stay. */
  removePush(deviceId: string, registrationId: string): void {
    statement(this.db, "DELETE FROM device_push_credentials WHERE device_id = ? AND registration_id = ?").run(deviceId, registrationId);
  }

  /** The iPhone has no device token after it removed the pairing. Its revocation token then ends the one registration that it belongs to. false: there is no such registration. */
  revokePush(revocationToken: string): boolean {
    if (!PUSH_REVOCATION.test(revocationToken)) throw new DeviceError(400, "invalid_request");
    return statement(this.db, "DELETE FROM device_push_credentials WHERE registration_id = ?").run(sha256Hex(revocationToken)).changes > 0;
  }

  /** Warden Cloud refused this credential. A newer one that the device gave in the meantime stays. */
  dropRefusedPush(deviceId: string, credential: string): void {
    statement(this.db, "DELETE FROM device_push_credentials WHERE device_id = ? AND credential = ?").run(deviceId, credential);
  }

  /** Removes the credentials that ended, and the ones of each device that no longer works. Call it in the transaction of the change. */
  private purgePushes(): void {
    let owner: string | null = null;
    try { owner = this.ownerHash(); } catch { /* Without the token file, only the revoked devices are sure. */ }
    statement(this.db, `DELETE FROM device_push_credentials WHERE expires_at <= ? OR device_id NOT IN
      (SELECT device_id FROM paired_devices WHERE revoked_at IS NULL AND (? IS NULL OR owner_token_hash = ?))`).run(this.at(), owner, owner);
  }

  /** Ends the due sessions. A device whose token nobody collected in time can never work, so it goes too. Call it in a transaction. */
  private expireDue(): void {
    const now = this.at();
    const { changes } = statement(this.db, `UPDATE paired_devices SET revoked_at = ? WHERE revoked_at IS NULL AND device_id IN
      (SELECT device_id FROM device_pairing_sessions WHERE pending_token_plaintext_once IS NOT NULL AND expires_at <= ?)`).run(now, now);
    if (changes) this.purgePushes();
    statement(this.db, `UPDATE device_pairing_sessions SET status = 'expired', pending_token_plaintext_once = NULL
      WHERE expires_at <= ? AND (status IN ('open','awaiting_confirm') OR pending_token_plaintext_once IS NOT NULL)`).run(now);
    statement(this.db, "DELETE FROM device_pairing_sessions WHERE expires_at <= ?").run(this.at(-KEEP_MS));
  }

  /** Ends the due sessions and the due push credentials with no request. The server calls it at its start and at an interval. It takes the write lock only when one is due. */
  sweep(): void {
    const due = statement(this.db, `SELECT 1 FROM device_pairing_sessions
      WHERE expires_at <= ? AND (status IN ('open','awaiting_confirm') OR pending_token_plaintext_once IS NOT NULL) LIMIT 1`).get(this.at());
    if (due) this.locked(() => this.expireDue());
    if (statement(this.db, "SELECT 1 FROM device_push_credentials WHERE expires_at <= ? LIMIT 1").get(this.at())) this.locked(() => this.purgePushes());
  }

  /* ---------- The owner ---------- */

  /** A new pairing session. Only this answer has the code. */
  start(): { session_id: string; code: string; expires_at: string } & InstanceIdentity {
    const identity = this.instance();
    const session = { session_id: `pair_${random(16)}`, code: random(32), expires_at: this.at(PAIRING_TTL_MS) };
    this.locked(() => {
      this.expireDue();
      statement(this.db, `INSERT INTO device_pairing_sessions (session_id, code_hash, status, owner_token_hash, created_at, expires_at) VALUES (?, ?, 'open', ?, ?, ?)`)
        .run(session.session_id, sha256Hex(session.code), this.ownerHash(), this.at(), session.expires_at);
    });
    return { ...session, ...identity };
  }

  /** Read only. A session that is due shows as expired. */
  session(id: string): PairingSession | undefined {
    const row = statement(this.db, `SELECT ${SESSION_VIEW} FROM device_pairing_sessions WHERE session_id = ?`).get(id) as PairingSession | undefined;
    return row && (row.status === "open" || row.status === "awaiting_confirm") && row.expires_at <= this.at() ? { ...row, status: "expired" } : row;
  }

  /** The phones that wait for the confirmation of the owner. */
  waiting(): PairingSession[] {
    return statement(this.db, `SELECT ${SESSION_VIEW} FROM device_pairing_sessions WHERE status = 'awaiting_confirm' AND expires_at > ? AND owner_token_hash = ? ORDER BY created_at, rowid`)
      .all(this.at(), this.ownerHash()) as PairingSession[];
  }

  /** The devices that work now. */
  devices(): PairedDevice[] {
    return statement(this.db, `SELECT device_id, device_name, paired_at, last_seen_at FROM paired_devices WHERE revoked_at IS NULL AND owner_token_hash = ? ORDER BY paired_at, rowid`)
      .all(this.ownerHash()) as PairedDevice[];
  }

  /** false: no phone waits in this session now. Nothing changed. */
  confirm(sessionId: string): boolean {
    return this.locked(() => {
      this.expireDue();
      const row = this.row(sessionId);
      const owner = this.ownerHash();
      if (!row || row.status !== "awaiting_confirm" || !sameSecret(row.owner_token_hash, owner)) return false;
      // A new owner token file can stop the old devices with no change of the database. Their credentials go now.
      this.purgePushes();
      const token = `warden_dev_${random(32)}`;
      statement(this.db, "INSERT INTO paired_devices (device_id, device_name, public_key_x963_b64, token_hash, owner_token_hash, paired_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(row.device_id, row.device_name, row.public_key_x963_b64, sha256Hex(token), owner, this.at());
      const collect = this.at(COLLECT_MS);
      statement(this.db, "UPDATE device_pairing_sessions SET status = 'confirmed', pending_token_plaintext_once = ?, expires_at = ? WHERE session_id = ?")
        .run(token, row.expires_at > collect ? row.expires_at : collect, sessionId);
      return true;
    });
  }

  /** false: the session ended already. */
  reject(sessionId: string): boolean {
    return this.locked(() => {
      this.expireDue();
      return statement(this.db, "UPDATE device_pairing_sessions SET status = 'rejected' WHERE session_id = ? AND status IN ('open','awaiting_confirm')").run(sessionId).changes === 1;
    });
  }

  /** false: no such device, or it is revoked already. A token that waits for the phone goes too. */
  revoke(deviceId: string): boolean {
    return this.locked(() => {
      statement(this.db, "UPDATE device_pairing_sessions SET status = 'rejected', pending_token_plaintext_once = NULL WHERE device_id = ? AND pending_token_plaintext_once IS NOT NULL").run(deviceId);
      const revoked = statement(this.db, "UPDATE paired_devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL").run(this.at(), deviceId).changes === 1;
      if (revoked) this.purgePushes();
      return revoked;
    });
  }

  /* ---------- The phone, before it has a token ---------- */

  private row(sessionId: string): SessionRow | undefined {
    return statement(this.db, "SELECT * FROM device_pairing_sessions WHERE session_id = ?").get(sessionId) as SessionRow | undefined;
  }

  register(code: string, name: string, publicKey: string): { session_id: string; device_id: string; confirm_code: string; poll_secret: string; expires_at: string } & InstanceIdentity {
    const identity = this.instance();
    return this.locked(() => {
      const row = statement(this.db, "SELECT * FROM device_pairing_sessions WHERE code_hash = ?").get(sha256Hex(code)) as SessionRow | undefined;
      if (!row) throw new DeviceError(404, "pairing_code_invalid");
      // The end of the code comes before its use, so a late code gets one answer. A confirmation gives expires_at more time for the token, not for the code: created_at has the end of the code.
      const ended = row.status === "expired" || row.expires_at <= this.at() || row.created_at <= this.at(-PAIRING_TTL_MS);
      if (ended || (row.status === "open" && !sameSecret(row.owner_token_hash, this.ownerHash()))) throw new DeviceError(410, "pairing_code_expired");
      if (row.status !== "open") throw new DeviceError(409, "pairing_code_used");
      const made = { session_id: row.session_id, device_id: `dev_${random(16)}`, confirm_code: confirmCode(code, publicKey, identity.instance_fingerprint), poll_secret: random(32), expires_at: row.expires_at };
      statement(this.db, `UPDATE device_pairing_sessions SET status = 'awaiting_confirm', device_id = ?, device_name = ?, public_key_x963_b64 = ?, confirm_code = ?, poll_secret_hash = ?
        WHERE session_id = ? AND status = 'open'`).run(made.device_id, name, publicKey, made.confirm_code, sha256Hex(made.poll_secret), row.session_id);
      return { ...made, ...identity };
    });
  }

  /** `device_token` is in one answer only. The read and the removal of the stored text are one transaction. */
  poll(sessionId: string, secret: string): { status: "pending"; device_id: string; expires_at: string } | { status: "confirmed"; device_id: string; device_token?: string } | { status: "rejected" | "expired" } {
    return this.locked(() => {
      this.expireDue();
      const row = this.row(sessionId);
      if (!sameSecret(sha256Hex(secret), row?.poll_secret_hash ?? "") || !row) throw new DeviceError(401, "unauthorized");
      if (row.status === "rejected" || row.status === "expired") return { status: row.status };
      if (!sameSecret(row.owner_token_hash, this.ownerHash())) return { status: "expired" };
      if (row.status !== "confirmed") return { status: "pending", device_id: row.device_id!, expires_at: row.expires_at };
      const token = row.pending_token_plaintext_once;
      if (token !== null) statement(this.db, "UPDATE device_pairing_sessions SET pending_token_plaintext_once = NULL WHERE session_id = ?").run(sessionId);
      return { status: "confirmed", device_id: row.device_id!, ...(token !== null ? { device_token: token } : {}) };
    });
  }

  /* ---------- The paired phone ---------- */

  /** The device of an Authorization header. It throws for every other header, and it never says more than the two contract words. */
  authenticate(authorization: string | undefined): ActiveDevice {
    const token = /^Bearer (warden_dev_[A-Za-z0-9_-]{43})$/i.exec(authorization ?? "")?.[1];
    const row = token && statement(this.db, "SELECT * FROM paired_devices WHERE token_hash = ?").get(sha256Hex(token)) as DeviceRow | undefined;
    if (!row) throw new DeviceError(401, "unauthorized");
    if (row.revoked_at !== null || !sameSecret(row.owner_token_hash, this.ownerHash())) throw new DeviceError(401, "device_revoked");
    if (row.last_seen_at === null || row.last_seen_at < this.at(-SEEN_EVERY_MS)) {
      statement(this.db, "UPDATE paired_devices SET last_seen_at = ? WHERE device_id = ?").run(this.at(), row.device_id);
    }
    const { device_id, device_name, public_key_x963_b64, paired_at, last_seen_at } = row;
    return { device_id, device_name, public_key_x963_b64, paired_at, last_seen_at };
  }

  issueNonce(deviceId: string, requestId: string): { nonce: string; expires_at: string } {
    const made = { nonce: `nonce_${random(24)}`, expires_at: this.at(NONCE_TTL_MS) };
    this.locked(() => {
      statement(this.db, "DELETE FROM device_nonces WHERE expires_at <= ?").run(this.at(-KEEP_MS));
      statement(this.db, "INSERT INTO device_nonces (nonce, device_id, request_id, expires_at) VALUES (?, ?, ?, ?)").run(made.nonce, deviceId, requestId, made.expires_at);
    });
    return made;
  }

  /** Uses the nonce, one time. `until`: the end of the signed decision, which cannot be after the nonce. Call it in a transaction. */
  useNonce(nonce: string, deviceId: string, requestId: string, until: number): void {
    const row = statement(this.db, "SELECT expires_at, used_at FROM device_nonces WHERE nonce = ? AND device_id = ? AND request_id = ?")
      .get(nonce, deviceId, requestId) as { expires_at: string; used_at: string | null } | undefined;
    if (!row) throw new DeviceError(409, "nonce_invalid");
    if (row.used_at !== null) throw new DeviceError(409, "nonce_replayed");
    if (row.expires_at <= this.at()) throw new DeviceError(409, "nonce_expired");
    if (until > Date.parse(row.expires_at)) throw new DeviceError(400, "invalid_expires_at");
    if (statement(this.db, "UPDATE device_nonces SET used_at = ? WHERE nonce = ? AND used_at IS NULL").run(this.at(), nonce).changes !== 1) throw new DeviceError(409, "nonce_replayed");
  }
}

/** The rotation of the owner token calls it. The hash check already refuses each device, so this makes the end permanent. The push credentials go too. Returns the number of devices. */
export function revokeAllDevices(db: SqlDatabase, now: () => number = Date.now): number {
  return db.transaction(() => {
    const { changes } = statement(db, "UPDATE paired_devices SET revoked_at = ? WHERE revoked_at IS NULL").run(new Date(now()).toISOString());
    statement(db, "UPDATE device_pairing_sessions SET status = CASE WHEN status IN ('open','awaiting_confirm') OR pending_token_plaintext_once IS NOT NULL THEN 'rejected' ELSE status END, pending_token_plaintext_once = NULL").run();
    statement(db, "DELETE FROM device_push_credentials").run();
    return changes;
  }).immediate();
}
