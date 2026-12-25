import { statement } from "../../store/sqlite/statements.js";
import type { SqlDatabase } from "../../ports/sql.js";
import { ACCOUNT_ID, normalizeAddress } from "./uri.js";

export type EmailPath = "mcp" | "api";
export type AccountStatus = "ok" | "needs_reconnect" | "unavailable";

export interface EmailAccountRow {
  id: string;
  address: string;
  path: EmailPath;
  status: AccountStatus;
  status_detail: string | null;
  tool_fingerprint: string | null;
  tool_blocked: number;
  created_at: string;
  checked_at: string | null;
}

export interface OAuthSession {
  state: string;
  account_id: string;
  address: string;
  path: EmailPath;
  redirect_uri: string;
  code_verifier: string;
  created_at: string;
  code: string | null;
  error: string | null;
  used: number;
}

/** a callback is valid for 10 minutes. */
export const SESSION_MS = 10 * 60 * 1000;

export const LIST_EMAIL_ACCOUNTS = "SELECT * FROM email_accounts ORDER BY id";

export class EmailAccountStore {
  constructor(private readonly db: SqlDatabase, private readonly now: () => number = Date.now) {}

  add(id: string, address: string, path: EmailPath): EmailAccountRow {
    if (!ACCOUNT_ID.test(id)) throw new Error("Use a-z, 0-9 and - for the account ID (at most 32 characters).");
    const normalized = normalizeAddress(address);
    if (!normalized) throw new Error(`Invalid email address: ${address}`);
    statement(this.db, "INSERT INTO email_accounts (id, address, path, created_at) VALUES (?, ?, ?, ?)")
      .run(id, normalized, path, new Date(this.now()).toISOString());
    return this.get(id)!;
  }
  get(id: string): EmailAccountRow | undefined {
    return statement(this.db, "SELECT * FROM email_accounts WHERE id = ?").get(id) as EmailAccountRow | undefined;
  }
  byAddress(address: string): EmailAccountRow | undefined {
    return statement(this.db, "SELECT * FROM email_accounts WHERE address = ?").get(normalizeAddress(address)) as EmailAccountRow | undefined;
  }
  list(): EmailAccountRow[] {
    return statement(this.db, LIST_EMAIL_ACCOUNTS).all() as EmailAccountRow[];
  }
  addresses(): string[] {
    return this.list().map((row) => row.address);
  }
  setPath(id: string, path: EmailPath): void {
    if (!statement(this.db, `UPDATE email_accounts SET
      status = CASE WHEN path <> ? THEN 'unavailable' ELSE status END,
      status_detail = CASE WHEN path <> ? THEN 'check_required' ELSE status_detail END,
      checked_at = CASE WHEN path <> ? THEN NULL ELSE checked_at END,
      path = ? WHERE id = ?`).run(path, path, path, path, id).changes) throw new Error(`No account "${id}".`);
  }
  setStatus(id: string, status: AccountStatus, detail: string | null = null): void {
    statement(this.db, "UPDATE email_accounts SET status = ?, status_detail = ?, checked_at = ? WHERE id = ?")
      .run(status, detail, new Date(this.now()).toISOString(), id);
  }
  setFingerprint(id: string, fingerprint: string | null): void {
    statement(this.db, "UPDATE email_accounts SET tool_fingerprint = ? WHERE id = ?").run(fingerprint, id);
  }
  setToolBlocked(id: string, blocked: boolean): void {
    statement(this.db, "UPDATE email_accounts SET tool_blocked = ? WHERE id = ?").run(blocked ? 1 : 0, id);
  }
  /** keep the prior pin when a changed schema blocks the MCP path. */
  blockFingerprint(id: string, detail = "tool_schema_changed"): void {
    statement(this.db, "UPDATE email_accounts SET tool_blocked = 1, status = 'unavailable', status_detail = ?, checked_at = ? WHERE id = ?")
      .run(detail, new Date(this.now()).toISOString(), id);
  }
  /** Explicit acceptance replaces the pin and clears the persistent block together. */
  acceptFingerprint(id: string, fingerprint: string): void {
    statement(this.db, "UPDATE email_accounts SET tool_fingerprint = ?, tool_blocked = 0 WHERE id = ?").run(fingerprint, id);
  }
  remove(id: string): boolean {
    return statement(this.db, "DELETE FROM email_accounts WHERE id = ?").run(id).changes > 0;
  }

  createSession(input: Omit<OAuthSession, "created_at" | "code" | "error" | "used">): void {
    if (!ACCOUNT_ID.test(input.account_id)) throw new Error("Invalid account ID.");
    const address = normalizeAddress(input.address);
    if (!address) throw new Error("Invalid email address.");
    this.db.transaction(() => {
      const now = this.now();
      statement(this.db, "DELETE FROM oauth_sessions WHERE created_at <= ?").run(new Date(now - SESSION_MS).toISOString());
      statement(this.db, `INSERT INTO oauth_sessions (state, account_id, address, path, redirect_uri, code_verifier, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(input.state, input.account_id, address, input.path, input.redirect_uri,
        input.code_verifier, new Date(now).toISOString());
    }).immediate();
  }
  session(state: string): OAuthSession | undefined {
    return statement(this.db, "SELECT * FROM oauth_sessions WHERE state = ?").get(state) as OAuthSession | undefined;
  }
  /** The callback route stores the code. The CLI exchanges it. */
  completeSession(state: string, result: { code?: string; error?: string }): "ok" | "unknown" | "expired" | "used" {
    if ((!result.code && !result.error) || (result.code && result.error)) throw new Error("Invalid sign-in result.");
    return this.db.transaction(() => {
      const row = this.session(state);
      if (!row) return "unknown";
      if (row.code !== null || row.error !== null || row.used) return "used";
      if (this.now() - Date.parse(row.created_at) >= SESSION_MS) return "expired";
      statement(this.db, "UPDATE oauth_sessions SET code = ?, error = ? WHERE state = ?").run(result.code ?? null, result.error ?? null, state);
      return "ok";
    }).immediate();
  }
  consumeSession(state: string): void {
    this.db.transaction(() => {
      const row = this.session(state);
      if (!row || row.used) throw new Error("Unknown or used sign-in.");
      if (this.now() - Date.parse(row.created_at) >= SESSION_MS) throw new Error("This sign-in expired.");
      statement(this.db, "UPDATE oauth_sessions SET used = 1, code_verifier = '', code = NULL, error = NULL WHERE state = ?").run(state);
    }).immediate();
  }
}
