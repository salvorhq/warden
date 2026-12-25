/**
 * The SecretStore port, platform face (refactor plan, section 3.5): the secrets that belong to the install, not to
 * one connector account. Today: the resolver key and the Google client id and secret.
 * The hosted tenant process does not get these values. Its adapter is a store that holds none of them: the
 * resolver proxy and the credential broker hold them. So a caller must handle "undefined".
 *
 * The local adapter reads <home>/.env. The file format is unchanged (KEY=value lines, as Node's loadEnvFile reads).
 * It does not write process.env. A value in the environment of the process wins over the file, as before.
 */
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import type { Logger } from "./logger.js";
import { silentLogger } from "./logger.js";
import { checkSecretFile } from "./secret-files.js";

/** The names are the keys of the .env file. */
export type SecretName = "OPENROUTER_API_KEY" | "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET";

export interface SecretStore {
  /** The value, or undefined when this store does not hold it. Never log the value. */
  get(name: SecretName): Promise<string | undefined>;
}

export interface LocalSecretOptions {
  /** <home>/.env */
  envFile: string;
  /** The environment of the process. The edge passes process.env. A value here wins over the file. Default: none. */
  env?: Readonly<Record<string, string | undefined>>;
  logger?: Logger;
}

export class LocalSecretStore implements SecretStore {
  private file: Record<string, string | undefined> | undefined;
  constructor(private readonly o: LocalSecretOptions) {}

  /** The .env file is read one time, at the first use. As before, a change needs a restart. */
  private fromFile(): Record<string, string | undefined> {
    if (this.file) return this.file;
    if (!existsSync(this.o.envFile)) return this.file = {};
    checkSecretFile(this.o.envFile, { kind: "env", onBad: "warn", logger: this.o.logger ?? silentLogger });
    return this.file = parseEnv(readFileSync(this.o.envFile, "utf8")) as Record<string, string | undefined>;
  }

  /** The synchronous read, for the local process edge only (the CLI). Library code uses get(). */
  peek(name: SecretName): string | undefined {
    const fromEnv = this.o.env?.[name];
    return fromEnv !== undefined ? fromEnv : this.fromFile()[name];
  }

  /** The value in the file only. A background service gets this one: it does not have the environment of the owner's shell. */
  peekFile(name: SecretName): string | undefined {
    return this.fromFile()[name];
  }

  async get(name: SecretName): Promise<string | undefined> {
    return this.peek(name);
  }
}

/** A store with no secret: the shape of the hosted tenant process, and the default for a context without a home. */
export const noSecrets: SecretStore = { get: async () => undefined };
