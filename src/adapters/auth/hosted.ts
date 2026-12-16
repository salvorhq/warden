/**
 * The hosted identity adapters are not in this repository (refactor plan, sections 3.2 and 10: no Better Auth, no MCP
 * OAuth server, no control plane). These values hold the place of each one. Every method refuses with HostedOnlyError.
 * No method reads a credential, opens a socket or keeps state.
 */
import type { Authenticator, OwnerAuth } from "../../ports/auth.js";
import { HostedOnlyError } from "../../ports/profile.js";

const AGENT_SIGN_IN = "Hosted agent sign-in (signed assertion and MCP OAuth)";
const OWNER_SIGN_IN = "Hosted owner sign-in (the account session of the hosted service)";

/** The hosted agent sign-in. The front door checks the token. The tenant process checks a signed assertion. */
export const hostedAuthenticator: Authenticator = {
  challenge: "Bearer",
  authenticate: async () => { throw new HostedOnlyError(AGENT_SIGN_IN); },
  assertCurrent: () => { throw new HostedOnlyError(AGENT_SIGN_IN); },
};

/** The hosted owner sign-in. The front door proxies a signed owner identity. */
export const hostedOwnerAuth: OwnerAuth = {
  authenticate: async () => { throw new HostedOnlyError(OWNER_SIGN_IN); },
};

/** Use it where a server starts: the hosted profile needs an adapter that this build does not have. */
export function requireHostedAdapter<T>(adapter: T | undefined, feature: string): T {
  if (adapter === undefined) throw new HostedOnlyError(feature);
  return adapter;
}
