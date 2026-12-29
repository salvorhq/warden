import { calendarAccessOf } from "../google/oauth.js";
import type { GoogleTokenSource } from "../ports/google-tokens.js";
import type { EmailAccountRow, EmailAccountStore } from "../messages/email/accounts.js";

/** Google Calendar uses the token of a connected Google account. Gmail and Calendar share the sign-in. */
export interface CalendarAccess {
  account: EmailAccountRow;
  /** the read tools work. calendar.readonly (or the full scope) is present. */
  read: boolean;
  /** gcal_create_event works. The read scope and calendar.events (or the full scope) are present. */
  write: boolean;
  /** The calendar scopes that the stored token lacks. Empty means Calendar can read and write. */
  missing: string[];
  problem: "ok" | "missing_scopes" | "needs_reconnect" | "no_token";
}

/** the tool-set source of the Calendar write tools. The read tools are always listed. Self-hosted Warden always lists the write tools too. */
export const CALENDAR_WRITE_TOOLS = "gcal:write";

/** Local facts only: the account row and the stored token scope. No Google call. */
export function calendarAccess(accounts: Pick<EmailAccountStore, "list">, tokens: Pick<GoogleTokenSource, "load">): CalendarAccess[] {
  return accounts.list().map((account) => {
    let scope: string | null = null;
    let broken = false;
    try { scope = tokens.load(account.id)?.scope ?? null; } catch { broken = true; }
    if (broken || account.status === "needs_reconnect") return { account, read: false, write: false, missing: [], problem: "needs_reconnect" };
    if (scope === null) return { account, read: false, write: false, missing: [], problem: "no_token" };
    const access = calendarAccessOf(scope);
    return { account, ...access, problem: access.write ? "ok" : "missing_scopes" };
  });
}
