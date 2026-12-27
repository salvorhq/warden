/** A lock file with the process that holds it. A lock of a process that is proven dead goes away. Every other lock stays. */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { linkSync, rmSync } from "node:fs";

export interface LockOwner { pid: number; started: string; nonce: string }
/** "replaced": another process has the lock now. "unreadable": nothing proves who has it, also when the file is `gone`. `error` says why. */
export type LockCheck = { state: "held" | "replaced" } | { state: "unreadable"; error: Error; gone?: true };
export interface ProcessLock {
  readonly nonce: string;
  check(): LockCheck;
  /** The same as check, but it tries again a few times after a read error, because such an error can pass. */
  confirm(): LockCheck;
  /**
   * It throws when it cannot confirm that this process no longer has the lock. The lock then stays until this process ends.
   * `last` runs before the lock goes away, and gets the result of the last check. With "held", the lock still protects its work.
   */
  release(last?: (state: LockCheck["state"]) => void): void;
}

/** The start time of a process, or null when it does not run. A reused process ID has another start time. */
export function processStart(pid: number): string | null {
  try {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, env: { LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch (error) {
    // ps exits with 1 when there is no such process. Any other failure proves nothing, so the lock stays.
    if ((error as { status?: number | null }).status === 1) return null;
    throw new Error("Warden cannot check the process of a lock.", { cause: error });
  }
}

/** The owner in the text of a lock file, or null when the text is no lock of this version. */
export function parseOwner(text: string): LockOwner | null {
  try {
    const { pid, started, nonce } = JSON.parse(text) as Partial<LockOwner>;
    if (Number.isSafeInteger(pid) && pid! > 1 && typeof started === "string" && typeof nonce === "string") return { pid: pid!, started, nonce };
  } catch { /* It is not a lock of this version. */ }
  return null;
}

export interface LockFile {
  path: string;
  startOf(pid: number): string | null;
  /** The owner in a lock file. null: no file. A file that is not a lock throws. */
  read(path: string): LockOwner | null;
  /** Writes a complete private file. */
  write(path: string, content: string): void;
  /** The error for a lock whose owner runs. */
  busy(): Error;
  /** Each other error. `cause`: the error of the system. `lasting`: a new attempt meets the same problem, so only the owner can repair it. */
  fail(message: string, cause?: unknown, lasting?: boolean): Error;
  /** The name of a lock file for the owner. */
  shown(path: string): string;
}

/** Releases a lock after work that failed, and gives the error of the work. The text of a failed release joins it, so neither hides the other. */
export function releaseAfter(lock: Pick<ProcessLock, "release">, error: unknown): unknown {
  try { lock.release(); }
  catch (failure) { if (!(error instanceof Error)) return failure; error.message += ` ${(failure as Error).message}`; }
  return error;
}

/** Runs `work`, then releases the lock in each case. A release that fails is always an error. */
export async function holdLock<T>(lock: Pick<ProcessLock, "release">, work: () => T | Promise<T>): Promise<T> {
  let result: T;
  try { result = await work(); } catch (error) { throw releaseAfter(lock, error); }
  lock.release();
  return result;
}

const LOCK_ATTEMPTS = 100;
const LOCK_WAIT_MS = 20;
/** How often confirm reads the lock. */
const CONFIRM_ATTEMPTS = 5;
const wait = () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS); };

/** Only the lock of a process that is proven dead is removed, and only by the one process that holds the recovery file. */
export function acquireLock({ path, startOf, read, write, busy, fail, shown }: LockFile): ProcessLock {
  const started = startOf(process.pid);
  if (!started) throw fail("Warden cannot check its own process.");
  const mine: LockOwner = { pid: process.pid, started, nonce: randomBytes(16).toString("hex") };
  const own = `${path}.${mine.nonce}`;
  const recovery = `${path}.recovery`;
  // A link of a complete file is atomic: nobody ever reads a half-written lock.
  write(own, JSON.stringify(mine));
  const link = (to: string): boolean => {
    try { linkSync(own, to); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw fail(`Warden cannot create the lock ${shown(path)}.`, error); }
  };
  /** True when the owner is dead. No lock gives false: the next attempt can take it. A live owner throws. */
  const stale = (): boolean => {
    const owner = read(path);
    if (owner && startOf(owner.pid) === owner.started) throw busy();
    return owner !== null;
  };
  try {
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
      if (link(path)) {
        const check = (): LockCheck => {
          try {
            const owner = read(path);
            if (!owner) return { state: "unreadable", error: fail(`The lock ${shown(path)} is gone.`), gone: true };
            return { state: owner.nonce === mine.nonce ? "held" : "replaced" };
          } catch (error) { return { state: "unreadable", error: error as Error }; }
        };
        const confirm = (): LockCheck => {
          let now = check();
          for (let left = CONFIRM_ATTEMPTS - 1; left > 0 && now.state === "unreadable" && !now.gone; left--) { wait(); now = check(); }
          return now;
        };
        const release = (last?: (state: LockCheck["state"]) => void): void => {
          const now = confirm();
          last?.(now.state);
          if (now.state === "held") rmSync(path, { force: true });
          else if (now.state === "unreadable" && !now.gone) throw fail(`Warden cannot release the lock ${shown(path)}. ${now.error.message}`, now.error);
        };
        return { nonce: mine.nonce, check, confirm, release };
      }
      if (!stale()) continue;
      if (!link(recovery)) { wait(); continue; }
      // Nobody else removes a stale lock now, so the lock that this check reads is the lock that goes away.
      try { if (stale()) rmSync(path); } finally { rmSync(recovery, { force: true }); }
    }
    // A process that died during a recovery leaves its file. No process can remove that file safely, so the owner does it.
    const left = read(recovery);
    if (left && startOf(left.pid) !== left.started) throw fail(`A process that ended left a file of the lock. Make sure that no other warden command runs, then delete ${shown(recovery)}.`, undefined, true);
    throw fail(`Another process holds the lock. Try again. If no other warden command runs, delete ${shown(recovery)}.`);
  } finally { rmSync(own, { force: true }); }
}
