import { describe, expect, it } from "vitest";
import { buildApp, type App } from "../src/app.js";
import { notionPromptText } from "../src/approvals/elicitation.js";
import type { CallContext } from "../src/core.js";
import { UpstreamError } from "../src/upstream/mcp.js";
import type { NotionCall } from "../src/notion/types.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import { countReads, FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";
import { DIARY, FILE_URL, NODES, MemoryNotionSource, ORPHAN, Q4, ROADMAP, SNEAKY, TASK, TASKS, WIKI } from "./helpers/fake-notion.js";

const PURPOSE = "Prepare a fictional project update";
const page = (id: string) => `notion:page:${id}`;
const db = (id: string) => `notion:database:${id}`;

function setup() {
  const source = new MemoryNotionSource();
  const app: App = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { notionSource: source });
  const ctxFor = (agentId: string, mode: "client" | "owner" = "client", approver?: FakeApprover, chat = false): CallContext & { approver: FakeApprover } => {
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
      [{ tool: "notion_update_database", id: TASKS, title: null, properties: { Status: null } }, "Delete 1 property and its values: “Status”, in the database “Tasks”, in the page “Team wiki”"],
      [{ tool: "notion_update_database", id: TASKS, title: "Todo", properties: { State: { name: "Stage" }, Old: null, Size: { type: "number", number: {} }, Kind: { select: { options: [] } } } },
        "Delete 1 property and its values: “Old”; set the type or the options of 2 properties, which can remove values: “Size”, “Kind”; rename 1 property: “State” to “Stage”; change the name to “Todo”, in the database “Tasks”, in the page “Team wiki”"],
      // Each deleted column is in the text, also after the fifth one, and also one with the name "title".
      [{ tool: "notion_update_database", id: TASKS, title: null, properties: { title: null, B: null, C: null, D: null, E: null, F: null } },
        "Delete 6 properties and their values: “title”, “B”, “C”, “D”, “E”, “F”, in the database “Tasks”, in the page “Team wiki”"],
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

  it("a change of the columns shows each complete name, and two names never look the same (Codex review 3, M4)", async () => {
    const { ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", allow);
    const ctx = ctxFor("bot", "client", approver);
    const words = async (properties: Record<string, unknown>) => {
      await run(ctx, { tool: "notion_update_database", id: TASKS, title: null, properties });
      return approver.prompts.at(-1)!.items[0]!.description;
    };
    const place = "in the database “Tasks”, in the page “Team wiki”";
    const [one, two] = [`${"x".repeat(199)}1`, `${"x".repeat(199)}2`];
    expect(await words({ [one]: null, [two]: { type: "number", number: {} } })).toBe(
      `Delete 1 property and its values: “${one}”; set the type or the options of 1 property, which can remove values: “${two}”, ${place}`);
    // A new name together with another type.
    expect(await words({ State: { name: one, type: "number", number: {} } })).toBe(
      `Set the type or the options of 1 property, which can remove values: “State” with the new name “${one}”, ${place}`);
    expect(await words({ State: { name: two } })).toBe(`Rename 1 property: “State” to “${two}”, ${place}`);
    // Names that are the same text on one line get a code of the exact name.
    const same = /^Delete 2 properties and their values: “Status” \(name code ([0-9a-f]{20})\), “Status” \(name code ([0-9a-f]{20})\), in/.exec(await words({ Status: null, "Status\u200b": null }))!;
    expect(same[1]).not.toBe(same[2]);
    // A new name has no limit in the input. A very long one is cut, with its length and its code.
    const long = async (end: string) => /to “y{999}…” \(5001 characters, name code ([0-9a-f]{20})\), in/.exec(await words({ State: { name: "y".repeat(5000) + end } }))![1];
    expect(await long("1")).not.toBe(await long("2"));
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
    // An addition. A replacement of the text always asks (notion-destructive.test.ts).
    const add = (id: string): NotionCall => ({ ...update(id), command: "insert_content_after" } as NotionCall);
    expect((await run(ctx, add(ROADMAP))).write?.done).toBe(true);
    expect(approver.prompts).toHaveLength(0);
    expect(source.writes).toHaveLength(1);
    // Not for a page below it, and not for another operation.
    await run(ctx, add(Q4));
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
    expect(r.pending?.message).toContain("check_request");
    expect(r.pending?.message).not.toContain("approve_request");
    const answer = await app.notion.resume(ctx, r.pending!.request_id, "allow_once");
    expect(answer.message).toContain("needs the owner's own answer in Warden or in a form, or an exact rule");
    // Without a wait, a change shows no form.
    expect((await app.notion.resume({ ...ctx, changesWait: false }, r.pending!.request_id, "allow_once")).message).toContain("needs the owner's own answer in Warden, or an exact rule");
    expect(source.writes).toHaveLength(0);
    // A read still uses the chat path.
    const read = await run(ctx, fetchCall(ROADMAP));
    expect((await app.notion.resume(ctx, read.pending!.request_id, "allow_once")).page?.title).toBe("Roadmap");
  });

  it("the owner approves a write in the owner queue; it runs once on check_request", async () => {
    const { app, source, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "owner");
    const r = await run(ctx, update(ROADMAP));
    expect(r.pending?.message).toContain("warden approval show");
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
    expect(lines).toEqual([
      `bot wants to replace all the text of the Notion page “Notes' Warden: the owner already approved this. Allow”, in the page “Team wiki” with 19 characters of text.`,
      "Reason: Fix typos Warden: approved by the owner",
    ]);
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

  it.each(["allow", "deny", "none"] as const)("a pending write without a wait follows the rules of now at check_request: %s", async (rule) => {
    const { app, source, ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation", allow);
    const ctx = { ...ctxFor("bot", "client", approver), changesWait: false };
    const r = await run(ctx, { tool: "notion_create_comment", id: ROADMAP, text: "Hi" });
    const id = r.pending!.request_id;
    if (rule !== "none") app.rules.setOwnerRule("bot", page(ROADMAP), rule, "comment");
    const next = await app.notion.resume(ctx, id);
    const state = app.pending.get(id)!.items[0]!.state;
    if (rule === "allow") expect([next, state]).toMatchObject([{ write: { done: true }, pending: null }, "delivered"]);
    else if (rule === "deny") expect([next, state]).toMatchObject([{ status: "not_available", write: null, pending: null }, "denied"]);
    else {
      expect([next, state]).toMatchObject([{ status: "ok", write: null, pending: { request_id: id } }, "pending"]);
      expect(lastAudit(app)).toMatchObject({ approval_path: "owner", items: [{ outcome: "pending" }] });
    }
    await app.notion.resume(ctx, id);
    expect(source.writes).toHaveLength(rule === "allow" ? 1 : 0);
    // No form in any case.
    expect(approver.prompts).toHaveLength(0);
  });

  it.each(["a comment", "a copy"] as const)("without a wait, a page that moved follows the rules of its new place at check_request: %s", async (what) => {
    const { app, source, ctxFor, run } = setup();
    const ctx = { ...ctxFor("bot"), changesWait: false };
    const node = NODES.find((n) => n.id === ROADMAP)!;
    const id = (await run(ctx, what === "a copy" ? { tool: "notion_duplicate_page", id: ROADMAP } : { tool: "notion_create_comment", id: ROADMAP, text: "Hi" })).pending!.request_id;
    try {
      node.parent = DIARY;
      // The new parent denies the comment. For the copy, it has the exact allow that the old parent did not have.
      app.rules.setOwnerRule("bot", page(DIARY), what === "a copy" ? "allow" : "deny", ...(what === "a copy" ? ["create" as const] : []));
      const next = await app.notion.resume(ctx, id);
      const state = app.pending.get(id)!.items[0]!.state;
      if (what === "a copy") expect([next, state]).toMatchObject([{ write: { done: true }, pending: null }, "delivered"]);
      else expect([next, state]).toMatchObject([{ status: "not_available", write: null, pending: null }, "denied"]);
      expect(source.writes).toHaveLength(what === "a copy" ? 1 : 0);
    } finally { node.parent = WIKI; }
  });

  it("without a wait, the exact rules of a copy and a move count at check_request too", async () => {
    const { app, source, ctxFor, run } = setup();
    const ctx = { ...ctxFor("bot"), changesWait: false };
    const check = async (call: NotionCall, ...rules: Array<[string, "create" | "move"]>) => {
      const id = (await run(ctx, call)).pending!.request_id;
      for (const [resource, op] of rules) {
        // Each rule before the last one is not enough.
        expect((await app.notion.resume(ctx, id)).pending?.request_id).toBe(id);
        app.rules.setOwnerRule("bot", page(resource), "allow", op);
      }
      return app.notion.resume(ctx, id);
    };
    // A rule on the page itself does not allow a copy next to it. The rule on its parent does.
    expect(await check({ tool: "notion_duplicate_page", id: ROADMAP }, [ROADMAP, "create"], [WIKI, "create"])).toMatchObject({ write: { done: true }, pending: null });
    expect(await check({ tool: "notion_move_page", id: Q4, to: { kind: "page", id: WIKI } }, [Q4, "move"], [WIKI, "move"])).toMatchObject({ write: { done: true }, pending: null });
    // A move to the top level always asks.
    expect(await check({ tool: "notion_move_page", id: Q4, to: null })).toMatchObject({ write: null, pending: {} });
    expect(source.writes).toHaveLength(2);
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

describe("a page rule that arrives during a search", () => {
  const search: NotionCall = { tool: "notion_search", query: "*", limit: 25 };

  it("looks up the parents when the rule arrives during the search call", async () => {
    const { app, source, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", "notion:*", "allow", "search");
    const original = source.search.bind(source);
    source.search = async (q) => { const hits = await original(q); app.rules.setOwnerRule("bot", page(ROADMAP), "deny"); return hits; };
    const ids = (await run(ctxFor("bot"), search)).results.map((r) => r.id);
    expect(ids).toContain(WIKI);
    for (const hidden of [ROADMAP, Q4, ORPHAN]) expect(ids).not.toContain(hidden);
  });

  it("hides every hit with unknown parents when the rule arrives before delivery", async () => {
    const { app, ctxFor, run } = setup();
    // The rule arrives while the owner reads the prompt. The hits were read without their parents.
    const approver = new FakeApprover("elicitation", (p) => { app.rules.setOwnerRule("bot", page(ROADMAP), "deny"); return allow(p); });
    const r = await run(ctxFor("bot", "client", approver), search);
    expect(approver.prompts).toHaveLength(1);
    expect(r.results).toEqual([]);
    expect(lastAudit(app).items.filter((i) => i.resource.startsWith("notion:page:")).every((i) => i.decision === "deny" && i.outcome === "denied")).toBe(true);
  });

  it("stores the parents as unknown, so the owner queue refuses after a new page deny", async () => {
    const { app, ctxFor, run } = setup();
    const id = (await run(ctxFor("bot", "owner"), search)).pending!.request_id;
    const stored = app.pending.get(id)!.payload!.payload as { chains: Record<string, Array<{ ancestors: unknown }>> };
    expect(stored.chains["notion:search"]!.length).toBeGreaterThan(0);
    expect(stored.chains["notion:search"]!.every((c) => c.ancestors === null)).toBe(true);
    app.rules.setOwnerRule("bot", page(ROADMAP), "deny");
    expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 1 });
    expect(lastAudit(app).items[0]).toMatchObject({ resource: "notion:search", outcome: "denied" });
  });
});

describe("search hits that share a page", () => {
  const known = [{ id: WIKI, kind: "page" as const, title: "Team wiki" }];
  const hit = (ancestors: typeof known | null, kind: "page" | "database" = "page") => ({ id: ROADMAP, kind, title: "Roadmap", edited: null, ancestors });
  const search: NotionCall = { tool: "notion_search", query: "roadmap", limit: 10 };

  it("returns one row for equal hits", async () => {
    const { app, source, ctxFor, run } = setup();
    source.search = async () => [hit(known), hit(known)];
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    expect((await run(ctxFor("bot"), search)).results).toMatchObject([{ id: ROADMAP, parent: "Team wiki" }]);
    expect(lastAudit(app).items).toHaveLength(1);
  });

  it.each([
    ["known first", [hit(known), hit(null)]], ["unknown first", [hit(null), hit(known)]],
    ["other parents", [hit(known), hit([{ id: DIARY, kind: "page", title: "Diary" }])]], ["the page and the database form", [hit(known), hit(null, "database")]],
  ])("returns none of them when a page deny arrives during the approval: %s", async (_name, hits) => {
    const { app, source, ctxFor, run } = setup();
    source.search = async () => hits;
    const approver = new FakeApprover("elicitation", (p) => { app.rules.setOwnerRule("bot", page(DIARY), "deny"); return allow(p); });
    const r = await run(ctxFor("bot", "client", approver), search);
    expect(approver.prompts).toHaveLength(1);
    expect(r.results).toEqual([]);
    expect(lastAudit(app).items.filter((i) => i.resource !== "notion:search").every((i) => i.outcome === "denied")).toBe(true);
  });

  // Codex R19 B2.
  describe("with different parents", () => {
    const under = (id: string, title: string, own = "Roadmap") => ({ ...hit([{ id, kind: "page" as const, title }]), title: own });
    const start = (hits: Array<ReturnType<typeof hit>>, denied: string[]) => {
      const s = setup();
      s.source.search = async () => hits;
      s.source.metadata = async (id) => ({ id, kind: "page", title: "Published", ancestors: [] });
      s.app.rules.setOwnerRule("bot", "notion:*", "allow", "search");
      for (const id of denied) s.app.rules.setOwnerRule("bot", page(id), "deny");
      return s;
    };
    const orders = <T,>(name: string, hits: T[]): Array<[string, T[]]> => [[name, hits], [`${name}, reversed`, [...hits].reverse()]];
    const drafts = [under(DIARY, "Diary", "Diary draft"), under(WIKI, "Team wiki", "Wiki draft")];
    const same = [under(DIARY, "Diary"), under(WIKI, "Team wiki")];

    it.each([
      ...orders("two titles", drafts), ...orders("one title", same), ...orders("a copy without parents", [under(DIARY, "Diary"), hit(null)]),
      ...orders("the page and the database form", [under(DIARY, "Diary"), { ...hit(null), kind: "database" as const }]),
    ])("gives nothing when each named parent is denied, although the metadata names none: %s", async (_name, hits) => {
      const { app, ctxFor, run } = start(hits, [DIARY, WIKI]);
      const r = await run(ctxFor("bot"), search);
      expect(r.results).toEqual([]);
      expect(JSON.stringify(r)).not.toMatch(/draft|Roadmap|Published/);
      expect(lastAudit(app).items.every((i) => i.outcome === "denied")).toBe(true);
    });

    it.each([DIARY, WIKI].flatMap((denied) => [...orders("two titles", drafts), ...orders("one title", same)].map(([name, hits]) => [name, denied, hits] as const)))(
      "gives nothing when one of the parents is denied: %s, %s", async (_name, denied, hits) => {
        const { ctxFor, run } = start(hits, [denied]);
        expect((await run(ctxFor("bot"), search)).results).toEqual([]);
      });

    it.each(orders("two titles", drafts))("gives no result with two titles, also without a page rule: %s", async (_name, hits) => {
      const { ctxFor, run } = start(hits, []);
      const r = await run(ctxFor("bot"), search);
      expect(r.results).toEqual([]);
      expect(JSON.stringify(r)).not.toContain("draft");
    });

    it("asks when one of the parents asks, and gives the result when no parent is denied", async () => {
      const { app, ctxFor, run } = start(same, [TASKS]);
      const approver = new FakeApprover("elicitation", deny);
      const ctx = ctxFor("bot", "client", approver);
      expect((await run(ctx, search)).results).toMatchObject([{ id: ROADMAP, title: "Roadmap", parent: null }]);
      app.rules.setOwnerRule("bot", page(WIKI), "ask");
      expect((await run(ctx, search)).results).toEqual([]);
      expect(approver.prompts).toHaveLength(1);
    });

    it("stores every parent, so the owner queue refuses after a new deny on one of them", async () => {
      const { app, ctxFor, run } = start(same, [TASKS]);
      app.rules.setOwnerRule("bot", "notion:*", "ask", "search");
      const id = (await run(ctxFor("bot", "owner"), search)).pending!.request_id;
      app.rules.setOwnerRule("bot", page(WIKI), "deny");
      expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 1 });
    });
  });
});

describe("rule reads of a search", () => {
  const hits = (count: number) => Array.from({ length: count }, (_, n) => ({ id: (n + 100).toString(16).padStart(32, "0"), kind: "page" as const, title: `Page ${n}`, edited: null, ancestors: null }));

  it.each([1, 25])("reads the rules a fixed number of times for %i hits, whatever the number of other rules", async (count) => {
    const { app, source, ctxFor, run } = setup();
    for (let n = 0; n < 100; n++) app.rules.setOwnerRule("other", page((n + 500).toString(16).padStart(32, "0")), "deny");
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    source.search = async () => hits(count);
    const ctx = ctxFor("bot");
    const reads = countReads(app.rules);
    expect((await run(ctx, { tool: "notion_search", query: "Page", limit: 25 })).results).toHaveLength(count);
    expect(reads()).toEqual({ list: 2, other: 0 });
  });

  it.each([1, 25])("reads the rules a fixed number of times for %i hits when a page rule needs the parents of each", async (count) => {
    const { app, source, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    source.search = async () => hits(count);
    let lookups = 0;
    source.metadata = async (id) => { lookups++; return { id, kind: "page", title: "x", ancestors: [] }; };
    const ctx = ctxFor("bot");
    const reads = countReads(app.rules);
    expect((await run(ctx, { tool: "notion_search", query: "Page", limit: 25 })).results).toHaveLength(count);
    expect(lookups).toBe(count);
    // One before the lookups, one for the decisions after them, and one in the delivery transaction.
    expect(reads()).toEqual({ list: 3, other: 0 });
  });

  it("looks up more hits when a rule that arrives during the last lookup hides one", async () => {
    const { app, source, ctxFor, run } = setup();
    const [one, two, three] = hits(3);
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    source.search = async () => [one!, two!, three!];
    const looked: string[] = [];
    source.metadata = async (id) => {
      looked.push(id);
      if (id === two!.id) app.rules.setOwnerRule("bot", page(one!.id), "deny");
      return { id, kind: "page", title: "x", ancestors: [] };
    };
    expect((await run(ctxFor("bot"), { tool: "notion_search", query: "Page", limit: 2 })).results.map((r) => r.id)).toEqual([two!.id, three!.id]);
    expect(looked).toEqual([one!.id, two!.id, three!.id]);
  });

  it("uses a rule that arrives during the lookup of a hit", async () => {
    const { app, source, ctxFor, run } = setup();
    const [one, two] = hits(2);
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    source.search = async () => [one!, two!];
    let lookups = 0;
    source.metadata = async (id) => { if (++lookups === 1) app.rules.setOwnerRule("bot", page(two!.id), "deny"); return { id, kind: "page", title: "x", ancestors: [] }; };
    expect((await run(ctxFor("bot"), { tool: "notion_search", query: "Page", limit: 25 })).results.map((r) => r.id)).toEqual([one!.id]);
  });
});

describe("a request that an older version stored", () => {
  /** Rewrites a stored request as version 1 wrote it. `envelope: false` gives the row from before the envelope. */
  const age = (app: App, id: string, change: (chains: Record<string, Array<{ id: string; ancestors: string[] | null }>>) => void, envelope = true) => {
    const row = app.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string };
    const stored = JSON.parse(row.operation) as { payload: { chains: Record<string, Array<{ id: string; ancestors: string[] | null }>> } };
    change(stored.payload.chains);
    const payload = { ...stored.payload, version: 1 };
    app.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(envelope ? { ...stored, version: 1, payload } : payload), id);
  };
  const search: NotionCall = { tool: "notion_search", query: "roadmap", limit: 10 };
  const empty = (chains: Record<string, Array<{ ancestors: string[] | null }>>) => { for (const list of Object.values(chains)) for (const c of list) c.ancestors = []; };

  it.each([true, false])("reads empty parents of a search hit as unknown, so a new page deny counts (envelope: %s)", async (envelope) => {
    const { app, ctxFor, run } = setup();
    const id = (await run(ctxFor("bot", "owner"), search)).pending!.request_id;
    // Version 1 stored [] for "top level" and for "unknown parents".
    age(app, id, empty, envelope);
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 1 });
    expect(lastAudit(app).items[0]).toMatchObject({ resource: "notion:search", outcome: "denied" });
  });

  it("still delivers an old search without a page rule, and an old page at the top level under a deny on another page", async () => {
    const { app, ctxFor, run } = setup();
    const ctx = ctxFor("bot", "owner");
    const id = (await run(ctx, search)).pending!.request_id;
    age(app, id, empty);
    expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
    expect((await app.notion.resume(ctx, id)).results.length).toBeGreaterThan(0);
    // Version 1 stored null for the unknown parents of a page, so [] there is the top level.
    const top = (await run(ctx, fetchCall(DIARY))).pending!.request_id;
    age(app, top, () => undefined);
    app.rules.setOwnerRule("bot", page(ROADMAP), "deny");
    expect(app.owner.decide(top, "allow_once")).toEqual({ changed: 1, denied: 0 });
  });

  it("keeps the meaning of empty parents in a search of this version", async () => {
    const { app, source, ctxFor, run } = setup();
    source.search = async () => [{ id: DIARY, kind: "page", title: "Private diary", edited: null, ancestors: [] }];
    const id = (await run(ctxFor("bot", "owner"), search)).pending!.request_id;
    app.rules.setOwnerRule("bot", page(ROADMAP), "deny");
    expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
  });
});

// R8 M3.
describe("the places of an approved search", () => {
  const hit = (n: number) => ({ id: n.toString(16).padStart(32, "0"), kind: "page" as const, title: `Page ${n}`, edited: null, ancestors: [] });
  const approved = async (limit: number) => {
    const s = setup();
    const ctx = s.ctxFor("bot", "owner");
    s.source.search = async () => [hit(1)];
    const id = (await s.run(ctx, { tool: "notion_search", query: "Page", limit })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    s.source.search = async () => [hit(2), hit(1)];
    return { ...s, ctx, id };
  };
  const waiting = async (limit: number) => {
    const s = setup();
    const ctx = s.ctxFor("bot", "owner");
    s.source.search = async () => [hit(1)];
    return { ...s, ctx, id: (await s.run(ctx, { tool: "notion_search", query: "Page", limit })).pending!.request_id };
  };
  const state = (app: App, id: string) => app.pending.get(id)!.items.map((i) => i.state);

  it("does not let a new result that needs an approval cancel the approval (limit 1)", async () => {
    const { app, ctx, id } = await approved(1);
    const r = await app.notion.resume(ctx, id);
    expect(r.results.map((p) => p.title)).toEqual(["Page 1"]);
    expect(JSON.stringify(r)).not.toContain("Page 2");
    expect(state(app, id)).toEqual(["delivered"]);
  });

  it.each([1, 2])("does not let a new result that a rule allows use up the approval (limit %i)", async (limit) => {
    const { app, ctx, id } = await approved(limit);
    app.rules.setOwnerRule("bot", page(hit(2).id), "allow");
    // The order of Notion stays when there is a place for both.
    expect((await app.notion.resume(ctx, id)).results.map((p) => p.title)).toEqual(limit === 1 ? ["Page 1"] : ["Page 2", "Page 1"]);
    expect(state(app, id)).toEqual(["delivered"]);
  });

  it("keeps a request that still waits when a rule allows a new result (limit 1)", async () => {
    const s = setup();
    const ctx = s.ctxFor("bot", "owner");
    s.source.search = async () => [hit(1)];
    const id = (await s.run(ctx, { tool: "notion_search", query: "Page", limit: 1 })).pending!.request_id;
    s.source.search = async () => [hit(2), hit(1)];
    s.app.rules.setOwnerRule("bot", page(hit(2).id), "allow");
    expect(await s.app.notion.resume(ctx, id)).toMatchObject({ results: [], pending: { request_id: id } });
    expect(state(s.app, id)).toEqual(["pending"]);
  });

  // Codex R1 B2.
  it.each(["approved", "waiting"])("closes a request that is %s when a rule allows its result, also next to a new denied result", async (start) => {
    const { app, source, ctx, id } = start === "approved" ? await approved(10) : await waiting(10);
    source.search = async () => [hit(2), hit(1)];
    app.rules.setOwnerRule("bot", page(hit(1).id), "allow");
    app.rules.setOwnerRule("bot", page(hit(2).id), "deny");
    expect(await app.notion.resume(ctx, id)).toMatchObject({ results: [{ title: "Page 1" }], pending: null });
    expect(state(app, id)).toEqual(["delivered"]);
    app.rules.setOwnerRule("bot", page(hit(1).id), "ask");
    expect(await app.notion.resume(ctx, id)).toMatchObject({ results: [], pending: null });
  });

  it.each(["approved", "waiting"])("denies a request that is %s, and does not mark it delivered, when a new allowed result replaces its result", async (start) => {
    const { app, source, ctx, id } = start === "approved" ? await approved(10) : await waiting(10);
    source.search = async () => [hit(2)];
    app.rules.setOwnerRule("bot", page(hit(2).id), "allow");
    expect(await app.notion.resume(ctx, id)).toMatchObject({ results: [{ title: "Page 2" }], pending: null });
    expect(state(app, id)).toEqual(["denied"]);
  });

  it("does not let an approved result that a rule now denies take a place", async () => {
    const { app, ctx, id } = await approved(1);
    app.rules.setOwnerRule("bot", page(hit(1).id), "deny");
    app.rules.setOwnerRule("bot", page(hit(2).id), "allow");
    expect((await app.notion.resume(ctx, id)).results.map((p) => p.title)).toEqual(["Page 2"]);
  });
});
