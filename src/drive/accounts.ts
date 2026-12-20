import { driveAccessOf } from "../google/oauth.js";
import type { GoogleTokenSource } from "../ports/google-tokens.js";
import type { EmailAccountRow, EmailAccountStore } from "../messages/email/accounts.js";

/** Google Drive uses the token of a connected Google account. Gmail and Drive share the sign-in. */
export interface DriveAccess {
  account: EmailAccountRow;
  /** The read tools work. drive.readonly or drive is present. */
  read: boolean;
  /** The write tools work. drive is present. */
  write: boolean;
  /** The Drive scopes that the stored token lacks. */
  missing: string[];
  problem: "ok" | "missing_scopes" | "needs_reconnect" | "no_token";
}

export function reconsentCommand(id: string): string {
  return `warden google reconsent ${id}`;
}

/** Local facts only: the account row and the stored token scope. No Google call. */
export function driveAccess(accounts: Pick<EmailAccountStore, "list">, tokens: Pick<GoogleTokenSource, "load">): DriveAccess[] {
  return accounts.list().map((account) => {
    let scope: string | null = null;
    let broken = false;
    try { scope = tokens.load(account.id)?.scope ?? null; } catch { broken = true; }
    if (broken || account.status === "needs_reconnect") return { account, read: false, write: false, missing: [], problem: "needs_reconnect" };
    if (scope === null) return { account, read: false, write: false, missing: [], problem: "no_token" };
    const access = driveAccessOf(scope);
    // drive alone covers reads too, so the read-only scope is then not needed.
    return { account, ...access, problem: access.write ? "ok" : "missing_scopes" };
  });
}
