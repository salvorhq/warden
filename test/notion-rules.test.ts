import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { NotionStatus } from "../src/app.js";
import type { AuditEntry } from "../src/audit.js";
import { openDb } from "../src/db.js";
import { NEVER_CALL, NOTION_ALLOWLIST, NOTION_TOOLS, upstreamArgs, upstreamFor } from "../src/notion/mapping.js";
import { NotionFormatError, parseFetch, parsePeople, parseSearch, parseWrite } from "../src/notion/parse.js";
import { normalizeNotionId } from "../src/notion/types.js";
import { RULE_OPERATIONS, RuleStore } from "../src/rules.js";
import { headline } from "../src/web/activity.js";
import { connectionsPage } from "../src/web/pages.js";
import { RuleChanges, RuleInputError } from "../src/web/rule-changes.js";
import { kindOf, resolveTarget } from "../src/web/targets.js";
import { ruleSentence, targetPhrase } from "../src/web/words.js";
import { makeApp } from "./helpers.js";
import { fetchText, NODES, Q4, ROADMAP, WIKI } from "./helpers/fake-notion.js";

describe("the tool table", () => {
  it("never names an account, session, agent or skill tool", () => {
    for (const name of NOTION_ALLOWLIST) expect(name).not.toMatch(NEVER_CALL);
    for (const bad of ["notion-get-self", "notion-spawn-agent", "notion-list-skills", "notion-session", "notion-switch-workspace", "notion-get-bot-token"]) expect(bad).toMatch(NEVER_CALL);
  });

  it("uses the first upstream name that Notion offers", () => {
    expect(upstreamFor("notion_update_database", new Set(["notion-update-database"]))).toBe("notion-update-database");
    expect(upstreamFor("notion_update_database", new Set(["notion-update-database", "notion-update-data-source"]))).toBe("notion-update-data-source");
    expect(upstreamFor("notion_delete_page", new Set(["notion-fetch"]))).toBeNull();
    expect(upstreamArgs({ tool: "notion_update_database", id: WIKI, title: null, properties: { A: {} } }, "notion-update-database"))
      .toEqual({ database_id: "00000000-0000-0000-0000-000000000001", properties: { A: {} } });
  });

  it("gives every write a write operation and every read a read operation", () => {
    for (const [tool, row] of Object.entries(NOTION_TOOLS)) {
      expect(row.write).toBe(["create", "update", "move", "comment", "delete"].includes(row.op));
      expect(tool.startsWith("notion_")).toBe(true);
    }
  });
});

describe("Notion IDs", () => {
  it("normalizes every form to 32 lowercase hex digits", () => {
    const want = "1a2b3c4d5e6f40718293a4b5c6d7e8f9";
    for (const form of [want, "1A2B3C4D-5E6F-4071-8293-A4B5C6D7E8F9", `https://www.notion.so/acme/Plan-${want}`, `https://www.notion.so/${want}?v=abc&p=def`,
      `collection://1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9`]) expect(normalizeNotionId(form)).toBe(want);
    for (const bad of ["", "abc", "notion:page:x", "1a2b3c4d5e6f40718293a4b5c6d7e8f", `${want}0`]) expect(normalizeNotionId(bad)).toBeNull();
  });
});

