/**
 * The CredentialStore port (refactor plan, section 3.5): the connector credentials of one owner.
 * A caller gets a short-lived access token. It never gets a refresh token through this port.
 * The hosted adapter asks the credential broker. The local adapter reads today's files:
 * <home>/google/<account>.json and <home>/<connector>/credentials.enc with its key (decision 10: the file formats
 * do not change in this refactor).
 *
 * File watches stay inside the local adapter. The domain event is subscribe().
 */
import { existsSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { PortConflictError } from "./errors.js";

export type CredentialRef =
  | { provider: "google"; account: string }
  | { provider: "notion" | "granola" | "superlist" };

/** Facts about one credential. No token. */
export interface CredentialInfo {
  ref: CredentialRef;
  /** Opaque. It changes when the stored credential changes. Compare for equality only. */
  version: string;
  /** "unreadable": the file exists and Warden cannot use it. The owner must connect again. */
  state: "ok" | "unreadable";
  /** The expiry of the stored access token in milliseconds, or null. */
  expiresAt: number | null;
  /** The granted scopes (Google), or null. */
  scope: string | null;
}

export interface CredentialChange {
  ref: CredentialRef;
  /** The new version, or null when the credential is gone. */
  version: string | null;
}

/** For replace(): the caller accepts any current version. Connect and disconnect by the owner use it. */
export const ANY_VERSION = "*";

export interface CredentialStore {
  /** Every stored credential. Local facts only: no provider call. */
  describe(): Promise<CredentialInfo[]>;
  /**
   * An access token with at least 60 seconds left. A refresh is single-flight: callers that arrive during a refresh
   * get the same result. The refreshed token is saved only when the stored refresh token is still the one that the
   * refresh used (compare-and-set). Otherwise the call fails and the caller retries.
   */
  accessToken(ref: CredentialRef): Promise<string>;
  /** Marks the stored access token as expired, after the provider answered 401. The next accessToken() refreshes. */
  invalidate(ref: CredentialRef): Promise<void>;
  /**
   * Stores a new credential, or removes it with null. `expectedVersion` is the version that the caller read, null
   * when the caller expects no credential, or ANY_VERSION. A mismatch throws PortConflictError and changes nothing.
   * The value has the shape of the file of that provider. The adapter validates it.
   */
  replace(ref: CredentialRef, expectedVersion: string | null, value: unknown | null): Promise<CredentialInfo | null>;
  /** Called when a credential changes, also when another process changed it. Returns the function that stops it. */
  subscribe(listener: (change: CredentialChange) => void): () => void;
}

/** What the local adapter needs from the Google token files (src/google/tokens.ts). */
export interface GoogleCredentialFiles {
  readonly dir: string;
  load(id: string): { expires_at: number; scope: string } | null;
  save(id: string, tokens: never): void;
  remove(id: string): void;
  fresh(id: string): Promise<string>;
  invalidate(id: string): Promise<void>;
  /** The file stamp, or null when the account has no file. */
  version(id: string): string | null;
  onChange(listener: () => void): () => void;
}

/** What the local adapter needs from one encrypted credentials folder (src/upstream/vault.ts). */
export interface UpstreamCredentialFiles {
  /** The folder that holds credentials.enc and key. */
  readonly folder: string;
  load(): { tokens: { expires_at: number } } | null;
  save(credentials: never): void;
  remove(): void;
  fresh(): Promise<string>;
  invalidate(): void;
  version(): string | null;
  onChange(listener: () => void): () => void;
}

export interface LocalCredentialOptions {
  google: GoogleCredentialFiles;
  notion: UpstreamCredentialFiles;
  granola: UpstreamCredentialFiles;
  superlist: UpstreamCredentialFiles;
  /**
   * Runs each replace() of a credential. null removes it. `write` changes the files. Self-hosted: src/runtime/disconnect.ts,
   * which also deletes the allow rules of a connection that ends. Absent: only the files change.
   */
  change?: (ref: CredentialRef, value: unknown | null, write: () => void) => void;
  /** The fallback when a file event is missed. Default: 15 seconds. The timer runs only while a listener subscribes. */
  pollMs?: number;
  debounceMs?: number;
  /**
   * false: no folder watch and no poll, so the store creates no timer at all. A change of another process reaches
   * the listeners only through an explicit LocalCredentialStore.check() (hosted plan v3, item S7). Default: true.
   */
  watch?: boolean;
}

const keyOf = (ref: CredentialRef) => ref.provider === "google" ? `google:${ref.account}` : ref.provider;
const GOOGLE_FILE = /^([a-z0-9][a-z0-9-]{0,31})\.json$/;

export class LocalCredentialStore implements CredentialStore {
  private readonly listeners = new Set<(change: CredentialChange) => void>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly unhook: Array<() => void>;
  private versions: Map<string, { ref: CredentialRef; version: string }>;
  private poll: NodeJS.Timeout | undefined;
  private debounce: NodeJS.Timeout | undefined;

  constructor(private readonly o: LocalCredentialOptions) {
    this.versions = this.read();
    // A write in this process tells the listeners at once. A write in another process comes from the watch or the poll.
    this.unhook = [o.google.onChange(() => this.check()), o.notion.onChange(() => this.check()), o.granola.onChange(() => this.check()),
      o.superlist.onChange(() => this.check())];
  }

  private googleAccounts(): string[] {
    try { return readdirSync(this.o.google.dir).flatMap((name) => GOOGLE_FILE.exec(name)?.[1] ?? []).sort(); } catch { return []; }
  }

  private upstream(provider: "notion" | "granola" | "superlist"): UpstreamCredentialFiles { return this.o[provider]; }

  private versionOf(ref: CredentialRef): string | null {
    return ref.provider === "google" ? this.o.google.version(ref.account) : this.upstream(ref.provider).version();
  }

  /** The version of every credential on disk now. It reads file stamps only, no content. */
  private read(): Map<string, { ref: CredentialRef; version: string }> {
    const found = new Map<string, { ref: CredentialRef; version: string }>();
    const refs: CredentialRef[] = [...this.googleAccounts().map((account) => ({ provider: "google" as const, account })), { provider: "notion" }, { provider: "granola" }, { provider: "superlist" }];
    for (const ref of refs) {
      const version = this.versionOf(ref);
      if (version !== null) found.set(keyOf(ref), { ref, version });
    }
    return found;
  }

  /** Reads the stamps now and tells the listeners about each credential that changed. Returns the number of changes. */
  check(): number {
    const before = this.versions;
    const now = this.read();
    this.versions = now;
    const changes: CredentialChange[] = [];
    for (const [key, entry] of now) if (before.get(key)?.version !== entry.version) changes.push({ ref: entry.ref, version: entry.version });
    for (const [key, entry] of before) if (!now.has(key)) changes.push({ ref: entry.ref, version: null });
    for (const change of changes) {
      for (const listener of [...this.listeners]) {
        try { listener(change); } catch { /* One listener cannot stop the others. */ }
      }
    }
    return changes.length;
  }

  private info(ref: CredentialRef, version: string): CredentialInfo {
    try {
      if (ref.provider === "google") {
        const tokens = this.o.google.load(ref.account);
        return tokens ? { ref, version, state: "ok", expiresAt: tokens.expires_at, scope: tokens.scope } : { ref, version, state: "unreadable", expiresAt: null, scope: null };
      }
      const credentials = this.upstream(ref.provider).load();
      return credentials ? { ref, version, state: "ok", expiresAt: credentials.tokens.expires_at, scope: null } : { ref, version, state: "unreadable", expiresAt: null, scope: null };
    } catch {
      return { ref, version, state: "unreadable", expiresAt: null, scope: null };
    }
  }

  async describe(): Promise<CredentialInfo[]> {
    return [...this.read().values()].map(({ ref, version }) => this.info(ref, version));
  }

  async accessToken(ref: CredentialRef): Promise<string> {
    return ref.provider === "google" ? this.o.google.fresh(ref.account) : this.upstream(ref.provider).fresh();
  }

  async invalidate(ref: CredentialRef): Promise<void> {
    if (ref.provider === "google") await this.o.google.invalidate(ref.account);
    else this.upstream(ref.provider).invalidate();
  }

  async replace(ref: CredentialRef, expectedVersion: string | null, value: unknown | null): Promise<CredentialInfo | null> {
    // The check and the write have no await between them, so no other call of this process comes between.
    // Another process can still write between them. The file formats have no lock (decision 10).
    const current = this.versionOf(ref);
    if (expectedVersion !== ANY_VERSION && current !== expectedVersion) throw new PortConflictError("credentials");
    const write = () => {
      if (ref.provider === "google") {
        if (value === null) this.o.google.remove(ref.account);
        else this.o.google.save(ref.account, value as never);
      } else if (value === null) this.upstream(ref.provider).remove();
      else this.upstream(ref.provider).save(value as never);
    };
    if (this.o.change) this.o.change(ref, value, write);
    else write();
    const version = this.versionOf(ref);
    return version === null ? null : this.info(ref, version);
  }

  subscribe(listener: (change: CredentialChange) => void): () => void {
    // The stamps of this moment are the start state, not a change.
    if (!this.listeners.size) this.versions = this.read();
    this.listeners.add(listener);
    this.start();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
      if (!this.listeners.size) this.stop();
    };
  }

  /** The number of listeners and folder watches. Tests use it to find leaks. */
  get stats(): { listeners: number; watchers: number; polling: boolean } {
    return { listeners: this.listeners.size, watchers: this.watchers.size, polling: this.poll !== undefined };
  }

  /** Stops the watches and drops the listeners. The store still answers describe() and accessToken(). */
  close(): void {
    this.listeners.clear();
    this.stop();
    for (const undo of this.unhook.splice(0)) undo();
  }

  private start(): void {
    if (this.poll || this.o.watch === false) return;
    this.poll = setInterval(() => { this.attach(); this.check(); }, this.o.pollMs ?? 15_000);
    this.poll.unref();
    this.attach();
  }

  private stop(): void {
    if (this.poll) clearInterval(this.poll);
    if (this.debounce) clearTimeout(this.debounce);
    this.poll = this.debounce = undefined;
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }

  /** Watch each folder that exists. A folder that is absent now gets a watch on a later poll. */
  private attach(): void {
    for (const dir of new Set([this.o.google.dir, this.o.notion.folder, this.o.granola.folder, this.o.superlist.folder])) {
      if (this.watchers.has(dir) || !existsSync(dir)) continue;
      try {
        const watcher = watch(dir, { persistent: false }, () => this.schedule());
        watcher.on("error", () => { watcher.close(); this.watchers.delete(dir); });
        this.watchers.set(dir, watcher);
      } catch { /* The poll still covers this folder. */ }
    }
  }

  /** A connect writes several files. Wait until it stops, then read once. */
  private schedule(): void {
    if (!this.poll) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => { this.debounce = undefined; this.check(); }, this.o.debounceMs ?? 250);
    this.debounce.unref();
  }
}
