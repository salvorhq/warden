import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { packagePaths } from "../ports/paths.js";
import { homebrewReadSet, SANDBOX_EXEC, sandboxed, sandboxProfile, type OtoolRunner, type SandboxPolicy } from "./sandbox.js";

/** get_attachment with format "text". "unavailable" means transcription is not installed on the Mac. */
export type TextStatus = "ok" | "unsupported" | "failed" | "timeout" | "busy" | "unavailable";
export interface TextResult { status: TextStatus; chars: number; truncated: boolean; text?: string }
export interface TextLimits {
  timeoutMs: number; maxMemoryMb: number; maxChars: number;
  /** The most jobs that wait for a free extractor. A job over the cap gets "busy". */
  maxQueue: number;
  /** Run the worker under sandbox-exec. When true and sandbox-exec is missing, the job fails and no worker starts. */
  sandbox: boolean;
}
/** The defaults of attachments.text in the config. */
export const TEXT_DEFAULTS: TextLimits = { timeoutMs: 15_000, maxMemoryMb: 256, maxChars: 200_000, maxQueue: 8, sandbox: true };
/** attachments.text in the config, as limits. */
export function textLimits(c: { timeout_ms: number; max_memory_mb: number; max_chars: number; max_queue: number; sandbox: boolean }): TextLimits {
  return { timeoutMs: c.timeout_ms, maxMemoryMb: c.max_memory_mb, maxChars: c.max_chars, maxQueue: c.max_queue, sandbox: c.sandbox };
}

type Kind = "pdf" | "docx" | "xlsx" | "pptx" | "odt" | "txt" | "csv";
const KINDS: Record<string, Kind> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.oasis.opendocument.text": "odt",
  "text/plain": "txt",
  "text/csv": "csv",
};

/** The extractor kind for a canonical attachment type, or null (doc, xls, ppt, rtf, images, video). */
export function textKind(type: string): Kind | null {
  return KINDS[type] ?? null;
}

/** tsx runs src/extract/run.ts, and Node strips the types of worker.ts. The build runs dist/extract/worker.js. The Paths port finds it. */
export const WORKER_PATH = packagePaths().extractWorker;

/** The only folders the worker may read: its own folder and its two libraries. */
function packageRoot(specifier: string, name: string): string {
  // The permission model compares real paths, so resolve symlinks first.
  const path = realpathSync(createRequire(import.meta.url).resolve(specifier));
  const marker = `${sep}node_modules${sep}${name}${sep}`;
  const at = path.lastIndexOf(marker);
  if (at < 0) throw new Error(`Cannot find the ${name} package.`);
  return path.slice(0, at + marker.length);
}
let libraryRoots: string[] | undefined;
const roots = (): string[] => libraryRoots ??= [packageRoot("fflate", "fflate"), packageRoot("pdfjs-dist/legacy/build/pdf.mjs", "pdfjs-dist")];

/**
 * The package.json files that node reads to find the module type of the worker: one in each folder from the worker's
 * folder up to the first folder that has one (the package root), or up to "/". Node 24.21 fails the start when
 * this read gets EPERM. Node 24.5 skipped it. Only these single files open, not their folders. Exported for tests.
 */
export function packageScope(workerDir: string, exists: (path: string) => boolean = existsSync): string[] {
  const files: string[] = [];
  for (let dir = workerDir; ; dir = dirname(dir)) {
    const file = join(dir, "package.json");
    files.push(file);
    if (exists(file) || dir === dirname(dir)) return files;
  }
}

/** The Node flags for the worker. Exported for tests. */
export function workerArgs(workerPath: string, kind: Kind, limits: TextLimits): string[] {
  return [
    `--max-old-space-size=${limits.maxMemoryMb}`,
    // Node's permission model: no child processes, workers, addons or file writes; reads only below these folders.
    "--permission",
    ...[`${realpathSync(dirname(workerPath))}${sep}`, ...roots()].map((path) => `--allow-fs-read=${path}`),
    "--disallow-code-generation-from-strings",
    // Homebrew's OpenSSL reads its config file at start. /dev/null is the only file outside the folders above that it needs.
    "--openssl-config=/dev/null",
    realpathSync(workerPath), kind, String(limits.maxChars),
  ];
}

