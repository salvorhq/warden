/** The owner's local limits: the chats that may leave this Mac, and the pause switch. Each check reads the files again. */
import { randomBytes } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import { z } from "zod";
import { isBeeperId, parseBeeperChat } from "../../beeper/uri.js";
import { CHAT_URI } from "../../messages/types.js";
import { releaseAfter } from "../../process-lock.js";
import { BridgeError } from "../protocol.js";
import { BridgeBusyError, readPrivate, takePairLock, writePrivate, type BridgeFiles, type BridgeLock } from "./device.js";

/** Chat URIs. `allow` null: every chat that the reader shows. */
export interface ChatPolicy { allow: ReadonlySet<string> | null; deny: ReadonlySet<string> }

/** Exact JIDs only. A contact name can change and can fit several chats. */
const jids = z.array(z.string().refine((jid) => CHAT_URI.test(`whatsapp://chat/${jid}`))).max(10_000);
const beeperChats = z.array(z.string().refine((uri) => parseBeeperChat(uri) !== null)).max(10_000);
/** `user`: the person in the account when the owner chose it. An account ID can get another person in Beeper. */
const beeperAccounts = z.array(z.strictObject({ id: z.string().refine(isBeeperId), user: z.string().refine(isBeeperId) })).max(200)
  .refine((list) => new Set(list.map((a) => a.id)).size === list.length);
const schema = z.strictObject({ version: z.literal(1), whatsapp: z.strictObject({ allowChats: jids.optional(), denyChats: jids.optional() }).optional(),
  beeper: z.strictObject({ accounts: beeperAccounts.optional(), allowChats: beeperChats.optional(), denyChats: beeperChats.optional() }).optional() });
const uris = (list: readonly string[]) => new Set(list.map((jid) => `whatsapp://chat/${jid}`));

/** No file gives an empty policy. A file that is not valid or not readable: no read at all, for each provider. */
function readPolicy(files: BridgeFiles): z.infer<typeof schema> {
  try {
    const text = readPrivate(files, files.policy, "bridge policy");
    return text === null ? { version: 1 } : schema.parse(JSON.parse(text));
  } catch { throw new BridgeError("LOCAL_POLICY_DENIED"); }
}

/** No file: no local limit. */
export function loadPolicy(files: BridgeFiles): ChatPolicy {
  const { whatsapp } = readPolicy(files);
  return { allow: whatsapp?.allowChats ? uris(whatsapp.allowChats) : null, deny: uris(whatsapp?.denyChats ?? []) };
}

/** `accounts`: the chosen accounts, each with its person. Without an entry, an account is off. The WhatsApp part never counts here, and this part never counts for WhatsApp. */
export interface BeeperPolicy extends ChatPolicy { accounts: ReadonlyMap<string, string> }

export function loadBeeperPolicy(files: BridgeFiles): BeeperPolicy {
  const { beeper } = readPolicy(files);
  return { accounts: new Map((beeper?.accounts ?? []).map((a) => [a.id, a.user])), allow: beeper?.allowChats ? new Set(beeper.allowChats) : null, deny: new Set(beeper?.denyChats ?? []) };
}

/** The connect command always saves a choice of accounts, and a disconnect leaves an empty one. So a choice shows that the owner connected Beeper before. */
export function hasBeeperChoice(files: BridgeFiles): boolean {
  try { return readPolicy(files).beeper?.accounts !== undefined; } catch { return false; }
}

/** The account must be on. Then a deny always wins, and a list of permitted chats limits the rest. */
export function permitsBeeper(policy: BeeperPolicy, chat: string): boolean {
  const target = parseBeeperChat(chat);
  return target !== null && policy.accounts.has(target.account) && !policy.deny.has(chat) && (policy.allow === null || policy.allow.has(chat));
}

