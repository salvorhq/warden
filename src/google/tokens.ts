import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { privateWrite } from "../token-files.js";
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

/** one token file per account, mode 0600, in a folder with mode 0700. */
export class TokenStore {
  private readonly refreshing = new Map<string, Promise<string>>();
  constructor(readonly dir: string, private readonly client: () => GoogleClient, private readonly now: () => number = Date.now) {}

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
  }
  load(id: string): TokenSet | null {
    const path = this.path(id);
    if (!existsSync(path)) return null;
    let value: unknown;
    try { value = JSON.parse(readFileSync(path, "utf8")); }
    catch { throw new NeedsReconnectError("Cannot read the token file. Connect this account again."); }
    return validateTokens(value);
  }
  remove(id: string): void {
    rmSync(this.path(id), { force: true });
  }
  /** An access token with at least 60 s left. One refresh at a time per account. */
  async fresh(id: string): Promise<string> {
    const tokens = this.load(id);
    if (!tokens) throw new NeedsReconnectError("No token for this account. Run warden google reconsent.");
    if (tokens.expires_at - this.now() > 60_000) return tokens.access_token;
    const running = this.refreshing.get(id);
    if (running) return running;
    const work = (async () => {
      const next = await refreshAccess(this.client(), tokens.refresh_token, this.now, tokens.scope);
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
