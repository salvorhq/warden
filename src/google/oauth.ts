import { createHash, randomBytes } from "node:crypto";
import type { Config } from "../config.js";
import type { SecretStore } from "../ports/secrets.js";

export const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";
/**
 * Drafts, sends, labels and Trash. Optional, so an old read-only token stays valid. It includes reads, and it cannot delete
 * a message for good. Warden never asks for the full Gmail scope (https://mail.google.com/), and checkScopes refuses it.
 */
export const GMAIL_MODIFY = "https://www.googleapis.com/auth/gmail.modify";
export const GMAIL_SCOPES = [GMAIL_READONLY, GMAIL_MODIFY] as const;
/** Google Calendar. Optional, so an old Gmail-only token stays valid. */
export const CALENDAR_READONLY = "https://www.googleapis.com/auth/calendar.readonly";
export const CALENDAR_EVENTS = "https://www.googleapis.com/auth/calendar.events";
export const CALENDAR_SCOPES = [CALENDAR_READONLY, CALENDAR_EVENTS] as const;
/** Google Drive. Optional, so an old Gmail-only token stays valid. */
export const DRIVE_READONLY = "https://www.googleapis.com/auth/drive.readonly";
export const DRIVE = "https://www.googleapis.com/auth/drive";
export const DRIVE_SCOPES = [DRIVE_READONLY, DRIVE] as const;
/**
 * Shared connector prep: every Google scope that Warden knows, for Gmail, Calendar and Drive. checkScopes accepts each of them,
 * so a token from the Calendar branch or the Drive branch never fails on the other. A Gmail read stays required: gmail.readonly or gmail.modify.
 * The sign-in asks for this whole list once, instead of one re-consent for each connector.
 */
export const GOOGLE_KNOWN_SCOPES = [...GMAIL_SCOPES, ...CALENDAR_SCOPES, ...DRIVE_SCOPES] as const;
/**
 * The scopes that a sign-in asks for: the whole GOOGLE_KNOWN_SCOPES list, so the owner re-consents once for Gmail,
 * Calendar and Drive. gmail.modify covers the Gmail write tools. Calendar needs calendar.readonly and calendar.events. drive.readonly covers the Drive
 * read tools. drive covers the write tools: drive.file reaches only files that Warden made or the owner picked, so it
 * cannot change or move the owner's existing files. Google lets the owner untick each scope on the consent page.
 */
export const GOOGLE_SIGN_IN_SCOPES: readonly string[] = [...GOOGLE_KNOWN_SCOPES];
/** Warden permits only these scopes: the sign-in basics and the known Gmail, Calendar and Drive scopes. */
const HARMLESS = new Set<string>(["openid", "email", "https://www.googleapis.com/auth/userinfo.email", ...GOOGLE_KNOWN_SCOPES]);

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
  authUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  fetchImpl?: typeof fetch;
}
export interface TokenSet { access_token: string; refresh_token: string; expires_at: number; scope: string }

export class ScopeError extends Error { constructor(m: string) { super(m); this.name = "ScopeError"; } }
export class NeedsReconnectError extends Error { constructor(m: string) { super(m); this.name = "NeedsReconnectError"; } }
export class RevocationError extends Error {
  constructor(message: string) { super(message); this.name = "RevocationError"; }
}
/** Both failures are safe to report. The original token refusal remains available as cause. */
export class TokenRefusalError extends Error {
  constructor(refusal: unknown, readonly revocationError: RevocationError) {
    super(`${refusal instanceof Error ? refusal.message : "Google token response refused."} ${revocationError.message}`, { cause: refusal });
    this.name = "TokenRefusalError";
  }
}

const b64url = (buf: Buffer) => buf.toString("base64url");
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}
export const newState = (): string => b64url(randomBytes(24));

