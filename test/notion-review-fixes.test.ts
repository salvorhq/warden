import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp, type App } from "../src/app.js";
import type { CallContext } from "../src/core.js";
import { connectNotion } from "../src/notion/connect.js";
import { NotionVault } from "../src/notion/credentials.js";
import { NOTION_ALLOWLIST } from "../src/notion/mapping.js";
import { NotionMcpSource, type NotionSource } from "../src/notion/source.js";
import type { NotionCall } from "../src/notion/types.js";
import { UpstreamMcp } from "../src/upstream/mcp.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";
import { DIARY, MemoryNotionSource, NODES, ORPHAN, ROADMAP, startFakeNotion, WIKI } from "./helpers/fake-notion.js";

const PURPOSE = "Prepare a fictional project update";
const page = (id: string) => `notion:page:${id}`;
const fetchCall = (id: string): NotionCall => ({ tool: "notion_fetch", id });
const update = (id: string): NotionCall => ({ tool: "notion_update_page", id, command: "replace_content", properties: null, new_str: "New fictional text.", selection: null });
const allow = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "allow_once" as const])) });

function setup(source: NotionSource = new MemoryNotionSource()) {
  const app: App = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { notionSource: source });
  const ctxFor = (agentId: string, mode: "client" | "owner" | "native" = "client", approver?: FakeApprover, chat = false): CallContext & { approver: FakeApprover } => {
    const { agent, token } = app.agents.add(agentId, { approvalMode: mode, chatApproval: chat });
    return { agent, approver: approver ?? new FakeApprover("elicitation"), isAuthorized: () => app.agents.verify(token)?.id === agentId } as never;
  };
  const run = (ctx: CallContext, call: NotionCall) => app.notion.run(ctx, { purpose: PURPOSE }, call);
  return { app, ctxFor, run };
}
const lastAudit = (app: App) => app.audit.tail(1)[0]!.entry;

describe("item 1: an unknown parent chain with a page or database deny rule", () => {
  it("denies a read when the agent has a deny on any page", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    const approver = new FakeApprover("elicitation", allow);
    const r = await run(ctxFor("bot", "client", approver), fetchCall(ORPHAN));
    expect(r.page).toBeNull();
    expect(approver.prompts).toHaveLength(0);
    expect(lastAudit(app).items[0]).toMatchObject({ resource: page(ORPHAN), decision: "deny", outcome: "denied" });
  });

  it("denies a read when a deny on a database exists for all agents", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("*", `notion:database:${DIARY}`, "deny");
    const approver = new FakeApprover("elicitation", allow);
    expect((await run(ctxFor("bot", "client", approver), fetchCall(ORPHAN))).page).toBeNull();
    expect(approver.prompts).toHaveLength(0);
  });

  it("still asks when the only deny is for another agent, or for another operation", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("other", page(DIARY), "deny");
    app.rules.setOwnerRule("bot", page(DIARY), "deny", "delete");
    const approver = new FakeApprover("elicitation", allow);
    const r = await run(ctxFor("bot", "client", approver), fetchCall(ORPHAN));
    expect(approver.prompts).toHaveLength(1);
    expect(r.page?.title).toBe("Orphan");
  });

  it("denies a write on a page with an unknown chain, even with an exact allow", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(ORPHAN), "allow", "update");
    app.rules.setOwnerRule("*", page(DIARY), "deny");
    const approver = new FakeApprover("elicitation", allow);
    const r = await run(ctxFor("bot", "client", approver), update(ORPHAN));
    expect(r.write).toBeNull();
    expect(approver.prompts).toHaveLength(0);
    expect(lastAudit(app).items[0]).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("the owner queue refuses to approve it once such a deny exists", () => {
    const { app } = setup();
    const chain = { id: ORPHAN, ancestors: null };
    expect(app.notionPolicy.denies("bot", "read", [chain], false)).toBe(false);
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    expect(app.notionPolicy.denies("bot", "read", [chain], false)).toBe(true);
    expect(app.notionPolicy.denies("bot", "update", [chain], true)).toBe(true);
  });
});

