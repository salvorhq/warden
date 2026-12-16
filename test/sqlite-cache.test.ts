import { describe, expect, it, vi } from "vitest";
import { statement } from "../src/store/sqlite/statements.js";
import { RuleStore } from "../src/rules.js";
import { tempDb } from "./helpers.js";

describe("SQLite statement cache", () => {
  it("shares statements between stores on one connection", () => {
    const db = tempDb();
    const prepare = vi.spyOn(db, "prepare");
    const a = new RuleStore(db), b = new RuleStore(db);
    a.find("test", "vault://test", "owner");
    b.find("test", "vault://test", "owner");
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("keeps connections and their data separate", () => {
    const a = tempDb(), b = tempDb();
    new RuleStore(a).setOwnerRule("a", "vault://test", "deny");
    expect(statement(a, "SELECT * FROM rules")).not.toBe(statement(b, "SELECT * FROM rules"));
    expect(statement(b, "SELECT * FROM rules").all()).toEqual([]);
  });

  it("bounds variable SQL and retains recent statements", () => {
    const db = tempDb();
    const first = statement(db, "SELECT 1");
    const hot = statement(db, "SELECT 2");
    for (let n = 3; n < 400; n++) {
      statement(db, `SELECT ${n}`);
      expect(statement(db, "SELECT 2")).toBe(hot);
    }
    expect(statement(db, "SELECT 1")).not.toBe(first);
  });

  it("reuses SQL across rollback and schema changes", () => {
    const db = tempDb();
    const sql = "SELECT count(*) AS n FROM rules";
    const cached = statement(db, sql);
    expect(() => db.transaction(() => {
      new RuleStore(db).setOwnerRule("a", "vault://test", "deny");
      throw new Error("rollback");
    })()).toThrow("rollback");
    db.exec("ALTER TABLE rules ADD COLUMN test_column TEXT");
    expect(statement(db, sql)).toBe(cached);
    expect(cached.get()).toEqual({ n: 0 });
    db.close();
    expect(() => cached.get()).toThrow();
  });
});
