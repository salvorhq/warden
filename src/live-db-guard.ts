import { lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const LIVE_DB_OVERRIDE = "WARDEN_ALLOW_LIVE_DB";

/** Inputs for the live database guard. Tests inject all three, so they never touch the real home. */
export interface LiveDbGuard {
  env?: NodeJS.ProcessEnv;
  /** The owner's real home. The default reads the account record, not HOME, because tests fake HOME. */
  realHome?: string;
  /** The file of the running code. The default is this module (src/ or dist/). */
  codePath?: string;
}

/** Resolve symlinks for the path, or for its nearest existing folder when the file does not exist yet. */
function real(path: string): string {
  let head = resolve(path);
  let tail = "";
  let out = head;
  for (;;) {
    try {
      out = join(realpathSync.native(head), tail);
      break;
    } catch {
      const parent = dirname(head);
      if (parent === head) break;
      tail = join(basename(head), tail);
      head = parent;
    }
  }
  return out;
}

/** The real path, in lower case on macOS: APFS is case-insensitive by default. */
const canonical = (path: string) => (process.platform === "darwin" ? real(path).toLowerCase() : real(path));

const under = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The root of the linked git worktree (or submodule) that holds `path`, or null. Walk up from the real path to the
 * first `.git` entry: a folder is a normal checkout, a file ("gitdir: ...") is a linked worktree.
 */
export function linkedWorktree(path: string): string | null {
  for (let dir = dirname(real(path)); ; dir = dirname(dir)) {
    try {
      const st = lstatSync(join(dir, ".git"));
      if (st.isDirectory()) return null;
      if (st.isFile()) return dir;
    } catch {
      // No .git here. Look in the parent.
    }
    if (dirname(dir) === dir) return null;
  }
}

/**
 * Return why Warden must not open `path`, or null. Warden refuses every file in the live home
 * (~/.config/warden/: warden.db, the memory HMAC key and the rest) under a test runner, from code in ~/dev/wt/
 * or /tmp/, and from code in any linked git worktree, unless WARDEN_ALLOW_LIVE_DB=1. The live install is a
 * normal checkout (a .git folder) outside those folders and is not affected.
 */
export function liveDbRefusal(path: string, guard: LiveDbGuard = {}): string | null {
  if (path === ":memory:") return null;
  const env = guard.env ?? process.env;
  if (env[LIVE_DB_OVERRIDE] === "1") return null;
  const realHome = guard.realHome ?? userInfo().homedir;
  if (!under(canonical(path), canonical(join(realHome, ".config", "warden")))) return null;
  if (env.VITEST || env.NODE_ENV === "test") return "a test run";
  const codePath = guard.codePath ?? fileURLToPath(import.meta.url);
  const scratch = [join(realHome, "dev", "wt"), "/tmp", "/private/tmp"].map(canonical);
  if (scratch.some((root) => under(canonical(codePath), root))) return `code in ${codePath}`;
  const worktree = linkedWorktree(codePath);
  if (worktree) return `code in the linked git worktree ${worktree}`;
  return null;
}

/** Throw when `path` is a live Warden file that this run must not open. `what` names the file in the error. */
export function assertLiveDbAllowed(path: string, guard: LiveDbGuard = {}, what = "database"): void {
  const reason = liveDbRefusal(path, guard);
  if (reason) {
    throw new Error(`Refusing to open the live Warden ${what} ${resolve(path)} from ${reason}. ` +
      `Use a temp WARDEN_HOME, or set ${LIVE_DB_OVERRIDE}=1 if you really mean the live ${what}.`);
  }
}
