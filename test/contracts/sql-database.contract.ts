/**
 * The SqlDatabase contract suite (hosted plan v3, section 4.3, items S1 and S10). The contract is in
 * src/ports/sql.ts and docs/ports-sql.md.
 *
 * runSqlDatabaseContract(name, makeDb) runs two groups of tests on databases that makeDb() opens:
 *  1. The port: run, get, all, iterate, pluck, changes, lastInsertRowid, exec, transactions (nested ones too) and
 *     the portable pragmas.
 *  2. The stores: initSchema, then agents, rules, pending requests, the audit log with its chain check, and write
 *     executions, on that database.
 *
 * Self-hosted runs it on better-sqlite3 (test/contracts/sql-database.test.ts). The hosted repository imports this
 * file and runs it in workerd on the Durable Object adapter. So this file imports only vitest, the SqlDatabase port
 * and core modules that the hosted entry reaches: no node:fs and no SQLite driver. makeDb() must return a new, empty
 * database for each call. What a driver refuses (such as journal_mode) is not part of this contract.
 */
import { describe, expect, it } from "vitest";
import { AgentStore } from "../../src/agents.js";
import { verifyFromCheckpoint, verifyFullChain } from "../../src/application/audit-chain.js";
import { SqliteAuditLog, type AuditEntry } from "../../src/audit.js";
import { commandIdFor, WriteExecutionStore } from "../../src/executions.js";
import { PendingStore } from "../../src/pending.js";
import type { SqlDatabase } from "../../src/ports/sql.js";
import { RuleStore } from "../../src/rules.js";
import { initSchema, SCHEMA_VERSION } from "../../src/store/sqlite/migrations/index.js";

export type MakeSqlDatabase = () => SqlDatabase | Promise<SqlDatabase>;

export function runSqlDatabaseContract(name: string, makeDb: MakeSqlDatabase): void {
  describe(`SqlDatabase contract: ${name}`, () => {
    portContract(makeDb);
  });
  describe(`SqlDatabase store contract: ${name}`, () => {
    storeContract(makeDb);
  });
}

const table = (db: SqlDatabase) => db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL, n INTEGER)");
const names = (db: SqlDatabase) => (db.prepare("SELECT name FROM t ORDER BY id").pluck().all() as string[]);

