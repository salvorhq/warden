/** PKCE and state helpers are the same as for Google. */
export { newState, pkcePair } from "../google/oauth.js";

/**
 * OAuth 2.0 for a hosted MCP server. RFC 9728 and RFC 8414 discovery, RFC 7591 dynamic
 * client registration, PKCE S256 and refresh tokens. Granola and Notion use the same code. Only the
 * words in the errors differ, so each source passes its own `UpstreamProvider`.
 */
export interface UpstreamProvider {
  /** The name in errors: "Granola", "Notion". */
  label: string;
  /** The command that signs in again: "warden connect granola". */
  connectCommand: string;
  /** The error class that tells the owner to sign in again. */
  needsReconnect: (message: string) => Error;
  isReconnectError: (error: unknown) => boolean;
}

export interface AuthServer {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  scopes_supported: string[];
  /** true only when the metadata lists S256. Paste mode accepts a bare code only then. */
  s256_listed?: boolean;
}
export interface RegisteredClient { client_id: string; client_secret: string | null; redirect_uri: string }
export interface UpstreamTokens { access_token: string; refresh_token: string; expires_at: number }
/** some servers name the workspace in the token response. Warden keeps the name for the owner's own pages. */
export interface WorkspaceInfo { id: string | null; name: string | null }

type Fetch = typeof fetch;
const TIMEOUT = 15_000;

/** HTTPS only. Plain HTTP is allowed for the loopback address, so tests can run a fake server. */
function checkUrl(p: UpstreamProvider, value: unknown, what: string): string {
  if (typeof value !== "string") throw new Error(`${p.label} sign-in metadata has no ${what}.`);
  const url = new URL(value);
  const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !loopback) throw new Error(`${p.label} sign-in metadata gives an insecure ${what}.`);
  return url.toString();
}

async function getJson(fetchImpl: Fetch, url: string): Promise<Record<string, unknown> | null> {
  const res = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT) });
  if (res.status !== 200) { await res.body?.cancel(); return null; }
  const body: unknown = await res.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

/** RFC 9728 then RFC 8414: the resource names its authorization server, and the server lists its endpoints. */
export async function discoverServer(p: UpstreamProvider, mcpUrl: string, fetchImpl: Fetch = fetch): Promise<AuthServer> {
  const resource = new URL(mcpUrl);
  const path = resource.pathname.replace(/\/$/, "");
  const candidates = [`${resource.origin}/.well-known/oauth-protected-resource${path}`, `${resource.origin}/.well-known/oauth-protected-resource`];
  let protectedResource: Record<string, unknown> | null = null;
  for (const url of candidates) { protectedResource = await getJson(fetchImpl, url); if (protectedResource) break; }
  const servers = protectedResource?.authorization_servers;
  if (!Array.isArray(servers) || typeof servers[0] !== "string") throw new Error(`${p.label} did not name an authorization server.`);
  const issuer = new URL(checkUrl(p, servers[0], "authorization server"));
  const issuerPath = issuer.pathname.replace(/\/$/, "");
  const meta = await getJson(fetchImpl, `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`)
    ?? await getJson(fetchImpl, `${issuer.origin}/.well-known/oauth-authorization-server`);
  if (!meta) throw new Error(`The ${p.label} authorization server has no metadata.`);
  const methods = meta.code_challenge_methods_supported;
  if (Array.isArray(methods) && !methods.includes("S256")) throw new Error(`The ${p.label} authorization server does not support PKCE S256.`);
  return {
    issuer: String(meta.issuer ?? issuer.origin),
    authorization_endpoint: checkUrl(p, meta.authorization_endpoint, "authorization endpoint"),
    token_endpoint: checkUrl(p, meta.token_endpoint, "token endpoint"),
    registration_endpoint: checkUrl(p, meta.registration_endpoint, "registration endpoint"),
    scopes_supported: Array.isArray(meta.scopes_supported) ? meta.scopes_supported.filter((s): s is string => typeof s === "string") : [],
    s256_listed: Array.isArray(methods) && methods.includes("S256"),
  };
}

