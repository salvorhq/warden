import { randomUUID } from "node:crypto";
import { connectUpstream, type ConnectDeps as BaseDeps } from "../upstream/connect.js";
import { fingerprintTools, type Fingerprint } from "../upstream/mcp.js";
import type { NotionVault, ToolReview } from "./credentials.js";
import { NOTION_PROVIDER } from "./provider.js";
import { NOTION_ALLOWLIST } from "./mapping.js";

export interface ConnectDeps extends BaseDeps { vault: NotionVault }

/** browser sign-in once, with dynamic client registration and PKCE. Pins the tool list on first use. */
export async function connectNotion(d: ConnectDeps): Promise<void> {
  await connectUpstream(NOTION_PROVIDER, d.vault, NOTION_ALLOWLIST, d, (workspace) => ({ workspace, review: null, connection_id: randomUUID() }));
  const pinned = d.vault.load()?.fingerprint;
  if (pinned) d.vault.update({ review: review(pinned, pinned, d.now?.() ?? Date.now()) });
}

/** Compare the tools that Notion offers now with the pinned list. Names only. */
export function review(pinned: Fingerprint | null, current: Fingerprint, now: number): ToolReview {
  const names = Object.keys(current.tools);
  return {
    at: new Date(now).toISOString(),
    hidden: names.filter((n) => !NOTION_ALLOWLIST.includes(n)).sort(),
    missing: NOTION_ALLOWLIST.filter((n) => !(n in current.tools) && !!pinned && n in pinned.tools).sort(),
    changed: pinned ? NOTION_ALLOWLIST.filter((n) => n in pinned.tools && n in current.tools && pinned.tools[n] !== current.tools[n]).sort() : [],
  };
}

export { fingerprintTools };
