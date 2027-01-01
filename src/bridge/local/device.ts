/**
 * The private files of the local bridge below <WARDEN_HOME>/bridge, and the daemon lock. Every read refuses a symbolic
 * link, a file of another user and a file that others can open. An error names the file by its role and never holds the
 * content, so no token reaches a terminal or a log.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { acquireLock, parseOwner, processStart as startOfProcess, type LockOwner, type ProcessLock } from "../../process-lock.js";
import { privateWrite, privateWriteKept } from "../../token-files.js";
import { BRIDGE_ID, parseBridgeToken, validDeviceLabel } from "../validate.js";

export interface BridgeFiles { dir: string; device: string; policy: string; paused: string; disconnecting: string; generation: string; serverPause: string; status: string; revoked: string; replaced: string; replacedFallback: string; service: string; writeCheck: string; lock: string; pairLock: string; serviceLock: string; beeper: string; beeperKey: string; beeperWrites: string; beeperLocalWrites: string }
export function bridgeFiles(home: string): BridgeFiles {
  const dir = join(home, "bridge");
  return { dir, device: join(dir, "device.json"), policy: join(dir, "policy.json"), paused: join(dir, "paused"), disconnecting: join(dir, "disconnecting"), generation: join(dir, "pause-generation"), serverPause: join(dir, "server-pause"), status: join(dir, "status.json"), revoked: join(dir, "revoked"), replaced: join(dir, "replaced"), replacedFallback: join(dir, "replaced.fallback"), service: join(dir, "service.json"), writeCheck: join(dir, "write-check"), lock: join(dir, "daemon.lock"), pairLock: join(dir, "pair.lock"), serviceLock: join(dir, "service.lock"), beeper: join(dir, "beeper.enc"), beeperKey: join(dir, "beeper-key"), beeperWrites: join(dir, "beeper-writes.json"), beeperLocalWrites: join(dir, "beeper-local-writes.json") };
}

/** The marker of one pair: bridge/revoked.<key> or bridge/replaced.<key>. The key is a pair ID, or the device ID of a pair without one. */
const PAIR_MARKER = /^(revoked|replaced)\.(?:[a-f0-9]{24}|[a-f0-9]{32})$/;
const PAIR_ID = /^[a-f0-9]{24}$/;

/** True for each name that Warden itself writes in the bridge folder, also for the temporary files that a stopped process left. */
export function isBridgeFile(name: string): boolean {
  const base = name.replace(/\.[a-f0-9]{16}\.tmp$/, "").replace(/^(device\.json|(?:daemon|pair|service)\.lock)\.[a-f0-9]{32}$/, "$1").replace(/\.lock\.recovery$/, ".lock");
  const { dir: _, ...files } = bridgeFiles("/");
  return PAIR_MARKER.test(name) || Object.values(files).some((path) => basename(path) === base);
}

/** True for the device file, and for each complete or partial copy of it that an interrupted pair leaves. Each one can hold the token. */
export const isTokenFile = (name: string): boolean => /^device\.json(\.[a-f0-9]{32})?(\.[a-f0-9]{16}\.tmp)?$/.test(name);

/** The names of the files that can hold the token, the device file last. So after an error in between, this Mac still counts as paired. */
function tokenFiles(files: BridgeFiles): string[] {
  try { return readdirSync(files.dir).filter(isTokenFile).sort((a, b) => b.length - a.length); }
  catch (error) { if (missing(error)) return []; throw unreadable("Warden cannot read the bridge folder.", error); }
}

/** True when an interrupted pair left a copy of the token. */
export const hasTokenCopies = (files: BridgeFiles): boolean => tokenFiles(files).some((name) => name !== basename(files.device));

/** True when a file can hold the token: the device file, or a copy of it. */
export const hasTokenFiles = (files: BridgeFiles): boolean => tokenFiles(files).length > 0;

/** A private file that Warden refuses to use. The message is safe to print. */
export class BridgeFileError extends Error {}

/** A problem that a new start cannot repair, such as a damaged file or a wrong mode. Only the owner can. */
export class BridgeSetupError extends BridgeFileError {}