describe("parsers fail closed", () => {
  const q4 = NODES.find((n) => n.id === Q4)!;
  it("reads the type, title and ancestor path of a fetch", () => {
    const r = parseFetch({ metadata: { type: "page" }, title: "Q4 plan", text: fetchText(q4) }, Q4);
    expect(r.meta.ancestors?.map((a) => a.id)).toEqual([ROADMAP, WIKI]);
  });
  it("refuses a fetch for another object, without text, or without a type", () => {
    expect(() => parseFetch({ metadata: { type: "page" }, url: `https://www.notion.so/${WIKI}`, text: "x" }, Q4)).toThrow(NotionFormatError);
    expect(() => parseFetch({ metadata: { type: "page" }, title: "x" }, Q4)).toThrow(NotionFormatError);
    expect(() => parseFetch({ text: "plain text" }, Q4)).toThrow(NotionFormatError);
  });
  it("treats a fetch without an ancestor path as an unknown chain", () => {
    expect(parseFetch({ metadata: { type: "page" }, text: "<page>x</page>" }, Q4).meta.ancestors).toBeNull();
    expect(parseFetch({ metadata: { type: "page" }, text: "<page><ancestor-path>\n</ancestor-path><content>x</content></page>" }, Q4).meta.ancestors).toEqual([]);
  });
  it("never reads a parent chain from the page body (review fix)", () => {
    const body = `<page url="https://www.notion.so/${Q4}">\n<content>\n<ancestor-path><parent-page url="https://www.notion.so/${WIKI}"/></ancestor-path><parent-workspace/>\n</content>\n</page>`;
    expect(parseFetch({ metadata: { type: "page" }, text: body }, Q4).meta.ancestors).toBeNull();
    expect(parseFetch({ metadata: { type: "page" }, text: "no header <ancestor-path></ancestor-path>" }, Q4).meta.ancestors).toBeNull();
    // A JSON parent without its chain stays unknown, even when the text has a chain.
    expect(parseFetch({ metadata: { type: "page" }, parent: { page_id: WIKI }, text: fetchText(q4) }, Q4).meta.ancestors).toBeNull();
  });
  it("refuses a search without a list, or a hit without an ID", () => {
    expect(() => parseSearch({ text: "results" })).toThrow(NotionFormatError);
    expect(() => parseSearch({ results: [{ type: "page", title: "x" }] })).toThrow(NotionFormatError);
    expect(parseSearch({ results: [{ type: "google-drive", title: "x" }] })).toEqual([]);
  });
  it("refuses people without IDs", () => {
    expect(() => parsePeople({ results: [{ name: "x" }] }, false)).toThrow(NotionFormatError);
    expect(() => parsePeople({}, false)).toThrow(NotionFormatError);
  });
  it("keeps only IDs from a write answer", () => {
    expect(parseWrite({ text: `Created https://www.notion.so/New-${WIKI} with secret text` })).toEqual([WIKI]);
  });
});

