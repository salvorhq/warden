import { UpstreamVault, type UpstreamCredentials } from "../upstream/vault.js";
import { SUPERLIST_PROVIDER } from "./provider.js";

export interface SuperlistCredentials extends UpstreamCredentials {
  /** A hash of the Superlist account ID. null: Superlist did not say it, so the next sign-in counts as another account. */
  account: string | null;
  /** A random ID. It stays when the owner signs in to the same account again. Each approval belongs to one connection. */
  connection: string;
}

/** AES-256-GCM in ~/.config/warden/superlist/, the same code as Granola and Notion (src/upstream/vault.ts). */
export class SuperlistVault extends UpstreamVault<SuperlistCredentials> {
  constructor(dir: string, now: () => number = Date.now, fetchImpl: typeof fetch = fetch) {
    super(dir, { ...SUPERLIST_PROVIDER, aad: "warden-superlist-credentials-v1" }, now, fetchImpl);
  }
}
