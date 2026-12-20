import { describe, expect, it } from "vitest";
import { verifyFromCheckpoint, verifyFromLatestCheckpoint, verifyFullChain } from "../src/application/audit-chain.js";
import { SqliteAuditLog, type AuditCheckpointReader, type AuditEntry } from "../src/audit.js";
import type { AuditCheckpoint } from "../src/ports/audit-checkpoint.js";
import { tempDb } from "./helpers.js";

const entry = (n: number): AuditEntry => ({
  ts: `2026-10-12T10:00:0${n % 10}.000Z`, agent: "codex", tool: "ask", question: `fictional question ${n}`, purpose: "Fill in a form",
  task_id: null, jev: null, items: [], approval_path: "none", weak: false, status: "ok", request_id: `req_${n}`,
});

function chain(count: number) {
  const db = tempDb();
  const log = new SqliteAuditLog(db);
  const heads = Array.from({ length: count }, (_, n) => log.append(entry(n + 1)));
  return { db, log, heads };
}

describe("verifyFromCheckpoint", () => {
  it("passes a valid chain from a checkpoint to the head", () => {
    const { log, heads } = chain(6);
    expect(verifyFromCheckpoint(log, heads[2]!)).toEqual({ ok: true, lastVerifiedSeq: 6 });
    expect(verifyFromCheckpoint(log, heads[5]!)).toEqual({ ok: true, lastVerifiedSeq: 6 });
  });

  it("passes the empty chain from checkpoint 0 with the genesis hash", () => {
    const { log } = chain(0);
    expect(verifyFromCheckpoint(log, { seq: 0, hash: "0".repeat(64) })).toEqual({ ok: true, lastVerifiedSeq: 0 });
    expect(verifyFromCheckpoint(log, { seq: 0, hash: "f".repeat(64) })).toMatchObject({ ok: false, reason: "checkpoint_mismatch" });
  });

  it("catches a changed row after the checkpoint", () => {
    const { db, log, heads } = chain(6);
    db.prepare("UPDATE audit SET entry = replace(entry, 'question 5', 'question X') WHERE seq = 5").run();
    expect(verifyFromCheckpoint(log, heads[2]!)).toEqual({ ok: false, reason: "chain_broken", brokenAt: 5, lastVerifiedSeq: 4 });
  });

  it("catches a changed checkpoint row even when its stored hash still matches the checkpoint", () => {
    const { db, log, heads } = chain(4);
    db.prepare("UPDATE audit SET entry = replace(entry, 'question 3', 'question X') WHERE seq = 3").run();
    expect(verifyFromCheckpoint(log, heads[2]!)).toMatchObject({ ok: false, reason: "chain_broken", brokenAt: 3 });
  });

  it("does not read a changed row before the checkpoint, and the full check still catches it", () => {
    const { db, log, heads } = chain(6);
    db.prepare("UPDATE audit SET entry = replace(entry, 'question 1', 'question X') WHERE seq = 1").run();
    expect(verifyFromCheckpoint(log, heads[3]!)).toEqual({ ok: true, lastVerifiedSeq: 6 });
    expect(verifyFullChain(log)).toEqual({ ok: false, reason: "chain_broken", brokenAt: 1, lastVerifiedSeq: 0 });
  });

  it("fails on a checkpoint hash that does not match the stored row", () => {
    const { log, heads } = chain(4);
    expect(verifyFromCheckpoint(log, { seq: 2, hash: heads[3]!.hash })).toEqual({ ok: false, reason: "checkpoint_mismatch", brokenAt: 2, lastVerifiedSeq: 0 });
  });

  it("fails when the checkpoint row is missing: deleted, or above the head", () => {
    const { db, log, heads } = chain(4);
    expect(verifyFromCheckpoint(log, { seq: 9, hash: heads[3]!.hash })).toEqual({ ok: false, reason: "checkpoint_missing", brokenAt: 9, lastVerifiedSeq: 0 });
    db.prepare("DELETE FROM audit WHERE seq = 2").run();
    expect(verifyFromCheckpoint(log, heads[1]!)).toEqual({ ok: false, reason: "checkpoint_missing", brokenAt: 2, lastVerifiedSeq: 0 });
  });

  it("fails closed when the row before the checkpoint is missing: chain_broken at seq-1", () => {
    const { db, log, heads } = chain(5);
    db.prepare("DELETE FROM audit WHERE seq = 2").run();
    // The checkpoint row 3 is still there with its hash, but its link to row 2 cannot be checked.
    expect(verifyFromCheckpoint(log, heads[2]!)).toEqual({ ok: false, reason: "chain_broken", brokenAt: 2, lastVerifiedSeq: 0 });
  });

  it("fails on a gap after the checkpoint", () => {
    const { db, log, heads } = chain(6);
    db.prepare("DELETE FROM audit WHERE seq = 4").run();
    // The first row after the gap breaks the chain.
    expect(verifyFromCheckpoint(log, heads[1]!)).toEqual({ ok: false, reason: "chain_broken", brokenAt: 5, lastVerifiedSeq: 3 });
  });

  it("fails closed on a checkpoint without a valid sequence or hash", () => {
    const { log, heads } = chain(2);
    const bad: unknown[] = [null, {}, { seq: -1, hash: heads[0]!.hash }, { seq: 1.5, hash: heads[0]!.hash }, { seq: "1", hash: heads[0]!.hash },
      { seq: 1, hash: heads[0]!.hash.toUpperCase() }, { seq: 1, hash: "abc" }];
    for (const checkpoint of bad) expect(verifyFromCheckpoint(log, checkpoint as AuditCheckpoint)).toMatchObject({ ok: false, reason: "checkpoint_invalid" });
  });

  it("returns chain_broken, and does not throw, when the checkpoint row holds invalid JSON (review B-MIN-1)", async () => {
    const { db, log, heads } = chain(5);
    // A good checkpoint still verifies before the damage.
    expect(verifyFromCheckpoint(log, heads[2]!)).toEqual({ ok: true, lastVerifiedSeq: 5 });
    // The stored hash stays, so the checkpoint lookup matches and only the chain check can see the damage.
    db.prepare("UPDATE audit SET entry = '{not json' WHERE seq = 3").run();
    expect(() => log.get(3)).toThrow(SyntaxError);
    expect(log.hashAt(3)).toBe(heads[2]!.hash);
    expect(verifyFromCheckpoint(log, heads[2]!)).toEqual({ ok: false, reason: "chain_broken", brokenAt: 3, lastVerifiedSeq: 2 });
    expect(await verifyFromLatestCheckpoint(log, { latest: async () => heads[2]! })).toEqual({ ok: false, reason: "chain_broken", brokenAt: 3, lastVerifiedSeq: 2 });
    // A checkpoint before the damaged row reports the same break. A checkpoint after it still verifies its own suffix.
    expect(verifyFromCheckpoint(log, heads[0]!)).toEqual({ ok: false, reason: "chain_broken", brokenAt: 3, lastVerifiedSeq: 2 });
    expect(verifyFromCheckpoint(log, heads[3]!)).toEqual({ ok: true, lastVerifiedSeq: 5 });
  });
});

