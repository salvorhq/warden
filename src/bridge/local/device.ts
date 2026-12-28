/**
 * The private files of the local bridge below <WARDEN_HOME>/bridge, and the daemon lock. Every read refuses a symbolic
 * link, a file of another user and a file that others can open. An error names the file by its role and never holds the
 * content, so no token reaches a terminal or a log.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { privateWrite } from "../../token-files.js";
import { parseBridgeToken, validDeviceLabel } from "../validate.js";

export interface BridgeFiles { dir: string; device: string; policy: string; paused: string; disconnecting: string; generation: string; status: string; lock: string; pairLock: string; beeper: string; beeperKey: string }
export function bridgeFiles(home: string): BridgeFiles {
  const dir = join(home, "bridge");
  return { dir, device: join(dir, "device.json"), policy: join(dir, "policy.json"), paused: join(dir, "paused"), disconnecting: join(dir, "disconnecting"), generation: join(dir, "pause-generation"), status: join(dir, "status.json"), lock: join(dir, "daemon.lock"), pairLock: join(dir, "pair.lock"), beeper: join(dir, "beeper.enc"), beeperKey: join(dir, "beeper-key") };
}

/** A private file that Warden refuses to use. The message is safe to print. */
export class BridgeFileError extends Error {}

/** A lock whose owner runs. Every other lock error proves nothing about the owner. */
export class BridgeBusyError extends BridgeFileError {}

const MAX_FILE = 4 * 1024 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const privateTo = (info: { uid: number; mode: number }) => info.uid === process.getuid!() && (info.mode & 0o077) === 0;

/** False when the folder does not exist. */
function checkDir(files: BridgeFiles): boolean {
  let info;
  try { info = lstatSync(files.dir); }
  catch (error) { if (missing(error)) return false; throw new BridgeFileError("Warden cannot read the bridge folder."); }
  if (!info.isDirectory() || !privateTo(info)) throw new BridgeFileError("The bridge folder must be a real folder of this user with mode 0700.");
  return true;
}

/** The content of one private file, or null when it does not exist. `role` names it in an error. */
export function readPrivate(files: BridgeFiles, path: string, role: string): string | null {
  if (!checkDir(files)) return null;
  let fd: number;
  // O_NOFOLLOW refuses a link, and the checks run on the open file, so nobody can swap it in between.
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (missing(error)) return null; throw new BridgeFileError(`Warden cannot read the ${role} file. It must be a real file of this user.`); }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !privateTo(info)) throw new BridgeFileError(`The ${role} file must belong to this user and use mode 0600.`);
    if (info.size > MAX_FILE) throw new BridgeFileError(`The ${role} file is too large.`);
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/** Mode 0600 from the first byte, then an atomic rename. */
export function writePrivate(files: BridgeFiles, path: string, content: string): void {
  if (!checkDir(files)) mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  checkDir(files);
  privateWrite(path, content);
}

/* ---------- The server ---------- */

export const PRODUCTION_ORIGIN = "https://app.salvorsecurity.com";
export const STAGING_ORIGIN = "https://staging.salvorsecurity.com";

/** The exact origin of Hosted Warden, or an error. `staging` comes from the configuration of the owner, never from the server. */
export function bridgeOrigin(value: string, staging: boolean): string {
  const allowed = staging ? [PRODUCTION_ORIGIN, STAGING_ORIGIN] : [PRODUCTION_ORIGIN];
  // The URL parser drops a default port, a path "/" and an empty query. Compare the text too, so only the plain form passes.
  if (!allowed.some((origin) => value === origin || value === `${origin}/`)) throw new BridgeFileError(`The bridge connects only to ${allowed.join(" or ")}.`);
  return new URL(value).origin;
}

/* ---------- The paired device ---------- */

export interface BridgeDevice { origin: string; tenantId: string; deviceId: string; label: string; token: string }

/** The saved device, or null. A file with another shape fails closed. `staging`: the owner turned the staging server on. */
export function loadDevice(files: BridgeFiles, staging: boolean): BridgeDevice | null {
  const text = readPrivate(files, files.device, "bridge device");
  if (text === null) return null;
  const bad = () => new BridgeFileError("The bridge device file is not valid. Run warden bridge disconnect --local-only, then pair again.");
  let value: Record<string, unknown>;
  try { value = JSON.parse(text) as Record<string, unknown>; } catch { throw bad(); }
  if (!value || typeof value !== "object" || value["version"] !== 1) throw bad();
  const { origin, tenantId, deviceId, label, token } = value;
  const ids = parseBridgeToken(token);
  if (!ids || ids.tenantId !== tenantId || ids.deviceId !== deviceId || !validDeviceLabel(label) || typeof origin !== "string") throw bad();
  return { origin: bridgeOrigin(origin, staging), ...ids, label, token: token as string };
}

export const PAIRED_ALREADY = "This Mac is paired already. Run warden bridge disconnect first.";

