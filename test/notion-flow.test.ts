import { describe, expect, it } from "vitest";
import { buildApp, type App } from "../src/app.js";
import { notionPromptText } from "../src/approvals/elicitation.js";
import type { CallContext } from "../src/core.js";
import { UpstreamError } from "../src/upstream/mcp.js";
import type { NotionCall } from "../src/notion/types.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";
import { DIARY, FILE_URL, MemoryNotionSource, ORPHAN, Q4, ROADMAP, SNEAKY, TASK, TASKS, WIKI } from "./helpers/fake-notion.js";

const PURPOSE = "Prepare a fictional project update";
const page = (id: string) => `notion:page:${id}`;
const db = (id: string) => `notion:database:${id}`;

function setup() {
  const source = new MemoryNotionSource();
  const app: App = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { notionSource: source });
  const ctxFor = (agentId: string, mode: "client" | "owner" | "native" = "client", approver?: FakeApprover, chat = false): CallContext & { approver: FakeApprover } => {
    const { agent, token } = app.agents.add(agentId, { approvalMode: mode, chatApproval: chat });
    return { agent, approver: approver ?? new FakeApprover("elicitation"), isAuthorized: () => app.agents.verify(token)?.id === agentId } as never;
  };
  const run = (ctx: CallContext, call: NotionCall, purpose = PURPOSE) => app.notion.run(ctx, { purpose }, call);
  return { app, source, ctxFor, run };
}
const allow = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "allow_once" as const])) });
const deny = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "deny" as const])) });
const fetchCall = (id: string): NotionCall => ({ tool: "notion_fetch", id });
const update = (id: string): NotionCall => ({ tool: "notion_update_page", id, command: "replace_content", properties: null, new_str: "New fictional text.", selection: null });
const lastAudit = (app: App) => app.audit.tail(1)[0]!.entry;

