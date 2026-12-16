import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";

/** One upstream source whose tools come and go with files that the CLI writes in another process. */
export interface ToolSource {
  id: string;
  /** The folder that holds the source's state. Warden watches it. It can be absent. */
  dir: string;
  /** A cheap signature of the files on disk. Warden calls available() only when it changes. */
  stamp(): string;
  /** True when the source's tools may be offered. It must not throw or use the network. */
  available(): boolean;
}

/** Size, mtime and a content hash of each file. A missing file has its own mark. */
export function fileStamp(dir: string, files: string[]): string {
  return files.map((name) => {
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      return `${name}:${stat.size}:${stat.mtimeMs}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
    } catch { return `${name}:-`; }
  }).join("|");
}

/**
 * The same facts as fileStamp(), with one difference in cost: a file is read and hashed again only when its stat
 * (inode, size, modification time, change time) changed. One instance belongs to one context.
 */
export class FileStamps {
  private readonly hashes = new Map<string, { stat: string; hash: string }>();

  of(dir: string, files: string[]): string {
    return files.map((name) => {
      const path = join(dir, name);
      try {
        const stat = statSync(path);
        const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        let known = this.hashes.get(path);
        if (known?.stat !== key) this.hashes.set(path, known = { stat: key, hash: createHash("sha256").update(readFileSync(path)).digest("hex") });
        return `${name}:${stat.size}:${stat.mtimeMs}:${known.hash}`;
      } catch { this.hashes.delete(path); return `${name}:-`; }
    }).join("|");
  }
}

export type ToolSnapshot = Readonly<Record<string, boolean>>;
type Listener = (snapshot: ToolSnapshot, previous: ToolSnapshot) => void;

/**
 * one watcher for the process. Sessions subscribe and enable or disable their tools.
 * fs.watch reports a change fast; the poll catches a missed event and a folder that appears later.
 * The watcher runs only while a session subscribes.
 */
export class ToolSet {
  private readonly stamps = new Map<string, string>();
  private snapshot: Record<string, boolean> = {};
  private readonly listeners = new Set<Listener>();
  private readonly watchers = new Map<string, FSWatcher>();
  private poll: NodeJS.Timeout | undefined;
  private debounce: NodeJS.Timeout | undefined;

  constructor(private readonly sources: ToolSource[], private readonly options: { pollMs?: number; debounceMs?: number } = {}) {}

  /** The current availability of one source. */
  available(id: string): boolean {
    this.check();
    return this.snapshot[id] ?? false;
  }

  /** Read the state now. Tell the subscribers if a source changed. Returns true on a change. */
  check(): boolean {
    const previous = this.snapshot;
    const next: Record<string, boolean> = { ...previous };
    for (const source of this.sources) {
      let stamp: string;
      try { stamp = source.stamp(); } catch { stamp = "error"; }
      if (this.stamps.get(source.id) === stamp && source.id in previous) continue;
      this.stamps.set(source.id, stamp);
      try { next[source.id] = source.available(); } catch { next[source.id] = false; }
    }
    if (this.sources.every((s) => previous[s.id] === next[s.id])) return false;
    this.snapshot = next;
    // The first read is the start state, not a change.
    if (this.sources.some((s) => !(s.id in previous))) return false;
    for (const listener of [...this.listeners]) {
      try { listener(next, previous); } catch { /* One session cannot stop the others. */ }
    }
    return true;
  }

  /** Get each change. Call the returned function to stop. The last one stops the watcher. */
  subscribe(listener: Listener): () => void {
    this.check();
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

  /** The number of subscribers and folder watchers. Tests use it to find leaks. */
  get stats(): { listeners: number; watchers: number; polling: boolean } {
    return { listeners: this.listeners.size, watchers: this.watchers.size, polling: this.poll !== undefined };
  }

  close(): void {
    this.listeners.clear();
    this.stop();
  }

  private start(): void {
    if (this.poll) return;
    this.poll = setInterval(() => { this.attach(); this.check(); }, this.options.pollMs ?? 15_000);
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

  /** Watch each folder that exists. A folder that is absent now gets a watcher on a later poll. */
  private attach(): void {
    for (const source of this.sources) {
      if (this.watchers.has(source.id) || !existsSync(source.dir)) continue;
      try {
        const watcher = watch(source.dir, { persistent: false }, () => this.schedule());
        watcher.on("error", () => { watcher.close(); this.watchers.delete(source.id); });
        this.watchers.set(source.id, watcher);
      } catch { /* The poll still covers this folder. */ }
    }
  }

  /** The CLI writes several files. Wait until it stops, then read once. */
  private schedule(): void {
    if (!this.poll) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => { this.debounce = undefined; this.check(); }, this.options.debounceMs ?? 250);
    this.debounce.unref();
  }
}
