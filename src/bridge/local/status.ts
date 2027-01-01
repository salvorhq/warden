/** The local status of the bridge: what the daemon saves, and what `warden bridge status` shows. Never a token, a chat or an error text. */
import { z } from "zod";
import { BRIDGE_ERRORS, type BridgeErrorCode } from "../protocol.js";
import type { LinkState } from "./client.js";
import type { LockOwner } from "../../process-lock.js";
import type { PauseReading } from "./policy.js";
import { readPrivate, writePrivate, type BridgeDevice, type BridgeFiles } from "./device.js";

/** "unknown": a daemon runs, but no saved status proves what it does, or Warden cannot verify the pause controls. */
export type BridgeState = "unpaired" | "unknown" | LinkState;
export interface SavedStatus { deviceId: string; pid: number; state: LinkState; lastConnectedAt: string | null; lastError: BridgeErrorCode | null; updatedAt: string;
  /** The nonce of the daemon lock. A later daemon can get the same process ID, but never the same nonce. */
  lock?: string | undefined;
  /** WARDEN_BRIDGE_DISABLED=1 in the environment of the daemon. A daemon of an earlier version does not say it. */
  disabled?: boolean | undefined;
  /** The pause generation when the daemon saved this status. Each pause and each resume changes it. null: not readable. */
  pause?: string | null | undefined;
  /** Who paused the bridge, while `state` is "paused". */
  pauseCause?: "owner" | "server" | undefined;
  /** The ID of a pause of Hosted Warden. It proves the pause only while the file "server-pause" has the same ID. */
  serverPause?: string | undefined }

/** The daemon saves its status this often. An older file proves nothing about the connection. */
export const STATUS_REFRESH_MS = 30_000;
const STALE_MS = 90_000;

const time = z.iso.datetime();
const schema = z.object({
  version: z.literal(1), deviceId: z.string(), pid: z.number().int(), state: z.enum(["connecting", "online", "offline", "paused", "revoked", "replaced"]),
  lastConnectedAt: time.nullable(), lastError: z.string().refine((code): code is BridgeErrorCode => Object.hasOwn(BRIDGE_ERRORS, code)).nullable(), updatedAt: time, lock: z.string().optional(), disabled: z.boolean().optional(), pause: z.string().nullable().optional(),
  pauseCause: z.enum(["owner", "server"]).optional(), serverPause: z.string().optional(),
});

export function saveStatus(files: BridgeFiles, status: SavedStatus): void {
  writePrivate(files, files.status, `${JSON.stringify({ version: 1, ...status }, null, 2)}\n`);
}

/** A file that is absent, not valid or not private counts as no status. `onUnreadable`: a file can be there, but Warden cannot read it. */
export function readStatus(files: BridgeFiles, onUnreadable?: () => void): SavedStatus | null {
  let text: string | null;
  try { text = readPrivate(files, files.status, "bridge status"); } catch { onUnreadable?.(); return null; }
  if (text === null) return null;
  try {
    const { version: _, ...status } = schema.parse(JSON.parse(text));
    return status;
  } catch { return null; }
}

/** The status, only when the daemon that runs now saved it for this device, and not long ago. An old file can name a reused process ID. */
export function liveStatus(now: Date, saved: SavedStatus | null, daemon: LockOwner | null, deviceId: string | null): SavedStatus | null {
  if (!saved || !daemon || saved.lock !== daemon.nonce || saved.pid !== daemon.pid || saved.deviceId !== deviceId) return null;
  return Math.abs(now.getTime() - Date.parse(saved.updatedAt)) <= STALE_MS ? saved : null;
}

/** Whether the environment of the daemon that runs now pauses it. The environment of a command says nothing about it. "unknown": no status proves it. */
export function daemonPause(daemon: LockOwner | null, live: SavedStatus | null): "on" | "off" | "unknown" {
  if (!daemon) return "off";
  return live?.disabled === undefined ? "unknown" : live.disabled ? "on" : "off";
}

export interface PublicStatus {
  paired: boolean; device: string | null; origin: string | null; state: BridgeState; reader: "available" | "unavailable"; lastConnectedAt: string | null; lastError: BridgeErrorCode | null;
  /** Only when the owner connected Beeper. `accounts`: the number of chosen accounts. `writes`: the owner turned the writes on, on this Mac. */
  beeper?: BeeperStatus;
}
export interface BeeperStatus { state: "available" | "unavailable"; accounts: number; writes: boolean }

/**
 * `daemon`: the owner of the daemon lock now, or null. Only that process and a fresh file can say "online". `pause`: the pause
 * controls, read after `saved`. A doubt about one of them gives "unknown", never "paused". A saved status proves nothing after a
 * later pause or resume, and it proves a pause only when Hosted Warden made it and its ID is still the present one. While a pause of
 * Hosted Warden has an ID, no other saved state proves anything. `end`: the record of a revocation or a replacement of this
 * device, read after `daemon`. It counts also when the daemon could not save its last status. `mac` false: another system
 * has no background service, so the process ID and a fresh file are the proof there, and the saved error shows as it is.
 */
export function publicStatus(now: Date, facts: { device: BridgeDevice | null; saved: SavedStatus | null; daemon: LockOwner | null; pause: PauseReading; reader: boolean; mac: boolean; end?: "revoked" | "replaced" | null }): PublicStatus {
  const { device, daemon, pause } = facts;
  const reader = facts.reader ? "available" : "unavailable";
  // Without the device file, a daemon that runs still has its token in memory.
  if (!device) return { paired: false, device: null, origin: null, state: daemon && facts.mac ? "unknown" : "unpaired", reader, lastConnectedAt: null, lastError: null };
  // A status of an earlier device says nothing about this one.
  const saved = facts.saved?.deviceId === device.deviceId ? facts.saved : null;
  const last = saved?.state === "revoked" || saved?.state === "replaced" ? saved.state : null;
  if (!facts.mac) {
    const fresh = saved !== null && daemon?.pid === saved.pid && Math.abs(now.getTime() - Date.parse(saved.updatedAt)) <= STALE_MS;
    const state: BridgeState = daemon === null && last ? last : pause.check === "confirmed" ? "paused" : fresh ? saved.state : "offline";
    return { paired: true, device: device.label, origin: device.origin, state, reader, lastConnectedAt: saved?.lastConnectedAt ?? null, lastError: saved?.lastError ?? null };
  }
  const live = liveStatus(now, saved, daemon, device.deviceId);
  // No process connects with a revoked device, so a daemon that still ends does not matter.
  const ended = facts.end === "revoked" ? "revoked" : daemon === null ? facts.end ?? last : null;
  const present = live?.pause === pause.generation ? live : null;
  const byServer = present?.state === "paused" && present.pauseCause === "server" && !!present.serverPause && present.serverPause === pause.server;
  const current = present && (byServer || (present.state !== "paused" && !pause.server)) ? present.state : null;
  const state: BridgeState = ended ? ended : pause.check === "unknown" ? "unknown" : pause.check === "confirmed" ? "paused" : current ?? (daemon ? "unknown" : "offline");
  // The advice to resume is only for a pause that is certain now.
  const lastError = ended ? ended === "revoked" ? "BRIDGE_REVOKED" : "BRIDGE_REPLACED"
    : saved?.lastError === "BRIDGE_PAUSED" && state !== "paused" ? null : saved?.lastError ?? null;
  return { paired: true, device: device.label, origin: device.origin, state, reader, lastConnectedAt: saved?.lastConnectedAt ?? null, lastError };
}
