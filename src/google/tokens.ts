import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FileStamps } from "../runtime/file-stamps.js";
import type { GoogleTokenSource } from "../ports/google-tokens.js";
import { silentLogger, type Logger } from "../ports/logger.js";
import { checkSecretFile, filePresent, statStamp } from "../ports/secret-files.js";
import { privateWrite, removeDurably } from "../token-files.js";
import { checkScopes, NeedsReconnectError, refreshAccess, type GoogleClient, type TokenSet } from "./oauth.js";

const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

function validateTokens(value: unknown): TokenSet {
  if (!value || typeof value !== "object") throw new NeedsReconnectError("Invalid token file. Connect this account again.");
  const tokens = value as Partial<TokenSet>;
  if (typeof tokens.access_token !== "string" || !tokens.access_token
    || typeof tokens.refresh_token !== "string" || !tokens.refresh_token
    || typeof tokens.expires_at !== "number" || !Number.isSafeInteger(tokens.expires_at)
    || typeof tokens.scope !== "string") throw new NeedsReconnectError("Invalid token file. Connect this account again.");
  checkScopes(tokens.scope);
  return tokens as TokenSet;
}

/**
 * one token file per account, mode 0600, in a folder with mode 0700.
 * This class is the file layer under the local CredentialStore (src/ports/credentials.ts). The file format is unchanged.
 */
export class TokenStore implements GoogleTokenSource {
  private readonly refreshing = new Map<string, Promise<string>>();
  /** The file text of each account, keyed by the stat stamp of the file. A changed file is read again. */
  private readonly cache = new Map<string, { stamp: string; text: string }>();
  private readonly listeners = new Set<() => void>();
  private logger: Logger = silentLogger;
  constructor(readonly dir: string, private readonly client: () => GoogleClient | Promise<GoogleClient>, private readonly now: () => number = Date.now) {}

  /** The context gives its Logger. The file-mode rule warns through it. */
  useLogger(logger: Logger): this { this.logger = logger; return this; }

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

  /** The files of this folder are read and hashed again only when their stat changed. */
  private readonly stamps = new FileStamps();

  /** One stamp of every token file in the folder. It changes when a file changes. It holds no token. */
  stamp(): string {
    let names: string[] = [];
    try { names = readdirSync(this.dir).filter((n) => n.endsWith(".json")).sort(); } catch { /* No folder yet. */ }
    return this.stamps.of(this.dir, names);
  }

  /** The stamp of the token file of one account, or null when it has none. It reads no content. */
  version(id: string): string | null { return statStamp(this.path(id)); }

  /** The account has a token file. It throws when Warden cannot access the folder. */
  present(id: string): boolean { return filePresent(this.path(id)); }

  private path(id: string): string {
    if (!SAFE_ID.test(id)) throw new Error("Invalid account ID.");
    return join(this.dir, `${id}.json`);
  }
  save(id: string, tokens: TokenSet): void {
    const path = this.path(id);
    validateTokens(tokens);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    privateWrite(path, JSON.stringify(tokens));
    this.changed();
  }
  load(id: string): TokenSet | null {
    const path = this.path(id);
    if (!existsSync(path)) { this.cache.delete(id); return null; }
    let value: unknown;
    try { value = JSON.parse(this.text(id, path)); }
    catch { throw new NeedsReconnectError("Cannot read the token file. Connect this account again."); }
    return validateTokens(value);
  }
  /**
   * What a disconnect removes. null: confirmed absent. "damaged": Warden can read the file and cannot use it.
   * It throws when Warden cannot access the file: then nobody knows what it holds.
   */
  previous(id: string): TokenSet | "damaged" | null {
    if (!this.present(id)) return null;
    const text = readFileSync(this.path(id), "utf8");
    try { return validateTokens(JSON.parse(text)); } catch { return "damaged"; }
  }
  /** The file text. The stamp is taken before the read, so a write between the two only causes one more read later. */
  private text(id: string, path: string): string {
    const stamp = statStamp(path);
    const hit = this.cache.get(id);
    if (stamp !== null && hit?.stamp === stamp) return hit.text;
    // The one file-mode rule: a token file that others can read gives a warning. It is still used.
    try { checkSecretFile(path, { kind: "google_token", onBad: "warn", logger: this.logger }); } catch { /* The read below reports a missing file. */ }
    const text = readFileSync(path, "utf8");
    if (stamp !== null) this.cache.set(id, { stamp, text });
    return text;
  }
  remove(id: string): void {
    removeDurably(this.path(id));
    this.cache.delete(id);
    this.changed();
  }
  /** An access token with at least 60 s left. One refresh at a time per account. */
  async fresh(id: string): Promise<string> {
    const tokens = this.load(id);
    if (!tokens) throw new NeedsReconnectError("No token for this account. Run warden google reconsent.");
    if (tokens.expires_at - this.now() > 60_000) return tokens.access_token;
    const running = this.refreshing.get(id);
    if (running) return running;
    const work = (async () => {
      const next = await refreshAccess(await this.client(), tokens.refresh_token, this.now, tokens.scope);
      // Disconnect or reconnect can replace the token while Google processes the refresh.
      if (this.load(id)?.refresh_token !== tokens.refresh_token) throw new NeedsReconnectError("The account token changed during refresh. Retry the request.");
      this.save(id, { ...tokens, ...next });
      return next.access_token;
    })().finally(() => this.refreshing.delete(id));
    this.refreshing.set(id, work);
    return work;
  }
  /** Force a refresh after a 401. */
  async invalidate(id: string): Promise<void> {
    const tokens = this.load(id);
    if (tokens) this.save(id, { ...tokens, expires_at: 0 });
  }
}