/** Replaces the chosen Beeper accounts, and keeps every other part of the file. It never changes a file that is not valid. */
export function saveBeeperAccounts(files: BridgeFiles, accounts: ReadonlyArray<{ id: string; user: string }>): void {
  const policy = readPolicy(files);
  const next = schema.safeParse({ ...policy, beeper: { ...policy.beeper, accounts } });
  if (!next.success) throw new Error("Warden cannot save this choice. Choose at most 200 Beeper accounts. Nothing changed.");
  writePrivate(files, files.policy, `${JSON.stringify(next.data, null, 2)}\n`);
}

/**
 * The switch of the owner for the Beeper writes. It has its own file: an earlier version refuses a policy.json with an unknown field,
 * and then reads no chat at all. That version ignores this file, and it cannot write.
 */
const writesSchema = z.strictObject({ version: z.literal(1), writes: z.literal("on") });

/** Off without the file. A file that is not valid, not readable or open to others also means off. */
export function beeperWritesOn(files: BridgeFiles): boolean {
  try {
    const text = readPrivate(files, files.beeperLocalWrites, "Beeper writes");
    return text !== null && writesSchema.safeParse(JSON.parse(text)).success;
  } catch { return false; }
}

/** Off removes the file, so it also works on a full disk and for a damaged file. */
export function setBeeperWrites(files: BridgeFiles, on: boolean): void {
  if (on) writePrivate(files, files.beeperLocalWrites, `${JSON.stringify({ version: 1, writes: "on" })}\n`);
  else rmSync(files.beeperLocalWrites, { force: true });
}

/** A deny always wins. */
export function permits(policy: ChatPolicy, chat: string): boolean {
  return CHAT_URI.test(chat) && !policy.deny.has(chat) && (policy.allow === null || policy.allow.has(chat));
}

/**
 * Any entry with the name of a flag pauses the bridge. Only a sure "it does not exist" lets it run. `paused` is the pause of
 * the owner. `disconnecting` is the pause of a disconnect command, so that command can end its own pause and no other one. It
 * stays after a disconnect that failed or stopped, until a resume.
 * A pause generation that nobody can read also pauses the bridge, because it can hide a pause. A resume writes a new one.
 */
export function isPaused(files: BridgeFiles, disabled = false): boolean {
  if (disabled || pauseGeneration(files) === null) return true;
  return flagged(files.paused) || flagged(files.disconnecting);
}

/** A value that each pause changes for good, so a pause leaves a trace after its end. "": no pause yet. null: not readable. */
export function pauseGeneration(files: BridgeFiles): string | null {
  try { return readPrivate(files, files.generation, "bridge pause generation") ?? ""; } catch { return null; }
}

/**
 * What one read of all pause controls proves. "unknown": a control was not readable, or the controls changed or do not agree.
 * The daemon does not use it: for the daemon, each doubt is a pause (isPaused). A status uses it, so that a doubt is never a pause.
 */
export type PauseCheck = "confirmed" | "absent" | "unknown";
/** `server`: the ID of the last pause of Hosted Warden that no resume ended. "": none. null: not readable. */
export interface PauseReading { check: PauseCheck; generation: string | null; server: string | null }

/** `mac` false: another system has no daemon, so no pause of Hosted Warden, and each doubt is a pause there. */
export function readPause(files: BridgeFiles, mac = true): PauseReading {
  if (!mac) return { check: isPaused(files) ? "confirmed" : "absent", generation: pauseGeneration(files), server: "" };
  const before = pauseGeneration(files);
  const flags = [flagCheck(files.paused), flagCheck(files.disconnecting)];
  let server: string | null;
  try { server = readPrivate(files, files.serverPause, "bridge server pause")?.trim() ?? ""; } catch { server = null; }
  const generation = pauseGeneration(files);
  const on = flags.includes("confirmed");
  // Each pause writes a generation, so a flag without one is a pause that did not complete.
  const sure = before !== null && generation === before && server !== null && !flags.includes("unknown") && !(on && !generation);
  return { check: !sure ? "unknown" : on ? "confirmed" : "absent", generation, server };
}

