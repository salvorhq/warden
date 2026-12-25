import { describe, expect, it, vi } from "vitest";
import { RuleStore } from "../src/rules.js";
import { PendingStore } from "../src/pending.js";
import { SqliteAuditLog } from "../src/audit.js";
import { tempDb } from "./helpers.js";

describe("indexed rule finders", () => {
  it("matches list filters and preserves their order", () => {
    const db = tempDb(), rules = new RuleStore(db);
    for (const agent of ["a", "b", "*"]) {
      for (const resource of ["gdrive:file:one", "gdrive:folder:one", "notion:page:one", "vault://one"]) {
        rules.setOwnerRule(agent, resource, "deny");
        rules.setOwnerRule(agent, resource, "allow", "read");
      }
    }
    const list = rules.list();
    const who = (r: { agent: string }) => r.agent === "a" || r.agent === "*";
    expect(rules.findByAgent("a")).toEqual(list.filter(who));
    expect(rules.findByAgent("a", {}, false)).toEqual(list.filter((r) => r.agent === "a"));
    expect(rules.findByResourcePrefix("gdrive:", { agent: "a", source: "owner", decision: "deny", operation: "read" }))
      .toEqual(list.filter((r) => who(r) && r.resource.startsWith("gdrive:") && r.decision === "deny"));
    expect(rules.findByResourcePrefix("gdrive:", { agent: "a", includeWildcard: false, operation: "read" }))
      .toEqual(list.filter((r) => r.agent === "a" && r.resource.startsWith("gdrive:")));
    expect(rules.findByResourcePrefix("")).toEqual(list);
  });

  it.each(["test:%_", "test:é", "test:😀", "test:\u{10ffff}"])("uses literal prefix %s", (prefix) => {
    const rules = new RuleStore(tempDb());
    for (const resource of [prefix, prefix + "more", "test:other", "TEST:other"]) rules.setOwnerRule("a", resource, "ask");
    expect(rules.findByResourcePrefix(prefix)).toEqual(rules.list().filter((r) => r.resource.startsWith(prefix)));
  });

  it("uses indexes for both prefix and agent queries", () => {
    const db = tempDb(), rules = new RuleStore(db);
    const prepare = vi.spyOn(db, "prepare");
    rules.findByResourcePrefix("gdrive:");
    rules.findByResourcePrefix("gdrive:", { agent: "a" });
    const queries = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith("SELECT * FROM rules"));
    const details = queries.map((sql, i) => db.prepare("EXPLAIN QUERY PLAN " + sql).all(...(i ? ["a", "gdrive:", "gdrive;"] : ["gdrive:", "gdrive;"])));
    expect(JSON.stringify(details[0])).toContain("rules_resource_agent");
    expect(JSON.stringify(details[1])).toContain("sqlite_autoindex_rules_1");
  });
});

function queue() {
  const db = tempDb();
  const now = () => new Date("2026-02-01T00:00:00Z");
  const audit = new SqliteAuditLog(db), pending = new PendingStore(db, now, audit);
  const add = db.prepare(`INSERT INTO pending_requests
    (id, agent, approval_mode, native_approval, purpose, created_at, expires_at, operation) VALUES (?, 'fixture', ?, ?, 'Fixture', ?, ?, ?)`);
  const item = db.prepare("INSERT INTO pending_items VALUES (?, ?, 'Fixture', 'Fixture', ?, NULL)");
  const rows = [
    ["req_a", "owner", 0, "2026-01-02", "2099-01-01", ["pending", "denied"]],
    ["req_b", "owner", 0, "2026-01-01", "2099-01-01", ["pending", "approved_once"]],
    ["req_c", "owner", 0, "2026-01-01", "2026-01-31", ["approved_once", "approved_always"]],
    ["req_d", "owner", 0, "2026-01-01", "2026-02-01T00:00:00.000Z", ["pending"]],
    ["req_e", "owner", 0, "2026-01-01", "2099-01-01", ["delivered", "denied"]],
    ["req_f", "client", 0, "2026-01-01", "2026-01-31", ["pending"]],
    ["req_g", "client", 1, "2026-01-01", "2026-01-31", ["pending"]],
    ["req_h", "owner", 0, "2026-01-01", "2099-01-01", []],
  ] as const;
  for (const [id, mode, native, created, expires, states] of rows) {
    add.run(id, mode, native, created, expires, null);
    states.forEach((state, n) => item.run(id, `vault://${n}`, state));
  }
  return { db, audit, pending };
}

describe("indexed owner queue", () => {
  it("matches the old result, item order, expiry state, and audit bytes", () => {
    const old = queue(), next = queue();
    const ids = old.db.prepare("SELECT id FROM pending_requests ORDER BY created_at, id").all() as { id: string }[];
    const expected = ids.map(({ id }) => old.pending.get(id)!).filter((r) => r.items.some((i) => i.state === "pending"));
    expect(next.pending.listOwner()).toEqual(expected);
    expect(next.db.prepare("SELECT * FROM pending_items ORDER BY rowid").all()).toEqual(old.db.prepare("SELECT * FROM pending_items ORDER BY rowid").all());
    expect(next.db.prepare("SELECT * FROM audit ORDER BY seq").all()).toEqual(old.db.prepare("SELECT * FROM audit ORDER BY seq").all());
    expect(next.pending.listOwner()).toEqual(expected);
    // Every expired request is recorded, in each approval mode.
    expect(next.audit.tail(100)).toHaveLength(4);
  });

  it("uses indexes and does not fetch each request by id", () => {
    const { db, pending } = queue();
    const get = vi.spyOn(pending, "get");
    const prepare = vi.spyOn(db, "prepare");
    pending.listOwner();
    expect(get).not.toHaveBeenCalled();
    const query = prepare.mock.calls.map(([sql]) => sql).find((sql) => sql.startsWith("SELECT r.* FROM pending_requests"))!;
    const plan = JSON.stringify(db.prepare("EXPLAIN QUERY PLAN " + query).all());
    expect(plan).toContain("pending_state");
    expect(plan).toContain("SEARCH r USING INDEX sqlite_autoindex_pending_requests_1");
    expect(plan).not.toContain("SCAN");
    expect(JSON.stringify(db.prepare("EXPLAIN QUERY PLAN SELECT id FROM pending_requests WHERE expires_at <= ?").all("2026-02-01"))).toContain("pending_expiry");
    expect(JSON.stringify(db.prepare("EXPLAIN QUERY PLAN SELECT request_id FROM pending_items WHERE state = 'pending'").all())).toContain("pending_state");
  });

  it("keeps expiry fail-closed when the audit append fails", () => {
    const { db, pending, audit } = queue();
    vi.spyOn(audit, "append").mockImplementation(() => { throw new Error("audit failure"); });
    expect(() => pending.listOwner()).toThrow("audit failure");
    expect(db.prepare("SELECT state FROM pending_items WHERE request_id = 'req_c' ORDER BY rowid").all())
      .toEqual([{ state: "approved_once" }, { state: "approved_always" }]);
    expect(audit.head().seq).toBe(0);
  });
});
