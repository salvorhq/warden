import { gmailAccessOf } from "../google/oauth.js";
import type { EmailAccountRow, EmailAccountStore } from "../messages/email/accounts.js";
import type { GoogleTokenSource } from "../ports/google-tokens.js";

/** What Warden can do in the Gmail of one connected Google account. Reads and writes share the sign-in. */
export interface GmailAccess {
  account: EmailAccountRow;
  /** The message tools work. gmail.readonly or gmail.modify is present. */
  read: boolean;
  /** The Gmail write tools work. gmail.modify is present, and the account uses the Gmail API path. */
  write: boolean;
  /** The Gmail scopes that the stored token lacks. */
  missing: string[];
  /**
   * "mcp_path": the token can write, but the account uses the Gmail MCP path, which only reads.
   * "unavailable": the token can write, but the last check of the account did not pass.
   */
  problem: "ok" | "missing_scopes" | "mcp_path" | "unavailable" | "needs_reconnect" | "no_token";
}

/** the tool-set source of the Gmail write tools. Warden lists the tools also when no account can write. */
export const GMAIL_WRITE_TOOLS = "gmail:write";

/** Local facts only: the account row and the stored token scope. No Google call. */
export function gmailAccess(accounts: Pick<EmailAccountStore, "list">, tokens: Pick<GoogleTokenSource, "load">): GmailAccess[] {
  return accounts.list().map((account) => {
    let scope: string | null = null;
    let broken = false;
    try { scope = tokens.load(account.id)?.scope ?? null; } catch { broken = true; }
    if (broken || account.status === "needs_reconnect") return { account, read: false, write: false, missing: [], problem: "needs_reconnect" };
    if (scope === null) return { account, read: false, write: false, missing: [], problem: "no_token" };
    const access = gmailAccessOf(scope);
    // Only a checked account works, as for the message tools (EmailSource) and the Integrations page.
    const read = access.read && account.status === "ok";
    if (!access.write) return { account, ...access, read, problem: "missing_scopes" };
    if (account.path !== "api") return { account, ...access, read, write: false, problem: "mcp_path" };
    return account.status === "ok" ? { account, ...access, problem: "ok" } : { account, ...access, read, write: false, problem: "unavailable" };
  });
}
