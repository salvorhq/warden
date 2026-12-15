import { describe, expect, it } from "vitest";
import { SqliteAuditLog, type AuditEntry } from "../src/audit.js";
import { PendingStore } from "../src/pending.js";
import { tempDb } from "./helpers.js";

// expire() runs its own .immediate() transaction. The message, Granola, Notion, Drive and calendar flows call
// PendingStore.get inside the app's transaction helper, db.transaction(run).immediate(). better-sqlite3 turns the inner
// transaction into a savepoint. These tests prove it. Fictional data only.

const DOB = "vault://person/dob";
const items = [{ uri: DOB, description: "Alex's date of birth", reason: "rule: ask (default)" }];

function setup(append?: (entry: AuditEntry) => { seq: number; hash: string }) {
  let now = new Date("2026-11-01T12:00:00Z");
  const db = tempDb();
  const audit = new SqliteAuditLog(db);
  const store = new PendingStore(db, () => now, append ? { append } : audit);
  const req = store.create({ agent: "demo-agent", approvalMode: "owner", question: "q", purpose: "Fill in a form", taskId: null, items }, 24);
  now = new Date("2026-11-02T13:00:00Z");
  // The same helper as src/app.ts.
  const transaction = <T>(run: () => T): T => db.transaction(run).immediate();
  const state = () => (db.prepare("SELECT state FROM pending_items WHERE request_id = ?").get(req.id) as { state: string }).state;
  const marks = () => (db.prepare("SELECT COUNT(*) AS n FROM pending_requests WHERE purpose = 'outer write'").get() as { n: number }).n;
  const outerWrite = () => db.prepare("UPDATE pending_requests SET purpose = 'outer write' WHERE id = ?").run(req.id);
  return { db, audit, store, req, transaction, state, marks, outerWrite };
}

describe("expire() inside an outer transaction", () => {
  it("nests as a savepoint: one expiry entry, and the outer transaction commits both", () => {
    const { db, audit, store, req, transaction, state, marks, outerWrite } = setup();
    const got = transaction(() => {
      expect(db.inTransaction).toBe(true);
      const r = store.get(req.id)!;
      outerWrite();
      // A second read in the same outer transaction writes no second entry.
      store.get(req.id);
      return r;
    });
    expect(got.items[0]!.state).toBe("expired");
    expect(db.inTransaction).toBe(false);
    expect(state()).toBe("expired");
    expect(marks()).toBe(1);
    const expired = audit.tail(10).filter(({ entry }) => entry.tool === "request_expired");
    expect(expired).toHaveLength(1);
    expect(expired[0]!.entry.request_id).toBe(req.id);
    expect(audit.verify()).toEqual({ ok: true });
  });

  it("rolls back the expiry and its entry together when the outer transaction throws later", () => {
    const { audit, store, req, transaction, state, marks, outerWrite } = setup();
    expect(() => transaction(() => {
      expect(store.get(req.id)!.items[0]!.state).toBe("expired");
      outerWrite();
      throw new Error("the outer call failed");
    })).toThrow("the outer call failed");
    expect(state()).toBe("pending");
    expect(marks()).toBe(0);
    expect(audit.tail(10)).toHaveLength(0);
    expect(audit.verify()).toEqual({ ok: true });
    // The next read applies the expiry again, once.
    store.get(req.id);
    expect(audit.tail(10).filter(({ entry }) => entry.tool === "request_expired")).toHaveLength(1);
  });

  it("fails closed in a nested call: a failed audit append undoes the expiry, and the error goes up", () => {
    const { db, store, req, transaction, state, marks, outerWrite } = setup(() => { throw new Error("audit is down"); });
    expect(() => transaction(() => {
      outerWrite();
      store.get(req.id);
    })).toThrow("audit is down");
    expect(db.inTransaction).toBe(false);
    expect(state()).toBe("pending");
    expect(marks()).toBe(0);
    // When the outer caller catches the error and goes on, only the savepoint rolls back: the expiry is undone, the outer write stays.
    let caught: unknown;
    transaction(() => {
      outerWrite();
      try { store.get(req.id); } catch (e) { caught = e; }
    });
    expect((caught as Error).message).toBe("audit is down");
    expect(state()).toBe("pending");
    expect(marks()).toBe(1);
  });
});