const LASTING = ["EACCES", "EPERM", "EROFS", "ELOOP", "ENOTDIR", "EISDIR"];
/** True when the error, or a cause of it, is an error of the system that a new start meets again. A full disk or too many open files can pass. */
export function isLasting(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let next = error; next instanceof Error && !seen.has(next); next = next.cause) {
    if (LASTING.includes((next as NodeJS.ErrnoException).code ?? "")) return true;
    seen.add(next);
  }
  return false;
}
const unreadable = (message: string, cause: unknown): BridgeFileError => new (isLasting(cause) ? BridgeSetupError : BridgeFileError)(message, { cause });

/** A lock whose owner runs. Every other lock error proves nothing about the owner. */
export class BridgeBusyError extends BridgeFileError {}

const MAX_FILE = 4 * 1024 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const privateTo = (info: { uid: number; mode: number }) => info.uid === process.getuid!() && (info.mode & 0o077) === 0;

/** False when the folder does not exist. */
function checkDir(files: BridgeFiles): boolean {
  let info;
  try { info = lstatSync(files.dir); }
  catch (error) { if (missing(error)) return false; throw unreadable("Warden cannot read the bridge folder.", error); }
  if (!info.isDirectory() || !privateTo(info)) throw new BridgeSetupError("The bridge folder must be a real folder of this user with mode 0700.");
  return true;
}

/** The content of one private file, or null when it does not exist. `role` names it in an error. */
export function readPrivate(files: BridgeFiles, path: string, role: string): string | null {
  if (!checkDir(files)) return null;
  let fd: number;
  // O_NOFOLLOW refuses a link, and the checks run on the open file, so nobody can swap it in between.
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (missing(error)) return null; throw unreadable(`Warden cannot read the ${role} file. It must be a real file of this user.`, error); }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !privateTo(info)) throw new BridgeSetupError(`The ${role} file must belong to this user and use mode 0600.`);
    if (info.size > MAX_FILE) throw new BridgeSetupError(`The ${role} file is too large.`);
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/** Mode 0600 from the first byte, then an atomic rename. */
export function writePrivate(files: BridgeFiles, path: string, content: string, write = privateWrite): void {
  if (!checkDir(files)) mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  checkDir(files);
  write(path, content);
}

/* ---------- The server ---------- */

export const PRODUCTION_ORIGIN = "https://app.salvorsecurity.com";
export const STAGING_ORIGIN = "https://staging.salvorsecurity.com";

/** The exact origin of Hosted Warden, or an error. `staging` comes from the configuration of the owner, never from the server. */
export function bridgeOrigin(value: string, staging: boolean): string {
  const allowed = staging ? [PRODUCTION_ORIGIN, STAGING_ORIGIN] : [PRODUCTION_ORIGIN];
  // The URL parser drops a default port, a path "/" and an empty query. Compare the text too, so only the plain form passes.
  if (!allowed.some((origin) => value === origin || value === `${origin}/`)) throw new BridgeSetupError(`The bridge connects only to ${allowed.join(" or ")}.`);
  return new URL(value).origin;
}

/* ---------- The paired device ---------- */

/** `pairId`: a random name of this pair, which is no secret. A pair from an earlier version has none. */
export interface BridgeDevice { origin: string; tenantId: string; deviceId: string; label: string; token: string; pairId?: string }
/** What names one pair. */
export type BridgePair = Pick<BridgeDevice, "deviceId" | "pairId">;

export const newPairId = (): string => randomBytes(12).toString("hex");

/** The saved device, or null. A file with another shape fails closed. `staging`: the owner turned the staging server on. */
export function loadDevice(files: BridgeFiles, staging: boolean): BridgeDevice | null {
  const text = readPrivate(files, files.device, "bridge device");
  if (text === null) return null;
  const bad = () => new BridgeSetupError("The bridge device file is not valid. Run warden bridge disconnect --local-only, then pair again.");
  let value: Record<string, unknown>;
  try { value = JSON.parse(text) as Record<string, unknown>; } catch { throw bad(); }
  if (!value || typeof value !== "object" || value["version"] !== 1) throw bad();
  const { origin, tenantId, deviceId, label, token, pairId } = value;
  const ids = parseBridgeToken(token);
  if (!ids || ids.tenantId !== tenantId || ids.deviceId !== deviceId || !validDeviceLabel(label) || typeof origin !== "string") throw bad();
  // The pair ID becomes a part of a path.
  if (pairId !== undefined && (typeof pairId !== "string" || !PAIR_ID.test(pairId))) throw bad();
  return { origin: bridgeOrigin(origin, staging), ...ids, label, token: token as string, ...(pairId === undefined ? {} : { pairId }) };
}

