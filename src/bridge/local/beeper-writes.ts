/**
 * The record of the used Beeper approvals and request IDs of the bridge, and the order of the writes in one chat. An ID is on the
 * disk before Beeper gets the write, so the same one never works again, also after a crash and a restart. The file holds hashes of
 * the IDs and times: no text, no chat and no token. Only the daemon writes it, and the daemon lock permits one daemon.
 */
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { z } from "zod";
import type { BeeperWriteOperation } from "../beeper-contract.js";
import { BridgeError } from "../protocol.js";
import { sha256Hex } from "../sha256.js";
import { readPrivate, writePrivate, type BridgeFiles } from "./device.js";

/** A closed entry stays this long after its write, and always until its authorization ended. */
const KEEP_MS = 30 * 24 * 60 * 60_000;
/** About 2 MB. When the file is full of entries that must stay, the bridge writes nothing more. It never drops one of them. */
export const MAX_WRITE_ENTRIES = 10_000;

/** `open`: no proof of the result, because the result is not known or the process stopped. Such an entry stays for good. */
const entrySchema = z.strictObject({ ids: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1).max(2), at: z.number().int(), until: z.number().int(), open: z.boolean() });
const fileSchema = z.strictObject({ version: z.literal(1), entries: z.array(entrySchema).max(MAX_WRITE_ENTRIES) });
type Entry = z.infer<typeof entrySchema>;

/** Mode 0600 from the first byte. The content and the name are on the disk when it returns, so a power loss cannot free a used ID. */
function durableWrite(path: string, content: string): void {
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path);
    const folder = openSync(dirname(path), "r");
    try { fsyncSync(folder); } finally { closeSync(folder); }
  } finally { rmSync(temporary, { force: true }); }
}

const idsOf = (args: BeeperWriteOperation): string[] =>
  [`request:${args.requestId}`, ...(args.authorization.kind === "owner_approved" ? [`approval:${args.authorization.approvalId}`] : [])].map(sha256Hex);

export class BeeperWrites {
  private readonly queues = new Map<string, Promise<unknown>>();
  constructor(private readonly files: BridgeFiles) {}

  /** A file that is not valid or not readable stops each write, because it can hide a used ID. */
  private read(): Entry[] {
    try {
      const text = readPrivate(this.files, this.files.beeperWrites, "Beeper write record");
      return text === null ? [] : fileSchema.parse(JSON.parse(text)).entries;
    } catch { throw new BridgeError("SOURCE_UNAVAILABLE"); }
  }
  private save(entries: Entry[]): void {
    try { writePrivate(this.files, this.files.beeperWrites, `${JSON.stringify({ version: 1, entries })}\n`, durableWrite); }
    catch { throw new BridgeError("SOURCE_UNAVAILABLE"); }
  }

  private unused(args: BeeperWriteOperation, entries: Entry[]): void {
    const ids = idsOf(args);
    if (entries.some((entry) => entry.ids.some((id) => ids.includes(id)))) throw new BridgeError("REPLAY_DETECTED");
  }
  check(args: BeeperWriteOperation): void { this.unused(args, this.read()); }

  /**
   * Marks the IDs of this write as used, right before the write. It has no wait inside, so of two equal writes one gets it. It reads
   * the clock after the file, so an approval that ended by then stays unused. The save takes time too: the caller checks the end again.
   */
  claim(args: BeeperWriteOperation, clock: () => number): void {
    const entries = this.read();
    this.unused(args, entries);
    const now = clock();
    const until = Date.parse(args.authorization.expiresAt);
    if (!(until > now)) throw new BridgeError("APPROVAL_EXPIRED");
    const kept = entries.filter((entry) => entry.open || entry.until > now || entry.at + KEEP_MS > now);
    if (kept.length >= MAX_WRITE_ENTRIES) throw new BridgeError("SOURCE_UNAVAILABLE");
    this.save([...kept, { ids: idsOf(args), at: now, until, open: true }]);
  }

  /** The result is known, so the entry can go later. After an error here it stays for good, which is also safe. */
  close(args: BeeperWriteOperation): void {
    const [request] = idsOf(args);
    try { this.save(this.read().map((entry) => entry.ids[0] === request ? { ...entry, open: false } : entry)); } catch { /* The ID stays used. */ }
  }

  /** One write at a time in a chat: two drafts at once could both find it empty, and the second would overwrite the first. */
  async inOrder<T>(chat: string, work: () => Promise<T>): Promise<T> {
    const before = this.queues.get(chat) ?? Promise.resolve();
    const mine = before.then(work, work);
    this.queues.set(chat, mine);
    try { return await mine; } finally { if (this.queues.get(chat) === mine) this.queues.delete(chat); }
  }
}
