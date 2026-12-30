/** The process of `warden bridge start`: one lock, one client, the status file, the signals and a clean end. */
import type { BridgeErrorCode } from "../protocol.js";
import type { BeeperLocal } from "./beeper.js";
import { BridgeClient, type ClientEnd, type Connect, type LinkState } from "./client.js";
import { BridgeSetupError, checkRecordWrite, clearReplaced, loadDevice, markEnd, readRevocation, readRevoked, recordRevoked, saveReplaced, takeLock, type BridgeDevice, type BridgeFiles, type BridgeLock } from "./device.js";
import { Dispatcher } from "./dispatch.js";
import { clearServerPause, localAccess, saveServerPause } from "./policy.js";
import { readStatus, saveStatus, STATUS_REFRESH_MS } from "./status.js";
import type { LockCheck } from "../../process-lock.js";
import type { WhatsAppLocal } from "./whatsapp.js";

/** The pause and resume commands send it to the daemon. SIGUSR1 starts the Node inspector, so the bridge does not use it. */
export const WAKE_SIGNAL = "SIGUSR2";
/** How often the daemon checks that the lock is still its own. */
const LOCK_CHECK_MS = 1_000;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export interface DaemonOptions {
  files: BridgeFiles;
  device: BridgeDevice;
  bridgeVersion: string;
  whatsapp: WhatsAppLocal;
  beeper?: BeeperLocal;
  /** WARDEN_BRIDGE_DISABLED=1: the same as a pause. */
  disabled: boolean;
  /** The owner turned the staging server on in the configuration of this Mac. */
  staging?: boolean;
  onState?(state: LinkState, error: BridgeErrorCode | null): void;
  /** launchd started this process, and not the owner. It then obeys the record of a replacement. A start by the owner ends that record. */
  automatic?: boolean;
  /** Ends the daemon as SIGTERM does. */
  stop?: AbortSignal;
  /** Where the signals come from. Tests pass their own emitter. */
  signals?: Pick<NodeJS.EventEmitter, "on" | "off">;
  connect?: Connect;
  random?: () => number;
  /** Warden could not save the revocation of this device. `removed`: it removed the token from this Mac instead. */
  onUnsaved?(removed: boolean): void;
  /** Warden could not record that another process uses this device. The caller must then keep the service from the next login. */
  onReplacedUnsaved?(): void;
  /** Warden could not release the daemon lock. The end of the daemon stays the result. */
  onUnreleased?(error: Error): void;
}

/** `stopped`: a signal came before the server ended the use of this device. */
export interface DaemonEnd extends ClientEnd { stopped?: true }

/**
 * Before its first await, this function has the daemon lock, or it failed. The start command depends on it: the command
 * keeps the pair lock during this call, so a disconnect command sees either no start or a daemon that it can stop.
 */