export const PAIRED_ALREADY = "This Mac is paired already. Run warden bridge disconnect first.";

/** Saves a new pair, and ends the revocation and the replacement of an earlier one. It never replaces a device file: the link of the complete file fails when one is there. */
export function saveDevice(files: BridgeFiles, device: BridgeDevice): void {
  const { origin, tenantId, deviceId, label, token, pairId } = device;
  const complete = `${files.device}.${randomBytes(16).toString("hex")}`;
  try {
    writePrivate(files, complete, `${JSON.stringify({ version: 1, origin, tenantId, deviceId, label, token, pairId }, null, 2)}\n`);
    linkSync(complete, files.device);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new BridgeFileError(PAIRED_ALREADY);
    throw error;
  } finally { rmSync(complete, { force: true }); }
  clearEnds(files);
}

/**
 * Hosted Warden ended the use of this device. The status is only a diagnostic, so this record has its own file. It stays
 * until a new device is saved or a disconnect is complete, and the background service never connects with this device.
 */
export function saveRevoked(files: BridgeFiles, deviceId: string): void { saveEnd(files, files.revoked, deviceId); }

/**
 * Another process uses this device now. This record keeps the background service from a new connection, until the owner starts the
 * bridge again. It has its own file, so the end of a replacement can never remove a revocation. After an error, the temporary file
 * is the record. When not even that file is there, an empty fallback file is the record. It throws only when no file proves the replacement.
 */
export function saveReplaced(files: BridgeFiles, deviceId: string): void {
  try { saveEnd(files, files.replaced, deviceId); }
  catch { if (!unfinished(files, files.replaced).length) closeSync(openSync(files.replacedFallback, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)); }
}

/**
 * The background service calls this before it connects. It does the steps of a record with a file that has no meaning: a new file, a
 * write that reaches the disk, a rename and a removal. When one of them fails, Warden can also fail to record a revocation or a
 * replacement, so the service must not connect. The error is always one for the owner, so launchd does not repeat the start.
 * The caller holds the daemon lock.
 */
export function checkRecordWrite(files: BridgeFiles): void {
  const temporary = `${files.writeCheck}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, `${JSON.stringify({ version: 1, check: "write" })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, files.writeCheck);
    rmSync(files.writeCheck);
  } catch (cause) {
    try { rmSync(temporary, { force: true }); } catch { /* The file has no meaning, and an uninstall knows its name. */ }
    throw new BridgeSetupError("Warden cannot write in the bridge folder, so the bridge service does not connect. Without a write, Warden cannot save that Hosted Warden revoked or replaced this Mac. Make sure that the disk is not full and that you can write in the bridge folder.", { cause });
  }
}

/** After an error, the temporary file stays, because it stops the background service as the complete record does. */
const saveEnd = (files: BridgeFiles, path: string, deviceId: string): void => writePrivate(files, path, `${JSON.stringify({ version: 1, deviceId })}\n`, privateWriteKept);

/** The temporary files of one record, and the fallback of a replacement. An error or a stop before the rename leaves one, and its name alone proves the decision. */
function unfinished(files: BridgeFiles, path: string): string[] {
  if (!checkDir(files)) return [];
  const temporary = new RegExp(`^${basename(path)}\\.[a-f0-9]{16}\\.tmp$`);
  const fallback = path === files.replaced ? basename(files.replacedFallback) : null;
  try { return readdirSync(files.dir).filter((name) => temporary.test(name) || name === fallback).map((name) => join(files.dir, name)); }
  catch (error) { throw unreadable("Warden cannot read the bridge folder.", error); }
}

const markerOf = (files: BridgeFiles, end: "revoked" | "replaced", { deviceId, pairId }: BridgePair): string => `${files[end]}.${pairId ?? deviceId}`;