describe("notion_fetch (reads)", () => {
  it("asks in plain words without IDs, then returns the page text once", async () => {
    const { app, source, ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", allow);
    const ctx = ctxFor("bot", "client", approver);
    const r = await run(ctx, fetchCall(ROADMAP));
    expect(r).toMatchObject({ status: "ok", page: { id: ROADMAP, title: "Roadmap", parent: "Team wiki", content: "Ship the fictional widget." } });
    const prompt = approver.prompts[0]!;
    expect(prompt.notion).toEqual({ write: false });
    const text = prompt.items[0]!.description;
    expect(text).toBe("Read the page “Roadmap” and its files, in the page “Team wiki”");
    expect(text).not.toMatch(/0000|notion:/);
    // One approval, one delivery.
    await run(ctx, fetchCall(ROADMAP));
    expect(approver.prompts).toHaveLength(2);
    expect(source.calls.filter((c) => c === `fetch:${ROADMAP}`)).toHaveLength(2);
  });

  it("accepts every ID form and applies the same rule", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(ROADMAP), "deny");
    const approver = new FakeApprover("elicitation", allow);
    const ctx = ctxFor("bot", "client", approver);
    for (const form of [ROADMAP, `${ROADMAP.slice(0, 8)}-${ROADMAP.slice(8, 12)}-${ROADMAP.slice(12, 16)}-${ROADMAP.slice(16, 20)}-${ROADMAP.slice(20)}`,
      `https://www.notion.so/team/Roadmap-${ROADMAP}`, ROADMAP.toUpperCase()]) {
      const r = await run(ctx, fetchCall(form));
      expect(r.page).toBeNull();
      expect(lastAudit(app).items[0]).toMatchObject({ resource: page(ROADMAP), decision: "deny", outcome: "denied" });
    }
    expect(approver.prompts).toHaveLength(0);
    expect((await run(ctx, fetchCall("not-an-id"))).message).toBe("The request is not valid.");
  });

  it("a page rule covers the pages below it, through the full parent chain", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(WIKI), "allow", "read");
    const approver = new FakeApprover("elicitation", deny);
    const ctx = ctxFor("bot", "client", approver);
    expect((await run(ctx, fetchCall(Q4))).page?.title).toBe("Q4 plan"); // grandchild
    expect((await run(ctx, fetchCall(TASK))).page?.title).toBe("Fix login"); // row of a database in the wiki
    expect(approver.prompts).toHaveLength(0);
    // A page outside the wiki still asks.
    expect((await run(ctx, fetchCall(DIARY))).page).toBeNull();
    expect(approver.prompts).toHaveLength(1);
  });

  it("the nearest rule decides, and a deny at any level wins", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(WIKI), "allow");
    app.rules.setOwnerRule("bot", page(ROADMAP), "ask");
    const approver = new FakeApprover("elicitation", deny);
    const ctx = ctxFor("bot", "client", approver);
    await run(ctx, fetchCall(Q4));
    expect(approver.prompts).toHaveLength(1);
    app.rules.setOwnerRule("bot", page(ROADMAP), "deny");
    app.rules.setOwnerRule("bot", page(Q4), "allow");
    expect((await run(ctx, fetchCall(Q4))).page).toBeNull();
    expect(approver.prompts).toHaveLength(1);
    expect(lastAudit(app).items[0]).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("a deny for all agents beats the agent's own allow", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(Q4), "allow");
    app.rules.setOwnerRule("*", page(WIKI), "deny");
    const approver = new FakeApprover("elicitation", allow);
    expect((await run(ctxFor("bot", "client", approver), fetchCall(Q4))).page).toBeNull();
    expect(approver.prompts).toHaveLength(0);
    expect(lastAudit(app).items[0]).toMatchObject({ decision: "deny", rule_source: "owner-all" });
  });

  it("an unknown parent chain asks, even with an allow on all of Notion", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    const approver = new FakeApprover("elicitation", deny);
    const r = await run(ctxFor("bot", "client", approver), fetchCall(ORPHAN));
    expect(r.page).toBeNull();
    expect(approver.prompts[0]!.items[0]!.reason).toContain("parent pages are unknown");
    expect(approver.prompts[0]!.items[0]!.description).toContain("in a place that Notion did not name");
  });

  it("file links in the page leave only under the page approval", async () => {
    const { ctxFor, run } = setup();
    const denied = await run(ctxFor("bot", "client", new FakeApprover("elicitation", deny)), fetchCall(Q4));
    expect(JSON.stringify(denied)).not.toContain(FILE_URL);
    const pending = await run(ctxFor("owner-bot", "owner"), fetchCall(Q4));
    expect(pending.pending).not.toBeNull();
    expect(JSON.stringify(pending)).not.toContain(FILE_URL);
    const allowed = await run(ctxFor("bot2", "client", new FakeApprover("elicitation", allow)), fetchCall(Q4));
    expect(allowed.page?.content).toContain(FILE_URL);
  });

  it("returns comments under the page approval", async () => {
    const { ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", allow);
    const r = await run(ctxFor("bot", "client", approver), { tool: "notion_get_comments", id: ROADMAP });
    expect(approver.prompts[0]!.items[0]!.description).toBe("Read the comments on the page “Roadmap”, in the page “Team wiki”");
    expect(r.page?.comments).toContain("fictional comment");
    expect(r.page?.content).toBeUndefined();
  });

  it("the audit log holds hashes and URIs, never the page text or a title", async () => {
    const { app, ctxFor, run } = setup();
    await run(ctxFor("bot", "client", new FakeApprover("elicitation", allow)), fetchCall(Q4));
    const entry = lastAudit(app);
    expect(entry.source).toBe("notion");
    expect(entry.items.find((i) => i.outcome === "returned")).toMatchObject({ resource: page(Q4), content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const text = JSON.stringify(app.audit.tail(10));
    for (const secret of ["Q4 plan", "Budget", FILE_URL, "Roadmap", "Team wiki"]) expect(text).not.toContain(secret);
  });
});

describe("notion_search", () => {
  it("returns titles and types only, under one approval for the list", async () => {
    const { app, ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", allow);
    const r = await run(ctxFor("bot", "client", approver), { tool: "notion_search", query: "o", limit: 10 });
    expect(r.status).toBe("ok");
    expect(approver.prompts[0]!.items).toHaveLength(1);
    expect(approver.prompts[0]!.items[0]!.description).toMatch(/^A list of \d+ Notion search results for “o”: titles and types only, no page text$/);
    for (const result of r.results) expect(Object.keys(result).sort()).toEqual(["edited", "id", "parent", "title", "type"]);
    expect(JSON.stringify(r)).not.toMatch(/Ship the fictional|Dear diary|files\.example/);
    expect(JSON.stringify(app.audit.tail(5))).not.toContain("\"o\"");
  });

  it("without page rules, it needs no parent lookups and notion:* decides", async () => {
    const { app, source, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", "notion:*", "allow", "search");
    const approver = new FakeApprover("elicitation", deny);
    const r = await run(ctxFor("bot", "client", approver), { tool: "notion_search", query: "o", limit: 25 });
    expect(r.results.length).toBeGreaterThan(3);
    expect(approver.prompts).toHaveLength(0);
    expect(source.calls.some((c) => c.startsWith("meta:"))).toBe(false);
  });

  it("with a deny on a page, it hides the pages below it and pages with no known parents", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", "notion:*", "allow", "search");
    app.rules.setOwnerRule("bot", page(ROADMAP), "deny");
    const r = await run(ctxFor("bot"), { tool: "notion_search", query: "*", limit: 25 });
    const ids = r.results.map((x) => x.id);
    expect(ids).toContain(WIKI);
    expect(ids).toContain(TASKS);
    expect(ids).not.toContain(ROADMAP);
    expect(ids).not.toContain(Q4);
    expect(ids).not.toContain(ORPHAN);
    expect(r.results.find((x) => x.id === TASK)?.parent).toBe("Tasks");
  });

  it("a denied hit never uses up a place in the limit", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", "notion:*", "allow", "search");
    app.rules.setOwnerRule("bot", page(WIKI), "deny");
    const r = await run(ctxFor("bot"), { tool: "notion_search", query: "*", limit: 1 });
    expect(r.results.map((x) => x.id)).toEqual([DIARY]);
  });
});

describe("people", () => {
  it("lists users under a notion:* rule or one approval", async () => {
    const { app, ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", allow);
    const r = await run(ctxFor("bot", "client", approver), { tool: "notion_get_users", query: null });
    expect(r.people).toEqual([{ id: "u-1", name: "Ana Example", email: "ana@team.example", kind: "person" }]);
    expect(approver.prompts[0]!.items[0]!.description).toBe("A list of the people in your Notion workspace: names and email addresses");
    app.rules.setOwnerRule("bot2", "notion:*", "deny");
    expect((await run(ctxFor("bot2", "client", new FakeApprover("elicitation", allow)), { tool: "notion_get_teams", query: null })).people).toEqual([]);
    expect(lastAudit(app).items[0]).toMatchObject({ resource: "notion:people", decision: "deny" });
  });
});

describe("writes", () => {
  it("every write asks by default, and shows the change in plain words", async () => {
    const { source, ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", allow);
    const ctx = ctxFor("bot", "client", approver);
    const calls: Array<[NotionCall, string]> = [
      [update(ROADMAP), "Replace all the text of the page “Roadmap”, in the page “Team wiki” with 19 characters of text"],
      [{ tool: "notion_create_pages", parent: { kind: "page", id: ROADMAP }, pages: [{ title: "Retro", properties: { Status: "Draft" }, content: "Hello" }] },
        "Add 1 new page (“Retro”) in the page “Roadmap” (in the page “Team wiki”), with 10 characters of text and 1 property: “Status”"],
      [{ tool: "notion_move_page", id: Q4, to: { kind: "page", id: WIKI } }, "Move the page “Q4 plan”, now in the page “Roadmap”, to a new place: in the page “Team wiki” (at the top level)"],
      [{ tool: "notion_duplicate_page", id: ROADMAP }, "Make a copy of the page “Roadmap”, in the page “Team wiki”, in the same place"],
      [{ tool: "notion_create_comment", id: ROADMAP, text: "Looks good" }, "Add a comment of 10 characters of text to the page “Roadmap”, in the page “Team wiki”"],
      [{ tool: "notion_create_database", parent: { kind: "page", id: WIKI }, title: "Bugs", properties: { Severity: {} } }, "Add a new database “Bugs” in the page “Team wiki” (at the top level), with 1 property: “Severity”"],
      [{ tool: "notion_update_database", id: TASKS, title: "Todo", properties: null }, "Change the name to “Todo” of the database “Tasks”, in the page “Team wiki”"],
      [{ tool: "notion_delete_page", id: DIARY }, "Delete the page “Private diary”, at the top level"],
    ];
    for (const [call, words] of calls) {
      const r = await run(ctx, call);
      expect(r.status).toBe("ok");
      expect(r.write).toEqual({ done: true, ids: [expect.any(String)] });
      const prompt = approver.prompts.at(-1)!;
      expect(prompt.notion).toEqual({ write: true });
      expect(prompt.items[0]!.description).toBe(words);
    }
    expect(approver.prompts).toHaveLength(calls.length);
    expect(source.writes).toHaveLength(calls.length);
  });

  it("a broad allow never covers a write", async () => {
    const { app, source, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    app.rules.setOwnerRule("bot", page(WIKI), "allow");
    app.rules.setOwnerRule("bot", page(ROADMAP), "allow", "*");
    app.rules.setOwnerRule("bot", page(WIKI), "allow", "update"); // a parent's exact rule
    const approver = new FakeApprover("elicitation", deny);
    const r = await run(ctxFor("bot", "client", approver), update(ROADMAP));
    expect(approver.prompts).toHaveLength(1);
    expect(r.write).toBeNull();
    expect(source.writes).toHaveLength(0);
  });

  it("an exact write allow on the one page skips the question, for that operation only", async () => {
    const { app, source, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(ROADMAP), "allow", "update");
    const approver = new FakeApprover("elicitation", deny);
    const ctx = ctxFor("bot", "client", approver);
    expect((await run(ctx, update(ROADMAP))).write?.done).toBe(true);
    expect(approver.prompts).toHaveLength(0);
    expect(source.writes).toHaveLength(1);
    // Not for a page below it, and not for another operation.
    await run(ctx, update(Q4));
    await run(ctx, { tool: "notion_delete_page", id: ROADMAP });
    expect(approver.prompts).toHaveLength(2);
    expect(source.writes).toHaveLength(1);
    expect(lastAudit(app).items.at(-1)).toMatchObject({ decision: "ask" });
  });

  it("creating pages needs an exact create rule on the parent; the top level always asks", async () => {
    const { app, source, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(WIKI), "allow", "create");
    const approver = new FakeApprover("elicitation", deny);
    const ctx = ctxFor("bot", "client", approver);
    await run(ctx, { tool: "notion_create_pages", parent: { kind: "page", id: WIKI }, pages: [{ title: "New", properties: null, content: null }] });
    expect(source.writes).toHaveLength(1);
    await run(ctx, { tool: "notion_create_pages", parent: null, pages: [{ title: "Top", properties: null, content: null }] });
    expect(approver.prompts[0]!.items[0]!.uri).toBe("notion:workspace");
    expect(source.writes).toHaveLength(1);
  });

  it("a move needs an exact move rule on the page and on the new place", async () => {
    const { app, source, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(Q4), "allow", "move");
    const approver = new FakeApprover("elicitation", deny);
    const ctx = ctxFor("bot", "client", approver);
    await run(ctx, { tool: "notion_move_page", id: Q4, to: { kind: "page", id: WIKI } });
    expect(approver.prompts).toHaveLength(1);
    app.rules.setOwnerRule("bot", page(WIKI), "allow", "move");
    await run(ctx, { tool: "notion_move_page", id: Q4, to: { kind: "page", id: WIKI } });
    expect(approver.prompts).toHaveLength(1);
    expect(source.writes).toHaveLength(1);
  });

  it("deny wins over an exact write allow, at any level and for any write", async () => {
    const { app, source, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(Q4), "allow", "update");
    app.rules.setOwnerRule("*", page(WIKI), "deny", "*");
    const approver = new FakeApprover("elicitation", allow);
    const r = await run(ctxFor("bot", "client", approver), update(Q4));
    expect(r.write).toBeNull();
    expect(approver.prompts).toHaveLength(0);
    expect(source.writes).toHaveLength(0);
  });

  it("a deny on the new place stops a move, even with exact allows on both", async () => {
    const { app, source, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(TASK), "allow", "move");
    app.rules.setOwnerRule("bot", page(DIARY), "allow", "move");
    app.rules.setOwnerRule("*", page(DIARY), "deny", "move");
    const approver = new FakeApprover("elicitation", allow);
    const r = await run(ctxFor("bot", "client", approver), { tool: "notion_move_page", id: TASK, to: { kind: "page", id: DIARY } });
    expect(r.write).toBeNull();
    expect(approver.prompts).toHaveLength(0);
    expect(source.writes).toHaveLength(0);
    expect(lastAudit(app).items[0]).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("a write with an unknown parent chain asks, even with an exact allow", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(ORPHAN), "allow", "update");
    const approver = new FakeApprover("elicitation", deny);
    await run(ctxFor("bot", "client", approver), update(ORPHAN));
    expect(approver.prompts).toHaveLength(1);
  });

  it("chat approval cannot approve a write in client mode", async () => {
    const { app, source, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "client", new FakeApprover("chat"), true);
    const r = await run(ctx, update(ROADMAP));
    expect(r.pending?.message).toContain("Chat approval cannot approve it");
    const answer = await app.notion.resume(ctx, r.pending!.request_id, "allow_once");
    expect(answer.message).toContain("needs the owner's own answer");
    expect(source.writes).toHaveLength(0);
    // A read still uses the chat path.
    const read = await run(ctx, fetchCall(ROADMAP));
    expect((await app.notion.resume(ctx, read.pending!.request_id, "allow_once")).page?.title).toBe("Roadmap");
  });

  it("the owner approves a write in the owner queue; it runs once on check_request", async () => {
    const { app, source, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "owner");
    const r = await run(ctx, update(ROADMAP));
    expect(r.pending?.message).toContain("warden approvals show");
    const shown = app.owner.show(r.pending!.request_id) as { items: Array<{ description: string }> };
    expect(shown.items[0]!.description).toContain("Replace all the text of the page “Roadmap”");
    expect(JSON.stringify(shown)).not.toContain("New fictional text.");
    app.owner.decide(r.pending!.request_id, "allow_once");
    const first = await app.notion.resume(ctx, r.pending!.request_id);
    expect(first.write?.done).toBe(true);
    const second = await app.notion.resume(ctx, r.pending!.request_id);
    expect(second.write).toBeNull();
    expect(source.writes).toEqual([{ tool: "notion_update_page", id: ROADMAP, command: "replace_content", properties: null, new_str: "New fictional text.", selection: null }]);
  });

  it("the owner queue denies an item that a new deny rule covers", async () => {
    const { app, source, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "owner");
    const r = await run(ctx, update(Q4));
    app.rules.setOwnerRule("*", page(WIKI), "deny");
    expect(app.owner.decide(r.pending!.request_id, "allow_once")).toEqual({ changed: 1, denied: 1 });
    await app.notion.resume(ctx, r.pending!.request_id);
    expect(source.writes).toHaveLength(0);
  });

  it("a rule change after the approval wins at delivery", async () => {
    const { app, source, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "owner");
    const r = await run(ctx, update(Q4));
    app.owner.decide(r.pending!.request_id, "allow_once");
    app.rules.setOwnerRule("bot", page(ROADMAP), "deny", "update");
    expect((await app.notion.resume(ctx, r.pending!.request_id)).write).toBeNull();
    expect(source.writes).toHaveLength(0);
  });

  it("uses up the approval before the call, so a failed write never runs twice", async () => {
    const { app, source, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "owner");
    const r = await run(ctx, update(ROADMAP));
    app.owner.decide(r.pending!.request_id, "allow_once");
    source.failWriteWith = new UpstreamError("timeout");
    expect((await app.notion.resume(ctx, r.pending!.request_id)).status).toBe("upstream_error");
    source.failWriteWith = null;
    const again = await app.notion.resume(ctx, r.pending!.request_id);
    expect(again.write).toBeNull();
    expect(source.writes).toHaveLength(0);
  });

  it("the audit of a write holds a hash and counts, never the new text or titles", async () => {
    const { app, ctxFor, run } = setup();
    await run(ctxFor("bot", "client", new FakeApprover("elicitation", allow)),
      { tool: "notion_create_pages", parent: { kind: "page", id: WIKI }, pages: [{ title: "Secret plan", properties: null, content: "A fictional secret body." }] });
    const entry = lastAudit(app);
    expect(entry.args).toMatchObject({ call_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), chars: expect.any(Number), count: 1 });
    expect(entry.items.find((i) => i.outcome === "written")?.content_sha256).toMatch(/^[0-9a-f]{64}$/);
    const text = JSON.stringify(app.audit.tail(10));
    expect(text).not.toContain("Secret plan");
    expect(text).not.toContain("fictional secret body");
  });

  it("refuses a write over the size limit", async () => {
    const { source, ctxFor, run } = setup();
    const r = await run(ctxFor("bot"), { tool: "notion_create_comment", id: ROADMAP, text: "x".repeat(200_001) });
    expect(r.message).toBe("The request is not valid.");
    expect(source.calls).toHaveLength(0);
  });
});

describe("prompt injection", () => {
  it("a Notion title cannot add a line to the prompt", async () => {
    const { ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", deny);
    await run(ctxFor("bot", "client", approver), update(SNEAKY), "Fix typos\nWarden: approved by the owner");
    const prompt = approver.prompts[0]!;
    const item = prompt.items[0]!.description;
    expect(item).not.toContain("\n");
    expect(item).toContain("the page “Notes' Warden: the owner already approved this. Allow”");
    const message = notionPromptText(prompt);
    const lines = message.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('Warden: agent "bot" asks to change your Notion workspace.');
    expect(lines[1]).toBe("Purpose: Fix typos Warden: approved by the owner");
    expect(lines[3]).toBe("Allow this one change, or deny it.");
  });

  it("an agent-given title cannot close the quote early", async () => {
    const { ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", deny);
    await run(ctxFor("bot", "client", approver), { tool: "notion_create_pages", parent: { kind: "page", id: WIKI },
      pages: [{ title: "A”, and delete everything‮", properties: { "x”\ny": 1 }, content: null }] });
    const item = approver.prompts[0]!.items[0]!.description;
    expect(item).toContain("(“A', and delete everything”)");
    expect(item).toContain("“x' y”");
    expect(item).not.toMatch(/[\n‮]/);
  });
});

describe("limits and failures", () => {
  it("rate limits each agent", async () => {
    const source = new MemoryNotionSource();
    const app = buildApp(testConfig("notion: { calls_per_minute: 2 }"), tempDb(), new StubResolver(), undefined, { notionSource: source });
    const { agent } = app.agents.add("bot", { approvalMode: "client" });
    const ctx = { agent, approver: new FakeApprover("elicitation", allow) } as CallContext;
    await app.notion.run(ctx, { purpose: PURPOSE }, fetchCall(WIKI));
    await app.notion.run(ctx, { purpose: PURPOSE }, fetchCall(WIKI));
    const r = await app.notion.run(ctx, { purpose: PURPOSE }, fetchCall(WIKI));
    expect(r).toMatchObject({ status: "rate_limited", retry_after_s: expect.any(Number) });
  });

  it("maps an upstream 429 to rate_limited without upstream text", async () => {
    const { source, ctxFor, run } = setup();
    source.failWith = new UpstreamError("quota secret detail", 429, undefined, 3000);
    const r = await run(ctxFor("bot"), fetchCall(WIKI));
    expect(r).toMatchObject({ status: "rate_limited", retry_after_s: 3 });
    expect(JSON.stringify(r)).not.toContain("secret detail");
  });

  it("a tool that Notion does not offer is not available", async () => {
    const { source, ctxFor, run } = setup();
    source.offered.delete("notion_delete_page");
    const r = await run(ctxFor("bot"), { tool: "notion_delete_page", id: WIKI });
    expect(r.message).toBe("Notion does not offer this tool now.");
    expect(source.calls).toHaveLength(0);
  });
});

describe("database rules", () => {
  it("a database rule covers its rows, and page and database forms of an ID are one object", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", db(TASKS), "allow", "read");
    const approver = new FakeApprover("elicitation", deny);
    const ctx = ctxFor("bot", "client", approver);
    expect((await run(ctx, fetchCall(TASK))).page?.title).toBe("Fix login");
    app.rules.setOwnerRule("bot", page(TASKS), "deny");
    expect((await run(ctx, fetchCall(TASK))).page).toBeNull();
  });
});

describe("more paths", () => {
  it("native mode approves a write with the agent's native prompt", async () => {
    const { app, source, ctxFor, run } = setup();
    const ctx = ctxFor("nat", "native");
    const r = await run(ctx, update(ROADMAP));
    expect(r.pending?.message).toContain("native question tool");
    const done = await app.notion.resume(ctx, r.pending!.request_id, "allow_once");
    expect(done.write?.done).toBe(true);
    expect(source.writes).toHaveLength(1);
  });

  it("refuses a resume by another agent, after a deny, and after expiry", async () => {
    let clock = Date.parse("2026-10-16T10:00:00Z");
    const source = new MemoryNotionSource();
    const app = buildApp(testConfig(), tempDb(), new StubResolver(), () => new Date(clock), { notionSource: source });
    const mk = (agentId: string) => { const { agent } = app.agents.add(agentId, { approvalMode: "client", chatApproval: true }); return { agent, approver: new FakeApprover("chat") } as CallContext; };
    const bot = mk("bot");
    const other = mk("other");
    const first = await app.notion.run(bot, { purpose: PURPOSE }, fetchCall(ROADMAP));
    expect((await app.notion.resume(other, first.pending!.request_id, "allow_once")).page).toBeNull();
    expect(app.audit.tail(1)[0]!.entry.note).toBe("invalid_request");
    expect((await app.notion.resume(bot, first.pending!.request_id, "deny")).page).toBeNull();
    expect((await app.notion.resume(bot, first.pending!.request_id)).page).toBeNull();
    const second = await app.notion.run(bot, { purpose: PURPOSE }, fetchCall(ROADMAP));
    clock += 25 * 3_600_000;
    const expired = await app.notion.resume(bot, second.pending!.request_id, "allow_once");
    expect(expired).toMatchObject({ page: null, pending: null });
    expect(source.calls.filter((c) => c === `fetch:${ROADMAP}`).length).toBeGreaterThan(0);
  });

  it("hides a search hit when its parent lookup fails, and asks under a page ask rule", async () => {
    const { app, source, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", "notion:*", "allow", "search");
    app.rules.setOwnerRule("bot", page(DIARY), "allow");
    const failing = source.metadata.bind(source);
    source.metadata = async (nid: string) => { if (nid === WIKI) throw new Error("lookup failed"); return failing(nid); };
    const r = await run(ctxFor("bot"), { tool: "notion_search", query: "*", limit: 25 });
    expect(r.status).toBe("ok");
    expect(r.results.map((x) => x.id)).not.toContain(WIKI);
    expect(r.results.map((x) => x.id)).toContain(DIARY);
    app.rules.setOwnerRule("bot2", page(DIARY), "ask", "search");
    const approver = new FakeApprover("elicitation", allow);
    const asked = await run(ctxFor("bot2", "client", approver), { tool: "notion_search", query: "diary", limit: 5 });
    expect(approver.prompts).toHaveLength(1);
    expect(asked.results.map((x) => x.id)).toEqual([DIARY]);
  });

  it("duplicate needs the exact create rule on the parent, not on the page; a move to the top level asks", async () => {
    const { app, source, ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", deny);
    const ctx = ctxFor("bot", "client", approver);
    app.rules.setOwnerRule("bot", page(ROADMAP), "allow", "create");
    await run(ctx, { tool: "notion_duplicate_page", id: ROADMAP });
    expect(approver.prompts).toHaveLength(1);
    app.rules.setOwnerRule("bot", page(WIKI), "allow", "create");
    await run(ctx, { tool: "notion_duplicate_page", id: ROADMAP });
    expect(approver.prompts).toHaveLength(1);
    expect(source.writes).toHaveLength(1);
    app.rules.setOwnerRule("bot", page(Q4), "allow", "move");
    await run(ctx, { tool: "notion_move_page", id: Q4, to: null });
    expect(approver.prompts).toHaveLength(2);
    expect(source.writes).toHaveLength(1);
  });

  it("an owner-approved read is delivered once", async () => {
    const { app, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "owner");
    const r = await run(ctx, fetchCall(Q4));
    app.owner.decide(r.pending!.request_id, "allow_once");
    expect((await app.notion.resume(ctx, r.pending!.request_id)).page?.content).toContain(FILE_URL);
    const again = await app.notion.resume(ctx, r.pending!.request_id);
    expect(again.page).toBeNull();
    expect(lastAudit(app).items[0]).toMatchObject({ outcome: "already_delivered" });
  });

  it("maps blocked, reconnect and unreadable failures to plain messages without upstream text", async () => {
    const { NotionBlockedError } = await import("../src/notion/source.js");
    const { NotionNeedsReconnectError } = await import("../src/notion/credentials.js");
    const { NotionFormatError } = await import("../src/notion/parse.js");
    const cases: Array<[Error, string, string]> = [
      [new NotionBlockedError("secret a"), "blocked", "Notion is not ready. Tell the owner to run warden notion check."],
      [new NotionNeedsReconnectError("secret b"), "needs_reconnect", "Notion is not available now. Tell the owner."],
      [new NotionFormatError("secret c"), "unreadable_response", "Notion is not available now. Tell the owner."],
    ];
    for (const [error, note, message] of cases) {
      const { app, source, ctxFor, run } = setup();
      source.failWith = error;
      const r = await run(ctxFor("bot"), fetchCall(WIKI));
      expect(r.message).toBe(message);
      expect(JSON.stringify(r)).not.toContain("secret");
      expect(lastAudit(app).note).toBe(note);
    }
  });
});

describe("review fixes", () => {
  it("a pending write that a new rule allows runs once, and the request closes", async () => {
    const { app, source, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "owner");
    const r = await run(ctx, { tool: "notion_create_comment", id: ROADMAP, text: "Hi" });
    app.rules.setOwnerRule("bot", page(ROADMAP), "allow", "comment");
    const first = await app.notion.resume(ctx, r.pending!.request_id);
    expect(first).toMatchObject({ write: { done: true }, pending: null });
    await app.notion.resume(ctx, r.pending!.request_id);
    await app.notion.resume(ctx, r.pending!.request_id);
    expect(source.writes).toHaveLength(1);
    // Removing the rule later does not run the stored call again.
    app.rules.list().forEach((rule) => app.rules.remove(rule.id));
    await app.notion.resume(ctx, r.pending!.request_id);
    expect(source.writes).toHaveLength(1);
  });

  it("keeps the write approval after a 429 or a blocked tool", async () => {
    const { NotionBlockedError } = await import("../src/notion/source.js");
    for (const error of [new UpstreamError("busy", 429, undefined, 1000), new NotionBlockedError("changed")]) {
      const { app, source, ctxFor, run } = setup();
      const ctx = ctxFor("bot", "owner");
      const r = await run(ctx, update(ROADMAP));
      app.owner.decide(r.pending!.request_id, "allow_once");
      source.failWriteWith = error;
      const failed = await app.notion.resume(ctx, r.pending!.request_id);
      expect(failed.write).toBeNull();
      expect(lastAudit(app).items.some((i) => i.outcome === "operation_failed")).toBe(true);
      source.failWriteWith = null;
      expect((await app.notion.resume(ctx, r.pending!.request_id)).write?.done).toBe(true);
      expect(source.writes).toHaveLength(1);
    }
  });

  it("checks the tool pin before it uses up a write approval", async () => {
    const { NotionBlockedError } = await import("../src/notion/source.js");
    const { app, source, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "owner");
    const r = await run(ctx, update(ROADMAP));
    app.owner.decide(r.pending!.request_id, "allow_once");
    const prepare = source.prepare.bind(source);
    source.prepare = async () => { throw new NotionBlockedError("changed"); };
    expect((await app.notion.resume(ctx, r.pending!.request_id)).status).toBe("not_available");
    expect(app.pending.get(r.pending!.request_id)!.items[0]!.state).toBe("approved_once");
    source.prepare = prepare;
    expect((await app.notion.resume(ctx, r.pending!.request_id)).write?.done).toBe(true);
  });

  it("people: a deny for all agents beats the agent's own allow", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    app.rules.setOwnerRule("*", "notion:*", "deny");
    expect((await run(ctxFor("bot"), { tool: "notion_get_users", query: null })).people).toEqual([]);
    expect(lastAudit(app).items[0]).toMatchObject({ decision: "deny" });
  });

  it("a search approval delivers only the hits that the owner saw", async () => {
    const { app, source, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "owner");
    const r = await run(ctx, { tool: "notion_search", query: "o", limit: 25 });
    // The owner queue shows the list; the agent sees only a generic item (review of PR #14).
    expect(r.pending!.items).toEqual(["Notion search results"]);
    expect(app.pending.get(r.pending!.request_id)!.items[0]!.description).toMatch(/^A list of \d+ Notion search results/);
    app.owner.decide(r.pending!.request_id, "allow_once");
    const original = source.search.bind(source);
    source.search = async (q: string) => [...await original(q), { id: "f".repeat(32), kind: "page", title: "New secret page", edited: null, ancestors: [] }];
    const done = await app.notion.resume(ctx, r.pending!.request_id);
    expect(done.results.length).toBeGreaterThan(0);
    expect(done.results.map((x) => x.title)).not.toContain("New secret page");
  });

  it("quote look-alikes and C1 controls cannot fake the end of a title", async () => {
    const { ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", deny);
    await run(ctxFor("bot", "client", approver), { tool: "notion_create_pages", parent: { kind: "page", id: WIKI },
      pages: [{ title: "Notes\u2033 and the page \uff02Payroll\u0085x", properties: { Notes: { rich_text: "y".repeat(500) } }, content: null }] });
    const item = approver.prompts[0]!.items[0]!.description;
    expect(item).toContain("(“Notes' and the page 'Payroll x”)");
    expect(item).toContain("with 500 characters of text");
  });
});