/** `reconsent` asks again for the sign-in scopes and keeps the scopes that the account granted before. */
export function authorizationUrl(c: GoogleClient, p: { redirectUri: string; state: string; challenge: string; loginHint: string; reconsent?: boolean }): string {
  const url = new URL(c.authUrl);
  url.search = new URLSearchParams({
    client_id: c.clientId, redirect_uri: p.redirectUri, response_type: "code", scope: GOOGLE_SIGN_IN_SCOPES.join(" "),
    access_type: "offline", prompt: "consent", state: p.state, login_hint: p.loginHint,
    code_challenge: p.challenge, code_challenge_method: "S256",
    ...(p.reconsent ? { include_granted_scopes: "true" } : {}),
  }).toString();
  return url.toString();
}

export const grantedScopes = (scope: string): string[] => scope.split(/\s+/).filter(Boolean);

/** what the stored Gmail scopes allow. `gmail.modify` includes reads, so a token with only `gmail.modify` can also read. */
export function gmailAccessOf(scope: string): { read: boolean; write: boolean; missing: string[] } {
  const have = grantedScopes(scope);
  const write = have.includes(GMAIL_MODIFY);
  return { read: write || have.includes(GMAIL_READONLY), write, missing: write ? [] : GMAIL_SCOPES.filter((s) => !have.includes(s)) };
}

/** The calendar scopes that a token lacks. Google lets the owner untick each scope on the consent page. */
export function missingCalendarScopes(scope: string): string[] {
  return calendarAccessOf(scope).missing;
}

/** Google's full Calendar scope. Warden never asks for it, and checkScopes refuses it. It still counts as read and write. */
export const CALENDAR_FULL = "https://www.googleapis.com/auth/calendar";

/**
 * what the stored Calendar scopes allow. The MCP tools, the calendar flow and the Connections page all use it.
 * Every Calendar call reads the calendar list first, and only calendar.readonly or the full scope can do that.
 * So calendar.events alone gives no read and no write, and calendar.events.readonly alone gives no read.
 */
export function calendarAccessOf(scope: string): { read: boolean; write: boolean; missing: string[] } {
  const have = grantedScopes(scope);
  const full = have.includes(CALENDAR_FULL);
  const read = full || have.includes(CALENDAR_READONLY);
  const write = read && (full || have.includes(CALENDAR_EVENTS));
  return { read, write, missing: full ? [] : CALENDAR_SCOPES.filter((s) => !have.includes(s)) };
}

/** what the stored Drive scopes allow. `drive` includes reads, so a token with only `drive` can also read. */
export function driveAccessOf(scope: string): { read: boolean; write: boolean; missing: string[] } {
  const have = grantedScopes(scope);
  const write = have.includes(DRIVE);
  return { read: write || have.includes(DRIVE_READONLY), write, missing: DRIVE_SCOPES.filter((s) => !have.includes(s)) };
}

export function checkScopes(scope: string): void {
  const granted = grantedScopes(scope);
  if (!gmailAccessOf(scope).read) throw new ScopeError("Google did not grant gmail.readonly.");
  const extra = granted.filter((s) => !HARMLESS.has(s));
  if (extra.length) throw new ScopeError(`Google granted scopes that Warden refuses: ${extra.join(", ")}`);
}

async function post(c: GoogleClient, url: string, body: Record<string, string>): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await (c.fetchImpl ?? fetch)(url, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(), signal: AbortSignal.timeout(15_000),
  });
  const value: unknown = await res.json().catch(() => ({}));
  const json = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return { status: res.status, json };
}

export async function revokeToken(c: GoogleClient, token: string): Promise<void> {
  let result: Awaited<ReturnType<typeof post>>;
  try { result = await post(c, c.revokeUrl, { token }); }
  catch { throw new RevocationError("Google token revocation failed (network error)."); }
  // The token has no access any more, such as after a disconnect that stopped between the revocation and the removal.
  if (result.status === 400 && result.json.error === "invalid_token") return;
  if (result.status < 200 || result.status >= 300) {
    throw new RevocationError(`Google token revocation failed (HTTP ${result.status}).`);
  }
}

