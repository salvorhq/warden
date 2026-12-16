/**
 * The ConfigProvider port (refactor plan, section 3.5). One reader and one writer for the settings.
 * Load and update are async, because a hosted adapter reads a snapshot from the control plane.
 * A check of a loaded snapshot is a plain synchronous read of `snapshot.config`.
 *
 * The local adapter is the one YAML writer. It replaces the two writers that main had (writeConfigValue in
 * src/cli.ts and the tool-change form in src/web/server.ts). The file format and the output of the YAML library
 * are unchanged: parse the document, change the keys, validate, replace the file in one rename.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { parseConfig, type Config } from "../config.js";
import { privateWrite } from "../token-files.js";
import { PortConflictError } from "./errors.js";
import type { Logger } from "./logger.js";
import { silentLogger } from "./logger.js";

/** Opaque. Compare for equality only. */
export type Revision = string & { readonly __revision: unique symbol };

export interface ConfigSnapshot {
  readonly config: Config;
  readonly revision: Revision;
  /**
   * The hosted mode flag (refactor plan, section 4.2). It is declared here only. The local adapter always gives
   * false, no key in config.yaml sets it, and no code reads it yet.
   */
  readonly hosted: boolean;
}

export type ConfigValue = string | number | boolean | null | ConfigValue[] | { [key: string]: ConfigValue };
/** One change to one key. A patch is data, not a function, so a remote adapter can send it. */
export type ConfigPatchOp =
  | { op: "set"; path: readonly string[]; value: ConfigValue }
  | { op: "delete"; path: readonly string[] };
export type ConfigPatch = readonly ConfigPatchOp[];

/** Who changed the settings: "cli", "web" or a later admin identity. It goes to the log, never to the file. */
export type ConfigActor = string;

export interface ConfigProvider {
  load(): Promise<ConfigSnapshot>;
  /**
   * Applies the patch and returns the new snapshot. The result is validated before anything is saved.
   * `expectedRevision` is the revision that the caller read. When the settings changed since then, the call
   * throws PortConflictError and saves nothing. null skips that check: the local CLI and the local web form use
   * it, as the two writers on main did. A hosted adapter may refuse null.
   */
  update(expectedRevision: Revision | null, patch: ConfigPatch, actor: ConfigActor): Promise<ConfigSnapshot>;
  /** Called after each update through this provider. Returns the function that stops it. */
  onChange(listener: (snapshot: ConfigSnapshot) => void): () => void;
}

const revisionOf = (text: string) => createHash("sha256").update(text).digest("hex") as Revision;

/** The patch applied to a YAML document. Comments and key order stay, as with the writers on main. */
export function applyConfigPatch(doc: { setIn(path: unknown[], value: unknown): void; deleteIn(path: unknown[]): boolean }, patch: ConfigPatch): void {
  for (const change of patch) {
    if (change.op === "set") doc.setIn([...change.path], change.value);
    else doc.deleteIn([...change.path]);
  }
}

export class LocalConfigProvider implements ConfigProvider {
  private readonly listeners = new Set<(snapshot: ConfigSnapshot) => void>();
  /** `file` is <home>/config.yaml. */
  constructor(private readonly file: string, private readonly logger: Logger = silentLogger) {}

  private read(): string {
    if (!existsSync(this.file)) throw new Error(`Config not found: ${this.file}. Run "warden setup" first.`);
    return readFileSync(this.file, "utf8");
  }

  /** The synchronous forms are for the local process edge (the CLI). Library code uses load() and update(). */
  loadSync(): ConfigSnapshot {
    const text = this.read();
    return { config: parseConfig(text), revision: revisionOf(text), hosted: false };
  }

  updateSync(expectedRevision: Revision | null, patch: ConfigPatch, actor: ConfigActor): ConfigSnapshot {
    // One read, the check, and one rename, with no await between them: no other call of this process comes between.
    // Another process can still write between the read and the rename. The last rename wins, as on main.
    const text = this.read();
    if (expectedRevision !== null && revisionOf(text) !== expectedRevision) throw new PortConflictError("config");
    const doc = parseDocument(text);
    applyConfigPatch(doc, patch);
    const next = doc.toString();
    const config = parseConfig(next);
    privateWrite(this.file, next);
    const snapshot: ConfigSnapshot = { config, revision: revisionOf(next), hosted: false };
    // Key names only. A value can be a URL or a name, so it stays out of the log.
    this.logger.event("config_updated", { actor, keys: patch.map((change) => change.path.join(".")).join(",") });
    for (const listener of [...this.listeners]) {
      try { listener(snapshot); } catch { /* One listener cannot stop the others. */ }
    }
    return snapshot;
  }

  async load(): Promise<ConfigSnapshot> { return this.loadSync(); }

  async update(expectedRevision: Revision | null, patch: ConfigPatch, actor: ConfigActor): Promise<ConfigSnapshot> {
    return this.updateSync(expectedRevision, patch, actor);
  }

  onChange(listener: (snapshot: ConfigSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
