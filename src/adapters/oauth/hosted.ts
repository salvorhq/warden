/**
 * The hosted connector sign-in is not in this repository (refactor plan, section 10: no OAuth broker, no fixed
 * hosted callback). This value holds its place. Every method refuses with HostedOnlyError.
 * It opens no listener, reads no credential and makes no network call.
 */
import type { OAuthFlow, RedirectPolicy } from "../../ports/oauth-flow.js";
import { HostedOnlyError } from "../../ports/profile.js";

const CONNECTOR_SIGN_IN = "Hosted connector sign-in (the fixed callback of the hosted service)";

export const hostedOAuthFlow: OAuthFlow = {
  begin: async () => { throw new HostedOnlyError(CONNECTOR_SIGN_IN); },
};

export const hostedRedirects: RedirectPolicy = {
  loopback: () => { throw new HostedOnlyError(CONNECTOR_SIGN_IN); },
  tailnet: () => { throw new HostedOnlyError(CONNECTOR_SIGN_IN); },
};
