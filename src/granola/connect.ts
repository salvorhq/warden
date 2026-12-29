import { connectUpstream, type ConnectDeps as BaseDeps } from "../upstream/connect.js";
import type { GranolaVault } from "./credentials.js";
import { GRANOLA_PROVIDER } from "./oauth.js";
import { GRANOLA_ALLOWLIST } from "./types.js";

export interface ConnectDeps extends BaseDeps { vault: GranolaVault }

/** discover, register, sign in with PKCE, store the tokens encrypted, pin the tool list. The code moved to src/upstream/connect.ts. */
export function connectGranola(d: ConnectDeps): Promise<void> {
  return connectUpstream(GRANOLA_PROVIDER, d.vault, GRANOLA_ALLOWLIST, d, (workspace) => workspace ? { workspace } : {});
}