function portContract(makeDb: MakeSqlDatabase): void {
  it("is open", async () => {
    const db = await makeDb();
    expect(db.open).toBe(true);
    expect(db.inTransaction).toBe(false);
  });

  it("run() returns changes and lastInsertRowid", async () => {
    const db = await makeDb();
    table(db);
    const first = db.prepare("INSERT INTO t (name, n) VALUES (?, ?)").run("a", 1);
    expect(first.changes).toBe(1);
    expect(Number(first.lastInsertRowid)).toBe(1);
    const second = db.prepare("INSERT INTO t (name, n) VALUES (?, ?)").run("b", 2);
    expect(Number(second.lastInsertRowid)).toBe(2);
    expect(db.prepare("UPDATE t SET n = n + 10").run().changes).toBe(2);
    expect(db.prepare("UPDATE t SET n = 0 WHERE id = ?").run(99).changes).toBe(0);
    expect(db.prepare("DELETE FROM t WHERE id = ?").run(1).changes).toBe(1);
    // A statement that writes nothing reports 0, also right after a write.
    expect(db.prepare("SELECT * FROM t").run().changes).toBe(0);
    expect(db.prepare("CREATE TABLE u (x)").run().changes).toBe(0);
  });

  it("changes counts the rows of the statement, not index rows and not trigger rows", async () => {
    const db = await makeDb();
    db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, n INTEGER);
      CREATE INDEX t_n ON t (n);
      CREATE TABLE log (name TEXT);
      CREATE TRIGGER t_log AFTER INSERT ON t BEGIN INSERT INTO log (name) VALUES (NEW.name); INSERT INTO log (name) VALUES (NEW.name); END;`);
    expect(db.prepare("INSERT INTO t (name, n) VALUES (?, ?)").run("a", 1).changes).toBe(1);
    expect(db.prepare("SELECT COUNT(*) FROM log").pluck().get()).toBe(2);
  });

  it("binds positional parameters, null and numbers", async () => {
    const db = await makeDb();
    table(db);
    db.prepare("INSERT INTO t (name, n) VALUES (?, ?)").run("a", null);
    db.prepare("INSERT INTO t (name, n) VALUES (?, ?)").run("b", 9_007_199_254_740_991);
    expect(db.prepare("SELECT n FROM t WHERE name = ?").get("a")).toEqual({ n: null });
    expect(db.prepare("SELECT n FROM t WHERE name = ?").get("b")).toEqual({ n: 9_007_199_254_740_991 });
    expect(db.prepare("SELECT ? AS x, ? AS y, ? AS z").get(1.5, "fictional", -3)).toEqual({ x: 1.5, y: "fictional", z: -3 });
  });

  it("get() returns the first row or undefined, all() every row, iterate() each row", async () => {
    const db = await makeDb();
    table(db);
    const insert = db.prepare("INSERT INTO t (name, n) VALUES (?, ?)");
    for (const [n, name] of ["a", "b", "c"].entries()) insert.run(name, n);
    expect(db.prepare("SELECT name, n FROM t ORDER BY id").get()).toEqual({ name: "a", n: 0 });
    expect(db.prepare("SELECT name FROM t WHERE id = ?").get(99)).toBeUndefined();
    expect(db.prepare("SELECT name FROM t ORDER BY id").all()).toEqual([{ name: "a" }, { name: "b" }, { name: "c" }]);
    expect(db.prepare("SELECT name FROM t WHERE id > ?").all(99)).toEqual([]);
    expect([...db.prepare("SELECT name FROM t ORDER BY id").iterate()]).toEqual([{ name: "a" }, { name: "b" }, { name: "c" }]);
  });

  it("an early exit from iterate() leaves the database usable", async () => {
    const db = await makeDb();
    table(db);
    for (const name of ["a", "b", "c"]) db.prepare("INSERT INTO t (name) VALUES (?)").run(name);
    for (const row of db.prepare("SELECT name FROM t ORDER BY id").iterate()) { expect(row).toEqual({ name: "a" }); break; }
    db.prepare("INSERT INTO t (name) VALUES (?)").run("d");
    expect(names(db)).toEqual(["a", "b", "c", "d"]);
  });

  it("pluck() returns the first column, and pluck(false) turns it off", async () => {
    const db = await makeDb();
    table(db);
    for (const name of ["a", "b"]) db.prepare("INSERT INTO t (name, n) VALUES (?, 1)").run(name);
    const stmt = db.prepare("SELECT name, n FROM t ORDER BY id");
    expect(stmt.pluck().get()).toBe("a");
    expect(stmt.all()).toEqual(["a", "b"]);
    expect([...stmt.iterate()]).toEqual(["a", "b"]);
    expect(stmt.pluck(false).get()).toEqual({ name: "a", n: 1 });
  });

  it("a prepared statement runs many times", async () => {
    const db = await makeDb();
    table(db);
    const insert = db.prepare("INSERT INTO t (name, n) VALUES (?, ?)");
    for (let n = 0; n < 50; n++) insert.run(`r${n}`, n);
    expect(db.prepare("SELECT COUNT(*) AS c, SUM(n) AS s FROM t").get()).toEqual({ c: 50, s: 1225 });
  });

  it("exec() runs several statements", async () => {
    const db = await makeDb();
    expect(db.exec("CREATE TABLE a (x); CREATE TABLE b (y); INSERT INTO a VALUES (1); INSERT INTO b VALUES (2);")).toBe(db);
    expect(db.prepare("SELECT (SELECT x FROM a) AS x, (SELECT y FROM b) AS y").get()).toEqual({ x: 1, y: 2 });
  });

  it("transaction() commits, passes arguments and returns the result", async () => {
    const db = await makeDb();
    table(db);
    const add = db.transaction((first: string, second: string) => {
      expect(db.inTransaction).toBe(true);
      db.prepare("INSERT INTO t (name) VALUES (?)").run(first);
      db.prepare("INSERT INTO t (name) VALUES (?)").run(second);
      return "done";
    });
    expect(add("a", "b")).toBe("done");
    expect(add.deferred("c", "d")).toBe("done");
    expect(add.immediate("e", "f")).toBe("done");
    expect(add.exclusive("g", "h")).toBe("done");
    expect(db.inTransaction).toBe(false);
    expect(names(db)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
  });

  it("a throw rolls back every write of the transaction and passes the error on", async () => {
    const db = await makeDb();
    table(db);
    db.prepare("INSERT INTO t (name) VALUES ('kept')").run();
    const failing = db.transaction(() => {
      db.prepare("INSERT INTO t (name) VALUES ('lost')").run();
      db.prepare("UPDATE t SET name = 'changed' WHERE name = 'kept'").run();
      throw new Error("fictional failure");
    });
    expect(() => failing.immediate()).toThrow("fictional failure");
    expect(db.inTransaction).toBe(false);
    expect(names(db)).toEqual(["kept"]);
  });

  it("a constraint error inside a transaction rolls it back", async () => {
    const db = await makeDb();
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)");
    const add = db.transaction(() => {
      db.prepare("INSERT INTO t (name) VALUES ('a')").run();
      db.prepare("INSERT INTO t (name) VALUES ('a')").run();
    });
    expect(() => add()).toThrow();
    expect(db.prepare("SELECT COUNT(*) FROM t").pluck().get()).toBe(0);
  });

  it("a nested transaction that throws rolls back only its own writes when the outer function catches", async () => {
    const db = await makeDb();
    table(db);
    const outer = db.transaction(() => {
      db.prepare("INSERT INTO t (name) VALUES ('outer-before')").run();
      try {
        db.transaction(() => {
          expect(db.inTransaction).toBe(true);
          db.prepare("INSERT INTO t (name) VALUES ('inner')").run();
          throw new Error("inner failure");
        }).immediate();
      } catch (error) {
        expect((error as Error).message).toBe("inner failure");
      }
      expect(db.inTransaction).toBe(true);
      // A nested transaction that succeeds keeps its writes.
      db.transaction(() => { db.prepare("INSERT INTO t (name) VALUES ('inner-ok')").run(); })();
      db.prepare("INSERT INTO t (name) VALUES ('outer-after')").run();
    });
    outer.immediate();
    expect(names(db)).toEqual(["outer-before", "inner-ok", "outer-after"]);
  });

  it("an error that leaves a nested transaction uncaught rolls back everything", async () => {
    const db = await makeDb();
    table(db);
    const outer = db.transaction(() => {
      db.prepare("INSERT INTO t (name) VALUES ('outer')").run();
      db.transaction(() => {
        db.prepare("INSERT INTO t (name) VALUES ('inner')").run();
        throw new Error("uncaught");
      })();
    });
    expect(() => outer()).toThrow("uncaught");
    expect(names(db)).toEqual([]);
    expect(db.inTransaction).toBe(false);
  });

  it("runs the portable pragmas", async () => {
    const db = await makeDb();
    db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parent (id), label TEXT);
      CREATE INDEX child_parent ON child (parent);`);
    db.pragma("foreign_keys = ON");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect((db.pragma("table_info(child)") as Array<{ name: string }>).map((c) => c.name)).toEqual(["id", "parent", "label"]);
    expect((db.pragma("table_xinfo(child)") as Array<{ name: string }>).map((c) => c.name)).toEqual(["id", "parent", "label"]);
    expect((db.pragma("table_list") as Array<{ name: string }>).map((t) => t.name)).toEqual(expect.arrayContaining(["parent", "child"]));
    expect((db.pragma("index_list(child)") as Array<{ name: string }>).map((i) => i.name)).toContain("child_parent");
    expect((db.pragma("index_info(child_parent)") as Array<{ name: string }>).map((c) => c.name)).toEqual(["parent"]);
    expect((db.pragma("index_xinfo(child_parent)") as Array<{ name: string | null }>).map((c) => c.name)).toContain("parent");
    expect((db.pragma("foreign_key_list(child)") as Array<{ table: string }>).map((f) => f.table)).toEqual(["parent"]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("foreign_key_check(child)")).toEqual([]);
    // foreign_keys is on, so a broken reference fails.
    expect(() => db.prepare("INSERT INTO child (parent) VALUES (?)").run(42)).toThrow();
  });
}

