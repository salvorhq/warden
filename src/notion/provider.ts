import type { UpstreamProvider } from "../upstream/oauth.js";

// The Notion provider facts without the file vault, so the hosted import graph does not reach it (review B-MAJ-2).
// src/notion/credentials.ts re-exports both names, so the old import path still works.

export class NotionNeedsReconnectError extends Error { constructor(m: string) { super(m); this.name = "NotionNeedsReconnectError"; } }

export const NOTION_PROVIDER: UpstreamProvider = {
  label: "Notion", connectCommand: "warden notion connect",
  needsReconnect: (m) => new NotionNeedsReconnectError(m), isReconnectError: (e) => e instanceof NotionNeedsReconnectError,
};
