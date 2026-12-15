import { describe, expect, it } from "vitest";
import { canonicalJson, SqliteAuditLog, type AuditEntry } from "../src/audit.js";
import { tempDb } from "./helpers.js";

const entry = (over: Partial<AuditEntry> = {}): AuditEntry => ({
  ts: "2026-10-12T10:00:00.000Z",
  agent: "codex",
  tool: "ask",
  question: "When was Alex born?",
  purpose: "Fill in a form",
  task_id: null,
  jev: null,
  items: [{ resource: "vault://person/dob", rule: "rule: ask (default)", decision: "ask", outcome: "pending" }],
  approval_path: "none",
  weak: false,
  status: "ok",
  request_id: "req_1",
  ...over,
});

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[{"y":2,"z":1}]},"b":1}');
  });
});

describe("SqliteAuditLog", () => {
  it("chains hashes", () => {
    const log = new SqliteAuditLog(tempDb());
    const a = log.append(entry());
    const b = log.append(entry({ agent: "grok-bot" }));
    expect(b.seq).toBe(a.seq + 1);
    expect(log.verify()).toEqual({ ok: true });
  });

  it("detects an edited entry", () => {
    const db = tempDb();
    const log = new SqliteAuditLog(db);
    log.append(entry());
    log.append(entry());
    log.append(entry());
    db.prepare("UPDATE audit SET entry = replace(entry, 'codex', 'evil') WHERE seq = 2").run();
    expect(log.verify()).toEqual({ ok: false, brokenAt: 2 });
  });

  it("detects a deleted entry", () => {
    const db = tempDb();
    const log = new SqliteAuditLog(db);
    log.append(entry());
    log.append(entry());
    log.append(entry());
    db.prepare("DELETE FROM audit WHERE seq = 2").run();
    expect(log.verify()).toEqual({ ok: false, brokenAt: 3 });
  });

  it("tail returns the newest entries in order", () => {
    const log = new SqliteAuditLog(tempDb());
    for (const agent of ["a", "b", "c"]) log.append(entry({ agent }));
    expect(log.tail(2).map((t) => t.entry.agent)).toEqual(["b", "c"]);
  });

  it("an empty log verifies", () => {
    expect(new SqliteAuditLog(tempDb()).verify()).toEqual({ ok: true });
  });

  it("detects an edited timestamp column and sequence", () => {
    const db = tempDb();
    const log = new SqliteAuditLog(db);
    log.append(entry());
    db.prepare("UPDATE audit SET ts = 'changed' WHERE seq = 1").run();
    expect(log.verify()).toEqual({ ok: false, brokenAt: 1 });
    db.prepare("UPDATE audit SET ts = ?, seq = 2 WHERE seq = 1").run(entry().ts);
    expect(log.verify()).toEqual({ ok: false, brokenAt: 2 });
  });

  it("keeps prototype-named JSON keys in the hash input", () => {
    expect(canonicalJson(JSON.parse('{"__proto__":{"a":1},"b":2}'))).toBe('{"__proto__":{"a":1},"b":2}');
  });

  it.each([-1, NaN, Infinity, 1.5])("rejects an invalid tail count %s", (count) => {
    expect(() => new SqliteAuditLog(tempDb()).tail(count)).toThrow(/non-negative/);
  });
});