const entry = (n: number): AuditEntry => ({
  ts: `2026-10-12T10:00:${String(n % 60).padStart(2, "0")}.000Z`, agent: "codex", tool: "ask", question: `fictional question ${n}`, purpose: "Fill in a form",
  task_id: null, jev: null, items: [], approval_path: "none", weak: false, status: "ok", request_id: `req_${n}`,
});

function storeContract(makeDb: MakeSqlDatabase): void {
  const open = async () => { const db = await makeDb(); initSchema(db); return db; };

  it("initSchema applies the current schema, and a second call changes nothing", async () => {
    const db = await open();
    expect(db.prepare("SELECT version FROM schema_version").pluck().all()).toEqual([SCHEMA_VERSION]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all();
    initSchema(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all()).toEqual(tables);
    expect(tables).toEqual(expect.arrayContaining(["agents", "rules", "pending_requests", "pending_items", "audit", "write_executions"]));
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
  });

  it("agents: add, verify the token, rotate and remove", async () => {
    const agents = new AgentStore(await open());
    const { agent, token } = agents.add("codex", { approvalMode: "owner" });
    expect(agent).toMatchObject({ id: "codex", approval_mode: "owner" });
    expect(agents.verify(token)?.id).toBe("codex");
    expect(() => agents.add("codex")).toThrow(/exists/);
    const next = agents.rotate("codex");
    expect(agents.verify(token)).toBeUndefined();
    expect(agents.verify(next)?.id).toBe("codex");
    expect(agents.remove("codex")).toBe(true);
    expect(agents.list()).toEqual([]);
  });

  it("rules: create, find, update and remove an owner rule", async () => {
    const rules = new RuleStore(await open());
    const rule = rules.createOwnerRule("codex", "vault://person/dob", "allow", "*", "fictional note");
    expect(rule).toMatchObject({ agent: "codex", resource: "vault://person/dob", decision: "allow", note: "fictional note" });
    expect(rules.find("codex", "vault://person/dob", "owner")?.id).toBe(rule.id);
    expect(rules.updateOwnerRule(rule.id, { agent: "codex", decision: "deny", operation: "*", note: null })).toMatchObject({ decision: "deny" });
    expect(rules.list()).toHaveLength(1);
    expect(rules.remove(rule.id)).toBe(true);
    expect(rules.get(rule.id)).toBeUndefined();
  });

  it("pending requests: create, answer once, claim delivery once", async () => {
    const db = await open();
    const audit = new SqliteAuditLog(db);
    const pending = new PendingStore(db, () => new Date("2026-10-12T20:00:00Z"), audit);
    const items = [
      { uri: "vault://person/dob", description: "Alex's date of birth", reason: "rule: ask (default)" },
      { uri: "vault://home/address", description: "Alex's home street address", reason: "rule: ask (default)" },
    ];
    const request = pending.create({ agent: "codex", question: "q", purpose: "p", taskId: null, items }, 24);
    expect(request.items.map((i) => i.state)).toEqual(["pending", "pending"]);
    expect(pending.answer(request.id, { "vault://person/dob": "allow_once" })).toEqual(["vault://person/dob"]);
    expect(pending.answer(request.id, { "vault://person/dob": "deny", "vault://home/address": "deny" })).toEqual(["vault://home/address"]);
    expect(pending.claimDelivery(request.id, ["vault://person/dob"])).toEqual(["vault://person/dob"]);
    expect(pending.claimDelivery(request.id, ["vault://person/dob"])).toEqual([]);
  });

  it("audit: append in a transaction, verify the chain, from a checkpoint too, and find a change", async () => {
    const db = await open();
    const audit = new SqliteAuditLog(db);
    const heads = Array.from({ length: 5 }, (_, n) => audit.append(entry(n + 1)));
    expect(audit.head()).toEqual(heads[4]);
    // An append inside an outer transaction is a nested transaction.
    const outer = db.transaction(() => audit.append(entry(6)));
    expect(outer.immediate().seq).toBe(6);
    expect(audit.verify()).toEqual({ ok: true });
    expect(verifyFullChain(audit)).toEqual({ ok: true, lastVerifiedSeq: 6 });
    expect(verifyFromCheckpoint(audit, heads[2]!)).toEqual({ ok: true, lastVerifiedSeq: 6 });
    // A failed outer transaction takes its audit entry with it.
    expect(() => db.transaction(() => { audit.append(entry(7)); throw new Error("fictional failure"); })()).toThrow("fictional failure");
    expect(audit.head().seq).toBe(6);
    db.prepare("UPDATE audit SET entry = replace(entry, 'question 4', 'question X') WHERE seq = 4").run();
    expect(audit.verify()).toEqual({ ok: false, brokenAt: 4 });
    expect(verifyFromCheckpoint(audit, heads[2]!)).toMatchObject({ ok: false, reason: "chain_broken", brokenAt: 4 });
  });

  it("write executions: begin once, finish once, and a second begin refuses", async () => {
    const db = await open();
    const audit = new SqliteAuditLog(db);
    const executions = new WriteExecutionStore(db, () => new Date("2026-10-14T00:00:00Z"), audit);
    const id = commandIdFor("req_fictional0001", "gdrive:request");
    const base = { requestId: "req_fictional0001", agent: "codex", source: "gdrive", tool: "gdrive_create_file", resource: "gdrive:file:fictional" };
    executions.begin({ commandId: id, ...base, intentSeq: 1 });
    expect(executions.get(id)).toMatchObject({ state: "intent", attempts: 1 });
    expect(() => executions.begin({ commandId: id, ...base, intentSeq: 2 })).toThrow(/already/);
    expect(executions.finish(id, "succeeded", 3)).toBe(true);
    expect(executions.finish(id, "outcome_unknown", 4)).toBe(false);
    expect(executions.unreconciled()).toEqual([]);
  });
}
