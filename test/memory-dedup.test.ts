import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { SqliteAuditLog } from "../src/audit.js";
import { openDb } from "../src/db.js";
import { candidatePairs, claimsOf, JevDuplicateJudge, MemoryDedup, type DuplicateJudge } from "../src/memory/dedup.js";
import type { Classified } from "../src/memory/paths.js";
import { MemoryStore } from "../src/memory/store.js";
import { JevResolver } from "../src/resolver/jev.js";

// duplicate and conflict proposals. A fake judge only: no test calls OpenRouter. All text is fictional.

let db: Database.Database;
let audit: SqliteAuditLog;
let store: MemoryStore;
let dedup: MemoryDedup;
const KEY = Buffer.alloc(32, 5);
let n = 0;
const add = (path: string, text: string, tool: Classified["tool"] = "claude-code", kind: Classified["kind"] = "notes") =>
  store.capture({ root: "claude-rules", tool, kind, index: false, project: "-Users-alex-code-demo", path }, text, { mtime: new Date(Date.UTC(2026, 9, 1, 0, 0, n++)), key: `k${n}` });

/** Same claim when both say "pnpm"; conflict when one says npm and the other pnpm about the package manager. */
const fake = (calls: Array<Array<{ a: string; b: string }>>): DuplicateJudge => ({
  model: "fake/jev",
  judge: async (pairs) => {
    calls.push(pairs);
    return pairs.map(({ a, b }) => {
      const pm = (t: string) => (/\bpnpm\b/.test(t) ? "pnpm" : /\bnpm\b/.test(t) ? "npm" : null);
      if (pm(a) && pm(b)) return pm(a) === pm(b) ? { same: 0.92, conflict: 0.05 } : { same: 0.1, conflict: 0.93 };
      return { same: 0.2, conflict: 0.1 };
    });
  },
});

beforeEach(() => {
  db = openDb(":memory:");
  audit = new SqliteAuditLog(db);
  store = new MemoryStore(db, audit, "test-mac", KEY);
  dedup = new MemoryDedup(db, audit);
  add(".claude/rules/a.md", "# Tools\n\n- The demo project package manager is pnpm for installs\n- Alex reviews pull requests on Fridays\n");
  add(".codex/AGENTS.md", "- The demo project package manager is npm for installs\n", "codex", "rules");
  add(".grok/rules/b.md", "- The demo project package manager is pnpm, always use it for installs\n", "grok-build", "rules");
});
afterEach(() => db.close());

describe("claims and candidate pairs", () => {
  it("splits bullets and lines, and skips headings, code, short lines and forgotten text", () => {
    expect(claimsOf("# Heading\n- one two three four five six\n```\ncode line one two three four\n```\nok\n- [REDACTED:forgotten] one two three four\n", 400))
      .toEqual(["one two three four five six"]);
    expect(claimsOf(`- alpha beta gamma ${"delta ".repeat(200)}`, 50)[0]!.length).toBe(50);
  });

  it("pairs only claims from different items that share words", () => {
    const { claims } = dedup.claims(400);
    const pairs = candidatePairs(claims, 100);
    expect(pairs.every((p) => p.a.file_id !== p.b.file_id)).toBe(true);
    expect(pairs.some((p) => p.a.text.includes("Fridays") || p.b.text.includes("Fridays"))).toBe(false);
    expect(pairs).toHaveLength(3);
  });
});

