import type { OAuthFlow } from "../ports/oauth-flow.js";
import { localOAuthFlow, type LocalFlowDeps } from "./local-flow.js";
import { UpstreamMcp } from "./mcp.js";
import { authorizationUrl, discoverServer, exchangeUpstreamCode, newState, pkcePair, registerUpstreamClient, type UpstreamProvider, type WorkspaceInfo } from "./oauth.js";
import type { UpstreamCredentials, UpstreamVault } from "./vault.js";

export { parsePasted } from "./local-flow.js";

export interface ConnectDeps extends LocalFlowDeps {
  mcpUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** How the sign-in comes back. Default: the local flow (a loopback listener, or a paste). */
  flow?: OAuthFlow;
  /** Stores the new credentials with `save`, such as after the rules of an earlier connection are gone. Default: save(). */
  store?: (credentials: UpstreamCredentials, save: () => void) => void;
}

/**
 * discover, register, sign in with PKCE, store the tokens encrypted, pin the tool list.
 * `extra` adds source fields to the stored credentials (the workspace). It runs before the save, so a source can also look
 * at the new sign-in first (Superlist compares the account). When it throws, nothing is stored.
 * `bind` gives the check that the first tool pin uses, so the pin cannot reach a sign-in that replaced this one. Only Superlist has it.
 */
export async function connectUpstream<C extends UpstreamCredentials>(
  p: UpstreamProvider, vault: UpstreamVault<C>, allowlist: readonly string[], d: ConnectDeps,
  extra: (workspace: WorkspaceInfo | null, accessToken: string) => Omit<C, keyof UpstreamCredentials> | Promise<Omit<C, keyof UpstreamCredentials>> = () => ({}) as Omit<C, keyof UpstreamCredentials>,
  bind?: (credentials: C) => (stored: C) => void,
): Promise<void> {
  const fetchImpl = d.fetchImpl ?? fetch;
  const state = newState();
  const { verifier, challenge } = pkcePair();
  const attempt = await (d.flow ?? localOAuthFlow(d)).begin({ label: p.label, connectCommand: p.connectCommand, state });
  try {
    const redirect = attempt.redirectUri;
    const auth = await discoverServer(p, d.mcpUrl, fetchImpl);
    const client = await registerUpstreamClient(p, auth, redirect, fetchImpl);
    const url = authorizationUrl(auth, client, { state, challenge, resource: d.mcpUrl });
    d.out(`Open this link and sign in to ${p.label}:`);
    d.out(url);
    const authCode = await attempt.receive({ url, bareCode: auth.s256_listed === true });
    const { tokens, workspace } = await exchangeUpstreamCode(p, auth, client, { code: authCode, verifier, resource: d.mcpUrl }, fetchImpl, d.now);
    const more = await extra(workspace, tokens.access_token);
    const credentials = { resource: d.mcpUrl, server: auth, client, tokens, fingerprint: null, ...more } as C;
    const save = () => vault.save(credentials);
    if (d.store) d.store(credentials, save);
    else save();
    // Trust on first use: pin the tools that the server offers right now. Later changes need `check --accept`.
    const same = bind?.(credentials);
    const upstream = new UpstreamMcp({ url: d.mcpUrl, allowlist, textResult: true, fetchImpl,
      bearer: () => vault.fresh(same), refresh: async () => vault.invalidate(same) });
    vault.pin(await upstream.fingerprint(), same);
  } finally {
    await attempt.close();
  }
}