describe("item 2: page and parent titles stay out of the agent's view before approval", () => {
  const leaks = (text: string) => /Roadmap|Team wiki/.test(text);

  it("client mode (forms): the pending items and message hold no title, on the first call and on check_request", async () => {
    const { app, ctxFor, run } = setup();
    const approver = new FakeApprover("elicitation");
    const ctx = ctxFor("bot", "client", approver);
    const r = await run(ctx, fetchCall(ROADMAP));
    // The owner sees the titles in the form.
    expect(approver.prompts[0]!.items[0]!.description).toContain("Roadmap");
    expect(r.pending).not.toBeNull();
    expect(r.pending!.items).toEqual(["Notion page"]);
    expect(leaks(r.pending!.message)).toBe(false);
    const again = await app.notion.resume(ctx, r.pending!.request_id);
    expect(again.pending!.items).toEqual(["Notion page"]);
    expect(leaks(JSON.stringify(again))).toBe(false);
  });

  it("client mode: a write and a search show generic items only", async () => {
    const { ctxFor, run } = setup();
    const ctx = ctxFor("bot", "client", new FakeApprover("elicitation"));
    const w = await run(ctx, update(ROADMAP));
    expect(w.pending!.items).toEqual(["Notion change"]);
    expect(leaks(JSON.stringify(w))).toBe(false);
    const s = await run(ctx, { tool: "notion_search", query: "Roadmap", limit: 5 });
    expect(s.pending!.items).toEqual(["Notion search results"]);
    expect(JSON.stringify(s.pending)).not.toContain("Team wiki");
  });

  it("owner mode: the agent gets no title either", async () => {
    const { ctxFor, run } = setup();
    const r = await run(ctxFor("own", "owner"), fetchCall(ROADMAP));
    expect(r.pending!.items).toEqual(["Notion page"]);
    expect(leaks(JSON.stringify(r))).toBe(false);
  });

  it("client mode on the chat path: a change gets no title, because chat cannot approve it", async () => {
    const { ctxFor, run } = setup();
    const w = await run(ctxFor("chatbot", "client", new FakeApprover("chat"), true), update(ROADMAP));
    expect(w.pending!.items).toEqual(["Notion change"]);
    expect(w.pending!.message).toContain("Chat approval cannot approve it");
    expect(leaks(JSON.stringify(w))).toBe(false);
  });

  it("native mode and chat mode: the agent must show the request, so it gets the titles", async () => {
    const { ctxFor, run } = setup();
    const native = await run(ctxFor("nat", "native"), fetchCall(ROADMAP));
    expect(native.pending!.items[0]).toContain("Roadmap");
    expect(native.pending!.message).toContain("Team wiki");
    const chat = await run(ctxFor("chatbot", "client", new FakeApprover("chat"), true), fetchCall(ROADMAP));
    expect(chat.pending!.items[0]).toContain("Roadmap");
    expect(chat.pending!.message).toContain("Roadmap");
  });
});

describe("item 3: decisions use fresh parents, never the 180 s cache", () => {
  let home: string;
  let fake: Awaited<ReturnType<typeof startFakeNotion>> | undefined;
  const roadmap = NODES.find((n) => n.id === ROADMAP)!;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "warden-notion-fix-")); });
  afterEach(async () => { roadmap.parent = WIKI; rmSync(home, { recursive: true, force: true }); await fake?.close(); fake = undefined; });

  async function mcpSource() {
    fake = await startFakeNotion();
    const vault = new NotionVault(join(home, "notion"));
    await connectNotion({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: async (url) => { await fake!.approve(url); } });
    const upstream = new UpstreamMcp({ url: fake.mcpUrl, allowlist: NOTION_ALLOWLIST, textResult: true, bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
    return new NotionMcpSource({ upstream, vault, cacheMs: 180_000 });
  }

  it("search: a page that moved below a denied page is hidden at once", async () => {
    const { app, ctxFor, run } = setup(await mcpSource());
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    const ctx = ctxFor("bot");
    const search: NotionCall = { tool: "notion_search", query: "Roadmap", limit: 5 };
    expect((await run(ctx, search)).results.map((h) => h.id)).toEqual([ROADMAP]);
    roadmap.parent = DIARY;
    expect((await run(ctx, search)).results).toEqual([]);
  });

  it("metadata: a fresh lookup skips the cache; a plain lookup (names on the web page) may use it", async () => {
    const source = await mcpSource();
    expect((await source.metadata(ROADMAP)).ancestors?.[0]?.id).toBe(WIKI);
    roadmap.parent = DIARY;
    expect((await source.metadata(ROADMAP)).ancestors?.[0]?.id).toBe(WIKI);
    expect((await source.metadata(ROADMAP, true)).ancestors?.[0]?.id).toBe(DIARY);
  });
});

describe("item 4: an exact-operation allow does not hide an 'any' deny on the same page", () => {
  it("read: the agent's exact read allow and its '*' deny on one page give deny", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(ROADMAP), "allow", "read");
    app.rules.setOwnerRule("bot", page(ROADMAP), "deny");
    const approver = new FakeApprover("elicitation", allow);
    const r = await run(ctxFor("bot", "client", approver), fetchCall(ROADMAP));
    expect(r.page).toBeNull();
    expect(approver.prompts).toHaveLength(0);
    expect(lastAudit(app).items[0]).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("write: an exact update allow and a '*' deny on the same page never write", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("bot", page(ROADMAP), "allow", "update");
    app.rules.setOwnerRule("bot", page(ROADMAP), "deny");
    const r = await run(ctxFor("bot"), update(ROADMAP));
    expect(r.write).toBeNull();
    expect(lastAudit(app).items[0]).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("the same for a rule pair for all agents, and on a parent page", async () => {
    const { app, ctxFor, run } = setup();
    app.rules.setOwnerRule("*", page(WIKI), "allow", "read");
    app.rules.setOwnerRule("*", page(WIKI), "deny");
    expect((await run(ctxFor("bot"), fetchCall(ROADMAP))).page).toBeNull();
  });

  it("an exact deny still beats a '*' allow, and an exact ask still beats a '*' allow", () => {
    const { app } = setup();
    const chain = { id: ROADMAP, ancestors: [WIKI] };
    app.rules.setOwnerRule("bot", page(ROADMAP), "allow");
    app.rules.setOwnerRule("bot", page(ROADMAP), "ask", "read");
    expect(app.notionPolicy.read("bot", "read", chain).kind).toBe("ask");
    app.rules.setOwnerRule("bot", page(ROADMAP), "deny", "read");
    expect(app.notionPolicy.read("bot", "read", chain).kind).toBe("deny");
    expect(app.notionPolicy.read("bot", "search", chain).kind).toBe("allow");
  });
});
