import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { OWNER_DECIDED_SQL, SqliteAuditLog, type AuditEntry } from "../src/audit.js";
import { statement } from "../src/store/sqlite/statements.js";
import { tempDb } from "./helpers.js";

const entry = (n: number): AuditEntry => ({
  ts: `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`, agent: n % 2 ? "a" : "b", tool: "ask",
  question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none", weak: false,
  status: n % 2 ? "ok" : "pending", request_id: `req_${n}`, ...(n % 2 ? { source: "vault" } : {}),
});
function fixture(n = 7) {
  const db = tempDb(), log = new SqliteAuditLog(db);
  for (let i = 1; i <= n; i++) log.append(entry(i));
  return { db, log };
}

describe("audit queries", () => {
  it("returns the genesis head and an empty page on an empty chain", () => {
    const { log } = fixture(0);
    expect(log.head()).toEqual({ seq: 0, hash: "0".repeat(64) });
    expect(log.get(1)).toBeUndefined();
    expect(log.page({ limit: 3 })).toEqual([]);
    expect(log.verify({ batch: 1 })).toEqual({ ok: true, lastVerifiedSeq: 0 });
  });

  it("gets any sequence and keeps the legacy tail order", () => {
    const { log } = fixture();
    expect(log.head()).toEqual({ seq: 7, hash: log.get(7)!.hash });
    expect(log.get(1)!.entry).toEqual(entry(1));
    expect(log.tail(3)).toEqual(log.page({ limit: 3 }).reverse());
  });

  it("uses exclusive cursors without gaps or duplicates after an append", () => {
    const { log } = fixture();
    const first = log.page({ limit: 3 });
    log.append(entry(8));
    const second = log.page({ beforeSeq: first.at(-1)!.seq, limit: 3 });
    const third = log.page({ beforeSeq: second.at(-1)!.seq, limit: 3 });
    expect([...first, ...second, ...third].map((r) => r.seq)).toEqual([7, 6, 5, 4, 3, 2, 1]);
    expect(log.page({ beforeSeq: 1, limit: 3 })).toEqual([]);
  });

  it("applies combined SQL filters before the limit", () => {
    const { log } = fixture();
    expect(log.page({ limit: 2, filter: { agent: "a", tool: "ask", status: "ok", source: "vault",
      fromTs: entry(3).ts, toTs: entry(5).ts } }).map((r) => r.seq)).toEqual([5, 3]);
    expect(log.page({ limit: 1, filter: { requestId: "req_1" } }).map((r) => r.seq)).toEqual([1]);
    expect(log.page({ limit: 1, filter: { agent: "a' OR 1=1 --" } })).toEqual([]);
  });

  it("finds the owner answer of a request through the index, without a scan of the audit table", () => {
    const { db, log } = fixture();
    log.append({ ...entry(8), tool: "owner_decision" });
    expect(log.ownerDecided("req_8", entry(8).ts)).toBe(true);
    expect(log.ownerDecided("req_8", entry(9).ts)).toBe(false);
    // Another tool has this request ID.
    expect(log.ownerDecided("req_7", entry(1).ts)).toBe(false);
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${OWNER_DECIDED_SQL}`).all("req_8", entry(8).ts) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
    expect(plan).toMatch(/SEARCH audit USING (COVERING )?INDEX audit_owner_decision \(<expr>=\? AND ts>\?\)/);
    expect(plan).not.toContain("SCAN");
  });

  it.each([0, -1, 1.5, NaN, Infinity, 10_001])("rejects invalid limits and batch sizes: %s", (n) => {
    const { log } = fixture(0);
    expect(() => log.page({ limit: n })).toThrow();
    expect(() => log.verify({ batch: n })).toThrow();
  });

  it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid sequences: %s", (n) => {
    const { log } = fixture(0);
    expect(() => log.get(n)).toThrow();
    expect(() => log.page({ beforeSeq: n, limit: 1 })).toThrow();
    expect(() => log.verify({ fromSeq: n })).toThrow();
  });
});

describe("audit batch verification", () => {
  it("bounds every read and reports the last verified sequence", () => {
    const { db, log } = fixture();
    const batch = statement(db, `SELECT seq, ts, entry, prev_hash, hash FROM audit
          WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?`);
    const all = vi.spyOn(batch, "all");
    expect(log.verify({ batch: 2 })).toEqual({ ok: true, lastVerifiedSeq: 7 });
    expect(all).toHaveBeenCalledTimes(4);
    expect(all.mock.calls.map((c) => c[2])).toEqual([2, 2, 2, 2]);
    expect(all.mock.results.map((r) => r.value.length)).toEqual([2, 2, 2, 1]);
  });

  it.each(["entry", "ts", "hash", "prev_hash"])("detects %s corruption across a batch boundary", (column) => {
    const { db, log } = fixture();
    db.prepare(`UPDATE audit SET ${column} = 'changed' WHERE seq = 3`).run();
    expect(log.verify({ batch: 2 })).toEqual({ ok: false, brokenAt: 3, lastVerifiedSeq: 2 });
    expect(log.verify()).toEqual({ ok: false, brokenAt: 3 });
  });

  it("detects a gap across batches", () => {
    const { db, log } = fixture();
    db.exec("DELETE FROM audit WHERE seq = 3");
    expect(log.verify({ batch: 2 })).toEqual({ ok: false, brokenAt: 4, lastVerifiedSeq: 2 });
  });

  it("detects malformed JSON even when its hash matches", () => {
    const { db, log } = fixture(1);
    const hash = createHash("sha256").update("0".repeat(64)).update("{").digest("hex");
    db.prepare("UPDATE audit SET entry = '{', hash = ? WHERE seq = 1").run(hash);
    expect(log.verify({})).toEqual({ ok: false, brokenAt: 1, lastVerifiedSeq: 0 });
  });

  it("checks a suffix against its predecessor and states the trusted prefix limit", () => {
    const { db, log } = fixture();
    expect(log.verify({ fromSeq: 3, batch: 2 })).toEqual({ ok: true, lastVerifiedSeq: 7 });
    expect(log.verify({ fromSeq: 8 })).toEqual({ ok: true, lastVerifiedSeq: 7 });
    expect(log.verify({ fromSeq: 9 })).toEqual({ ok: false, brokenAt: 8, lastVerifiedSeq: 0 });
    db.exec("UPDATE audit SET entry = 'changed' WHERE seq = 1");
    expect(log.verify({ fromSeq: 3 })).toEqual({ ok: true, lastVerifiedSeq: 7 });
    expect(log.verify()).toEqual({ ok: false, brokenAt: 1 });
    db.exec("UPDATE audit SET hash = 'changed' WHERE seq = 2");
    expect(log.verify({ fromSeq: 3 })).toEqual({ ok: false, brokenAt: 3, lastVerifiedSeq: 2 });
  });
});
