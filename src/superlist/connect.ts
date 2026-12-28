import { createHash, randomUUID } from "node:crypto";
import { connectUpstream, type ConnectDeps as BaseDeps } from "../upstream/connect.js";
import { UpstreamMcp } from "../upstream/mcp.js";
import type { SuperlistCredentials, SuperlistVault } from "./credentials.js";
import { SUPERLIST_ALLOWLIST } from "./mapping.js";
import { parseAccount } from "./parse.js";
import { SUPERLIST_PROVIDER } from "./provider.js";

export interface ConnectDeps extends BaseDeps {
  vault: SuperlistVault;
  /**
   * Deletes the allow rules and closes the open requests of the account before. It runs before the new sign-in is stored,
   * unless Superlist proves that the account is the same. When it throws, Warden stays disconnected.
   */
  onNewAccount: () => void;
}

/**
 * A hash of the account ID of a sign-in, or null when Superlist does not say it clearly. Only this function calls whoami.
 * The tool is not in SUPERLIST_ALLOWLIST, so no agent call can reach it.
 */
async function accountOf(d: ConnectDeps, accessToken: string): Promise<string | null> {
  try {
    const upstream = new UpstreamMcp({ url: d.mcpUrl, allowlist: ["whoami"], fetchImpl: d.fetchImpl ?? fetch,
      bearer: async () => accessToken, refresh: async () => { throw new Error("The new sign-in was refused."); } });
    const id = parseAccount(await upstream.call("whoami", {}));
    return id && createHash("sha256").update(id).digest("hex");
  } catch { return null; }
}

function stored(vault: SuperlistVault): SuperlistCredentials | null {
  try { return vault.load(); } catch { return null; /* An unreadable sign-in proves no account. */ }
}

/** Discover, register, sign in with PKCE, store the tokens encrypted, pin the tool list. */
export function connectSuperlist(d: ConnectDeps): Promise<void> {
  return connectUpstream<SuperlistCredentials>(SUPERLIST_PROVIDER, d.vault, SUPERLIST_ALLOWLIST, d, async (_workspace, accessToken) => {
    const account = await accountOf(d, accessToken);
    const before = stored(d.vault);
    if (account && before?.connection && before.account === account && before.resource === d.mcpUrl) return { account, connection: before.connection };
    // The old sign-in goes first, so no agent can make a new request for the old account after the cleanup.
    d.vault.remove();
    d.onNewAccount();
    return { account, connection: randomUUID() };
  });
}
