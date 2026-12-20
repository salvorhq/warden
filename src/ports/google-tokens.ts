/**
 * The GoogleTokenSource port (hosted plan v3, section 4.3, item S3): the Google access tokens that Gmail, Google
 * Calendar and Google Drive use, for each connected account.
 *
 * Self-hosted Warden passes the file TokenStore (src/google/tokens.ts). A hosted context passes an adapter that asks
 * the credential broker. The connect flows, the account checks, the access checks and the tool set use only the
 * members below.
 *
 * Rules for every implementation:
 * - No token in a log line, an error message or an error cause. An error says what failed, not the value.
 * - fresh() refreshes at most once at a time for one account (single-flight).
 * - load() and stamp() make no network call.
 */

/** What Warden reads about the stored credential of one account. No method here needs the token itself. */
export interface GoogleTokenInfo {
  /** The granted scopes, separated by spaces. */
  scope: string;
}

export interface GoogleTokenSource {
  /** An access token for the account with at least 60 seconds left. It throws NeedsReconnectError when none exists. */
  fresh(accountId: string): Promise<string>;
  /** Marks the stored access token as expired, after Google answered 401. The next fresh() refreshes. */
  invalidate(accountId: string): Promise<void>;
  /** The stored credential facts of the account, or null when it has none. It throws when the credential is unreadable. */
  load(accountId: string): GoogleTokenInfo | null;
  /**
   * An opaque value that changes when any stored Google credential changes. The tool set compares it for equality to
   * know when to read the scopes again. It holds no token.
   */
  stamp(): string;
  /** Local file adapters only: the folder that holds the credentials, which a self-hosted context may watch. */
  readonly dir?: string;
}
