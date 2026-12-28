/** The process of `warden bridge start`: one lock, one client, the status file, the signals and a clean end. */
import type { BridgeErrorCode } from "../protocol.js";
import type { BeeperLocal } from "./beeper.js";
import { BridgeClient, type ClientEnd, type Connect, type LinkState } from "./client.js";
import { takeLock, type BridgeDevice, type BridgeFiles, type BridgeLock } from "./device.js";
import { Dispatcher } from "./dispatch.js";
import { localAccess } from "./policy.js";
import { readStatus, saveStatus, STATUS_REFRESH_MS } from "./status.js";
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
  /** Ends the daemon as SIGTERM does. */
  stop?: AbortSignal;
  /** Where the signals come from. Tests pass their own emitter. */
  signals?: Pick<NodeJS.EventEmitter, "on" | "off">;
  connect?: Connect;
  random?: () => number;
}

/**
 * Before its first await, this function has the daemon lock, or it failed. The start command depends on it: the command
 * keeps the pair lock during this call, so a disconnect command sees either no start or a daemon that it can stop.
 */
export async function runDaemon(options: DaemonOptions): Promise<ClientEnd> {
  const { files, device } = options;
  const signals = options.signals ?? process;
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  const access = localAccess(files, options.disabled);
  let state: LinkState = "connecting";
  let lastError: BridgeErrorCode | null = null;
  const previous = readStatus(files);
  let lastConnectedAt = previous?.deviceId === device.deviceId ? previous.lastConnectedAt : null;
  let lock: BridgeLock | undefined;
  let lost = false;
  /** False when another process has the lock now, or when nobody can read it. The daemon then stops and writes nothing more. */
  const owns = (): boolean => {
    if (!lost && !lock?.held()) { lost = true; stop(); }
    return !lost;
  };
  const save = () => {
    if (!owns()) return;
    // The status is a diagnostic. A full disk must not stop the bridge.
    try { saveStatus(files, { deviceId: device.deviceId, pid: process.pid, state, lastConnectedAt, lastError, updatedAt: new Date().toISOString() }); } catch { /* The command then shows "offline". */ }
  };
  const client = new BridgeClient({
    device, bridgeVersion: options.bridgeVersion, dispatcher: new Dispatcher({ whatsapp: options.whatsapp, beeper: options.beeper, access }), access,
    staging: options.staging, connect: options.connect, random: options.random,
    onState: (next, error) => {
      state = next;
      if (error) lastError = error;
      if (next === "online") { lastConnectedAt = new Date().toISOString(); lastError = null; }
      save();
      options.onState?.(next, error);
    },
  });
  const wake = () => client.poke();
  // The handlers come before the lock: a command signals only the process that holds the lock.
  signals.on(WAKE_SIGNAL, wake);
  for (const name of STOP_SIGNALS) signals.on(name, stop);
  options.stop?.addEventListener("abort", stop, { once: true });
  if (options.stop?.aborted) stop();
  try {
    lock = takeLock(files);
    const timers = [setInterval(save, STATUS_REFRESH_MS), setInterval(owns, LOCK_CHECK_MS)];
    try {
      const end = await client.run(stopping.signal);
      return lost ? { state: "replaced", error: "BRIDGE_REPLACED" } : end;
    } finally { for (const timer of timers) clearInterval(timer); lock.release(); }
  } finally {
    signals.off(WAKE_SIGNAL, wake);
    for (const name of STOP_SIGNALS) signals.off(name, stop);
    options.stop?.removeEventListener("abort", stop);
  }
}