/** folders that hold the files of other programs or of the owner. They are never a node install folder. */
const SHARED_ROOTS = ["/usr/local", "/opt/homebrew", "/private/var", "/private/tmp", "/private/etc", "/Users/Shared", "/System/Volumes/Data"];
const samePath = (a: string, b: string): boolean => process.platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** False for "/", a top-level folder, a shared root, the home folder and every parent of it. Give real paths. Exported for tests. */
export function safeInstallFolder(folder: string, home: string): boolean {
  if (folder === "/" || dirname(folder) === "/") return false;
  if (SHARED_ROOTS.some((root) => samePath(folder, root))) return false;
  for (let dir = home; ; dir = dirname(dir)) {
    if (samePath(folder, dir)) return false;
    if (dir === "/") return true;
  }
}

export interface NodeInstallOptions {
  /** Tests only. The defaults are process.execPath, its real path, the real home folder and the real otool. */
  execPath?: string; realExec?: string; home?: string; otool?: OtoolRunner; realpath?: (path: string) => string;
}

/**
 * The reads that node itself needs. A Homebrew node gets its own Cellar package and the packages of the Homebrew
 * libraries that it loads (homebrewReadSet). Another node gets the folder two levels above the binary, but never
 * the home folder, a parent of it or a shared root. Then it gets only the folder of the binary and of its real path,
 * and when node cannot start with that, the job fails. The system libraries come from the dyld shared cache, so /usr/lib
 * and /System/Library stay closed. Found by trial on macOS 26. Exported for tests.
 */
export function nodeInstall(options: NodeInstallOptions = {}): Pick<SandboxPolicy, "read" | "readLiteral"> {
  const execPath = options.execPath ?? process.execPath;
  const real = options.realExec ?? realpathSync(execPath);
  const brew = homebrewReadSet(real, { otool: options.otool, realpath: options.realpath });
  if (brew) return brew;
  const prefix = dirname(dirname(real));
  const home = options.home ?? realpathSync(homedir());
  return { read: safeInstallFolder(prefix, home) ? [prefix] : [...new Set([dirname(real), dirname(execPath)])], readLiteral: [] };
}

/** The sandbox for the worker: no network, no file writes, no other program, reads only where node and the worker need them. Exported for tests. */
export function workerSandbox(workerPath: string, otool?: OtoolRunner): SandboxPolicy {
  const install = nodeInstall({ otool });
  return {
    exec: [...new Set([process.execPath, realpathSync(process.execPath)])],
    read: [realpathSync(dirname(workerPath)), ...roots(), ...install.read],
    // Node does not start without a read of the root folder. Node opens /dev/null as its OpenSSL config.
    // dyld opens a Homebrew library through its opt link. Node reads the package.json files above the worker.
    readLiteral: ["/", "/dev/null", ...packageScope(realpathSync(dirname(workerPath))), ...install.readLiteral ?? []],
    write: [],
  };
}

/**
 * pdf.js keeps decoded streams in buffers outside the V8 heap, so --max-old-space-size does not cap them,
 * and a long decode blocks the worker's own timers. The parent reads the worker's resident size with ps and kills it
 * above twice max_memory_mb.
 */
const RSS_POLL_MS = 100;
function watchMemory(pid: number, limitMb: number, over: () => void): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    execFile("/bin/ps", ["-o", "rss=", "-p", String(pid)], { env: {}, timeout: 1000 }, (error, stdout) => {
      busy = false;
      const kb = error ? NaN : Number(stdout.trim());
      if (kb > limitMb * 2 * 1024) over();
    });
  }, RSS_POLL_MS);
  return () => clearInterval(timer);
}

/** At most this many extractor processes run at the same time. Others wait, up to limits.maxQueue. */
const MAX_RUNNING = 2;
const BUSY: TextResult = Object.freeze({ status: "busy", chars: 0, truncated: false });
const FAILED: TextResult = Object.freeze({ status: "failed", chars: 0, truncated: false });

/**
 * The extractor slots of one context. Each Warden context has its own, so a busy extractor in one context does not
 * make another context busy.
 */
