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
  /**
   * Optional: an opaque ID of the current connection (the hosted grant generation). It changes when the owner connects
   * the account again, also when the account ID and its created_at stay. Hosted Warden binds pending requests and
   * attachment handles to it: a changed value makes them not_available. Absent: the binding is the account's
   * created_at, as before. Short and printable (GOOGLE_GENERATION), never a token and never upstream data.
   */
  generation?: string;
}

/** The form of GoogleTokenInfo.generation. A value of another form counts as no connection. */
export const GOOGLE_GENERATION = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * What a failed fresh() means (GoogleTokenSource.classify).
 * - "reconnect": a confirmed credential failure (no token, a refused refresh, a revoked grant). Only this sets the
 *   shared needs_reconnect, which also turns off Calendar and Drive.
 * - "temporary": the token service is not available now, or the grant changed and the notice did not arrive yet.
 * - "not_current": the caller lost its authority (a revoke, a cancelled request).
 * "temporary" and "not_current" leave the stored account status as it is: the call is unavailable, nothing more.
 */
/**
 * The connection ID of an account now, for a hosted binding. null: the port gives none, so the created_at binding
 * applies alone. undefined: no credential, a load() that throws, or a value of another form. Then no binding matches.
 */
export function connectionOf(tokens: Pick<GoogleTokenSource, "load">, accountId: string): string | null | undefined {
  let info: GoogleTokenInfo | null;
  try { info = tokens.load(accountId); } catch { return undefined; }
  if (!info) return undefined;
  if (info.generation === undefined) return null;
  return typeof info.generation === "string" && GOOGLE_GENERATION.test(info.generation) ? info.generation : undefined;
}

/** A stored binding (absent: none was given) against the connection now (connectionOf). */
export function sameConnection(stored: string | undefined, now: string | null | undefined): boolean {
  return now !== undefined && (stored ?? null) === now;
}

export type GoogleTokenFailure = "reconnect" | "temporary" | "not_current";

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
  /**
   * Optional: the meaning of an error that fresh() threw. The hosted profile reads it before it changes the shared
   * account status. Absent: the hosted profile counts only the core credential errors (NeedsReconnectError,
   * ScopeError, TokenRefusalError, also by name) as "reconnect" and every other error as "temporary".
   * Self-hosted Warden does not read it.
   */
  classify?(error: unknown): GoogleTokenFailure;
}
