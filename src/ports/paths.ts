/**
 * The Paths port, version 1 (16 Dec 2026). The contract text is refactor-plan/paths-port.md in the ops repo.
 * Every path that Warden reads or writes on the local machine has one name here.
 * The process edge resolves WARDEN_HOME once and passes a Paths value down. Library code must not read
 * WARDEN_HOME, os.homedir() or import.meta.url for a path.
 *
 * Phase 0 adds this file only. The call sites move in Phase 2. Nothing imports it yet, except its test.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The connectors that keep an encrypted credentials file in their own folder. */
export type UpstreamConnector = "notion" | "granola" | "superlist" | "beeper";

/** Files that ship with the code. They are read-only at run time. */
export interface PackagePaths {
  /**
   * "checkout": a git clone (the folder has src/). "package": an npm install of @salvorhq/warden (dist/ only).
   * The test is the one in scripts/build-reader.mjs: the root has no src/ folder.
   */
  readonly kind: "checkout" | "package";
  /** The repo root, or node_modules/@salvorhq/warden. */
  readonly root: string;
  /** <root>/dist. The compiled code. Service files always name files in this folder. */
  readonly distDir: string;
  /** <root>/dist/cli.js. The bin entry of the package. */
  readonly cliEntry: string;
  /** <root>/dist/funnel-proxy.js. */
  readonly funnelProxyEntry: string;
  /** The folder of the code that runs now: <root>/src under tsx, <root>/dist after a build. */
  readonly codeDir: string;
  /** The extract worker beside the running code: <codeDir>/extract/worker.ts or worker.js. */
  readonly extractWorker: string;
  /** <root>/web/assets. */
  readonly webAssetsDir: string;
  /** <root>/scripts. setup.mjs, build-reader.mjs, check-reboot.mjs, check-funnel.mjs, ensure-funnel.mjs. */
  readonly scriptsDir: string;
  /** <root>/scripts/launchd. Holds no template file now. src/setup/services.ts builds the service files. */
  readonly launchdTemplatesDir: string;
  /** No systemd template file exists in version 1. src/setup/services.ts builds the unit text. */
  readonly systemdTemplatesDir: null;
  /** <root>/examples. */
  readonly examplesDir: string;
  /** <root>/reader. The Rust source of the WhatsApp reader (Cargo.toml, Cargo.lock, build.rs, src/). */
  readonly readerSourceDir: string;
}

export interface Paths {
  /** WARDEN_HOME as an absolute path. Default: ~/.config/warden. */
  readonly home: string;
  /** <home>/config.yaml */
  readonly configFile: string;
  /** <home>/.env */
  readonly envFile: string;
  /** <home>/warden.db, or db_path from the config when the edge passes it. */
  readonly db: string;
  /** <home>/tokens */
  readonly tokensDir: string;
  /** <home>/tokens/<agent>. Throws for an id that is not a valid agent id. */
  tokenFile(agent: string): string;
  /** <home>/<agent>-token. Read only: the place of a token from an old install. */
  legacyTokenFile(agent: string): string;
  /** <home>/google. One <account>.json per Google account. */
  readonly googleDir: string;
  /** <home>/notion, <home>/granola or <home>/superlist. Holds credentials.enc and key. */
  upstreamDir(connector: UpstreamConnector): string;
  /** <home>/webhooks. Holds the key of the stored agent webhooks. */
  readonly webhooksDir: string;
  /** <home>/web-token, <home>/web-session-key, <home>/web-sessions.json */
  readonly web: { readonly token: string; readonly sessionKey: string; readonly sessions: string };
  /** <home>/funnel.json, <home>/funnel-token, <home>/funnel-upstream-token */
  readonly funnel: { readonly config: string; readonly token: string; readonly upstreamToken: string };
  /** <home>/memory-hmac.key, <home>/memory-machine-id. Files of the removed GAIA memory. Warden keeps them and does not read them. */
  readonly memory: { readonly hmacKey: string; readonly machineId: string };
  /** <home>/run */
  readonly runDir: string;
  /** <home>/run/whatsapp.sock, or the socket path from the config when the edge passes it. */
  readonly readerSocket: string;
  /** <home>/bin */
  readonly binDir: string;
  /** <home>/bin/warden-whatsapp-reader. The installed, signed reader. */
  readonly readerBinary: string;
  /** The cargo target folder. Checkout: <root>/reader/target. Package: <home>/build/reader-target. */
  readonly readerBuildDir: string;
  /** <home>/signing-identity. Written by the reader build. */
  readonly signingIdentity: string;
  /** <home>/logs */
  readonly logsDir: string;
  /** <home>/logs/<label>.log, for a service label such as dev.warden.server. */
  logFile(label: string): string;
  /** <home>/tmp. Private work files. See the note on os.tmpdir() in paths-port.md. */
  readonly temp: string;
  readonly pkg: PackagePaths;
}