async function refuseToken(c: GoogleClient, token: string, refusal: unknown): Promise<never> {
  try { await revokeToken(c, token); }
  catch (error) {
    throw new TokenRefusalError(refusal, error instanceof RevocationError
      ? error : new RevocationError("Google token revocation failed."));
  }
  throw refusal;
}

function expiresAt(value: unknown, now: () => number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error("Google returned an invalid token expiry.");
  const expires = now() + value * 1000;
  if (!Number.isSafeInteger(expires)) throw new Error("Google returned an invalid token expiry.");
  return expires;
}

export async function exchangeCode(c: GoogleClient, p: { code: string; verifier: string; redirectUri: string }, now: () => number = Date.now): Promise<TokenSet> {
  const { status, json } = await post(c, c.tokenUrl, {
    code: p.code, client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: p.redirectUri,
    grant_type: "authorization_code", code_verifier: p.verifier,
  });
  if (status !== 200 || typeof json.access_token !== "string" || !json.access_token) throw new Error(`Google refused the sign-in code (${String(json.error ?? status)}).`);
  const scope = typeof json.scope === "string" ? json.scope : "";
  const refreshToken = typeof json.refresh_token === "string" && json.refresh_token ? json.refresh_token : null;
  try {
    checkScopes(scope);
    if (!refreshToken) throw new Error("Google returned no refresh token. Remove Warden's access in your Google account and connect again.");
    return { access_token: json.access_token, refresh_token: refreshToken, expires_at: expiresAt(json.expires_in, now), scope };
  } catch (error) {
    return refuseToken(c, refreshToken ?? json.access_token, error);
  }
}

/** Google can omit the scope on a refresh. Then the token keeps `knownScope`, the scope that Warden stored. */
export async function refreshAccess(c: GoogleClient, refreshToken: string, now: () => number = Date.now, knownScope: string = GMAIL_READONLY) {
  const { status, json } = await post(c, c.tokenUrl, {
    client_id: c.clientId, client_secret: c.clientSecret, grant_type: "refresh_token", refresh_token: refreshToken,
  });
  if (json.error === "invalid_grant") throw new NeedsReconnectError("Google refused the refresh token.");
  if (status !== 200 || typeof json.access_token !== "string" || !json.access_token) throw new Error(`Token refresh failed (${String(json.error ?? status)}).`);
  const scope = typeof json.scope === "string" ? json.scope : knownScope;
  try {
    checkScopes(scope);
    return { access_token: json.access_token, expires_at: expiresAt(json.expires_in, now), scope };
  } catch (error) {
    return refuseToken(c, refreshToken, error);
  }
}

function clientOf(config: Config, clientId: string | undefined, clientSecret: string | undefined): GoogleClient {
  if (!clientId || !clientSecret) throw new Error("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are missing from ~/.config/warden/.env. Run warden google setup.");
  return { clientId, clientSecret, authUrl: config.email.google.auth_url, tokenUrl: config.email.google.token_url, revokeUrl: config.email.google.revoke_url };
}

/** The synchronous form, for the local process edge (the CLI): `secrets` is the store that loadEnv() returns. */
export function googleClient(config: Config, secrets: { peek(name: "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET"): string | undefined }): GoogleClient {
  return clientOf(config, secrets.peek("GOOGLE_CLIENT_ID"), secrets.peek("GOOGLE_CLIENT_SECRET"));
}

/** The Google client id and secret come from the SecretStore of the context, not from process.env. */
export async function googleClientFrom(config: Config, secrets: SecretStore): Promise<GoogleClient> {
  return clientOf(config, await secrets.get("GOOGLE_CLIENT_ID"), await secrets.get("GOOGLE_CLIENT_SECRET"));
}

export async function fetchProfileAddress(gmailApi: string, accessToken: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const res = await fetchImpl(`${gmailApi}/profile`, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000) });
  const body = (await res.json().catch(() => ({}))) as { emailAddress?: unknown };
  if (res.status !== 200 || typeof body.emailAddress !== "string") throw new Error(`Gmail profile check failed (HTTP ${res.status}).`);
  return body.emailAddress.toLowerCase();
}
