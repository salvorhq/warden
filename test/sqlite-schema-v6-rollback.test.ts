import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { DrivePolicy } from "../src/drive/policy.js";
import { ALL_DRIVE, folderUri } from "../src/drive/uri.js";
import { RuleStore, type RuleRow } from "../src/rules.js";
import { initSchema, SCHEMA_VERSION } from "../src/store/sqlite/migrations/index.js";
import { rulesPage } from "../src/web/pages/rules.js";

const open: Database.Database[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

const versionOf = (db: Database.Database) => db.prepare("SELECT version FROM schema_version").pluck().all();
const schemaOf = (db: Database.Database) => db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();

/** The database that migration 6 of the newer core leaves: the rules table is rebuilt with `copy` and `restore` in its CHECK list. */
function versionSix(): Database.Database {
  const db = new Database(":memory:"); open.push(db);
  initSchema(db);
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rules'").pluck().get() as string;
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'rules' AND sql IS NOT NULL").pluck().all() as string[];
  const widened = table.replace("'delete'", "'delete','copy','restore'");
  expect(widened).not.toBe(table);
  db.exec(`DROP TABLE rules; ${widened}; ${indexes.join(";")}; UPDATE schema_version SET version = 6;`);
  return db;
}
/** This build cannot create these rules, so the test inserts the row as the newer core stored it. */
function insertRule(db: Database.Database, resource: string, operation: "copy" | "restore", decision: "allow" | "ask" | "deny"): void {
  db.prepare("INSERT INTO rules (agent, resource, operation, decision, source, created_at) VALUES ('codex', ?, ?, ?, 'owner', '2026-01-01T00:00:00.000Z')")
    .run(resource, operation, decision);
}

describe("rollback build: a database at the additive schema version 6", () => {
  it("opens it again and again, keeps version 6 and changes no table or rule", () => {
    const db = versionSix();
    insertRule(db, folderUri("FOLDER1"), "copy", "allow");
    const schema = schemaOf(db);
    const rules = db.prepare("SELECT * FROM rules").all();
    for (let pass = 0; pass < 2; pass++) {
      initSchema(db);
      expect(versionOf(db)).toEqual([6]);
      expect(schemaOf(db)).toEqual(schema);
      expect(db.prepare("SELECT * FROM rules").all()).toEqual(rules);
    }
  });

  it("still closes an open forget gate when it opens version 6", () => {
    const db = versionSix();
    db.exec("UPDATE memory_forget_gate SET open = 1");
    initSchema(db);
    expect(db.prepare("SELECT DISTINCT open FROM memory_forget_gate").pluck().all()).toEqual([0]);
  });

  it("creates, changes, lists and removes rules next to a copy rule", () => {
    const db = versionSix();
    insertRule(db, folderUri("FOLDER1"), "copy", "allow");
    initSchema(db);
    const rules = new RuleStore(db);
    const made = rules.createOwnerRule("codex", folderUri("FOLDER2"), "ask", "read", null);
    expect(rules.updateOwnerRule(made.id, { agent: "codex", decision: "allow", operation: "read", note: "Fixture" })).toMatchObject({ decision: "allow", note: "Fixture" });
    expect(rules.list().map((r) => r.operation as string)).toEqual(["copy", "read"]);
    expect(rules.remove(made.id)).toBe(true);
    expect(rules.remove(rules.list()[0]!.id)).toBe(true);
    expect(rules.list()).toEqual([]);
  });

  it.each(["copy", "restore"] as const)("gives no Drive access from a rule for %s, and a Deny still wins", (operation) => {
    const db = versionSix();
    insertRule(db, folderUri("FOLDER1"), operation, "allow");
    insertRule(db, ALL_DRIVE, operation, "allow");
    initSchema(db);
    const rules = new RuleStore(db);
    const policy = new DrivePolicy(rules, 0);
    const kinds = () => (["search", "read", "create", "update", "move"] as const).map((op) =>
      policy.decide({ agent: "codex", operation: op, target: { file: "FILE1", levels: [["FOLDER1"]] }, purposeFit: 1 }).kind);
    const denied = ["deny", "deny", "deny", "deny", "deny"];
    expect(kinds()).toEqual(denied);
    expect(policy.fullDrive("codex", "read")).toBe(false);
    // A wider Allow does not open the folder: this build reads the rule as "other operations only", which closes the folder.
    rules.setOwnerRule("*", ALL_DRIVE, "allow");
    expect(kinds()).toEqual(denied);
    // A rule for any operation on the folder itself works as before.
    rules.setOwnerRule("codex", folderUri("FOLDER1"), "allow");
    expect(kinds()).toEqual(["allow", "allow", "ask", "ask", "ask"]);
    rules.setOwnerRule("codex", folderUri("FOLDER1"), "deny");
    expect(kinds()).toEqual(denied);
  });

  it("shows the Rules page with copy and restore rules", () => {
    const db = versionSix();
    for (const [operation, decision] of [["copy", "allow"], ["restore", "deny"]] as const) insertRule(db, folderUri("FOLDER1"), operation, decision);
    initSchema(db);
    const rows: RuleRow[] = new RuleStore(db).list();
    const html = rulesPage(rows, ["codex"], "csrf", 0).html;
    expect(html).toContain("copy · a Drive folder");
    expect(html).toContain("restore · a Drive folder");
  });

  it("refuses version 7 and changes nothing", () => {
    const db = versionSix();
    db.exec("UPDATE schema_version SET version = 7; UPDATE memory_forget_gate SET open = 1");
    const schema = schemaOf(db);
    expect(() => initSchema(db)).toThrow(/newer than supported version/);
    expect(versionOf(db)).toEqual([7]);
    expect(schemaOf(db)).toEqual(schema);
    expect(db.prepare("SELECT DISTINCT open FROM memory_forget_gate").pluck().all()).toEqual([1]);
  });

  it("still creates a new database at version 5", () => {
    const db = new Database(":memory:"); open.push(db);
    initSchema(db);
    expect(SCHEMA_VERSION).toBe(5);
    expect(versionOf(db)).toEqual([5]);
  });
});
