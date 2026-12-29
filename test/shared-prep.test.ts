import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import {
  authorizationUrl, CALENDAR_EVENTS, CALENDAR_READONLY, checkScopes, DRIVE, DRIVE_READONLY, GMAIL_MODIFY, GMAIL_READONLY, GOOGLE_KNOWN_SCOPES,
  refreshAccess, ScopeError,
} from "../src/google/oauth.js";
import { AgentStore } from "../src/agents.js";
import type { Connector } from "../src/application/connector.js";
import { SqliteAuditLog } from "../src/audit.js";
import { PendingStore } from "../src/pending.js";
import { RULE_OPERATIONS, RuleStore } from "../src/rules.js";
import { fullLine, oneLine } from "../src/text.js";
import { checkWriteRule, RuleChanges, RuleInputError, SELF_HOSTED_WRITES, SOURCE_WRITES, sourceWritesOf, writeOperationsOf } from "../src/web/rule-changes.js";
import { FakeApprover, lifecycleFor, makeApp, StubResolver, tempDb } from "./helpers.js";

describe("rule operations: one list", () => {
  it("holds every operation that Granola, Notion, Calendar and Drive need", () => {
    expect([...RULE_OPERATIONS].sort()).toEqual(
      ["*", "comment", "copy", "create", "delete", "digest", "move", "private_notes", "read", "restore", "search", "transcript", "update"]);
  });

  it("rebuilds a Granola-era rules table once, so every write operation fits, and keeps IDs, notes and the sequence", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-prep-rules-"));
    const path = join(dir, "warden.db");
    const old = new Database(path);
    old.exec(`CREATE TABLE rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, resource TEXT NOT NULL,
      operation TEXT NOT NULL DEFAULT '*' CHECK (operation IN ('*','search','read','digest','transcript','private_notes')),
      decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')), source TEXT NOT NULL CHECK (source IN ('owner','grant')),
      created_at TEXT NOT NULL, created_by_request TEXT, note TEXT, UNIQUE (agent, resource, source, operation));
      INSERT INTO rules (agent, resource, operation, decision, source, created_at, note) VALUES ('bot', 'granola:*', 'transcript', 'deny', 'owner', '2026-01-01', 'kept');
      INSERT INTO rules (agent, resource, operation, decision, source, created_at) VALUES ('bot', 'email:*', '*', 'ask', 'owner', '2026-01-02');
      DELETE FROM rules WHERE id = 2;`);
    old.close();
    try {
      const db = openDb(path);
      try {
        const rules = new RuleStore(db);
        expect(rules.get(1)).toMatchObject({ operation: "transcript", note: "kept" });
        for (const [n, op] of (["create", "update", "move", "comment", "delete"] as const).entries()) {
          // The removed rule's ID 2 is not reused.
          expect(rules.createOwnerRule("bot", `x:${op}`, "ask", op, null).id).toBe(3 + n);
        }
      } finally { db.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("rule changes: one map from source to write operations", () => {
  it("gives each source only its own writes, and none to an unknown source", () => {
    expect([...writeOperationsOf("notion:page:abc")].sort()).toEqual(["comment", "create", "delete", "move", "update"]);
    expect([...writeOperationsOf("gcal:calendar:team@example.com")]).toEqual(["create"]);
    expect([...writeOperationsOf("gdrive:folder:F1")].sort()).toEqual(["create", "move", "update"]);
    expect([...writeOperationsOf("email:*")]).toEqual(["create"]);
    for (const r of ["whatsapp://chat/1", "granola:*", "label:legal", "person_dob", "dropbox:folder:x", "constructor:x", "__proto__:x"]) {
      expect(writeOperationsOf(r).size).toBe(0);
      expect(sourceWritesOf(r)).toBeNull();
    }
    expect(Object.isFrozen(SOURCE_WRITES)).toBe(true);
  });

  it("refuses a write that the source does not have, and names the sources that have it", () => {
    expect(() => checkWriteRule("gdrive:folder:F1", "comment", "deny")).toThrow("Only Notion rules can limit changes of this kind.");
    expect(() => checkWriteRule("gcal:calendar:c1", "move", "deny")).toThrow("Only Notion and Google Drive rules can limit changes of this kind.");
    expect(() => checkWriteRule("whatsapp:*", "create", "ask")).toThrow("Only Notion, Google Calendar, Google Drive and Gmail rules can limit changes of this kind.");
    // Only self-hosted Warden can add a Superlist task.
    expect(() => checkWriteRule("whatsapp:*", "create", "ask", SELF_HOSTED_WRITES)).toThrow(/^Only Notion, Google Calendar, Google Drive, Superlist and .* rules can limit/);
    expect(() => checkWriteRule("dropbox:folder:x", "update", "deny")).toThrow(RuleInputError);
  });

  it("lets a write allow sit only on one exact target, but lets deny and ask sit anywhere", () => {
    const allow = (resource: string, op: string) => () => checkWriteRule(resource, op, "allow");
    expect(allow("notion:*", "update")).toThrow(/one Notion page or database/);
    expect(allow("notion:page:abc", "update")).not.toThrow();
    expect(allow("notion:database:abc", "create")).not.toThrow();
    expect(allow("gcal:*", "create")).toThrow(/choose one calendar/);
    expect(allow("gcal:event:c1:e1", "create")).toThrow(/choose one calendar/);
    expect(allow("gcal:calendar:c1", "create")).not.toThrow();
    expect(allow("gcal:calendar:c1:e1", "create")).toThrow(/choose one calendar/);
    expect(allow("gcal:calendar:", "create")).toThrow(/choose one calendar/);
    expect(allow("gdrive:*", "move")).toThrow(/choose one Drive folder/);
    expect(allow("gdrive:file:F1", "update")).toThrow(/choose one Drive folder/);
    expect(allow("gdrive:folder:F1", "update")).not.toThrow();
    expect(() => checkWriteRule("notion:*", "delete", "deny")).not.toThrow();
    expect(() => checkWriteRule("gdrive:*", "create", "ask")).not.toThrow();
  });

  it("refuses a digest rule for a source without a digest", () => {
    expect(() => checkWriteRule("gcal:calendar:c1", "digest", "deny")).toThrow("Google Calendar has no digest. Choose another kind of request.");
    expect(() => checkWriteRule("gdrive:folder:F1", "digest", "deny")).toThrow("Google Drive has no digest. Choose another kind of request.");
    expect(() => checkWriteRule("email:*", "digest", "deny")).not.toThrow();
  });

  it("runs in RuleChanges: a write on an email rule fails before any row is written", () => {
    const app = makeApp();
    const changes = new RuleChanges(app.db, app.rules, app.audit);
    expect(() => changes.create("email:*", { agent: "*", decision: "deny", operation: "delete", note: "" }))
      .toThrow("Only Notion rules can limit changes of this kind.");
    expect(app.rules.list()).toHaveLength(0);
  });
});

describe("Google scopes: one known list", () => {
  it("knows the Gmail, Calendar and Drive scopes", () => {
    expect([...GOOGLE_KNOWN_SCOPES].sort()).toEqual([CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE, DRIVE_READONLY, GMAIL_MODIFY, GMAIL_READONLY].sort());
  });

  it("accepts every known scope, and still needs a Gmail read (gmail.readonly or gmail.modify)", () => {
    expect(() => checkScopes(GOOGLE_KNOWN_SCOPES.join(" "))).not.toThrow();
    expect(() => checkScopes(`${GMAIL_READONLY} ${CALENDAR_EVENTS}`)).not.toThrow();
    expect(() => checkScopes(`${GMAIL_READONLY} ${DRIVE_READONLY} openid email`)).not.toThrow();
    expect(() => checkScopes(`${CALENDAR_READONLY} ${DRIVE}`)).toThrow(ScopeError);
    expect(() => checkScopes(`${GMAIL_READONLY} https://www.googleapis.com/auth/drive.file`)).toThrow(ScopeError);
    // gmail.modify includes the read. The full Gmail scope can delete for good, so Warden refuses it.
    expect(() => checkScopes(`${GMAIL_READONLY} ${GMAIL_MODIFY}`)).not.toThrow();
    expect(() => checkScopes(GMAIL_MODIFY)).not.toThrow();
    for (const scope of [`${GMAIL_READONLY} ${GMAIL_MODIFY} https://mail.google.com/`, "https://mail.google.com/", `${GMAIL_MODIFY} https://www.googleapis.com/auth/gmail.send`]) {
      expect(() => checkScopes(scope)).toThrow(ScopeError);
    }
  });

  // The Calendar branch asks for Gmail read plus the two calendar scopes at sign-in; Calendar works only with them.
  it("asks for the Gmail scopes, the calendar scopes and the Drive scopes at sign-in; a re-consent keeps the granted scopes", () => {
    const client = { clientId: "cid", clientSecret: "s", authUrl: "https://auth.example/auth", tokenUrl: "", revokeUrl: "" };
    const p = { redirectUri: "https://h/cb", state: "st", challenge: "c", loginHint: "alex@salvor.example" };
    const plain = new URL(authorizationUrl(client, p));
    expect(plain.searchParams.get("scope")).toBe(`${GMAIL_READONLY} ${GMAIL_MODIFY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS} ${DRIVE_READONLY} ${DRIVE}`);
    expect(plain.searchParams.has("include_granted_scopes")).toBe(false);
    expect(new URL(authorizationUrl(client, { ...p, reconsent: true })).searchParams.get("include_granted_scopes")).toBe("true");
  });

  it("keeps the stored scope when a refresh answer has no scope", async () => {
    const stored = `${GMAIL_READONLY} ${CALENDAR_READONLY} ${DRIVE_READONLY}`;
    const client = { clientId: "id", clientSecret: "s", authUrl: "", tokenUrl: "https://token.example/", revokeUrl: "https://revoke.example/",
      fetchImpl: (async () => new Response(JSON.stringify({ access_token: "at-2", expires_in: 3600 }), { status: 200 })) as typeof fetch };
    expect((await refreshAccess(client, "rt-1", Date.now, stored)).scope).toBe(stored);
    expect((await refreshAccess(client, "rt-1")).scope).toBe(GMAIL_READONLY);
  });
});

describe("fullLine: no silent cut", () => {
  it("keeps the whole text on one line, and marks a cut at a hard limit", () => {
    expect(fullLine("a\nb  c")).toBe("a b c");
    expect(fullLine("x".repeat(5000))).toBe("x".repeat(5000));
    expect(fullLine("abcdefghij", 4)).toBe("abcd [6 more characters not shown]");
  });
});

describe("oneLine: one helper", () => {
  it("removes controls, format and separator characters, and cuts the text", () => {
    expect(oneLine("a\nb\r\tc\u0000d\u007fe", 50)).toBe("a b c d e");
    // C1 control, line and paragraph separators, zero-width space, direction override, isolate, BOM, soft hyphen.
    expect(oneLine("x\u0085y\u2028z\u2029w\u200bv\u202eu\u2066t\ufeffs\u00adr", 50)).toBe("x y z w v u t s r");
    expect(oneLine("  many   spaces  ", 50)).toBe("many spaces");
    expect(oneLine("abcdefghij", 5)).toBe("abcd…");
    expect(oneLine("abcde", 5)).toBe("abcde");
  });
});

describe("resume routing: one place", () => {
  const setup = () => {
    const db = tempDb();
    const audit = new SqliteAuditLog(db);
    const pending = new PendingStore(db, () => new Date(), audit);
    const lifecycle = lifecycleFor(db, { pending, audit, resolver: new StubResolver({}) });
    const agent = new AgentStore(db).add("claude-code").agent;
    const seen: string[] = [];
    const connector = (id: string, adopts: (stored: unknown) => boolean): Connector<{ kind: string }> => ({
      id, needsPurpose: false, tools: [], available: () => true,
      payload: { version: 1, adopt: (stored) => adopts(stored) ? stored as { kind: string } : null, read: (version, payload) => version === 1 ? payload as { kind: string } : null },
      resume: async () => { seen.push(id); return { status: "ok", source: id }; },
      owner: { summary: () => { throw new Error("not used"); }, review: () => { throw new Error("not used"); } },
    });
    const request = (payload?: { connector: string; version: number; payload: unknown }) => pending.create({ agent: agent.id, question: null, purpose: "p", taskId: null,
      items: [{ uri: "x:item", description: "d", reason: "r" }], approvalMode: "client", ...(payload ? { payload } : {}) }, 24);
    return { db, audit, pending, lifecycle, connector, request, seen, ctx: { agent, approver: new FakeApprover("none") } };
  };

  it("sends a request to the connector that its stored payload names", async () => {
    const s = setup();
    s.lifecycle.register(s.connector("one", () => false));
    s.lifecycle.register(s.connector("two", () => false));
    const first = s.request({ connector: "two", version: 1, payload: { kind: "b" } });
    const second = s.request({ connector: "one", version: 1, payload: { kind: "a" } });
    expect(await s.lifecycle.resume(s.ctx, first.id)).toEqual({ status: "ok", source: "two" });
    await s.lifecycle.resume(s.ctx, second.id);
    expect(s.seen).toEqual(["two", "one"]);
  });

  it("gives a row from before the envelope to the first connector that knows its shape", async () => {
    const s = setup();
    s.lifecycle.register(s.connector("one", (stored) => (stored as { kind?: string } | null)?.kind === "a"));
    s.lifecycle.register(s.connector("two", (stored) => (stored as { kind?: string } | null)?.kind === "b"));
    const row = s.request();
    s.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify({ kind: "b" }), row.id);
    await s.lifecycle.resume(s.ctx, row.id);
    expect(s.seen).toEqual(["two"]);
  });

  it("fails closed with an audit entry when no connector can read the request", async () => {
    const s = setup();
    s.lifecycle.register(s.connector("one", () => false));
    const unknownConnector = s.request({ connector: "gone", version: 1, payload: {} });
    const unknownVersion = s.request({ connector: "one", version: 9, payload: {} });
    for (const id of [unknownConnector.id, unknownVersion.id, "req_missing"]) {
      expect(await s.lifecycle.resume(s.ctx, id)).toEqual({ status: "not_available", items: [], pending: null, message: null });
    }
    expect(s.seen).toEqual([]);
    const entries = s.audit.tail(10).map((row) => row.entry).filter((e) => e.tool === "check_request");
    expect(entries).toHaveLength(3);
    expect(entries.every((e) => e.status === "not_available" && e.items.length === 0)).toBe(true);
  });

  it("refuses a second connector with the same id", () => {
    const s = setup();
    s.lifecycle.register(s.connector("x", () => false));
    expect(() => s.lifecycle.register(s.connector("x", () => false))).toThrow(/exists already/);
  });

  it("has the Granola connector in the lifecycle, and refuses a second connector with the same id", async () => {
    const app = makeApp();
    expect(app.lifecycle.connector("granola")).toBe(app.granola.connector);
    expect(() => app.lifecycle.register(app.granola.connector)).toThrow(/exists already/);
  });
});
