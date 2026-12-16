/**
 * openContext, version 1 (16 Dec 2026). The contract text is refactor-plan/paths-port.md in the ops repo.
 * This is the one door for a data command of the CLI: it opens the local Warden and returns the admin
 * commands. Until Phase 5, AdminApi is a thin facade over the stores that buildApp makes today.
 *
 * Phase 0 added this file. Phase 2 makes it resolve WARDEN_HOME one time and pass the Paths value into the context.
 * No call site uses it yet: the CLI moves in Phase 6.
 */
import type { AgentStore } from "../agents.js";
import type { App } from "../app.js";
import type { SqliteAuditLog } from "../audit.js";
import type { Config } from "../config.js";
import type { OwnerQueue } from "../owner-queue.js";
import type { RuleStore } from "../rules.js";
import type { Resolver } from "../types.js";
import type { TrustGate } from "../upstream/trust.js";
import type { VaultSource } from "../vault.js";
import { localPaths, type Paths } from "./paths.js";

/** What the Connections page and "warden connect" need. Local facts only. No provider call. */
export interface ConnectionsAdmin {
  /** The sources that are on now. */
  enabled(): string[];
  notionStatus: App["notionStatus"];
  granolaStatus: App["granolaStatus"];
  emailAccounts: App["emailAccounts"];
  googleTokens: App["googleTokens"];
}

/** The owner web token. The token text never goes to a log. */
export interface WebTokenAdmin {
  path: string;
  ensure(): { token: string; created: boolean };
  rotate(): string;
}

/**
 * The admin commands. Version 1 exposes the current store classes, so a caller keeps today's method names.
 * Phase 5 replaces each member with async commands. Until then, treat every member type as unstable.
 */
export interface AdminApi {
  agents: AgentStore;
  rules: RuleStore;
  approvals: OwnerQueue;
  connections: ConnectionsAdmin;
  audit: SqliteAuditLog;
  trust: TrustGate;
  vault: VaultSource;
  webToken: WebTokenAdmin;
}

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
  const [{ loadConfig, pathsFor }, { openDb }, { buildApp }, { trustOf }, { ResolverUnavailableError }, webAuth] = await Promise.all([
    import("../config.js"), import("../db.js"), import("../app.js"), import("../upstream/trust.js"), import("../types.js"), import("../web/auth.js"),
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
  let closed = false;
  return {
    paths,
    admin: {
      agents: app.agents, rules: app.rules, approvals: app.owner, audit: app.audit, trust: app.trust, vault: app.vault,
      connections: { enabled: () => app.enabledSources(), notionStatus: app.notionStatus, granolaStatus: app.granolaStatus, emailAccounts: app.emailAccounts, googleTokens: app.googleTokens },
      webToken: { path: paths.web.token, ensure: () => webAuth.ensureWebToken(paths.web.token), rotate: () => webAuth.rotateWebToken(paths.web.token) },
    },
    close: () => { if (closed) return; closed = true; app.close(); },
  };
}