export async function runDaemon(options: DaemonOptions): Promise<DaemonEnd> {
  const { files, device } = options;
  const signals = options.signals ?? process;
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  let signalled = false;
  const onSignal = () => { signalled = true; stop(); };
  const access = localAccess(files, options.disabled);
  let state: LinkState = "connecting";
  let lastError: BridgeErrorCode | null = null;
  let pauseCause: "owner" | "server" | undefined;
  let serverPause: string | undefined;
  const previous = readStatus(files);
  let lastConnectedAt = previous?.deviceId === device.deviceId ? previous.lastConnectedAt : null;
  let lock: BridgeLock | undefined;
  let lost: LockCheck | undefined;
  let failure: Error | undefined;
  /** False when another process has the lock now, or when nobody can read it. The daemon then stops and writes nothing more. */
  const owns = (): boolean => {
    if (lost || !lock) return false;
    const now = lock.check();
    if (now.state === "held") return true;
    lost = now;
    // After a signal to stop, a lock that nobody can read is no failure: launchd must not start the service again.
    if (now.state === "unreadable" && !stopping.signal.aborted) failure = now.error;
    stop();
    return false;
  };
  const save = () => {
    if (!owns()) return;
    // The status is a diagnostic. A full disk must not stop the bridge.
    try { saveStatus(files, { deviceId: device.deviceId, pid: process.pid, state, lastConnectedAt, lastError, updatedAt: new Date().toISOString(), lock: lock?.nonce, disabled: options.disabled, pause: access.generation(), pauseCause, serverPause }); } catch { /* The command then shows "unknown". */ }
  };
  /** An end that the server confirmed, while nobody could read the lock. The release of the lock decides about its record. */
  let pending: "revoked" | "replaced" | undefined;
  /** The process ends after each call. So a lock that it cannot release is one of a dead process then, and must not hide the result. The caller reports it. */
  const free = () => { try { lock?.release((owner) => { if (pending) recordEnd(pending, owner); }); } catch (error) { options.onUnreleased?.(error as Error); } };
  /** The record of an end that the server confirmed. It comes before the status and each message, so a process that stops in between never connects again by itself. */
  const recordEnd = (end: "revoked" | "replaced", owner: LockCheck["state"]) => {
    // After a new owner took the lock, the files are not the ones of this daemon.
    if (owner === "replaced") return;
    // Nobody can read the lock, so the files can be the ones of another pair now. The marker names only the pair of this daemon.
    if (owner === "unreadable" && markEnd(files, end, device)) return;
    if (end === "revoked") {
      const result = owner === "held" ? recordRevoked(files, device.deviceId) : "failed";
      if (result !== "saved") options.onUnsaved?.(result === "removed");
      return;
    }
    try { if (owner !== "held") throw new Error("The lock is not certain."); saveReplaced(files, device.deviceId); }
    catch { options.onReplacedUnsaved?.(); }
  };
  const client = new BridgeClient({
    device, bridgeVersion: options.bridgeVersion, dispatcher: new Dispatcher({ whatsapp: options.whatsapp, beeper: options.beeper, access }), access,
    staging: options.staging, connect: options.connect, random: options.random,
    onState: (next, error, cause) => {
      if (next === "revoked" || next === "replaced") {
        // A read error of the lock can pass, so this asks again. If it does not pass now, the release asks one more time.
        const owner = lock?.confirm().state ?? "unreadable";
        if (owner === "unreadable") pending = next; else recordEnd(next, owner);
      }
      state = next;
      pauseCause = next === "paused" ? cause ?? "owner" : undefined;
      // The end of a server pause removes its ID, which needs no disk space. So an old status cannot prove the pause, also when the next save fails.
      // The ID can also come from a daemon that crashed.
      try {
        serverPause = undefined;
        if (owns()) clearServerPause(files);
        if (cause === "server" && owns()) serverPause = saveServerPause(files);
      } catch { serverPause = undefined; /* The status command then shows "unknown". */ }
      if (error) lastError = error;
      if (next === "online") { lastConnectedAt = new Date().toISOString(); lastError = null; }
      save();
      options.onState?.(next, error);
    },
  });
  const wake = () => client.poke();
  // The handlers come before the lock: a command signals only the process that holds the lock.
  signals.on(WAKE_SIGNAL, wake);
  for (const name of STOP_SIGNALS) signals.on(name, onSignal);
  options.stop?.addEventListener("abort", stop, { once: true });
  if (options.stop?.aborted) stop();
  try {
    lock = takeLock(files);
    // The daemon before this one can save the record until it releases the lock, so an earlier check proves nothing.
    // A start by the owner ends a replacement, so only a revocation stops it.
    const revocation = (options.automatic ? readRevocation : readRevoked)(files, device);
    if (revocation.state === "unreadable") { free(); throw revocation.error; }
    if (revocation.state !== "active") {
      state = revocation.state;
      lastError = state === "revoked" ? "BRIDGE_REVOKED" : "BRIDGE_REPLACED";
      save();
      free();
      return { state, error: lastError };
    }
    // For the same reason, the token can be gone: the daemon before this one removes or empties the file when it cannot save the record.
    try {
      const now = loadDevice(files, options.staging === true);
      if (now?.deviceId !== device.deviceId || now.token !== device.token || now.origin !== device.origin) throw new BridgeSetupError("The pair of this Mac changed while the bridge started. Run warden bridge status.");
      // At each login, launchd starts the service again without the owner. So it connects only when Warden can record the end of this device.
      if (options.automatic) checkRecordWrite(files); else clearReplaced(files, device);
    } catch (error) { free(); throw error; }
    const timers = [setInterval(save, STATUS_REFRESH_MS), setInterval(owns, LOCK_CHECK_MS)];
    try {
      const end = await client.run(stopping.signal);
      // Only a confirmed new owner is a replacement. The start command decides from the error whether a new start can pass. An end
      // that the server confirmed stays the result: after a lock error, launchd would start the service again.
      if (failure && !end.error) throw failure;
      return lost?.state === "replaced" ? { state: "replaced", error: "BRIDGE_REPLACED" } : signalled && end.error ? { ...end, stopped: true } : end;
    } finally { for (const timer of timers) clearInterval(timer); free(); }
  } finally {
    signals.off(WAKE_SIGNAL, wake);
    for (const name of STOP_SIGNALS) signals.off(name, onSignal);
    options.stop?.removeEventListener("abort", stop);
  }
}
