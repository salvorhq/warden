import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { silentLogger, type Logger } from "../ports/logger.js";
import { checkSecretFile, filePresent, statStamp } from "../ports/secret-files.js";
import { privateWrite, removeDurably } from "../token-files.js";
import type { Fingerprint } from "./mcp.js";
import { refreshUpstreamAccess, type AuthServer, type RegisteredClient, type UpstreamProvider, type UpstreamTokens } from "./oauth.js";

/** Everything that Warden needs to call one hosted MCP server. One encrypted file holds it all. */
export interface UpstreamCredentials {
  /** The MCP URL that the owner connected. A config change to another URL needs a new sign-in. */
  resource: string;
  server: AuthServer;
  client: RegisteredClient;
  tokens: UpstreamTokens;
  /** The pinned tool fingerprint. null until the first check. */
  fingerprint: Fingerprint | null;
}

/**
 * AES-256-GCM. The key is a separate 0600 file in the same private folder (0700).
 * This keeps the tokens unreadable in a backup or a copy of one file. It does not stop
 * a process that runs as the owner and reads both files. `aad` binds a file to its source,
 * so a Granola file cannot pass as a Notion file.
 */
export class UpstreamVault<C extends UpstreamCredentials = UpstreamCredentials> {
  private refreshing: Promise<C> | null = null;
  /** The decrypted text, keyed by the stat stamps of the credentials file and the key file. A changed file is read again. */
  private cache: { stamp: string; text: string } | null = null;
  private readonly listeners = new Set<() => void>();
  private logger: Logger = silentLogger;
  private locked: <T>(work: () => T) => T = (work) => work();
  constructor(
    private readonly dir: string,
    private readonly p: UpstreamProvider & { aad: string },
    private readonly now: () => number = Date.now,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** The folder that holds credentials.enc and key. */
  get folder(): string { return this.dir; }

  /** The context gives its Logger. The file-mode rule warns through it. */
  useLogger(logger: Logger): this { this.logger = logger; return this; }

  /**
   * Runs the last read and the save of a refresh, an invalidate and an update as one step under `lock`, so a disconnect in another
   * process cannot come between them. save() and remove() do not take it: their caller already holds it. Without this call there
   * is no lock. Only Superlist uses it.
   */
  useLock(lock: <T>(work: () => T) => T): this { this.locked = lock; return this; }

  /** Called after each save and remove in this process. Returns the function that stops it. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private changed(): void {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* A listener cannot fail a save. */ }
    }
  }

  /** The stamp of the two files, or null when no credentials file exists. It reads no content. */
  version(): string | null {
    const file = statStamp(this.file);
    return file === null ? null : `${file}|${statStamp(this.keyFile) ?? "-"}`;
  }

  private get file(): string { return join(this.dir, "credentials.enc"); }
  private get keyFile(): string { return join(this.dir, "key"); }

  /** True when a credentials file exists. It can still be unreadable. */
  exists(): boolean { return existsSync(this.file); }

  /** As exists(), but it throws when Warden cannot access the folder. */
  present(): boolean { return filePresent(this.file); }

  /**
   * What new credentials replace. null: confirmed absent. "damaged": Warden can read the files and cannot use them.
   * It throws when Warden cannot access the files: then nobody knows what they hold.
   */
  previous(): C | "damaged" | null {
    if (!this.present()) return null;
    readFileSync(this.file);
    if (filePresent(this.keyFile)) readFileSync(this.keyFile);
    try { return this.load(); } catch { return "damaged"; }
  }

  private key(create: boolean, readOnly = false): Buffer | null {
    if (!existsSync(this.keyFile)) {
      if (!create) return null;
      privateWrite(this.keyFile, randomBytes(32).toString("hex") + "\n");
    }
    // This repair was on main before the one file-mode rule. It stays, so the control is not weaker. It now also logs.
    if (!readOnly && (statSync(this.keyFile).mode & 0o777) !== 0o600) {
      this.logger.event("secret_file_mode", { kind: "upstream_key", file: "key", mode: `0${(statSync(this.keyFile).mode & 0o777).toString(8).padStart(3, "0")}`, wanted: "0600", action: "chmod" });
      chmodSync(this.keyFile, 0o600);
    }
    const key = Buffer.from(readFileSync(this.keyFile, "utf8").trim(), "hex");
    if (key.length !== 32) throw this.p.needsReconnect(`The ${this.p.label} key file is invalid. Run ${this.p.connectCommand}.`);
    return key;
  }

  save(credentials: C): void {
    const key = this.key(true)!;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(this.p.aad));
    const data = Buffer.concat([cipher.update(JSON.stringify(credentials), "utf8"), cipher.final()]);
    privateWrite(this.file, JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") }));
    this.changed();
  }

  load({ readOnly = false }: { readOnly?: boolean } = {}): C | null {
    if (!existsSync(this.file)) { this.cache = null; return null; }
    const fail = () => this.p.needsReconnect(`Cannot read the ${this.p.label} credentials. Run ${this.p.connectCommand}.`);
    try {
      // The stamp is taken before the read, so a write between the two only causes one more read later.
      // A chmod changes the stamp, so a key file with a loose mode is seen and repaired on the next load.
      const stamp = this.version();
      const text = stamp !== null && this.cache?.stamp === stamp ? this.cache.text : this.decrypt(fail, readOnly);
      const value = JSON.parse(text) as C;
      if (typeof value?.tokens?.access_token !== "string" || typeof value.tokens.refresh_token !== "string" || !value.client?.client_id) throw fail();
      // Only a file that passed every check stays in memory, and only when no file changed during the read (the key repair changes one).
      if (!readOnly && stamp !== null && this.cache?.stamp !== stamp && this.version() === stamp) this.cache = { stamp, text };
      return value;
    } catch (error) {
      throw this.p.isReconnectError(error) ? error : fail();
    }
  }

  private decrypt(fail: () => Error, readOnly: boolean): string {
    const key = this.key(false, readOnly);
    if (!key) throw fail();
    // The one file-mode rule: a credentials file that others can read gives a warning. It is still used.
    checkSecretFile(this.file, { kind: "upstream_credentials", onBad: "warn", logger: this.logger });
    const box = JSON.parse(readFileSync(this.file, "utf8")) as { v: number; iv: string; tag: string; data: string };
    if (box.v !== 1) throw fail();
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
    decipher.setAAD(Buffer.from(this.p.aad));
    decipher.setAuthTag(Buffer.from(box.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8");
  }

  remove(): void {
    removeDurably(this.file);
    rmSync(this.keyFile, { force: true });
    this.cache = null;
    this.changed();
  }

  /**
   * An access token with at least 60 s left. One refresh at a time. `check` gets the same credentials that hold the token,
   * also after a refresh, and it throws when the caller must not use them.
   */
  async fresh(check?: (credentials: C) => void): Promise<string> {
    const credentials = this.load();
    if (!credentials) throw this.p.needsReconnect(`${this.p.label} is not connected. Run ${this.p.connectCommand}.`);
    check?.(credentials);
    if (credentials.tokens.expires_at - this.now() > 60_000) return credentials.tokens.access_token;
    const token = async (refresh: Promise<C>) => { const next = await refresh; check?.(next); return next.tokens.access_token; };
    if (this.refreshing) return token(this.refreshing);
    const work = (async () => {
      const next = await refreshUpstreamAccess(this.p, credentials.server, credentials.client, credentials.tokens.refresh_token, credentials.resource, this.fetchImpl, this.now);
      // A reconnect can replace the credentials while the server handles the refresh.
      return this.locked(() => {
        const current = this.load();
        if (!current || current.tokens.refresh_token !== credentials.tokens.refresh_token) throw this.p.needsReconnect(`The ${this.p.label} credentials changed during the refresh. Retry the request.`);
        const saved = { ...current, tokens: next };
        this.save(saved);
        return saved;
      });
    })().finally(() => { this.refreshing = null; });
    this.refreshing = work;
    return token(work);
  }

  /** Force a refresh after a 401. */
  invalidate(check?: (credentials: C) => void): void {
    this.locked(() => {
      const credentials = this.load();
      if (credentials) check?.(credentials);
      if (credentials) this.save({ ...credentials, tokens: { ...credentials.tokens, expires_at: 0 } });
    });
  }

  pin(fingerprint: Fingerprint | null, check?: (credentials: C) => void): void {
    this.update({ fingerprint } as Partial<C>, check);
  }

  /**
   * The one write of the ConnectorCredentialSource port (src/ports/connector-credentials.ts): the accepted tool pin, and
   * for Notion the tool review. The same file write as update(). The local file ignores a stale-write check.
   */
  acceptTools(accepted: Partial<C>): void {
    this.update(accepted);
  }

  /** Change some fields and keep the rest. `check` throws when the stored credentials are not the expected ones. */
  update(fields: Partial<C>, check?: (credentials: C) => void): void {
    this.locked(() => {
      const credentials = this.load();
      if (!credentials) throw this.p.needsReconnect(`${this.p.label} is not connected. Run ${this.p.connectCommand}.`);
      check?.(credentials);
      this.save({ ...credentials, ...fields });
    });
  }
}
