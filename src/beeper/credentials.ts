/**
 * The Beeper connection of a self-hosted Warden: the token, the address and the accounts that the owner chose.
 * One encrypted file (AES-256-GCM, mode 0600) and its key in <home>/beeper, as for the other connectors (src/upstream/vault.ts).
 * Beeper has no refresh token and no OAuth client, so it has its own small vault.
 */
import { BeeperSetupError } from "./errors.js";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { silentLogger, type Logger } from "../ports/logger.js";
import { checkSecretFile, filePresent, statStamp } from "../ports/secret-files.js";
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
 * Whether the database says that a connection ended (beeperEnded in src/runtime/disconnect.ts). With an ID: that connection. Without
 * one: every connection that ever started, so stored files have no use, whatever they hold.
 */
export type ConnectionEnded = (connection?: string) => boolean;

/**
 * The files alone do not make a connection: a power loss can bring the files of an ended connection back. `ended` finds them, and
 * the vault then acts as if they were absent. The next connection replaces them, and the next disconnect deletes them.
 */
export class BeeperVault {
  private cache: { stamp: string; value: BeeperConnection } | null = null;
  constructor(readonly folder: string, private readonly logger: Logger = silentLogger, private readonly ended: ConnectionEnded = () => false) {}
  private get file(): string { return join(this.folder, "credentials.enc"); }
  private get keyFile(): string { return join(this.folder, "key"); }

  exists(): boolean { return existsSync(this.file); }
  /** A connection is stored and did not end, also when Warden cannot read it. As exists(), but it throws when Warden cannot tell, such as for a folder without access. A new connection needs this check. */
  present(): boolean {
    try { if (!filePresent(this.file)) return false; } catch (error) {
      throw new BeeperSetupError(`Warden cannot access its Beeper files (${codeOf(error)}). The connection did not change. Check the permissions of ${this.folder} and try again.`);
    }
    try { return this.load() !== null; } catch { return true; }
  }
  /** Changes with each save and removal. It reads no content. */
  version(): string {
    return `${statStamp(this.file) ?? "-"}|${statStamp(this.keyFile) ?? "-"}`;
  }

  /** null: no connection is stored, or the stored one ended. */
  load(): BeeperConnection | null {
    if (!this.exists()) { this.cache = null; return null; }
    try {
      if (this.ended()) { this.cache = null; return null; }
      const stamp = this.version();
      if (this.cache?.stamp === stamp) return this.ended(this.cache.value.connection) ? null : structuredClone(this.cache.value);
      this.keepKeyPrivate();
      checkSecretFile(this.file, { kind: "beeper_credentials", onBad: "warn", logger: this.logger });
      const key = Buffer.from(readFileSync(this.keyFile, "utf8").trim(), "hex");
      const box = JSON.parse(readFileSync(this.file, "utf8")) as { v: number; iv: string; tag: string; data: string };
      if (box.v !== 1) throw new BeeperVaultError();
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
      decipher.setAAD(Buffer.from(AAD));
      decipher.setAuthTag(Buffer.from(box.tag, "base64"));
      const value: unknown = JSON.parse(Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8"));
      if (!isConnection(value)) throw new BeeperVaultError();
      if (this.version() === stamp) this.cache = { stamp, value };
      return this.ended(value.connection) ? null : structuredClone(value);
    } catch { throw new BeeperVaultError(); /* The cause can quote a file, so it stays out. */ }
  }

  save(value: BeeperConnection): void {
    if (!isConnection(value)) throw new BeeperVaultError();
    const key = this.usableKey() ?? this.newKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(AAD));
    const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    privateWrite(this.file, JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") }));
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
