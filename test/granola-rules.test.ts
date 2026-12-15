import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { RuleStore } from "../src/rules.js";
import { kindOf, resolveTarget, takesOperation, TargetError } from "../src/web/targets.js";
import { ruleSentence, targetPhrase } from "../src/web/words.js";
import { makeApp } from "./helpers.js";
import { MemorySource } from "./helpers/fake-granola.js";

it("rebuilds an old rules table to accept the Granola operations, and keeps IDs and notes", () => {
  const dir = mkdtempSync(join(tmpdir(), "warden-rules-migration-"));
  const path = join(dir, "warden.db");
  const old = new Database(path);
  old.exec(`CREATE TABLE rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, resource TEXT NOT NULL,
    operation TEXT NOT NULL DEFAULT '*' CHECK (operation IN ('*','search','read','digest')),
    decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')), source TEXT NOT NULL CHECK (source IN ('owner','grant')),
    created_at TEXT NOT NULL, created_by_request TEXT, note TEXT, UNIQUE (agent, resource, source, operation));
    INSERT INTO rules (agent, resource, operation, decision, source, created_at, note) VALUES ('bot', 'whatsapp:*', 'read', 'deny', 'owner', '2026-01-01', 'old note');
    INSERT INTO rules (agent, resource, operation, decision, source, created_at) VALUES ('bot', 'email:*', '*', 'ask', 'owner', '2026-01-02');
    DELETE FROM rules WHERE id = 2;`);
  old.close();
  try {
    for (let pass = 0; pass < 2; pass++) {
      const db = openDb(path);
      try {
        const rules = new RuleStore(db);
        expect(rules.get(1)).toMatchObject({ resource: "whatsapp:*", operation: "read", decision: "deny", note: "old note" });
        if (pass === 0) {
          expect(rules.list()).toHaveLength(1);
          // The ID of the removed rule is not reused.
          expect(rules.createOwnerRule("bot", "granola:folder:f1", "allow", "transcript", null).id).toBe(3);
          expect(rules.setOwnerRule("bot", "granola:*", "allow", "private_notes").operation).toBe("private_notes");
        } else expect(rules.list()).toHaveLength(3);
      } finally { db.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("rejects an unknown operation", () => {
  const app = makeApp();
  expect(() => app.rules.setOwnerRule("bot", "granola:*", "allow", "erase" as never)).toThrow();
});

it("turns web form input into Granola rule targets", async () => {
  const app = makeApp({}, undefined, { granolaSource: new MemorySource() });
  expect(await resolveTarget(app, "granola-all", "")).toBe("granola:*");
  expect(await resolveTarget(app, "granola-folder", "team")).toBe("granola:folder:f-team");
  expect(await resolveTarget(app, "granola-folder", "granola:folder:f-board")).toBe("granola:folder:f-board");
  await expect(resolveTarget(app, "granola-folder", "Nope")).rejects.toBeInstanceOf(TargetError);
  expect(await resolveTarget(app, "granola-meeting", "granola:meeting:m-team-1")).toBe("granola:meeting:m-team-1");
  await expect(resolveTarget(app, "granola-meeting", "../x")).rejects.toBeInstanceOf(TargetError);
});

it("describes Granola rules in plain words and lets them take an operation", () => {
  expect(kindOf("granola:*")).toBe("granola-all");
  expect(kindOf("granola:folder:f1")).toBe("granola-folder");
  expect(takesOperation("granola:folder:f1")).toBe(true);
  expect(targetPhrase("granola:*")).toBe("all your Granola meetings");
  expect(ruleSentence({ agent: "claude-code", resource: "granola:*", operation: "transcript", decision: "ask" })).toBe("Always ask before Claude Code reads the transcripts of all your Granola meetings");
});
