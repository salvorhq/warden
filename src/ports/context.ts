/**
 * openContext, version 2 (16 Dec 2026). The contract text is refactor-plan/paths-port.md in the ops repo.
 * This is the one door for a data command of the CLI: it opens the local Warden and returns the admin commands.
 *
 * Version 2 (Phase 5): each AdminApi member is a set of async commands (src/ports/admin.ts). The member names did not
 * change. The function signature did not change. No call site uses it yet: the CLI moves in Phase 6.
 */
import type { Config } from "../config.js";
import type { Resolver } from "../types.js";
import type { AdminApi } from "./admin.js";
import { localPaths, type Paths } from "./paths.js";

export type { AdminApi, AgentsAdmin, ApprovalsAdmin, AuditAdmin, ConnectionsAdmin, RulesAdmin, TrustAdmin, VaultAdmin, WebTokenAdmin } from "./admin.js";

export interface WardenContext {
  admin: AdminApi;
  paths: Paths;
  /** Closes the database and the file watches. Safe to call twice. */
  close(): void;
}

/**
 * Opens the local Warden for admin work. The body is the open path of the CLI today: read config.yaml, open the
 * database, call buildApp with a resolver that is always unavailable (an admin command makes no model call).
 * The imports are dynamic, so a caller that only needs the types pays no load cost.
 */
export async function openContext(): Promise<WardenContext> {
  const [{ loadConfig, pathsFor }, { openDb }, { buildApp }, { trustOf }, { ResolverUnavailableError }, { localAdmin }, { LocalConfigProvider }] = await Promise.all([
    import("../config.js"), import("../db.js"), import("../app.js"), import("../upstream/trust.js"), import("../types.js"), import("../runtime/local-admin.js"), import("./config.js"),
  ]);
  // The edge: WARDEN_HOME is read one time, here. Every later read uses this Paths value.
  const home = localPaths();
  const config: Config = loadConfig(home.configFile);
  const paths = pathsFor(config, { WARDEN_HOME: home.home });
  const offline: Resolver = {
    async score() { throw new ResolverUnavailableError("offline"); },
    async checkPurpose() { throw new ResolverUnavailableError("offline"); },
  };
  const app = buildApp(config, openDb(paths.db), offline, undefined, { readTrust: () => trustOf(loadConfig(paths.configFile)), ports: { paths } });
  const local = localAdmin(app, { settings: new LocalConfigProvider(paths.configFile) });
  let closed = false;
  return {
    paths,
    admin: local.admin,
    close: () => { if (closed) return; closed = true; local.close(); app.close(); },
  };
}
