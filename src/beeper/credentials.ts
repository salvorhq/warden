/**
 * The Beeper connection of a self-hosted Warden: the token, the address and the accounts that the owner chose.
 * One encrypted file (AES-256-GCM, mode 0600) and its key in <home>/beeper, as for the other connectors (src/upstream/vault.ts).
 * Beeper has no refresh token and no OAuth client, so it has its own small vault.
 */
import { BeeperSetupError, BeeperStateError } from "./errors.js";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { silentLogger, type Logger } from "../ports/logger.js";
import { checkSecretFile, statStamp } from "../ports/secret-files.js";
import { privateWrite } from "../token-files.js";
import { loopbackOrigin } from "./api.js";
import { sha256 } from "./text.js";
import { isBeeperId } from "./uri.js";

/** `userId`: the person that the owner chose. The account counts only while Beeper gives this person for it. `named`: false when `user` is only an ID. */
export interface SelectedAccount { id: string; network: string; user: string | null; named?: boolean; userId: string }
export interface BeeperConnection {
  /** Random for each connection. A request of an earlier connection does not run on a later one. */
  connection: string;
  url: string;
  token: string;
  /** The accounts that agents can use. Empty until the owner chooses. */
  accounts: SelectedAccount[];
  app: string;
  version: string | null;
  connected_at: string;
}

/**
 * What a request or a draft belongs to: the connection, its accounts and the people of these accounts. A hash, so it names nobody.
 * After a new connection, or a new person in an account, no earlier request or draft fits.
 */
export const bindingOf = (c: BeeperConnection, accounts: readonly string[]): string =>
  sha256(JSON.stringify([c.connection, ...accounts.map((id) => [id, c.accounts.find((a) => a.id === id)?.userId ?? null])]));

const AAD = "warden-beeper-v1";
export class BeeperVaultError extends BeeperSetupError {
  constructor() { super("Warden cannot read its Beeper connection. Run warden beeper disconnect, then warden connect beeper."); }
}

const codeOf = (error: unknown): string => (error as { code?: string }).code ?? "error";

/** The token file. `connection`: the ID, which is no secret. A file of an earlier version has it only in the encrypted part. */
interface Box { v: number; connection?: unknown; iv: string; tag: string; data: string }

const isAccount = (v: unknown): v is SelectedAccount => {
  const a = v as SelectedAccount | null;
  return !!a && isBeeperId(a.id) && isBeeperId(a.userId) && typeof a.network === "string" && (a.user === null || typeof a.user === "string");
};
function isConnection(v: unknown): v is BeeperConnection {
  const c = v as BeeperConnection | null;
  return !!c && typeof c === "object" && typeof c.connection === "string" && c.connection !== "" && typeof c.token === "string" && c.token !== "" && typeof c.url === "string" &&
    loopbackOrigin(c.url) === c.url && Array.isArray(c.accounts) && c.accounts.every(isAccount) && typeof c.app === "string" && (c.version === null || typeof c.version === "string") && typeof c.connected_at === "string";
}

/**
 * What the database knows about a connection (beeperRecord in src/runtime/disconnect.ts). "live": it started and did not end. "ended".
 * "unknown": this database never started it, so another database can have its rules and its end. Without an ID, for files that name no
 * connection: "live" while the last connection of this database did not end, and "unknown" when this database never had one.
 */
export type ConnectionRecord = (connection?: string) => "live" | "ended" | "unknown";

/**
 * The files alone do not make a connection: a power loss can bring the files of an ended connection back. `record` finds them, and
 * the vault then acts as if they were absent. The next connection replaces them, and the next disconnect deletes them.
 */
export class BeeperVault {
  private cache: { stamp: string; value: BeeperConnection } | null = null;
  constructor(readonly folder: string, private readonly logger: Logger = silentLogger, private readonly record: ConnectionRecord = () => "live") {}
  private get file(): string { return join(this.folder, "credentials.enc"); }
  private get keyFile(): string { return join(this.folder, "key"); }

  /**
   * A connection is stored and did not end, also when Warden cannot read it. It throws BeeperStateError when Warden cannot tell, such as
   * for a folder without access, and for the connection of another database. A new connection and a disconnect need this check.
   */
  present(): boolean {
    try { return this.load() !== null; } catch (error) {
      if (error instanceof BeeperVaultError) return true;
      throw error;
    }
  }
  /** Changes with each save and removal. It reads no content. */
  version(): string {
    return `${statStamp(this.file) ?? "-"}|${statStamp(this.keyFile) ?? "-"}`;
  }

  /**
   * null: no connection is stored, or the stored one ended. BeeperVaultError: one is stored, and Warden cannot read it.
   * BeeperStateError: Warden cannot tell, or another database started the connection.
   */
  load(): BeeperConnection | null {
    const stored = this.stored();
    if (!stored) { this.cache = null; return null; }
    let record: ReturnType<ConnectionRecord>;
    try { record = this.record(stored.connection); } catch (error) {
      throw new BeeperStateError(`Warden cannot read its database (${codeOf(error)})`, "Check the database path, file permissions and Warden version.");
    }
    if (record === "ended") return null;
    if (record === "unknown") {
      throw new BeeperStateError("Warden has no record of the stored Beeper connection in this database",
        `Another database probably has it. Write the full path of that database as db_path in the config. If that database is gone, delete the folder ${this.folder}, then connect Beeper again.`);
    }
    if (!stored.value) throw new BeeperVaultError();
    return structuredClone(stored.value);
  }

