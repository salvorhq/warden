/**
 * Fault-injecting test doubles for the ConfigProvider and the CredentialStore (refactor plan, section 3.2).
 * They stand in for a remote adapter: a call can time out, report a conflict, or find the service unavailable.
 * No network code. Production code does not import this file.
 */
import type { Config } from "../config.js";
import type { ConfigActor, ConfigPatch, ConfigProvider, ConfigSnapshot, ConfigValue, Revision } from "./config.js";
import type { CredentialChange, CredentialInfo, CredentialRef, CredentialStore } from "./credentials.js";
import { ANY_VERSION } from "./credentials.js";
import { PortConflictError, PortTimeoutError, PortUnavailableError, type PortName } from "./errors.js";

export type Fault = "timeout" | "conflict" | "unavailable";

export interface FaultOptions {
  /** How many calls fail. Default: 1. */
  times?: number;
  /**
   * Only for "timeout": true runs the real call first and then reports the timeout. This is a remote call whose
   * answer was lost. The caller cannot know that the change happened.
   */
  afterEffect?: boolean;
}

/** The faults that wait for each method, and the calls that were made. */
export class FaultPlan<Method extends string> {
  private readonly waiting = new Map<Method, Array<{ fault: Fault; afterEffect: boolean }>>();
  readonly calls: Method[] = [];
  constructor(private readonly port: PortName) {}

  /** The next call (or calls) of `method` fails with `fault`. */
  fail(method: Method, fault: Fault, options: FaultOptions = {}): this {
    const list = this.waiting.get(method) ?? [];
    for (let n = 0; n < (options.times ?? 1); n++) list.push({ fault, afterEffect: fault === "timeout" && options.afterEffect === true });
    this.waiting.set(method, list);
    return this;
  }

  /** True when no fault waits. */
  get done(): boolean { return [...this.waiting.values()].every((list) => !list.length); }

  private error(fault: Fault): Error {
    return fault === "timeout" ? new PortTimeoutError(this.port) : fault === "conflict" ? new PortConflictError(this.port) : new PortUnavailableError(this.port);
  }

  /** Runs one call through the plan. Every failure is a rejected promise, as with a remote adapter. */
  async run<T>(method: Method, work: () => Promise<T> | T): Promise<T> {
    this.calls.push(method);
    const next = this.waiting.get(method)?.shift();
    if (!next) return work();
    if (next.afterEffect) await work();
    throw this.error(next.fault);
  }
}

export type ConfigMethod = "load" | "update";

/** A ConfigProvider that fails on demand. `faults.fail("update", "conflict")` makes the next update fail. */
export function faultyConfigProvider(inner: ConfigProvider): ConfigProvider & { faults: FaultPlan<ConfigMethod> } {
  const faults = new FaultPlan<ConfigMethod>("config");
  return {
    faults,
    load: () => faults.run("load", () => inner.load()),
    update: (expectedRevision, patch, actor) => faults.run("update", () => inner.update(expectedRevision, patch, actor)),
    onChange: (listener) => inner.onChange(listener),
  };
}

export type CredentialMethod = "describe" | "accessToken" | "invalidate" | "replace";

/** A CredentialStore that fails on demand. */
export function faultyCredentialStore(inner: CredentialStore): CredentialStore & { faults: FaultPlan<CredentialMethod> } {
  const faults = new FaultPlan<CredentialMethod>("credentials");
  return {
    faults,
    describe: () => faults.run("describe", () => inner.describe()),
    accessToken: (ref) => faults.run("accessToken", () => inner.accessToken(ref)),
    invalidate: (ref) => faults.run("invalidate", () => inner.invalidate(ref)),
    replace: (ref, expectedVersion, value) => faults.run("replace", () => inner.replace(ref, expectedVersion, value)),
    subscribe: (listener) => inner.subscribe(listener),
  };
}

/** A ConfigProvider in memory, with a real revision check. The patch is applied to a plain copy of the settings. */
export class MemoryConfigProvider implements ConfigProvider {
  private count = 1;
  private readonly listeners = new Set<(snapshot: ConfigSnapshot) => void>();
  readonly updates: Array<{ actor: ConfigActor; patch: ConfigPatch }> = [];
  /** `validate` turns the patched value into a Config, or throws. Tests pass parseConfig over a YAML dump, or a cast. */
  constructor(private config: Config, private readonly validate: (value: unknown) => Config = (value) => value as Config) {}

  private snapshot(): ConfigSnapshot {
    return { config: this.config, revision: `r${this.count}` as Revision, hosted: false };
  }

