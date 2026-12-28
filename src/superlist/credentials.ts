import { UpstreamVault } from "../upstream/vault.js";
import { SUPERLIST_PROVIDER } from "./provider.js";

/** AES-256-GCM in ~/.config/warden/superlist/, the same code as Granola and Notion (src/upstream/vault.ts). */
export class SuperlistVault extends UpstreamVault {
  constructor(dir: string, now: () => number = Date.now, fetchImpl: typeof fetch = fetch) {
    super(dir, { ...SUPERLIST_PROVIDER, aad: "warden-superlist-credentials-v1" }, now, fetchImpl);
  }
}