export interface LocalPathsOptions {
  /** Default: process.env. Only WARDEN_HOME is read. */
  env?: { WARDEN_HOME?: string | undefined };
  /** The home folder of the user. Default: os.homedir(). */
  userHome?: string;
  /** db_path from the config, already expanded. */
  db?: string;
  /** The reader socket path from the config, already expanded. */
  readerSocket?: string;
  /** Tests only. Default: the root that holds this file. */
  packageRoot?: string;
}

const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * src/ports/paths.ts and dist/ports/paths.js both sit two folders below the root. It is read at each call, not when
 * the module loads: in a Worker bundle import.meta.url is not a file: URL, and the hosted entry reaches this module.
 */
const thisFile = (): string => fileURLToPath(import.meta.url);

export function packagePaths(root?: string): PackagePaths {
  const file = thisFile();
  root ??= resolve(dirname(file), "..", "..");
  const fromSource = file.endsWith(".ts");
  const codeDir = join(root, fromSource ? "src" : "dist");
  return {
    kind: existsSync(join(root, "src")) ? "checkout" : "package",
    root,
    distDir: join(root, "dist"),
    cliEntry: join(root, "dist", "cli.js"),
    funnelProxyEntry: join(root, "dist", "funnel-proxy.js"),
    codeDir,
    extractWorker: join(codeDir, "extract", fromSource ? "worker.ts" : "worker.js"),
    webAssetsDir: join(root, "web", "assets"),
    scriptsDir: join(root, "scripts"),
    launchdTemplatesDir: join(root, "scripts", "launchd"),
    systemdTemplatesDir: null,
    examplesDir: join(root, "examples"),
    readerSourceDir: join(root, "reader"),
  };
}

/**
 * The local implementation. Call it once, at the process edge.
 * An unset or empty WARDEN_HOME means ~/.config/warden. A relative value is made absolute from the current folder.
 * "~" is not expanded: the shell or the service file does that.
 */
export function localPaths(options: LocalPathsOptions = {}): Paths {
  const configured = (options.env ?? process.env).WARDEN_HOME;
  const home = resolve(configured ? configured : join(options.userHome ?? homedir(), ".config", "warden"));
  const pkg = packagePaths(options.packageRoot);
  const agentFile = (agent: string): string => {
    if (!AGENT_ID.test(agent)) throw new Error("Invalid agent ID.");
    return agent;
  };
  return {
    home,
    configFile: join(home, "config.yaml"),
    envFile: join(home, ".env"),
    db: options.db ?? join(home, "warden.db"),
    tokensDir: join(home, "tokens"),
    tokenFile: (agent) => join(home, "tokens", agentFile(agent)),
    legacyTokenFile: (agent) => join(home, `${agentFile(agent)}-token`),
    googleDir: join(home, "google"),
    upstreamDir: (connector) => join(home, connector),
    webhooksDir: join(home, "webhooks"),
    web: { token: join(home, "web-token"), sessionKey: join(home, "web-session-key"), sessions: join(home, "web-sessions.json") },
    funnel: { config: join(home, "funnel.json"), token: join(home, "funnel-token"), upstreamToken: join(home, "funnel-upstream-token") },
    memory: { hmacKey: join(home, "memory-hmac.key"), machineId: join(home, "memory-machine-id") },
    runDir: join(home, "run"),
    readerSocket: options.readerSocket ?? join(home, "run", "whatsapp.sock"),
    binDir: join(home, "bin"),
    readerBinary: join(home, "bin", "warden-whatsapp-reader"),
    readerBuildDir: pkg.kind === "package" ? join(home, "build", "reader-target") : join(pkg.root, "reader", "target"),
    signingIdentity: join(home, "signing-identity"),
    logsDir: join(home, "logs"),
    logFile: (label) => join(home, "logs", `${label}.log`),
    temp: join(home, "tmp"),
    pkg,
  };
}