  /**
   * What the files hold. null: the token file is confirmed absent. The one read decides that: a second check could fail and look like
   * an absent file. `value` is null for files that Warden cannot use. The ID is also outside the encrypted part, so a damaged key does not hide it.
   */
  private stored(): { connection?: string | undefined; value: BeeperConnection | null } | null {
    const stamp = this.version();
    if (this.cache?.stamp === stamp) return { connection: this.cache.value.connection, value: this.cache.value };
    let text: string;
    try { text = readFileSync(this.file, "utf8"); } catch (error) {
      if (codeOf(error) === "ENOENT") return null;
      throw new BeeperStateError(`Warden cannot access its Beeper files (${codeOf(error)})`, `Check the permissions of ${this.folder} and try again.`);
    }
    let connection: string | undefined;
    // The cause can quote a file, so it stays out.
    try {
      const box = JSON.parse(text) as Box;
      if (typeof box.connection === "string") connection = box.connection;
      const value = this.decrypt(box);
      if (connection !== undefined && connection !== value.connection) return { connection, value: null };
      // Without a stamp of the token file, the cache could outlive the file.
      if (!stamp.startsWith("-") && this.version() === stamp) this.cache = { stamp, value };
      return { connection: value.connection, value };
    } catch { return { connection, value: null }; }
  }
  private decrypt(box: Box): BeeperConnection {
    this.keepKeyPrivate();
    checkSecretFile(this.file, { kind: "beeper_credentials", onBad: "warn", logger: this.logger });
    const key = Buffer.from(readFileSync(this.keyFile, "utf8").trim(), "hex");
    if (box.v !== 1) throw new BeeperVaultError();
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
    decipher.setAAD(Buffer.from(AAD));
    decipher.setAuthTag(Buffer.from(box.tag, "base64"));
    const value: unknown = JSON.parse(Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8"));
    if (!isConnection(value)) throw new BeeperVaultError();
    return value;
  }

  save(value: BeeperConnection): void {
    if (!isConnection(value)) throw new BeeperVaultError();
    const key = this.usableKey() ?? this.newKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(AAD));
    const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    privateWrite(this.file, JSON.stringify({ v: 1, connection: value.connection, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") }));
  }

  /** It throws when Warden cannot change the mode, such as for a key file of another user. */
  private keepKeyPrivate(): void {
    if ((statSync(this.keyFile).mode & 0o777) !== 0o600) chmodSync(this.keyFile, 0o600);
  }
  /** null: load() could not use this key file, so save() must not use it. */
  private usableKey(): Buffer | null {
    try {
      const key = Buffer.from(readFileSync(this.keyFile, "utf8").trim(), "hex");
      if (key.length !== 32) return null;
      this.keepKeyPrivate();
      return key;
    } catch { return null; }
  }
  /** Replaces a key that is absent or not usable, such as one that an earlier connection left. It never replaces the key of a stored connection. */
  private newKey(): Buffer {
    if (this.present()) throw new BeeperVaultError();
    const key = randomBytes(32);
    try { privateWrite(this.keyFile, key.toString("hex") + "\n"); } catch (error) {
      // Without an old key, the folder is the problem and not the key.
      if (!existsSync(this.keyFile)) throw error;
      throw new BeeperSetupError(`Warden cannot use or replace its old Beeper key at ${this.keyFile}. Delete it, then connect Beeper again.`);
    }
    return key;
  }

  /**
   * The connection ends when the token file goes, and only that deletion can fail. When it fails, the connection stays. An error after
   * it would bring the rules and the requests back without a connection, so each later error gives only a log line. A key file that
   * stays opens nothing without the token file. The next connection uses it or replaces it, or the next disconnect deletes it.
   */
  remove(): void {
    rmSync(this.file, { force: true });
    this.cache = null;
    // The file is gone. Without this sync, a power loss can bring it back. The database then still knows that the connection ended.
    try { this.syncFolder(); } catch (error) { this.logger.event("beeper_removal_not_synced", { code: codeOf(error) }); }
    try { rmSync(this.keyFile, { force: true }); } catch (error) { this.logger.event("beeper_key_not_deleted", { code: codeOf(error) }); }
  }

  /** As the sync of removeDurably (src/token-files.ts), but an error reaches the caller. Without a folder, there is nothing to sync. */
  private syncFolder(): void {
    let folder: number;
    try { folder = openSync(this.folder, "r"); } catch (error) {
      if (codeOf(error) === "ENOENT") return;
      throw error;
    }
    try { fsyncSync(folder); } finally { closeSync(folder); }
  }
}
