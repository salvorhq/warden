import type { UpstreamProvider } from "../upstream/oauth.js";

// The provider facts without the file vault, so the hosted import graph does not reach it.

export class SuperlistNeedsReconnectError extends Error { constructor(m: string) { super(m); this.name = "SuperlistNeedsReconnectError"; } }

export const SUPERLIST_PROVIDER: UpstreamProvider = {
  label: "Superlist", connectCommand: "warden superlist connect",
  needsReconnect: (m) => new SuperlistNeedsReconnectError(m), isReconnectError: (e) => e instanceof SuperlistNeedsReconnectError,
};