/** RFC 7591 dynamic client registration. Warden is a public client: PKCE replaces the secret. */
export async function registerUpstreamClient(p: UpstreamProvider, server: AuthServer, redirectUri: string, fetchImpl: Fetch = fetch): Promise<RegisteredClient> {
  const res = await fetchImpl(server.registration_endpoint, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "Warden", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], token_endpoint_auth_method: "none",
    }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (res.status < 200 || res.status >= 300 || typeof body.client_id !== "string" || !body.client_id) {
    throw new Error(`${p.label} refused the client registration (HTTP ${res.status}).`);
  }
  return { client_id: body.client_id, client_secret: typeof body.client_secret === "string" ? body.client_secret : null, redirect_uri: redirectUri };
}

export function authorizationUrl(server: AuthServer, client: RegisteredClient, p: { state: string; challenge: string; resource: string }): string {
  const url = new URL(server.authorization_endpoint);
  const params = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: client.redirect_uri,
    state: p.state, code_challenge: p.challenge, code_challenge_method: "S256", resource: p.resource,
  });
  // A refresh token needs offline_access on servers that list it. Warden asks for nothing else.
  if (server.scopes_supported.includes("offline_access")) params.set("scope", "offline_access");
  for (const [key, value] of params) url.searchParams.set(key, value);
  return url.toString();
}

function expiresAt(p: UpstreamProvider, value: unknown, now: () => number): number {
  const seconds = value === undefined ? 3600 : value;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) throw new Error(`${p.label} returned an invalid token expiry.`);
  return now() + seconds * 1000;
}

async function postToken(server: AuthServer, client: RegisteredClient, body: Record<string, string>, fetchImpl: Fetch) {
  const form = new URLSearchParams({ ...body, client_id: client.client_id });
  if (client.client_secret) form.set("client_secret", client.client_secret);
  const res = await fetchImpl(server.token_endpoint, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(), signal: AbortSignal.timeout(TIMEOUT),
  });
  const json = await res.json().catch(() => ({})) as Record<string, unknown>;
  return { status: res.status, json };
}

const shortText = (value: unknown, max: number) => (typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null);

/** The workspace fields of a token response, if any. Nothing else from the response is kept. */
function workspaceOf(json: Record<string, unknown>): WorkspaceInfo | null {
  const id = shortText(json.workspace_id, 100);
  const name = shortText(json.workspace_name, 200);
  return id || name ? { id, name } : null;
}

export async function exchangeUpstreamCode(p: UpstreamProvider, server: AuthServer, client: RegisteredClient, c: { code: string; verifier: string; resource: string },
  fetchImpl: Fetch = fetch, now: () => number = Date.now): Promise<{ tokens: UpstreamTokens; workspace: WorkspaceInfo | null }> {
  const { status, json } = await postToken(server, client, {
    grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: client.redirect_uri, resource: c.resource,
  }, fetchImpl);
  if (status !== 200 || typeof json.access_token !== "string" || !json.access_token) throw new Error(`${p.label} refused the sign-in code (${String(json.error ?? status)}).`);
  if (typeof json.refresh_token !== "string" || !json.refresh_token) throw new Error(`${p.label} returned no refresh token, so Warden cannot stay connected.`);
  return { tokens: { access_token: json.access_token, refresh_token: json.refresh_token, expires_at: expiresAt(p, json.expires_in, now) }, workspace: workspaceOf(json) };
}

/** The server can rotate the refresh token. Keep the old one when it sends none. */
export async function refreshUpstreamAccess(p: UpstreamProvider, server: AuthServer, client: RegisteredClient, refreshToken: string, resource: string,
  fetchImpl: Fetch = fetch, now: () => number = Date.now): Promise<UpstreamTokens> {
  const { status, json } = await postToken(server, client, { grant_type: "refresh_token", refresh_token: refreshToken, resource }, fetchImpl);
  if (json.error === "invalid_grant") throw p.needsReconnect(`${p.label} refused the refresh token. Run ${p.connectCommand}.`);
  if (status !== 200 || typeof json.access_token !== "string" || !json.access_token) throw new Error(`${p.label} token refresh failed (${String(json.error ?? status)}).`);
  return {
    access_token: json.access_token,
    refresh_token: typeof json.refresh_token === "string" && json.refresh_token ? json.refresh_token : refreshToken,
    expires_at: expiresAt(p, json.expires_in, now),
  };
}