  async load(): Promise<ConfigSnapshot> { return this.snapshot(); }

  async update(expectedRevision: Revision | null, patch: ConfigPatch, actor: ConfigActor): Promise<ConfigSnapshot> {
    if (expectedRevision !== null && expectedRevision !== this.snapshot().revision) throw new PortConflictError("config");
    const next = structuredClone(this.config) as unknown as Record<string, ConfigValue>;
    for (const change of patch) {
      let at = next;
      for (const key of change.path.slice(0, -1)) at = (at[key] ??= {}) as Record<string, ConfigValue>;
      const last = change.path.at(-1)!;
      if (change.op === "set") at[last] = change.value;
      else delete at[last];
    }
    this.config = this.validate(next);
    this.count++;
    this.updates.push({ actor, patch });
    const snapshot = this.snapshot();
    for (const listener of [...this.listeners]) listener(snapshot);
    return snapshot;
  }

  onChange(listener: (snapshot: ConfigSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}

const keyOf = (ref: CredentialRef) => ref.provider === "google" ? `google:${ref.account}` : ref.provider;

/**
 * A CredentialStore in memory. It models the broker: a caller gets access tokens only.
 * `refresh` makes the next access token of one credential. The store counts the calls, so a test can show that
 * a refresh is single-flight.
 */
export class MemoryCredentialStore implements CredentialStore {
  private readonly entries = new Map<string, { ref: CredentialRef; version: number; accessToken: string; expiresAt: number; scope: string | null }>();
  private readonly refreshing = new Map<string, Promise<string>>();
  private readonly listeners = new Set<(change: CredentialChange) => void>();
  refreshes = 0;
  constructor(private readonly o: { now?: () => number; refresh?: (ref: CredentialRef) => Promise<{ accessToken: string; expiresAt: number }> } = {}) {}

  private now(): number { return (this.o.now ?? Date.now)(); }
  private tell(ref: CredentialRef, version: string | null): void { for (const listener of [...this.listeners]) listener({ ref, version }); }
  private infoOf(entry: { ref: CredentialRef; version: number; expiresAt: number; scope: string | null }): CredentialInfo {
    return { ref: entry.ref, version: `v${entry.version}`, state: "ok", expiresAt: entry.expiresAt, scope: entry.scope };
  }

  async describe(): Promise<CredentialInfo[]> { return [...this.entries.values()].map((entry) => this.infoOf(entry)); }

  async accessToken(ref: CredentialRef): Promise<string> {
    const key = keyOf(ref);
    const entry = this.entries.get(key);
    if (!entry) throw new Error("This credential is not connected.");
    if (entry.expiresAt - this.now() > 60_000) return entry.accessToken;
    const running = this.refreshing.get(key);
    if (running) return running;
    const work = (async () => {
      this.refreshes++;
      const startVersion = entry.version;
      const next = await (this.o.refresh ?? (async () => ({ accessToken: `at-${this.refreshes}`, expiresAt: this.now() + 3_600_000 })))(ref);
      // Compare-and-set: a replace during the refresh wins, and this refresh result is dropped.
      const current = this.entries.get(key);
      if (!current || current.version !== startVersion) throw new PortConflictError("credentials", "The credential changed during the refresh. Retry the request.");
      this.entries.set(key, { ...current, ...next, version: current.version + 1 });
      this.tell(ref, `v${current.version + 1}`);
      return next.accessToken;
    })().finally(() => this.refreshing.delete(key));
    this.refreshing.set(key, work);
    return work;
  }

  async invalidate(ref: CredentialRef): Promise<void> {
    const entry = this.entries.get(keyOf(ref));
    if (entry) this.entries.set(keyOf(ref), { ...entry, expiresAt: 0 });
  }

  async replace(ref: CredentialRef, expectedVersion: string | null, value: unknown | null): Promise<CredentialInfo | null> {
    const key = keyOf(ref);
    const current = this.entries.get(key);
    const version = current ? `v${current.version}` : null;
    if (expectedVersion !== ANY_VERSION && version !== expectedVersion) throw new PortConflictError("credentials");
    if (value === null) {
      this.entries.delete(key);
      if (current) this.tell(ref, null);
      return null;
    }
    const given = value as { accessToken: string; expiresAt: number; scope?: string | null };
    const entry = { ref, version: (current?.version ?? 0) + 1, accessToken: given.accessToken, expiresAt: given.expiresAt, scope: given.scope ?? null };
    this.entries.set(key, entry);
    this.tell(ref, `v${entry.version}`);
    return this.infoOf(entry);
  }

  subscribe(listener: (change: CredentialChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