describe("duplicate proposals", () => {
  it("proposes groups, keeps both sources of a conflict, and never merges or deletes", async () => {
    const before = JSON.stringify(db.prepare("SELECT * FROM memory_versions ORDER BY id").all()) + JSON.stringify(db.prepare("SELECT * FROM memory_files ORDER BY id").all());
    const calls: Array<Array<{ a: string; b: string }>> = [];
    const r = await dedup.propose(fake(calls), { maxPairs: 40, maxClaimChars: 400 });
    expect(r).toMatchObject({ items: 3, pairs: 3, same: 1, conflict: 2, unrelated: 0, failed: 0, model: "fake/jev" });
    // Nothing that GAIA holds changed.
    expect(JSON.stringify(db.prepare("SELECT * FROM memory_versions ORDER BY id").all()) + JSON.stringify(db.prepare("SELECT * FROM memory_files ORDER BY id").all())).toBe(before);
    const groups = dedup.groups();
    const conflicts = groups.filter((g) => g.relation === "conflict");
    expect(conflicts).toHaveLength(2);
    for (const g of conflicts) {
      expect(g.status).toBe("proposed");
      expect(g.members.map((m) => m.source_tool).sort()).toEqual(g.members.some((m) => m.source_tool === "grok-build") ? ["codex", "grok-build"] : ["claude-code", "codex"]);
      // Both claims stay, with their own source and text. The newer one is not marked as true.
      expect(g.members.map((m) => m.claim).some((c) => /\bnpm\b/.test(c))).toBe(true);
      expect(g.members.map((m) => m.claim).some((c) => /\bpnpm\b/.test(c))).toBe(true);
    }
    expect(groups.find((g) => g.relation === "same")!.members.map((m) => m.source_tool).sort()).toEqual(["claude-code", "grok-build"]);
    // One audit entry, with counts and no text.
    const entry = audit.tail(100).map((t) => t.entry).find((e) => e.tool === "memory_dedup")!;
    expect(entry.memory_dedup).toEqual({ model: "fake/jev", items: 3, pairs: 3, same: 1, conflict: 2, unrelated: 0, failed: 0 });
    expect(JSON.stringify(entry)).not.toContain("package manager");
    // A second run sends no pair again.
    const again = await dedup.propose(fake(calls), { maxPairs: 40, maxClaimChars: 400 });
    expect(again.pairs).toBe(0);
    expect(calls).toHaveLength(1);
    // The owner can dismiss a proposal. No item changes.
    dedup.setStatus(conflicts[0]!.id, "dismissed");
    expect(dedup.groups({ status: "dismissed" })).toHaveLength(1);
  });

  it("a dry run calls no judge, and forgotten or session text is never sent", async () => {
    expect(await dedup.propose(null, { maxPairs: 40, maxClaimChars: 400, dryRun: true })).toMatchObject({ dry_run: true, pairs: 3 });
    add(".codex/sessions/2026/11/10/rollout-x.jsonl", "## user\n\nThe demo project package manager is yarn for installs\n", "codex", "session");
    store.forget({ path: ".codex/AGENTS.md", reason: "fictional" });
    const calls: Array<Array<{ a: string; b: string }>> = [];
    await dedup.propose(fake(calls), { maxPairs: 40, maxClaimChars: 400 });
    const sent = JSON.stringify(calls);
    expect(sent).not.toContain("yarn");
    expect(sent).not.toMatch(/\bnpm\b/);
    expect(sent).not.toContain("[REDACTED:forgotten]");
  });

  it("a forget removes the claim from the proposals too", async () => {
    await dedup.propose(fake([]), { maxPairs: 40, maxClaimChars: 400 });
    store.forget({ path: ".codex/AGENTS.md", reason: "fictional" });
    expect(dedup.groups().some((g) => g.members.some((m) => /\bnpm\b/.test(m.claim)))).toBe(false);
  });

  it("the Jev judge sends two nouls per pair to the configured endpoint, and parses the answers", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://127.0.0.1:9/api/v1/systemone");
      const body = JSON.parse(String(init!.body)) as { questions: Record<string, unknown>; state: { pairs: unknown[] } };
      bodies.push(body);
      const answers = Object.fromEntries(Object.keys(body.questions).map((k) => [k, { type: "noul", noul: k.startsWith("conflict") ? 0.9 : 0.2 }]));
      return new Response(JSON.stringify({ model: "typesafe/jev-test", answers }), { status: 200 });
    }) as typeof fetch;
    const jev = new JevResolver({ apiKey: "fictional", baseUrl: "http://127.0.0.1:9/api/v1", model: "typesafe/jev-1.13", timeoutMs: 1000, subject: { name: "Alex", aliases: [] }, fetchImpl });
    const judge = new JevDuplicateJudge(jev, "typesafe/jev-1.13");
    const out = await judge.judge([{ a: "x one", b: "y one" }, { a: "x two", b: "y two" }]);
    expect(out).toEqual([{ same: 0.2, conflict: 0.9 }, { same: 0.2, conflict: 0.9 }]);
    expect(judge.model).toBe("typesafe/jev-test");
    expect(bodies).toHaveLength(1);
    expect(Object.keys((bodies[0] as { questions: object }).questions).sort()).toEqual(["conflict_0", "conflict_1", "same_0", "same_1"]);
  });
});
