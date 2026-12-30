/**
 * Every path that the installer (scripts/setup.mjs and src/setup/*) and the service commands use. The installer
 * must not compute these paths anywhere else.
 *
 * The local paths come from the refactor's Paths port (src/ports/paths.ts, contract refactor-plan/paths-port.md,
 * version 1). This file is a thin adapter on top of localPaths(). It builds a new Paths value at each call, because
 * step 2 of the interactive setup can change WARDEN_HOME while setup runs: setup is the process edge, and it
 * resolves the data folder again after the owner picks one.
 *
 * Machine paths stay here, as the contract says: the warden command folder (~/.local/bin). The service file
 * folders stay in src/setup/services.ts. The WhatsApp desktop database and the service labels come from config.ts.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { dbPath, serviceLabel, whatsappDbPath, whatsappSocketPath, type Config } from "../config.js";
import { localPaths, type Paths } from "../ports/paths.js";
import { purposeCheckFile } from "../runtime/purpose-check-file.js";

/** The Paths of the data folder now (WARDEN_HOME, or ~/.config/warden), or of the folder given. */
const at = (home?: string): Paths => localPaths(home === undefined ? {} : { env: { WARDEN_HOME: home } });

export const paths = {
  home: (): string => at().home,
  /** The data folder when WARDEN_HOME is not set. */
  defaultHome: (): string => localPaths({ env: {} }).home,
  config: (home?: string): string => at(home).configFile,
  env: (home?: string): string => at(home).envFile,
  /** The database file of a loaded config (db_path, or warden.db in the data folder). */
  db: (config: Config): string => localPaths({ db: dbPath(config) }).db,
  /** The database file before a config exists. */
  defaultDb: (home?: string): string => at(home).db,
  logs: (home?: string): string => at(home).logsDir,
  temp: (home?: string): string => at(home).temp,
  funnelFile: (home?: string): string => at(home).funnel.config,
  funnelToken: (home?: string): string => at(home).funnel.token,
  funnelUpstreamToken: (home?: string): string => at(home).funnel.upstreamToken,
  agentToken: (id: string): string => at().tokenFile(id),
  /** <home>/<agent>-token: where an old install kept a token. Read only. */
  legacyToken: (id: string): string => at().legacyTokenFile(id),
  googleDir: (): string => at().googleDir,
  upstreamDir: (connector: "granola" | "notion" | "superlist" | "beeper"): string => at().upstreamDir(connector),
  webToken: (): string => at().web.token,
  /** The latest result of the purpose check. */
  purposeCheck: (): string => purposeCheckFile(at()),
  /** The encrypted connector sign-ins. Their presence means "connected". */
  granolaCredentials: (): string => join(at().upstreamDir("granola"), "credentials.enc"),
  notionCredentials: (): string => join(at().upstreamDir("notion"), "credentials.enc"),
  superlistCredentials: (): string => join(at().upstreamDir("superlist"), "credentials.enc"),
  reader: (): string => at().readerBinary,
  whatsappSocket: (config: Config): string => localPaths({ readerSocket: whatsappSocketPath(config) }).readerSocket,
  /** The WhatsApp desktop database: a machine path, outside the port. */
  whatsappDb: (config: Config): string => whatsappDbPath(config),
  serviceLabel: (name: string): string => serviceLabel(name),
  /** The warden command file that a checkout install writes (not used by an npm install). A machine path, outside the port. */
  commandFile: (binDir?: string): string => join(binDir ? resolve(binDir) : join(homedir(), ".local", "bin"), "warden"),
  packageRoot: (): string => at().pkg.root,
  cli: (): string => at().pkg.cliEntry,
  funnelProxy: (): string => at().pkg.funnelProxyEntry,
  script: (name: string): string => join(at().pkg.scriptsDir, name),
  example: (name: string): string => join(at().pkg.examplesDir, name),
  webAssets: (): string => at().pkg.webAssetsDir,
};