export class ExtractSlots {
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly max = MAX_RUNNING) {}

  /** A release function, "busy" when the queue is full, or "aborted" when the signal fires first. An aborted job leaves the queue. */
  take(maxQueue: number, signal: AbortSignal | undefined): Promise<(() => void) | "busy" | "aborted"> {
    if (signal?.aborted) return Promise.resolve("aborted");
    const take = (): () => void => {
      this.running++;
      let done = false;
      return () => { if (done) return; done = true; this.running--; this.waiting.shift()?.(); };
    };
    if (this.running < this.max) return Promise.resolve(take());
    if (this.waiting.length >= maxQueue) return Promise.resolve("busy");
    return new Promise((resolve) => {
      const start = (): void => { signal?.removeEventListener("abort", abort); resolve(take()); };
      const abort = (): void => {
        const at = this.waiting.indexOf(start);
        if (at >= 0) this.waiting.splice(at, 1);
        resolve("aborted");
      };
      this.waiting.push(start);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  /** The number of running and waiting jobs. */
  get state(): { running: number; waiting: number } { return { running: this.running, waiting: this.waiting.length }; }
}

/** The slots of a caller that has no context: a test or a script that calls extractText directly. A Warden context passes its own. */
const standaloneSlots = new ExtractSlots();

/** Tests only: the number of running and waiting jobs of the callers without a context. */
export const queueState = (): { running: number; waiting: number } => standaloneSlots.state;

export interface RunOptions {
  /** Tests only. */
  workerPath?: string;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  sandboxExec?: string;
  otool?: OtoolRunner;
  signal?: AbortSignal;
  /** The slots of the context. Default: the slots of the callers without a context. */
  slots?: ExtractSlots;
}

/** Runs the extractor in a sandboxed child process with memory caps, a clean environment, a wall-clock timeout and a stdout cap. */
export async function extractText(type: string, bytes: Buffer, limits: TextLimits, options: RunOptions = {}): Promise<TextResult> {
  const kind = textKind(type);
  if (!kind) return { status: "unsupported", chars: 0, truncated: false };
  // Fail closed: without the sandbox, no worker starts.
  const sandboxExec = options.sandboxExec ?? SANDBOX_EXEC;
  if (limits.sandbox && !existsSync(sandboxExec)) return FAILED;
  const release = await (options.slots ?? standaloneSlots).take(limits.maxQueue, options.signal);
  if (release === "busy") return BUSY;
  if (release === "aborted") return FAILED;
  // The signal can fire after the slot opens and before the worker starts.
  if (options.signal?.aborted) { release(); return FAILED; }
  try { return await run(kind, bytes, limits, { ...options, sandboxExec }); }
  finally { release(); }
}

function run(kind: Kind, bytes: Buffer, limits: TextLimits, options: RunOptions & { sandboxExec: string }): Promise<TextResult> {
  // UTF-8 JSON needs at most 6 bytes for one UTF-16 unit ("\u0000"), plus the frame.
  const maxStdout = limits.maxChars * 6 + 1024;
  return new Promise<TextResult>((resolve) => {
    let child: ChildProcess;
    try {
      const workerPath = options.workerPath ?? WORKER_PATH;
      const args = workerArgs(workerPath, kind, limits);
      const [command, argv] = limits.sandbox
        ? sandboxed(process.execPath, args, sandboxProfile(workerSandbox(workerPath, options.otool)), options.sandboxExec)
        : [process.execPath, args];
      child = (options.spawn ?? nodeSpawn)(command, argv, {
        // A clean environment: no NODE_OPTIONS, no tokens, no inherited variables.
        env: {}, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
      });
    } catch { resolve(FAILED); return; }
    let outcome: TextResult | null = null;
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (result: TextResult): void => {
      outcome ??= result;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop({ status: "timeout", chars: 0, truncated: false }), limits.timeoutMs);
    const unwatch = child.pid ? watchMemory(child.pid, limits.maxMemoryMb, () => stop(FAILED)) : () => {};
    const abort = (): void => stop(FAILED);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxStdout) stop(FAILED);
      else chunks.push(chunk);
    });
    // The worker can exit before it reads all input. That is a result, not a server error.
    child.stdin?.on("error", () => {});
    child.on("error", () => stop(FAILED));
    child.on("close", (code) => {
      clearTimeout(timer);
      unwatch();
      options.signal?.removeEventListener("abort", abort);
      if (outcome) { resolve(outcome); return; }
      resolve(code === 0 ? parse(Buffer.concat(chunks).toString("utf8"), limits.maxChars) : FAILED);
    });
    child.stdin?.end(bytes);
  });
}

function parse(output: string, maxChars: number): TextResult {
  try {
    const value = JSON.parse(output) as { ok?: unknown; text?: unknown; truncated?: unknown };
    if (value.ok !== true || typeof value.text !== "string") return { status: "failed", chars: 0, truncated: false };
    // The worker already cuts the text. Check again here.
    const truncated = value.truncated === true || value.text.length > maxChars;
    const text = value.text.length > maxChars ? value.text.slice(0, maxChars) : value.text;
    return { status: "ok", chars: text.length, truncated, text };
  } catch {
    return { status: "failed", chars: 0, truncated: false };
  }
}
