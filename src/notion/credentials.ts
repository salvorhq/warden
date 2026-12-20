import type { WorkspaceInfo } from "../upstream/oauth.js";
import { UpstreamVault, type UpstreamCredentials } from "../upstream/vault.js";
import { NOTION_PROVIDER } from "./provider.js";

export { NOTION_PROVIDER, NotionNeedsReconnectError } from "./provider.js";

/** The last tool review: what `warden notion check` found. Names only. */
export interface ToolReview { at: string; hidden: string[]; missing: string[]; changed: string[] }

export interface NotionCredentials extends UpstreamCredentials {
  /** the workspace from the token response. The prompts and the Connections page show its name. */
  workspace: WorkspaceInfo | null;
  review: ToolReview | null;
}

/** AES-256-GCM in ~/.config/warden/notion/, the same code as Granola (src/upstream/vault.ts). */
export class NotionVault extends UpstreamVault<NotionCredentials> {
  constructor(dir: string, now: () => number = Date.now, fetchImpl: typeof fetch = fetch) {
    super(dir, { ...NOTION_PROVIDER, aad: "warden-notion-credentials-v1" }, now, fetchImpl);
  }
}