/** Saves a new pair. It never replaces a device file: the link of the complete file fails when one is there. */
export function saveDevice(files: BridgeFiles, device: BridgeDevice): void {
  const { origin, tenantId, deviceId, label, token } = device;
  const complete = `${files.device}.${randomBytes(16).toString("hex")}`;
  try {
    writePrivate(files, complete, `${JSON.stringify({ version: 1, origin, tenantId, deviceId, label, token }, null, 2)}\n`);
    linkSync(complete, files.device);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new BridgeFileError(PAIRED_ALREADY);
    throw error;
  } finally { rmSync(complete, { force: true }); }
}

/** Removes the credentials and the local status. The chat policy, the Beeper connection, the pause flag of the owner and the pause generation stay. */
export function removeDevice(files: BridgeFiles): void {
  if (!checkDir(files)) return;
  rmSync(files.device, { force: true });
  rmSync(files.status, { force: true });
}

/** True when a device file exists, also one that Warden cannot read. */
export function deviceExists(files: BridgeFiles): boolean {
  if (!checkDir(files)) return false;
  try { lstatSync(files.device); return true; } catch (error) { if (missing(error)) return false; throw new BridgeFileError("Warden cannot read the bridge device file."); }
}

/* ---------- The locks ---------- */

interface Owner { pid: number; started: string; nonce: string }

/** The start time of a process, or null when it does not run. A reused process ID has another start time. */
export function processStart(pid: number): string | null {
  try {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, env: { LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch (error) {
    // ps exits with 1 when there is no such process. Any other failure proves nothing, so the lock stays.
    if ((error as { status?: number | null }).status === 1) return null;
    throw new BridgeFileError("Warden cannot check the bridge process.");
  }
}

function readOwner(files: BridgeFiles, path = files.lock): Owner | null {
  const text = readPrivate(files, path, "bridge lock");
  if (text === null) return null;
  try {
    const { pid, started, nonce } = JSON.parse(text) as Partial<Owner>;
    if (Number.isSafeInteger(pid) && pid! > 1 && typeof started === "string" && typeof nonce === "string") return { pid: pid!, started, nonce };
  } catch { /* It is not a lock of this version. */ }
  throw new BridgeFileError(`The bridge lock file is not valid. Make sure that no warden bridge process runs, then delete bridge/${basename(path)}.`);
}

/** The process ID of the daemon that runs now, or null. A lock that a dead process left counts as null. */
export function runningDaemon(files: BridgeFiles, startOf = processStart): number | null {
  const owner = readOwner(files);
  return owner && startOf(owner.pid) === owner.started ? owner.pid : null;
}

export interface BridgeLock { held(): boolean; release(): void }

/** Takes the one daemon lock, or throws. */
export function takeLock(files: BridgeFiles, startOf = processStart): BridgeLock {
  return acquire(files, files.lock, "The bridge runs already. Use warden bridge status.", startOf);
}

/** Only one command at a time uses the credentials: pair, disconnect, and start until it has the daemon lock. A resume takes it to end the pause of a disconnect command. */
export function takePairLock(files: BridgeFiles, startOf = processStart): BridgeLock {
  return acquire(files, files.pairLock, "Another warden bridge pair, start or disconnect command runs. Try again when it ends.", startOf);
}

const LOCK_ATTEMPTS = 100;
const LOCK_WAIT_MS = 20;

/** Only the lock of a process that is proven dead is removed, and only by the one process that holds the recovery file. */
function acquire(files: BridgeFiles, path: string, busy: string, startOf: (pid: number) => string | null): BridgeLock {
  const started = startOf(process.pid);
  if (!started) throw new BridgeFileError("Warden cannot check the bridge process.");
  const mine: Owner = { pid: process.pid, started, nonce: randomBytes(16).toString("hex") };
  const own = `${path}.${mine.nonce}`;
  const recovery = `${path}.recovery`;
  // A link of a complete file is atomic: nobody ever reads a half-written lock.
  writePrivate(files, own, JSON.stringify(mine));
  const link = (to: string): boolean => {
    try { linkSync(own, to); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw new BridgeFileError("Warden cannot create the bridge lock."); }
  };
  /** True when the owner is dead. No lock gives false: the next attempt can take it. A live owner throws. */
  const stale = (): boolean => {
    const owner = readOwner(files, path);
    if (owner && startOf(owner.pid) === owner.started) throw new BridgeBusyError(busy);
    return owner !== null;
  };
  try {
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
      if (link(path)) {
        const held = () => { try { return readOwner(files, path)?.nonce === mine.nonce; } catch { return false; } };
        return { held, release: () => { if (held()) rmSync(path, { force: true }); } };
      }
      if (!stale()) continue;
      if (!link(recovery)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS); continue; }
      // Nobody else removes a stale lock now, so the lock that this check reads is the lock that goes away.
      try { if (stale()) rmSync(path); } finally { rmSync(recovery, { force: true }); }
    }
    // A process that died during a recovery leaves its file. No process can remove that file safely, so the owner does it.
    throw new BridgeFileError(`Another process holds the bridge lock. Try again. If no warden bridge process runs, delete bridge/${basename(recovery)}.`);
  } finally { rmSync(own, { force: true }); }
}
