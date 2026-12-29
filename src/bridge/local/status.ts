/** The local status of the bridge: what the daemon saves, and what `warden bridge status` shows. Never a token, a chat or an error text. */
import { z } from "zod";
import { BRIDGE_ERRORS, type BridgeErrorCode } from "../protocol.js";
import type { LinkState } from "./client.js";
import { readPrivate, writePrivate, type BridgeDevice, type BridgeFiles } from "./device.js";

export type BridgeState = "unpaired" | LinkState;
export interface SavedStatus { deviceId: string; pid: number; state: LinkState; lastConnectedAt: string | null; lastError: BridgeErrorCode | null; updatedAt: string }

/** The daemon saves its status this often. An older file proves nothing about the connection. */
export const STATUS_REFRESH_MS = 30_000;
const STALE_MS = 90_000;

const time = z.iso.datetime();
const schema = z.object({
  version: z.literal(1), deviceId: z.string(), pid: z.number().int(), state: z.enum(["connecting", "online", "offline", "paused", "revoked", "replaced"]),
  lastConnectedAt: time.nullable(), lastError: z.string().refine((code): code is BridgeErrorCode => Object.hasOwn(BRIDGE_ERRORS, code)).nullable(), updatedAt: time,
});

export function saveStatus(files: BridgeFiles, status: SavedStatus): void {
  writePrivate(files, files.status, `${JSON.stringify({ version: 1, ...status }, null, 2)}\n`);
}

/** A file that is absent, not valid or not private counts as no status. */
export function readStatus(files: BridgeFiles): SavedStatus | null {
  try {
    const text = readPrivate(files, files.status, "bridge status");
    if (text === null) return null;
    const { version: _, ...status } = schema.parse(JSON.parse(text));
    return status;
  } catch { return null; }
}

export interface PublicStatus {
  paired: boolean; device: string | null; origin: string | null; state: BridgeState; reader: "available" | "unavailable"; lastConnectedAt: string | null; lastError: BridgeErrorCode | null;
  /** Only when the owner connected Beeper. `accounts`: the number of chosen accounts. */
  beeper?: BeeperStatus;
}
export interface BeeperStatus { state: "available" | "unavailable"; accounts: number }

/** `daemon`: the process ID that holds the lock now, or null. Only that process and a fresh file can say "online". */
export function publicStatus(now: Date, facts: { device: BridgeDevice | null; saved: SavedStatus | null; daemon: number | null; paused: boolean; reader: boolean }): PublicStatus {
  const { device, daemon, paused } = facts;
  const reader = facts.reader ? "available" : "unavailable";
  if (!device) return { paired: false, device: null, origin: null, state: "unpaired", reader, lastConnectedAt: null, lastError: null };
  // A status of an earlier device says nothing about this one.
  const saved = facts.saved?.deviceId === device.deviceId ? facts.saved : null;
  const age = saved ? now.getTime() - Date.parse(saved.updatedAt) : Infinity;
  const live = saved !== null && daemon === saved.pid && Math.abs(age) <= STALE_MS;
  const ended = saved !== null && daemon === null && (saved.state === "revoked" || saved.state === "replaced");
  const state: BridgeState = ended ? saved.state : paused ? "paused" : live ? saved.state : "offline";
  return { paired: true, device: device.label, origin: device.origin, state, reader, lastConnectedAt: saved?.lastConnectedAt ?? null, lastError: saved?.lastError ?? null };
}
