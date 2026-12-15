import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { privateWrite } from "../token-files.js";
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
  private refreshing: Promise<string> | null = null;
  constructor(
    private readonly dir: string,
    private readonly p: UpstreamProvider & { aad: string },
    private readonly now: () => number = Date.now,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private get file(): string { return join(this.dir, "credentials.enc"); }
  private get keyFile(): string { return join(this.dir, "key"); }

  /** True when a credentials file exists. It can still be unreadable. */
  exists(): boolean { return existsSync(this.file); }

  private key(create: boolean): Buffer | null {
    if (!existsSync(this.keyFile)) {
      if (!create) return null;
      privateWrite(this.keyFile, randomBytes(32).toString("hex") + "\n");
    }
    if ((statSync(this.keyFile).mode & 0o777) !== 0o600) chmodSync(this.keyFile, 0o600);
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
  }

  load(): C | null {
    if (!existsSync(this.file)) return null;
    const fail = () => this.p.needsReconnect(`Cannot read the ${this.p.label} credentials. Run ${this.p.connectCommand}.`);
    try {
      const key = this.key(false);
      if (!key) throw fail();
      const box = JSON.parse(readFileSync(this.file, "utf8")) as { v: number; iv: string; tag: string; data: string };
      if (box.v !== 1) throw fail();
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
      decipher.setAAD(Buffer.from(this.p.aad));
      decipher.setAuthTag(Buffer.from(box.tag, "base64"));
      const text = Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8");
      const value = JSON.parse(text) as C;
      if (typeof value?.tokens?.access_token !== "string" || typeof value.tokens.refresh_token !== "string" || !value.client?.client_id) throw fail();
      return value;
    } catch (error) {
      throw this.p.isReconnectError(error) ? error : fail();
    }
  }

  remove(): void {
    rmSync(this.file, { force: true });
    rmSync(this.keyFile, { force: true });
  }

  /** An access token with at least 60 s left. One refresh at a time. */
  async fresh(): Promise<string> {
    const credentials = this.load();
    if (!credentials) throw this.p.needsReconnect(`${this.p.label} is not connected. Run ${this.p.connectCommand}.`);
    if (credentials.tokens.expires_at - this.now() > 60_000) return credentials.tokens.access_token;
    if (this.refreshing) return this.refreshing;
    const work = (async () => {
      const next = await refreshUpstreamAccess(this.p, credentials.server, credentials.client, credentials.tokens.refresh_token, credentials.resource, this.fetchImpl, this.now);
      // A reconnect can replace the credentials while the server handles the refresh.
      const current = this.load();
      if (!current || current.tokens.refresh_token !== credentials.tokens.refresh_token) throw this.p.needsReconnect(`The ${this.p.label} credentials changed during the refresh. Retry the request.`);
      this.save({ ...current, tokens: next });
      return next.access_token;
    })().finally(() => { this.refreshing = null; });
    this.refreshing = work;
    return work;
  }

  /** Force a refresh after a 401. */
  invalidate(): void {
    const credentials = this.load();
    if (credentials) this.save({ ...credentials, tokens: { ...credentials.tokens, expires_at: 0 } });
  }

  pin(fingerprint: Fingerprint | null): void {
    this.update({ fingerprint } as Partial<C>);
  }

  /** Change some fields and keep the rest. */
  update(fields: Partial<C>): void {
    const credentials = this.load();
    if (!credentials) throw this.p.needsReconnect(`${this.p.label} is not connected. Run ${this.p.connectCommand}.`);
    this.save({ ...credentials, ...fields });
  }
}
