import { connectUpstream, type ConnectDeps as BaseDeps } from "../upstream/connect.js";
import type { SuperlistVault } from "./credentials.js";
import { SUPERLIST_ALLOWLIST } from "./mapping.js";
import { SUPERLIST_PROVIDER } from "./provider.js";

export interface ConnectDeps extends BaseDeps { vault: SuperlistVault }

/** Discover, register, sign in with PKCE, store the tokens encrypted, pin the tool list. */
export function connectSuperlist(d: ConnectDeps): Promise<void> {
  return connectUpstream(SUPERLIST_PROVIDER, d.vault, SUPERLIST_ALLOWLIST, d);
}