describe("verifyFromLatestCheckpoint", () => {
  it("uses the newest checkpoint of the store, and the full check when the store has none", async () => {
    const { db, log, heads } = chain(5);
    db.prepare("UPDATE audit SET entry = replace(entry, 'question 1', 'question X') WHERE seq = 1").run();
    expect(await verifyFromLatestCheckpoint(log, { latest: async () => heads[2]! })).toEqual({ ok: true, lastVerifiedSeq: 5 });
    expect(await verifyFromLatestCheckpoint(log, { latest: async () => null })).toMatchObject({ ok: false, reason: "chain_broken", brokenAt: 1 });
  });

  it("passes an error of the store to the caller", async () => {
    const { log } = chain(1);
    await expect(verifyFromLatestCheckpoint(log, { latest: async () => { throw new Error("store down"); } })).rejects.toThrow("store down");
  });
});

describe("checkpoint reads in two snapshots (review R-MIN-3, R-MIN-4)", () => {
  it("a head row that is deleted between hashAt() and verify() is never a success", async () => {
    const { db, log, heads } = chain(5);
    // The checkpoint is the head. Another connection deletes that row after the hash lookup.
    const reader: AuditCheckpointReader = {
      hashAt: (seq) => { const hash = log.hashAt(seq); db.prepare("DELETE FROM audit WHERE seq = ?").run(seq); return hash; },
      verify: (options) => log.verify(options),
    };
    expect(verifyFromCheckpoint(reader, heads[4]!)).toEqual({ ok: false, reason: "chain_broken", brokenAt: 5, lastVerifiedSeq: 0 });
  });

  it("the checkpoint functions need only the small reader, not the whole AuditLog", async () => {
    const { log, heads } = chain(3);
    const reader: AuditCheckpointReader = { hashAt: (seq) => log.hashAt(seq), verify: (options) => log.verify(options) };
    expect(verifyFromCheckpoint(reader, heads[1]!)).toEqual({ ok: true, lastVerifiedSeq: 3 });
    expect(await verifyFromLatestCheckpoint(reader, { latest: async () => null })).toEqual({ ok: true, lastVerifiedSeq: 3 });
  });
});
