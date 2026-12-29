/**
 * The Beeper connection of a self-hosted Warden: the token, the address and the accounts that the owner chose.
 * One encrypted file (AES-256-GCM, mode 0600) and its key in <home>/beeper, as for the other connectors (src/upstream/vault.ts).
 * Beeper has no refresh token and no OAuth client, so it has its own small vault.
 */
import { BeeperSetupError } from "./errors.js";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { silentLogger, type Logger } from "../ports/logger.js";
import { checkSecretFile, statStamp } from "../ports/secret-files.js";
import { privateWrite, removeDurably } from "../token-files.js";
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

const isAccount = (v: unknown): v is SelectedAccount => {
  const a = v as SelectedAccount | null;
  return !!a && isBeeperId(a.id) && isBeeperId(a.userId) && typeof a.network === "string" && (a.user === null || typeof a.user === "string");
};
function isConnection(v: unknown): v is BeeperConnection {
  const c = v as BeeperConnection | null;
  return !!c && typeof c === "object" && typeof c.connection === "string" && c.connection !== "" && typeof c.token === "string" && c.token !== "" && typeof c.url === "string" &&
    loopbackOrigin(c.url) === c.url && Array.isArray(c.accounts) && c.accounts.every(isAccount) && typeof c.app === "string" && (c.version === null || typeof c.version === "string") && typeof c.connected_at === "string";
}

export class BeeperVault {
  private cache: { stamp: string; value: BeeperConnection } | null = null;
  constructor(readonly folder: string, private readonly logger: Logger = silentLogger) {}
  private get file(): string { return join(this.folder, "credentials.enc"); }
  private get keyFile(): string { return join(this.folder, "key"); }

  exists(): boolean { return existsSync(this.file); }
  /** Changes with each save and removal. It reads no content. */
  version(): string {
    return `${statStamp(this.file) ?? "-"}|${statStamp(this.keyFile) ?? "-"}`;
  }

  load(): BeeperConnection | null {
    if (!this.exists()) { this.cache = null; return null; }
    try {
      const stamp = this.version();
      if (this.cache?.stamp === stamp) return structuredClone(this.cache.value);
      if ((statSync(this.keyFile).mode & 0o777) !== 0o600) chmodSync(this.keyFile, 0o600);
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
      return structuredClone(value);
    } catch { throw new BeeperVaultError(); /* The cause can quote a file, so it stays out. */ }
  }

  save(value: BeeperConnection): void {
    if (!isConnection(value)) throw new BeeperVaultError();
    if (!existsSync(this.keyFile)) privateWrite(this.keyFile, randomBytes(32).toString("hex") + "\n");
    const key = Buffer.from(readFileSync(this.keyFile, "utf8").trim(), "hex");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(AAD));
    const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    privateWrite(this.file, JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") }));
  }

  remove(): void {
    removeDurably(this.file);
    rmSync(this.keyFile, { force: true });
    this.cache = null;
  }
}
