/**
 * The local ports of one process (refactor plan, section 3.4, runtime/local.ts in the target layout).
 * This file is part of the process edge: it may read process.env and WARDEN_HOME. Library code takes the ports
 * from the composition root and does not import this file.
 */
import { clockFrom, type Clock } from "./clock.js";
import { LocalConfigProvider } from "./config.js";
import { stderrLogger, type Logger } from "./logger.js";
import { localPaths, type Paths } from "./paths.js";
import { profileFromFlag, type RuntimeProfile } from "./profile.js";
import { LocalSecretStore } from "./secrets.js";

export interface LocalPorts {
  paths: Paths;
  secrets: LocalSecretStore;
  configProvider: LocalConfigProvider;
  clock: Clock;
  logger: Logger;
  /** Self-hosted unless WARDEN_HOSTED is 1 or true. This is the one hosted flag, and this is the one place that reads it. */
  profile: RuntimeProfile;
}

export interface LocalPortsOptions {
  /** Default: localPaths(), which reads WARDEN_HOME one time, now. */
  paths?: Paths;
  /** Default: process.env. Only the secret names are read from it. */
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => Date;
  logger?: Logger;
}

/** Call it at the process edge, one time for each context. */
export function localPorts(options: LocalPortsOptions = {}): LocalPorts {
  const paths = options.paths ?? localPaths();
  const logger = options.logger ?? stderrLogger();
  return {
    paths,
    logger,
    profile: profileFromFlag((options.env ?? process.env).WARDEN_HOSTED),
    clock: clockFrom(options.now),
    secrets: new LocalSecretStore({ envFile: paths.envFile, env: options.env ?? process.env, logger }),
    configProvider: new LocalConfigProvider(paths.configFile, logger),
  };
}
