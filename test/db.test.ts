import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import Database from "better-sqlite3";
import { AgentStore, hashToken } from "../src/agents.js";
import { PendingStore } from "../src/pending.js";
import { RuleStore } from "../src/rules.js";

describe("openDb", () => {
  it("restricts the database and its journal files before data writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-permissions-"));
    const path = join(dir, "warden.db");
    writeFileSync(path, "", { mode: 0o644 });
    const db = openDb(path);
    try {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      for (const suffix of ["-wal", "-shm"]) {
        if (existsSync(path + suffix)) expect(statSync(path + suffix).mode & 0o777).toBe(0o600);
      }
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("migrates existing identities and requests without changing credentials or state", () => {
  const dir = mkdtempSync(join(tmpdir(), "warden-migration-"));
  const path = join(dir, "warden.db");
  const old = new Database(path);
  const token = `wdn_${"a".repeat(43)}`;
  old.exec(`CREATE TABLE agents (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE, chat_approval INTEGER,
    prompt_wait_s REAL, created_at TEXT);
    CREATE TABLE pending_requests (id TEXT PRIMARY KEY, agent TEXT, question TEXT, purpose TEXT,
    task_id TEXT, created_at TEXT, expires_at TEXT);`);
  old.prepare("INSERT INTO agents VALUES (?, ?, 0, NULL, ?)").run("existing", hashToken(token), "2026-01-01");
  old.exec("INSERT INTO pending_requests VALUES ('req_old', 'existing', 'Test', 'Test', NULL, '2026-01-01', '2099-01-01')");
  old.close();
  try {
    for (let pass = 0; pass < 2; pass++) {
      const db = openDb(path);
      try {
        expect(new AgentStore(db).verify(token)).toMatchObject({ id: "existing", approval_mode: "client" });
        expect(new PendingStore(db).get("req_old")).toMatchObject({ agent: "existing", approval_mode: "client", purpose: "Test" });
        expect((db.prepare("SELECT native_approval FROM agents WHERE id = 'existing'").get() as { native_approval: number }).native_approval).toBe(0);
      } finally { db.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("loads a legacy native agent and request as plain client rows with no chat approval", () => {
  const dir = mkdtempSync(join(tmpdir(), "warden-native-migration-"));
  const path = join(dir, "warden.db");
  let db = openDb(path);
  try {
    // The rows that an older version wrote for an agent with native approval.
    const { token } = new AgentStore(db).add("old-bot");
    db.prepare("UPDATE agents SET native_approval = 1, chat_approval = 1 WHERE id = 'old-bot'").run();
    const req = new PendingStore(db).create({ agent: "old-bot", question: "Fictional DOB?", purpose: "Test an old row", taskId: null,
      items: [{ uri: "vault://person/dob", description: "A fictional date", reason: "ask" }] }, 24);
    db.prepare("UPDATE pending_requests SET native_approval = 1 WHERE id = ?").run(req.id);
    db.close();
    db = openDb(path);
    const agents = new AgentStore(db);
    expect(agents.verify(token)).toMatchObject({ approval_mode: "client", chat_approval: false });
    expect(agents.list()[0]).not.toHaveProperty("native_approval");
    expect(new PendingStore(db).get(req.id)).toMatchObject({ approval_mode: "client", items: [{ state: "pending" }] });
    expect(new PendingStore(db).get(req.id)).not.toHaveProperty("native_approval");
    // The owner sees the old request.
    expect(new PendingStore(db).listOwner().map((r) => r.id)).toEqual([req.id]);
    // A mode change clears the old flag, and it does not turn chat approval on.
    expect(agents.setApprovalMode("old-bot", "client")).toMatchObject({ approval_mode: "client", chat_approval: false });
    expect(db.prepare("SELECT native_approval, chat_approval FROM agents WHERE id = 'old-bot'").get()).toEqual({ native_approval: 0, chat_approval: 0 });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("rebuilds the rules table with an operation column and keeps rule IDs", () => {
  const dir = mkdtempSync(join(tmpdir(), "warden-rules-migration-"));
  const path = join(dir, "warden.db");
  const old = new Database(path);
  old.exec(`CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, resource TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')), source TEXT NOT NULL CHECK (source IN ('owner','grant')),
    created_at TEXT NOT NULL, created_by_request TEXT, UNIQUE (agent, resource, source));
    CREATE TABLE pending_requests (id TEXT PRIMARY KEY, agent TEXT NOT NULL, approval_mode TEXT NOT NULL DEFAULT 'client',
    question TEXT, purpose TEXT NOT NULL, task_id TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);`);
  old.exec(`INSERT INTO rules (id, agent, resource, decision, source, created_at, created_by_request) VALUES
    (7, '*', 'vault://person/dob', 'deny', 'owner', '2026-01-01', NULL),
    (9, 'codex', 'vault://preferences/wines', 'allow', 'grant', '2026-01-01', 'req_old');
    INSERT INTO rules (id, agent, resource, decision, source, created_at) VALUES (50, '*', 'removed', 'deny', 'owner', '2026-01-01');
    DELETE FROM rules WHERE id = 50;`);
  old.close();
  try {
    for (let pass = 0; pass < 2; pass++) {
      const db = openDb(path);
      try {
        const rules = new RuleStore(db);
        expect(rules.list().filter((r) => r.resource.startsWith("vault:")).map((r) => [r.id, r.operation, r.source])).toEqual([[7, "*", "owner"], [9, "*", "grant"]]);
        expect(new PendingStore(db).create({ agent: "codex", question: null, purpose: "Test", taskId: null, items: [] }, 1).payload).toBeNull();
        if (pass === 0) {
          expect(rules.setOwnerRule("codex", "whatsapp:*", "ask", "digest").id).toBeGreaterThan(50);
          expect(rules.setOwnerRule("codex", "whatsapp:*", "deny").id).toBeGreaterThan(50);
        }
        expect(rules.list()).toHaveLength(4);
      } finally { db.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("rules note migration", () => {
  it("adds a nullable note column to an old database and keeps old rules", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-note-"));
    const path = join(dir, "warden.db");
    try {
      const first = openDb(path);
      new RuleStore(first).setOwnerRule("*", "email:*", "deny");
      first.exec("DROP TABLE schema_version; ALTER TABLE rules DROP COLUMN note");
      first.close();
      const db = openDb(path);
      const rules = new RuleStore(db);
      expect(rules.list()).toMatchObject([{ resource: "email:*", decision: "deny", note: null }]);
      const created = rules.createOwnerRule("*", "whatsapp:*", "allow", "*", "Family");
      expect(created.note).toBe("Family");
      expect(() => rules.createOwnerRule("*", "whatsapp:*", "deny", "*", null)).toThrow(/already exists/);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rules 'create' migration", () => {
  it("rebuilds a pre-calendar rules table once, keeps IDs, notes and the ID history, and accepts 'create'", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-create-"));
    const path = join(dir, "warden.db");
    const old = new Database(path);
    // The rules table of the previous release: no 'create' in the CHECK list.
    old.exec(`CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, resource TEXT NOT NULL,
      operation TEXT NOT NULL DEFAULT '*' CHECK (operation IN ('*','search','read','digest')),
      decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')), source TEXT NOT NULL CHECK (source IN ('owner','grant')),
      created_at TEXT NOT NULL, created_by_request TEXT, note TEXT, UNIQUE (agent, resource, source, operation));
      INSERT INTO rules (id, agent, resource, operation, decision, source, created_at, note) VALUES
        (3, '*', 'email:*', 'search', 'allow', 'owner', '2026-10-01', 'Inbox'),
        (8, 'codex', 'vault://person/dob', '*', 'allow', 'grant', '2026-10-01', NULL),
        (20, '*', 'removed', '*', 'deny', 'owner', '2026-10-01', NULL);
      DELETE FROM rules WHERE id = 20;`);
    expect(() => old.prepare("INSERT INTO rules (agent, resource, operation, decision, source, created_at) VALUES ('*', 'gcal:*', 'create', 'ask', 'owner', 'x')").run()).toThrow(/CHECK/);
    old.close();
    try {
      for (let pass = 0; pass < 2; pass++) {
        const db = openDb(path);
        try {
          const rules = new RuleStore(db);
          expect(rules.list().filter((r) => r.id < 20).map((r) => [r.id, r.resource, r.operation, r.source, r.note])).toEqual([
            [3, "email:*", "search", "owner", "Inbox"], [8, "vault://person/dob", "*", "grant", null]]);
          if (pass === 0) {
            const created = rules.createOwnerRule("*", "gcal:calendar:family123@group.calendar.google.com", "allow", "create", null);
            expect(created.id).toBeGreaterThan(20);
          }
          expect(rules.list()).toHaveLength(3);
          expect(() => db.prepare("INSERT INTO rules (agent, resource, operation, decision, source, created_at) VALUES ('*', 'x', 'erase', 'ask', 'owner', 'x')").run()).toThrow(/CHECK/);
          expect((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'rules'").get() as { sql: string }).sql).toContain("'create'");
        } finally { db.close(); }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