/**
 * The record of a daemon that cannot prove its lock. The name of the marker is the whole record, and it names only the pair of
 * this daemon, so it never stops a later pair. This reads nothing, because the error of the lock can also stop each other read.
 * False when the marker is not there.
 */
export function markEnd(files: BridgeFiles, end: "revoked" | "replaced", pair: BridgePair): boolean {
  const marker = markerOf(files, end, pair);
  try { closeSync(openSync(marker, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)); return true; } catch { /* A link needs no open file. */ }
  // With too many open files, no lock can be read either. The content of the lock file does not matter here, and it holds no secret.
  try { linkSync(files.lock, marker); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EEXIST"; }
}

/** Each error that is not "missing" throws, because the marker can then be there. */
function marked(files: BridgeFiles, end: "revoked" | "replaced", pair: BridgePair): boolean {
  if (!checkDir(files)) return false;
  try { lstatSync(markerOf(files, end, pair)); return true; } catch (error) { if (missing(error)) return false; throw error; }
}

/** Removes one record, its temporary files and its fallback. */
function clearEnd(files: BridgeFiles, path: string): void {
  for (const file of [...unfinished(files, path), path]) rmSync(file, { force: true });
}

/** Records a confirmed revocation. "removed": the record is not complete, so the token is gone instead. "failed": the token can still be there, and not even a temporary file of the record is. */
export function recordRevoked(files: BridgeFiles, deviceId: string): "saved" | "removed" | "failed" {
  try { saveRevoked(files, deviceId); return "saved"; } catch { /* The token goes instead. */ }
  if (dropRevokedToken(files)) return "removed";
  try { return unfinished(files, files.revoked).length ? "saved" : "failed"; } catch { return "failed"; }
}

/**
 * For a full disk or another failure of saveRevoked: without its token, the device cannot connect again. The removal needs no
 * disk space. When the folder refuses it, an empty file has the same effect. The copies of an interrupted pair go too. The caller
 * holds the daemon lock or the pair lock, so no other command replaces the device. False when a token can still be there.
 */
export function dropRevokedToken(files: BridgeFiles): boolean {
  let names = [basename(files.device)];
  try { names = tokenFiles(files); } catch { /* The last check says whether a copy is still there. */ }
  for (const path of names.map((name) => join(files.dir, name))) {
    try { rmSync(path, { force: true }); continue; } catch { /* The file itself can still be writable. */ }
    try { closeSync(openSync(path, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW)); } catch { /* The last check finds it. */ }
  }
  try { return tokenFiles(files).every((name) => lstatSync(join(files.dir, name)).size === 0); } catch { return false; }
}

/** "replaced": another process uses the device. "unreadable": nothing proves whether Hosted Warden revoked the device. `error` says why, and whether a new start can pass. */
export type Revocation = { state: "revoked" | "replaced" | "active" } | { state: "unreadable"; error: BridgeFileError };

/** The device ID in a record. "": the text is not a record. An ID that no device can have is damage, not the record of another device. */
function endedDevice(text: string): string {
  try {
    const { version, deviceId } = JSON.parse(text) as { version?: unknown; deviceId?: unknown };
    if (version === 1 && typeof deviceId === "string" && BRIDGE_ID.test(deviceId)) return deviceId;
  } catch { /* It is not a record. */ }
  return "";
}

/**
 * Only "active" permits a connection of the background service, and only "revoked" permits the removal of the service. A revocation
 * wins over a replacement. A temporary file or a fallback of a record counts as the record, and so does the marker of this pair.
 */
export function readRevocation(files: BridgeFiles, pair: BridgePair): Revocation {
  const { deviceId } = pair;
  const revoked = readRevoked(files, pair);
  if (revoked.state !== "active") return revoked;
  try {
    // The temporary files come first: a rename between the two reads then still shows the record.
    if (marked(files, "replaced", pair) || unfinished(files, files.replaced).length) return { state: "replaced" };
    const text = readPrivate(files, files.replaced, "bridge replacement");
    if (text === null) return { state: "active" };
    // The name of a damaged record still says what it was.
    return { state: [deviceId, ""].includes(endedDevice(text)) ? "replaced" : "active" };
  } catch (error) { return unproven(error, "replacement"); }
}

/** The revocation alone. A start by the owner uses it, because that start ends a replacement. */
export function readRevoked(files: BridgeFiles, pair: BridgePair): Revocation {
  const { deviceId } = pair;
  let text: string | null;
  try {
    if (marked(files, "revoked", pair) || unfinished(files, files.revoked).length) return { state: "revoked" };
    text = readPrivate(files, files.revoked, "bridge revocation");
  } catch (error) { return unproven(error, "revocation"); }
  if (text === null) return { state: "active" };
  const ended = endedDevice(text);
  if (ended) return { state: ended === deviceId ? "revoked" : "active" };
  return { state: "unreadable", error: new BridgeSetupError("The bridge revocation file is not valid, so the bridge does not connect. Look at this device in Integrations in Hosted Warden. If it is still active, delete bridge/revoked. If not, run warden bridge disconnect, then pair again.") };
}

const unproven = (error: unknown, role: string): Revocation =>
  ({ state: "unreadable", error: error instanceof BridgeFileError ? error : unreadable(`Warden cannot read the bridge ${role} file.`, error) });

/** The owner starts the bridge again, so the replacement of this pair ends. It never touches a file of a revocation. */
export function clearReplaced(files: BridgeFiles, pair: BridgePair): void {
  clearEnd(files, files.replaced);
  rmSync(markerOf(files, "replaced", pair), { force: true });
}

/** Removes each record of a revocation and of a replacement, and the markers of all pairs. */
function clearEnds(files: BridgeFiles): void {
  clearEnd(files, files.revoked);
  clearEnd(files, files.replaced);
  if (!checkDir(files)) return;
  let names: string[];
  try { names = readdirSync(files.dir); } catch (error) { throw unreadable("Warden cannot read the bridge folder.", error); }
  for (const name of names) if (PAIR_MARKER.test(name)) rmSync(join(files.dir, name), { force: true });
}

/* ---------- The installed service ---------- */

/** The two files that a service starts: the Node executable and the entry of the Warden command. */
export interface BridgeProgram { node: string; cli: string }
/**
 * The background service of this Warden folder. A later command can run with another WARDEN_SERVICE_PREFIX, or with another
 * version of Node. It holds no token. "installing": a pair saved it before its first change of the service. After a crash of
 * that pair, the record still names the service.
 */
export interface ServiceRecord {
  label: string; generation: string; state: "installing" | "installed";
  /** The programs that the service can start. During an installation, the ones of the service before it are here too. */
  programs: BridgeProgram[];
}

export function saveServiceRecord(files: BridgeFiles, { label, generation, state, programs }: ServiceRecord): void {
  writePrivate(files, files.service, `${JSON.stringify({ version: 1, label, generation, state, programs })}\n`);
}

/** After an installation that failed and left nothing: the record is the one from before it. */
export function restoreServiceRecord(files: BridgeFiles, record: ServiceRecord | null): void {
  if (record) saveServiceRecord(files, record); else rmSync(files.service, { force: true });
}

const isProgram = (value: unknown): value is BridgeProgram => {
  const { node, cli } = (value ?? {}) as Partial<Record<string, unknown>>;
  return typeof node === "string" && isAbsolute(node) && typeof cli === "string" && isAbsolute(cli);
};

/** null: no pair recorded a service. A record that nobody can read throws, because a service with another name can then exist. */
export function loadServiceRecord(files: BridgeFiles): ServiceRecord | null {
  const text = readPrivate(files, files.service, "bridge service record");
  if (text === null) return null;
  try {
    const { version, label, generation, state, programs } = JSON.parse(text) as Record<string, unknown>;
    // The label becomes a part of a path.
    if (version === 1 && typeof label === "string" && /^[A-Za-z0-9][A-Za-z0-9.-]*\.bridge$/.test(label) && typeof generation === "string" && generation
      && (state === "installing" || state === "installed") && Array.isArray(programs) && programs.every(isProgram)) return { label, generation, state, programs };
  } catch { /* It is not a record. */ }
  throw new BridgeSetupError("The bridge service record is not valid, so Warden does not know the name of the bridge service. Look for a file that ends with .bridge.plist in ~/Library/LaunchAgents. Then delete bridge/service.json, and try again with the WARDEN_SERVICE_PREFIX of that file.");
}

/** Each label that the service of this Warden folder can have, the recorded one first. `current`: the label of the present environment. */
export function bridgeLabels(record: ServiceRecord | null, current: string): string[] {
  return record && record.label !== current ? [record.label, current] : [current];
}

/**
 * Removes the credentials, also the copies of an interrupted pair, and the local status. It throws when a token file is still
 * there. The chat policy, the Beeper connection, the pause flag of the owner and the pause generation stay. The caller holds the pair lock. `mac` false:
 * another system has no pair and no daemon, so only the device file and the status go.
 */
export function removeDevice(files: BridgeFiles, mac = true): void {
  if (!checkDir(files)) return;
  if (!mac) { for (const path of [files.device, files.status]) rmSync(path, { force: true }); return; }
  for (const name of tokenFiles(files)) rmSync(join(files.dir, name), { force: true });
  if (tokenFiles(files).length) throw new BridgeFileError("Warden could not remove each copy of the token from the bridge folder.");
  for (const path of [files.serverPause, files.status]) rmSync(path, { force: true });
}

/** Ends the records of the macOS service, which must be gone: the installed service, and the revocation and the replacement that stop it. */
export function removeServiceRecords(files: BridgeFiles): void {
  rmSync(files.service, { force: true });
  clearEnds(files);
}

/** True when a device file exists, also one that Warden cannot read. */
export function deviceExists(files: BridgeFiles): boolean {
  if (!checkDir(files)) return false;
  try { lstatSync(files.device); return true; } catch (error) { if (missing(error)) return false; throw unreadable("Warden cannot read the bridge device file.", error); }
}

/* ---------- The locks ---------- */

export type BridgeLock = ProcessLock;

export function processStart(pid: number): string | null {
  try { return startOfProcess(pid); } catch (error) { throw unreadable("Warden cannot check the bridge process.", error); }
}

function readOwner(files: BridgeFiles, path = files.lock): LockOwner | null {
  const text = readPrivate(files, path, "bridge lock");
  if (text === null) return null;
  const owner = parseOwner(text);
  if (!owner) throw new BridgeSetupError(`The bridge lock file is not valid. Make sure that no warden bridge process runs, then delete bridge/${basename(path)}.`);
  return owner;
}

/** The lock of the daemon that runs now, or null. A lock that a dead process left counts as null. */
export function daemonOwner(files: BridgeFiles, startOf = processStart): LockOwner | null {
  const owner = readOwner(files);
  return owner && startOf(owner.pid) === owner.started ? owner : null;
}

/** The process ID of the daemon that runs now, or null. */
export const runningDaemon = (files: BridgeFiles, startOf = processStart): number | null => daemonOwner(files, startOf)?.pid ?? null;

/** Takes the one daemon lock, or throws. */
export function takeLock(files: BridgeFiles, startOf = processStart): BridgeLock {
  return acquire(files, files.lock, "The bridge runs already. Use warden bridge status.", startOf);
}

const BUSY = "Another warden bridge pair, start or disconnect command runs. Try again when it ends.";

/** Only one command at a time uses the credentials: pair, disconnect, and start until it has the daemon lock. A resume takes it to end the pause of a disconnect command. */
export function takePairLock(files: BridgeFiles, startOf = processStart): BridgeLock {
  return acquire(files, files.pairLock, BUSY, startOf);
}

/**
 * A pair holds it until its service runs, and a disconnect holds it from its start to its end. The start command never takes
 * it, so the new service can start while the pair waits for it. A command takes this lock before the pair lock.
 */
export function takeCommandLock(files: BridgeFiles, startOf = processStart): BridgeLock {
  return acquire(files, files.serviceLock, BUSY, startOf);
}

function acquire(files: BridgeFiles, path: string, busy: string, startOf: (pid: number) => string | null): BridgeLock {
  return acquireLock({
    path, startOf, read: (file) => readOwner(files, file), write: (file, content) => writePrivate(files, file, content),
    busy: () => new BridgeBusyError(busy), fail: (message, cause, lasting) => lasting ? new BridgeSetupError(message, { cause }) : unreadable(message, cause), shown: (file) => `bridge/${basename(file)}`,
  });
}
