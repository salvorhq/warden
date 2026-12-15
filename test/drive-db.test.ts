import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { RULE_OPERATIONS, RuleStore } from "../src/rules.js";

/** A rules table as an earlier release or another branch made it, with fictional rows. */
function oldDb(path: string, operations: string[], extraRows = "") {
  const old = new Database(path);
  old.exec(`CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, resource TEXT NOT NULL,
    operation TEXT NOT NULL DEFAULT '*' CHECK (operation IN (${operations.map((o) => `'${o}'`).join(",")})),
    decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')), source TEXT NOT NULL CHECK (source IN ('owner','grant')),
    created_at TEXT NOT NULL, created_by_request TEXT, note TEXT, UNIQUE (agent, resource, source, operation));
    INSERT INTO rules (id, agent, resource, operation, decision, source, created_at, note) VALUES
      (3, '*', 'email:*', 'search', 'allow', 'owner', '2026-10-01', 'Inbox'),
      (8, 'codex', 'vault://person/dob', '*', 'allow', 'grant', '2026-10-01', NULL),
      (20, '*', 'removed', '*', 'deny', 'owner', '2026-10-01', NULL)${extraRows};
    DELETE FROM rules WHERE id = 20;`);
  old.close();
}
const sqlOf = (db: Database.Database) => (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'rules'").get() as { sql: string }).sql;

describe("rules CHECK rebuild for the Drive operations", () => {
  it("rebuilds a main-branch table once, keeps IDs, notes and the ID history, and accepts create, update and move", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-drive-db-"));
    const path = join(dir, "warden.db");
    oldDb(path, ["*", "search", "read", "digest"]);
    try {
      let sql = "";
      for (let pass = 0; pass < 2; pass++) {
        const db = openDb(path);
        try {
          const rules = new RuleStore(db);
          expect(rules.list().filter((r) => r.id < 20).map((r) => [r.id, r.resource, r.operation, r.source, r.note])).toEqual([
            [3, "email:*", "search", "owner", "Inbox"], [8, "vault://person/dob", "*", "grant", null]]);
          if (pass === 0) {
            for (const op of ["create", "update", "move"] as const) {
              expect(rules.createOwnerRule("*", "gdrive:folder:fldFictional", "allow", op, null).id).toBeGreaterThan(20);
            }
            sql = sqlOf(db);
          } else expect(sqlOf(db)).toBe(sql);
          expect(rules.list()).toHaveLength(5);
          for (const op of RULE_OPERATIONS) expect(sqlOf(db)).toContain(`'${op}'`);
          expect(() => db.prepare("INSERT INTO rules (agent, resource, operation, decision, source, created_at) VALUES ('*', 'x', 'erase', 'ask', 'owner', 'x')").run()).toThrow(/CHECK/);
        } finally { db.close(); }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("rebuilds when only some operations are missing, as after the Calendar branch ('create' but no 'update')", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-drive-db-"));
    const path = join(dir, "warden.db");
    oldDb(path, ["*", "search", "read", "digest", "create"], ", (9, '*', 'gcal:*', 'create', 'ask', 'owner', '2026-10-02', 'Calendar')");
    try {
      const db = openDb(path);
      try {
        expect(sqlOf(db)).toContain("'update'");
        expect(new RuleStore(db).get(9)).toMatchObject({ resource: "gcal:*", operation: "create", note: "Calendar" });
      } finally { db.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps a rule whose operation another branch added (Granola 'transcript'), so the rebuild cannot fail", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-drive-db-"));
    const path = join(dir, "warden.db");
    oldDb(path, ["*", "search", "read", "digest", "transcript", "private_notes"], ", (11, '*', 'granola:*', 'transcript', 'deny', 'owner', '2026-10-02', 'Transcripts')");
    try {
      const db = openDb(path);
      try {
        expect(new RuleStore(db).get(11)).toMatchObject({ operation: "transcript", note: "Transcripts" });
        expect(sqlOf(db)).toContain("'move'");
        expect(sqlOf(db)).toContain("'transcript'");
      } finally { db.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