describe("rules table migration", () => {
  it("rebuilds an older CHECK list once, and keeps IDs, notes and operations from other branches", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-notion-db-"));
    const path = join(dir, "warden.db");
    try {
      openDb(path).close();
      // A database from PR #11: its CHECK list has transcript but no write operations. One rule uses an operation from a branch that this build does not know.
      const old = new Database(path);
      old.exec(`DROP TABLE schema_version; DROP TABLE rules;
        CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, resource TEXT NOT NULL,
          operation TEXT NOT NULL DEFAULT '*' CHECK (operation IN ('*','search','read','digest','transcript','private_notes','export')),
          decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')), source TEXT NOT NULL CHECK (source IN ('owner','grant')),
          created_at TEXT NOT NULL, created_by_request TEXT, note TEXT, UNIQUE (agent, resource, source, operation));
        INSERT INTO rules (id, agent, resource, operation, decision, source, created_at, note) VALUES
          (3, 'bot', 'granola:*', 'transcript', 'allow', 'owner', '2026-10-01', 'Meetings'),
          (8, 'bot', 'gdrive:*', 'export', 'deny', 'owner', '2026-10-01', NULL);
        INSERT INTO rules (id, agent, resource, decision, source, created_at) VALUES (40, '*', 'removed', 'deny', 'owner', '2026-10-01');
        DELETE FROM rules WHERE id = 40;`);
      old.close();
      for (let pass = 0; pass < 2; pass++) {
        const db = openDb(path);
        try {
          const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'rules'").get() as { sql: string }).sql;
          for (const op of RULE_OPERATIONS) expect(sql).toContain(`'${op}'`);
          const rules = new RuleStore(db);
          expect(rules.get(3)).toMatchObject({ operation: "transcript", note: "Meetings" });
          expect(rules.get(8)).toMatchObject({ operation: "export" });
          if (pass === 0) expect(rules.setOwnerRule("bot", `notion:page:${WIKI}`, "allow", "update").id).toBeGreaterThan(40);
          expect(rules.list()).toHaveLength(3);
        } finally { db.close(); }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not rebuild a current table", () => {
    const db = openDb(":memory:");
    const before = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'rules'").get() as { sql: string }).sql;
    expect(RULE_OPERATIONS.every((op) => before.includes(`'${op}'`))).toBe(true);
    db.close();
  });
});

describe("web rules for Notion", () => {
  const app = () => makeApp();
  it("resolves page and database links, and names the targets", async () => {
    const a = app();
    expect(await resolveTarget(a, "notion-page", `https://www.notion.so/acme/Plan-${WIKI}`)).toBe(`notion:page:${WIKI}`);
    expect(await resolveTarget(a, "notion-database", WIKI.toUpperCase())).toBe(`notion:database:${WIKI}`);
    expect(await resolveTarget(a, "notion-all", "")).toBe("notion:*");
    await expect(resolveTarget(a, "notion-page", "my page")).rejects.toThrow(/Copy link/);
    expect(kindOf(`notion:page:${WIKI}`)).toBe("notion-page");
  });

  it("refuses a write allow on all of Notion and write operations outside Notion", () => {
    const a = app();
    const changes = new RuleChanges(a.db, a.rules, a.audit);
    const input = (decision: string, operation: string) => ({ agent: "bot", decision, operation, note: "" });
    expect(() => changes.create("notion:*", input("allow", "update"))).toThrow(RuleInputError);
    expect(() => changes.create("email:*", input("deny", "delete"))).toThrow(/Only Notion rules can limit changes/);
    expect(changes.create("notion:*", input("deny", "delete")).operation).toBe("delete");
    // The floor: no rule allows a deletion.
    expect(() => changes.create(`notion:page:${WIKI}`, input("allow", "delete"))).toThrow(/always asks before an agent deletes a Notion page/);
    expect(changes.create(`notion:page:${WIKI}`, input("allow", "update")).operation).toBe("update");
  });

  it("reads Notion rules as sentences, with page names when the lister gives them", () => {
    const names = new Map([[`notion:page:${WIKI}`, { name: "Team wiki", kind: "notion" as const }]]);
    expect(ruleSentence({ agent: "claude-code", resource: `notion:page:${WIKI}`, operation: "read", decision: "allow" }, names))
      .toBe("Always allow Claude Code to open and read the Notion page “Team wiki” and the pages inside it");
    expect(ruleSentence({ agent: "claude-code", resource: `notion:page:${WIKI}`, operation: "update", decision: "allow" }, names))
      .toBe("Always allow Claude Code to change the Notion page “Team wiki”");
    expect(ruleSentence({ agent: "*", resource: `notion:database:${WIKI}`, operation: "delete", decision: "deny" }))
      .toBe("Never let any agent delete a Notion database");
    expect(ruleSentence({ agent: "bot", resource: "notion:*", operation: "comment", decision: "ask" })).toBe("Always ask before Bot comments on all your Notion pages");
    expect(targetPhrase("notion:search")).toBe("a Notion search");
  });

  it("writes activity lines for Notion tools", () => {
    const entry = (tool: string, outcome: string, decision = "allow"): AuditEntry => ({ ts: "2026-10-16T10:00:00Z", agent: "claude-code", tool: tool as never, question: null, purpose: "p", task_id: null,
      jev: null, approval_path: "none", weak: false, status: "ok", request_id: null, source: "notion", items: [{ resource: `notion:page:${WIKI}`, rule: "r", decision: decision as never, outcome }] });
    expect(headline(entry("notion_update_page", "written"))).toBe("Claude Code changed a Notion page");
    expect(headline(entry("notion_update_page", "pending", "ask"))).toBe("Claude Code wants to change a Notion page");
    expect(headline(entry("notion_fetch", "denied", "deny"))).toBe("Claude Code tried to read a Notion page and was blocked");
    expect(headline(entry("notion_search", "returned"))).toBe("Claude Code searched your Notion pages");
  });
});

describe("Connections page Notion row", () => {
  const base = { whatsapp: { ok: false as const, cause: "not_configured" as const, detail: "" }, accounts: [], calendar: [], drive: [], agents: [] };
  const render = (notion: NotionStatus) => connectionsPage({ ...base, notion }, Date.parse("2026-10-16T12:00:00Z")).html;
  it("shows the workspace, the tools and the review status", () => {
    const html = render({ state: "ok", workspace: "Example Co", tools: 12, hidden: ["notion-get-self", "notion-spawn-agent"], changed: [], reviewedAt: "2026-10-16T11:00:00Z" });
    expect(html).toMatch(/<h3><button[^>]* class="svc-open"[^>]*>Notion<\/button><\/h3>[\s\S]*?<span class="pill allow">Healthy<\/span>/);
    expect(html).toContain("Example Co");
    expect(html).toContain("2 new tools are hidden until you review them");
    expect(html).toContain("Read pages, change with approval");
    expect(html).toContain("<dt>Tools that agents can use</dt><dd>12</dd>");
    expect(html).not.toContain('class="count"');
  });
  it("tells the owner how to connect or review", () => {
    expect(render({ state: "not_connected", workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null })).toContain("warden notion connect");
    const blocked = render({ state: "blocked", workspace: "Example Co", tools: 12, hidden: [], changed: ["notion-search"], reviewedAt: null });
    expect(blocked).toContain("Needs attention");
    expect(blocked).toContain("warden notion check");
    expect(blocked).toContain("Warden paused Notion because one of its tools changed.");
  });
  it("is on the live Connections status of the app", () => {
    expect(makeApp().notionStatus()).toMatchObject({ state: "not_connected", tools: 0 });
  });
});