/** Hosted Warden paused the bridge. Only the daemon calls it. The new ID goes into its status too, and a resume removes the file. */
export function saveServerPause(files: BridgeFiles): string {
  const id = randomBytes(16).toString("hex");
  writePrivate(files, files.serverPause, `${id}\n`);
  return id;
}

export function clearServerPause(files: BridgeFiles): void { rmSync(files.serverPause, { force: true }); }

const newGeneration = (files: BridgeFiles): void => writePrivate(files, files.generation, `${randomBytes(16).toString("hex")}\n`);

/** The flag comes first, so no work can start with the new generation and without the pause. */
function setFlag(files: BridgeFiles, path: string): void {
  writePrivate(files, path, `${new Date().toISOString()}\n`);
  newGeneration(files);
}

/**
 * The new generation comes before the end of the pause, also when a stopped command left its flag without one. When Warden
 * cannot save it, the flags stay. Without a pause, nothing changes, so active work goes on.
 */
function clearFlags(files: BridgeFiles, ...flags: string[]): void {
  if (!isPaused(files)) return;
  newGeneration(files);
  for (const path of flags) rmSync(path, { force: true });
}

function flagCheck(path: string): PauseCheck {
  try { lstatSync(path); return "confirmed"; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown"; }
}
/** Only a sure "it does not exist" gives false. */
const flagged = (path: string): boolean => flagCheck(path) !== "absent";

/**
 * The pause of the owner. The end of it also removes the flag that a failed or stopped disconnect command left. A disconnect command
 * holds the pair lock from its start to its end, so only a resume that gets this lock can remove the flag. While the lock
 * has an owner, the flag stays and the bridge stays paused. A lock that nobody can read is an error, and nothing changes.
 * `mac` false: another system has no daemon, so the file of a pause of Hosted Warden stays.
 */
export function setPaused(files: BridgeFiles, paused: boolean, mac = true): void {
  if (paused) return setFlag(files, files.paused);
  // The status of a pause of Hosted Warden proves nothing from here on, also when the daemon cannot save a new one.
  if (mac) clearServerPause(files);
  let lock: BridgeLock | undefined;
  if (flagged(files.disconnecting)) {
    try { lock = takePairLock(files); } catch (error) { if (!(error instanceof BridgeBusyError)) throw error; }
  }
  try { clearFlags(files, files.paused, ...(lock ? [files.disconnecting] : [])); } catch (error) { throw lock ? releaseAfter(lock, error) : error; }
  lock?.release();
}

/** True when a disconnect command left its pause, or runs now. */
export const isDisconnecting = (files: BridgeFiles): boolean => flagged(files.disconnecting);

/** The pause of a disconnect command. Only a complete disconnect ends it here. Its end never removes a pause of the owner. */
export function setDisconnecting(files: BridgeFiles, on: boolean): void {
  if (on) setFlag(files, files.disconnecting);
  else clearFlags(files, files.disconnecting);
}

export interface PauseSwitch { paused(): boolean; generation(): string | null }

/**
 * Starts to watch the pause switch. The result is true while the bridge is paused, and always after a pause that began since
 * the start of the watch, also when a resume ended it before anybody looked. The flag is read before the generation: a
 * pause that ends between the two reads has changed the generation.
 */
export function watchPause(access: PauseSwitch): () => boolean {
  const start = access.generation();
  return () => access.paused() || start === null || access.generation() !== start;
}

/** What the dispatcher asks before an operation and again before its answer. */
export interface LocalAccess extends PauseSwitch { policy(): ChatPolicy }
export function localAccess(files: BridgeFiles, disabled = false): LocalAccess {
  return { paused: () => isPaused(files, disabled), generation: () => pauseGeneration(files), policy: () => loadPolicy(files) };
}
