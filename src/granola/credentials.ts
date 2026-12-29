import type { WorkspaceInfo } from "../upstream/oauth.js";
import { UpstreamVault, type UpstreamCredentials } from "../upstream/vault.js";
import { GRANOLA_PROVIDER } from "./oauth.js";

/** Everything that Warden needs to call Granola. One encrypted file holds it all. */
export interface GranolaCredentials extends UpstreamCredentials {
  /** The workspace, when the token response names one. A sign-in to another workspace is a new connection. */
  workspace?: WorkspaceInfo | null;
}

/** AES-256-GCM in ~/.config/warden/granola/. The code moved to src/upstream/vault.ts. */
export class GranolaVault extends UpstreamVault<GranolaCredentials> {
  constructor(dir: string, now: () => number = Date.now, fetchImpl: typeof fetch = fetch) {
    super(dir, { ...GRANOLA_PROVIDER, aad: "warden-granola-credentials-v1" }, now, fetchImpl);
  }
}
