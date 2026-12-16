import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { localPaths } from "../ports/paths.js";
import { assertLiveDbAllowed, type LiveDbGuard } from "../live-db-guard.js";

/**
 * the local key for the memory content HMAC. A plain SHA-256 of a short secret (a PIN) can be brute-forced,
 * so the rows and the audit entries hold HMAC-SHA256(key, content). The key never leaves this file.
 */
export const MEMORY_HMAC_KEY_FILE = "memory-hmac.key";
const KEY_BYTES = 32;

/** The default home is for the process edge only (the CLI). Library code passes `paths.memory.hmacKey`. */
export const memoryHmacKeyPath = (home = localPaths().home) => join(home, MEMORY_HMAC_KEY_FILE);

export const contentHmac = (key: Buffer, text: string) => createHmac("sha256", key).update(text, "utf8").digest("hex");

export const TMUTIL = "/usr/bin/tmutil";

/** Runs tmutil. It throws on a failure or a timeout. Tests pass a fake. */
export type TmutilRunner = (file: string, args: string[], options: { timeout: number }) => void;

export interface BackupExclusion {
  run?: TmutilRunner;
  platform?: NodeJS.Platform;
  /** Whether tmutil exists. The default checks /usr/bin/tmutil. */
  hasTmutil?: () => boolean;
  warn?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
}

const defaultTmutil: TmutilRunner = (file, args, options) => {
  execFileSync(file, args, { timeout: options.timeout, stdio: "ignore" });
};

/**
 * keep `path` out of Time Machine backups with a sticky per-file exclusion (tmutil addexclusion, no -p).
 * Best effort: no shell, a 5-second limit, and a failure only logs a warning. Skipped off macOS, without tmutil,
 * and under a test run with the real tmutil. Returns true when tmutil set the exclusion.
 */
export function excludeFromTimeMachine(path: string, opts: BackupExclusion = {}): boolean {
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? ((m: string) => console.error(m));
  if ((opts.platform ?? process.platform) !== "darwin") return false;
  if (!(opts.hasTmutil ?? (() => existsSync(TMUTIL)))()) return false;
  // Tests never run the real tmutil.
  if (!opts.run && (env.VITEST || env.NODE_ENV === "test")) return false;
  try {
    (opts.run ?? defaultTmutil)(TMUTIL, ["addexclusion", path], { timeout: 5000 });
    return true;
  } catch (error) {
    warn(`warning: could not exclude ${path} from Time Machine (${(error as Error).message.split("\n")[0]}). ` +
      `Run: tmutil addexclusion ${path}`);
    return false;
  }
}

/** Exclude an existing memory HMAC key from Time Machine. For setup and "warden memory install". */
export function protectMemoryKey(path = memoryHmacKeyPath(), opts: BackupExclusion = {}): boolean {
  return existsSync(path) && excludeFromTimeMachine(path, opts);
}

/** Read the key with no symlink follow. Refuse a file that is not ours, not 0600 or not 32 bytes. */
function readKey(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`The memory HMAC key ${path} is not a regular file.`);
    if (process.getuid && st.uid !== process.getuid()) throw new Error(`The memory HMAC key ${path} has the wrong owner. Warden refuses it.`);
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`The memory HMAC key ${path} has mode ${(st.mode & 0o777).toString(8)}. Warden needs 600. Run: chmod 600 ${path}`);
    }
    if (st.size !== KEY_BYTES) throw new Error(`The memory HMAC key ${path} must be ${KEY_BYTES} bytes, not ${st.size}.`);
    const key = Buffer.alloc(KEY_BYTES);
    if (readSync(fd, key, 0, KEY_BYTES, 0) !== KEY_BYTES) throw new Error(`The memory HMAC key ${path} is short.`);
    return key;
  } finally {
    closeSync(fd);
  }
}

/**
 * Load the key, or create it on first use. The new key goes to a temp file (O_EXCL, 0600) and then a hard link
 * puts it in place. The link fails when the file exists, so two watchers never write two keys, and no reader
 * sees a half-written key. A new key is excluded from Time Machine.
 */
export function loadMemoryHmacKey(path = memoryHmacKeyPath(), guard?: LiveDbGuard, backup?: BackupExclusion): Buffer {
  assertLiveDbAllowed(path, guard, "memory HMAC key");
  try {
    return readKey(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.${MEMORY_HMAC_KEY_FILE}.${process.pid}.${randomBytes(6).toString("hex")}`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, randomBytes(KEY_BYTES));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  let created = false;
  try {
    linkSync(temp, path);
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    unlinkSync(temp);
  }
  const key = readKey(path);
  if (created) excludeFromTimeMachine(path, backup);
  return key;
}

/**
 * encrypt a forget pattern so that later captures can remove the same text. The key is derived from the memory
 * HMAC key, so the database alone does not hold the pattern. AES-256-GCM, a random 12-byte IV for each pattern.
 */
export function suppressionCipher(key: Buffer): { encrypt(text: string): string; decrypt(sealed: string): string } {
  const derived = createHmac("sha256", key).update("warden-memory-suppression-v1").digest();
  return {
    encrypt(text) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", derived, iv);
      const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return `v1:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")}`;
    },
    decrypt(sealed) {
      if (!sealed.startsWith("v1:")) throw new Error("unknown suppression format");
      const raw = Buffer.from(sealed.slice(3), "base64");
      const decipher = createDecipheriv("aes-256-gcm", derived, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}
