import {
  discoverServer, exchangeUpstreamCode, refreshUpstreamAccess, registerUpstreamClient,
  type AuthServer, type RegisteredClient, type UpstreamProvider, type UpstreamTokens,
} from "../upstream/oauth.js";

/** the OAuth code moved to src/upstream/oauth.ts. These wrappers keep the Granola words and API. */
export { authorizationUrl, newState, pkcePair, type AuthServer, type RegisteredClient } from "../upstream/oauth.js";
export type GranolaTokens = UpstreamTokens;

export class GranolaNeedsReconnectError extends Error { constructor(m: string) { super(m); this.name = "GranolaNeedsReconnectError"; } }

export const GRANOLA_PROVIDER: UpstreamProvider = {
  label: "Granola", connectCommand: "warden connect granola", needsReconnect: (m) => new GranolaNeedsReconnectError(m),
  isReconnectError: (e) => e instanceof GranolaNeedsReconnectError,
};

type Fetch = typeof fetch;

export const discover = (mcpUrl: string, fetchImpl: Fetch = fetch): Promise<AuthServer> => discoverServer(GRANOLA_PROVIDER, mcpUrl, fetchImpl);

export const registerClient = (server: AuthServer, redirectUri: string, fetchImpl: Fetch = fetch): Promise<RegisteredClient> =>
  registerUpstreamClient(GRANOLA_PROVIDER, server, redirectUri, fetchImpl);

export async function exchangeCode(server: AuthServer, client: RegisteredClient, p: { code: string; verifier: string; resource: string },
  fetchImpl: Fetch = fetch, now: () => number = Date.now): Promise<GranolaTokens> {
  return (await exchangeUpstreamCode(GRANOLA_PROVIDER, server, client, p, fetchImpl, now)).tokens;
}

export const refreshAccess = (server: AuthServer, client: RegisteredClient, refreshToken: string, resource: string,
  fetchImpl: Fetch = fetch, now: () => number = Date.now): Promise<GranolaTokens> =>
  refreshUpstreamAccess(GRANOLA_PROVIDER, server, client, refreshToken, resource, fetchImpl, now);
