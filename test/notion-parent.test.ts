import { describe, expect, it } from "vitest";
import { buildApp, type App } from "../src/app.js";
import type { CallContext } from "../src/core.js";
import { parseFetch, parseSearch } from "../src/notion/parse.js";
import { dashed, type Ancestor, type NotionCall } from "../src/notion/types.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";
import { DIARY, id, MemoryNotionSource, Q4, ROADMAP, TASKS, WIKI } from "./helpers/fake-notion.js";

// HAR-74: a result with an empty or wrong ancestors list, whose parent names a page that the list leaves out.
const SOURCE = id(0x40); // the data source inside Tasks
const page = (nid: string) => `notion:page:${nid}`;
const link = (nid: string) => `https://www.notion.so/Fictional-${nid}`;
const up = (nid: string, type = "page") => ({ id: nid, type, title: `Title ${nid.slice(-2)}` });
const raw = (extra: Record<string, unknown> = {}) => ({ id: ROADMAP, type: "page", title: "Roadmap", ...extra });
const parsedHit = (extra: Record<string, unknown>) => parseSearch({ results: [raw(extra)] })[0]!;
const fetched = (extra: Record<string, unknown>, header = "") =>
  parseFetch({ ...raw(extra), text: `<page url="${link(ROADMAP)}">\n${header}\n<content>\nFictional text.\n</content>\n</page>` }, ROADMAP);
const ids = (ancestors: Ancestor[] | null) => ancestors?.map((a) => a.id) ?? null;

/** [name, the fields of the result, the chain that Warden may trust or null] */
const CASES: Array<[string, Record<string, unknown>, string[] | null]> = [
  // Unknown: the parent is not in the list.
  ["empty list, page_id", { ancestors: [], parent: { type: "page_id", page_id: DIARY } }, null],
  ["empty list, page_id without a type", { ancestors: [], parent: { page_id: DIARY } }, null],
  ["empty list, dashed page_id", { ancestors: [], parent: { page_id: dashed(DIARY) } }, null],
  ["empty list, id", { ancestors: [], parent: { type: "page", id: DIARY } }, null],
  ["empty list, url", { ancestors: [], parent: { type: "page", url: link(DIARY) } }, null],
  ["empty list, database_id", { ancestors: [], parent: { type: "database_id", database_id: TASKS } }, null],
  ["empty list, data_source_id", { ancestors: [], parent: { type: "data_source_id", data_source_id: SOURCE, database_id: TASKS } }, null],
  ["empty list, collection link", { ancestors: [], parent: { type: "data_source", url: `collection://${dashed(SOURCE)}` } }, null],
  ["another parent than the list", { ancestors: [up(WIKI)], parent: { page_id: DIARY } }, null],
  ["the parent is not the nearest one", { ancestors: [up(DIARY), up(WIKI)], parent: { page_id: WIKI } }, null],
  ["the list leaves out the data source", { ancestors: [up(TASKS, "database")], parent: { data_source_id: SOURCE, database_id: TASKS } }, null],
  ["the list repeats one of two parents", { ancestors: [up(TASKS, "database"), up(TASKS, "database")], parent: { data_source_id: SOURCE, database_id: TASKS } }, null],
  ["a workspace parent with a list", { ancestors: [up(WIKI)], parent: { type: "workspace", workspace: true } }, null],
  ["a workspace parent that names a page", { ancestors: [], parent: { type: "workspace", workspace: true, page_id: DIARY } }, null],
  ["a workspace flag with a page type", { ancestors: [], parent: { type: "page_id", workspace: true } }, null],
  // Unknown: Warden cannot read the parent.
  ["a block parent", { ancestors: [], parent: { type: "block_id", block_id: DIARY } }, null],
  ["a parent without fields", { ancestors: [], parent: {} }, null],
  ["a parent with a bad ID", { ancestors: [], parent: { page_id: "not-an-id" } }, null],
  ["a parent with a good and a bad ID", { ancestors: [up(WIKI)], parent: { id: WIKI, page_id: 7 } }, null],
  ["a parent that is text", { ancestors: [], parent: DIARY }, null],
  ["a parent that is a list", { ancestors: [], parent: [{ page_id: DIARY }] }, null],
  ["a parent that is false", { ancestors: [], parent: false }, null],
  // Unknown before the fix too: no list.
  ["no list, page_id", { parent: { page_id: WIKI } }, null],
  ["no list, no parent", {}, null],
  // Known.
  ["empty list, no parent", { ancestors: [] }, []],
  ["empty list, null parent", { ancestors: [], parent: null }, []],
  ["empty list, workspace type", { ancestors: [], parent: { type: "workspace" } }, []],
  ["empty list, workspace flag", { ancestors: [], parent: { workspace: true, page_id: null } }, []],
  ["no list, workspace", { parent: { type: "workspace", workspace: true } }, []],
  ["a list, no parent", { ancestors: [up(TASKS, "database"), up(WIKI)] }, [TASKS, WIKI]],
  ["a list that starts with the parent", { ancestors: [up(TASKS, "database"), up(WIKI)], parent: { database_id: dashed(TASKS) } }, [TASKS, WIKI]],
  ["a list with the data source and its database", { ancestors: [up(SOURCE, "data_source"), up(TASKS, "database"), up(WIKI)], parent: { data_source_id: SOURCE, database_id: TASKS } }, [SOURCE, TASKS, WIKI]],
  ["a data source before the parent database", { ancestors: [up(SOURCE, "data_source"), up(TASKS, "database")], parent: { database_id: TASKS } }, [SOURCE, TASKS]],
];

describe("the parent of a Notion result (parser)", () => {
  it.each(CASES)("search: %s", (_name, extra, want) => expect(ids(parsedHit(extra).ancestors)).toEqual(want));
  it.each(CASES)("fetch: %s", (_name, extra, want) => expect(ids(fetched(extra).meta.ancestors)).toEqual(want));

  it("a data source before a page is not a chain for that page", () => {
    expect(parsedHit({ ancestors: [up(SOURCE, "data_source"), up(WIKI)], parent: { page_id: WIKI } }).ancestors).toBeNull();
  });

  const path = (nid: string) => `<ancestor-path>\n<parent-page url="${link(nid)}"/>\n</ancestor-path>`;
  it("fetch: the header and the JSON must give the same chain", () => {
    expect(fetched({ ancestors: [] }, path(DIARY)).meta.ancestors).toBeNull();
    expect(fetched({ parent: { type: "workspace" } }, path(DIARY)).meta.ancestors).toBeNull();
    expect(fetched({ ancestors: [up(WIKI)] }, path(DIARY)).meta.ancestors).toBeNull();
    expect(ids(fetched({ ancestors: [up(WIKI)] }, path(WIKI)).meta.ancestors)).toEqual([WIKI]);
    expect(fetched({ ancestors: [] }, "<ancestor-path></ancestor-path>").meta.ancestors).toEqual([]);
  });

  it("fetch: an unreadable JSON parent does not let the header decide", () => {
    expect(fetched({ parent: "unreadable" }, "<ancestor-path></ancestor-path>").meta.ancestors).toBeNull();
  });

  it("fetch: an empty header path next to a parent is unknown", () => {
    const tag = `<parent-page url="${link(DIARY)}"/>`;
    for (const header of [`<ancestor-path></ancestor-path>${tag}`, `<ancestor-path/>${tag}`, `${tag}<parent-workspace/>`, `<ancestor-path><parent-block url="${link(DIARY)}"/></ancestor-path>`]) {
      expect(fetched({}, header).meta.ancestors, header).toBeNull();
    }
    for (const header of ["<ancestor-path></ancestor-path>", "<ancestor-path/>", "<parent-workspace/>", "<ancestor-path><parent-workspace/></ancestor-path>"]) {
      expect(fetched({}, header).meta.ancestors, header).toEqual([]);
    }
    expect(ids(fetched({}, path(WIKI)).meta.ancestors)).toEqual([WIKI]);
  });

  const el = (name: string, nid: string) => `<${name} url="${link(nid)}" title="Title"/>`;
  const inPath = (...tags: string[]) => `<ancestor-path>\n${tags.join("\n")}\n</ancestor-path>`;

  // The JSON fields that alone give a known chain. Conflicting text must make each one unknown.
  it.each([
    ["a parent next to an empty path", `<ancestor-path></ancestor-path>${el("parent-page", DIARY)}`],
    ["a parent without a path", el("parent-page", DIARY)],
    ["a numbered ancestor without a path", el("ancestor-2-page", DIARY)],
    ["a parent and a workspace", `${el("parent-page", DIARY)}<parent-workspace/>`],
    ["a parent of an unknown type", inPath(el("parent-block", DIARY))],
    ["a path that does not end", `<ancestor-path>${el("parent-page", DIARY)}`],
    ["two paths", `<ancestor-path/>${inPath(el("parent-page", DIARY))}`],
    ["another chain", inPath(el("parent-page", DIARY))],
  ])("fetch: conflicting text beats a known JSON chain: %s", (_name, header) => {
    for (const json of [{ ancestors: [] }, { ancestors: [], parent: null }, { parent: { type: "workspace" } }, { ancestors: [up(WIKI)] }]) {
      expect(fetched(json, header).meta.ancestors, JSON.stringify(json)).toBeNull();
    }
  });

  it("fetch: text that says nothing about parents leaves the JSON chain as it is", () => {
    for (const header of ["", "<properties>{}</properties>"]) {
      expect(fetched({ ancestors: [] }, header).meta.ancestors).toEqual([]);
      expect(ids(fetched({ ancestors: [up(WIKI)] }, header).meta.ancestors)).toEqual([WIKI]);
      expect(fetched({}, header).meta.ancestors).toBeNull();
    }
    expect(fetched({ ancestors: [] }, "<parent-workspace/>").meta.ancestors).toEqual([]);
  });

  it("fetch: a parent in text without a content tag makes an empty JSON list unknown", () => {
    const parse = (text: string) => parseFetch({ ...raw({ ancestors: [] }), text }, ROADMAP).meta.ancestors;
    expect(parse(`<page>${inPath(el("parent-page", DIARY))}</page>`)).toBeNull();
    expect(parse("Fictional text.")).toEqual([]);
  });

  it.each([
    "childCount < parentCount", "childCount < totalCount", "childCount<parentCount", "childCount <parentCount", "depth < parent", "depth < ancestors.length",
    "for (let i = 0; i < parentCount; i++) { id = i; }", "while n < parentCount:\n    name = \"Fictional\"", "if (a < parentCount && b > ancestorCount) {}",
  ])("fetch: ordinary text is not a parent tag: %s", (text) => {
    const parse = (extra: Record<string, unknown>) => ids(parseFetch({ ...raw(extra), text }, ROADMAP).meta.ancestors);
    expect(parse({ ancestors: [] })).toEqual([]);
    expect(parse({ ancestors: [up(WIKI)] })).toEqual([WIKI]);
    expect(parse({})).toBeNull();
    // The same text in the header, before the content tag.
    expect(ids(fetched({ ancestors: [up(WIKI)] }, text).meta.ancestors)).toEqual([WIKI]);
    expect(ids(fetched({}, `${path(WIKI)}\n${text}`).meta.ancestors)).toEqual([WIKI]);
  });

  it.each([
    "<parent-page", "<parent-", "<parent", "<ancestor", "<ancestor-path", "<ancestor-2-block", "< parent-page", "<Parent-Page", "</parent-page", "</parentPage", "</ ancestor-path",
    `<parent-page url="${link(DIARY)}"`, `<parent url="${link(DIARY)}"`, `<parentPage url="${link(DIARY)}"`, `<parentPage title="Title" url="${link(DIARY)}"`,
    `<parent_page id = ${DIARY}`, `< ancestors url="${link(DIARY)}"`, "<parent>", "<ancestors>", "<parentPage/>",
  ])("fetch: a parent tag counts, also when it is not complete: %s", (tag) => {
    for (const text of [tag, `Fictional text. ${tag}\nMore text.`, `childCount < parentCount ${tag}`]) {
      for (const extra of [{ ancestors: [] }, { ancestors: [up(WIKI)] }]) {
        expect(parseFetch({ ...raw(extra), text }, ROADMAP).meta.ancestors, text).toBeNull();
        expect(fetched(extra, text).meta.ancestors, text).toBeNull();
      }
    }
  });

  it("fetch: a long text with many parent words does not slow the check", () => {
    for (const part of ["<parentCount", "< parentCount ", "<".padEnd(50)]) {
      const text = part.repeat(100_000);
      expect(parseFetch({ ...raw({ ancestors: [] }), text }, ROADMAP).meta.ancestors, part).toEqual([]);
    }
  });

  it("fetch: numbered ancestors are part of the chain", () => {
    const full = inPath(el("parent-data-source", SOURCE), el("ancestor-2-database", TASKS), el("ancestor-3-page", DIARY));
    expect(fetched({}, full).meta.ancestors).toEqual([
      { id: SOURCE, kind: "database", title: "Title" }, { id: TASKS, kind: "database", title: "Title" }, { id: DIARY, kind: "page", title: "Title" }]);
    expect(ids(fetched({ ancestors: [up(SOURCE, "data_source"), up(TASKS, "database"), up(DIARY)] }, full).meta.ancestors)).toEqual([SOURCE, TASKS, DIARY]);
    expect(fetched({ ancestors: [up(SOURCE, "data_source")] }, full).meta.ancestors).toBeNull();
  });

  it.each([
    ["an unknown numbered type", [el("parent-page", WIKI), el("ancestor-2-block", DIARY)]],
    ["an unknown parent type", [el("parent-page", WIKI), el("parent-block", DIARY)]],
    ["another tag", [el("parent-page", WIKI), el("page", DIARY)]],
    ["a longer tag name", [el("parent-page", WIKI), el("parent-page-link", DIARY)]],
    ["a tag in upper case", [el("parent-page", WIKI), el("Parent-Page", DIARY)]],
    ["a tag without an end", [el("parent-page", WIKI), `<ancestor-2-page url="${link(DIARY)}"`]],
    ["an unknown tag inside a parent", [`<parent-page url="${link(WIKI)}">${el("ancestor-2-block", DIARY)}</parent-page>`]],
    ["text for the ancestors that are left out", [el("parent-page", WIKI), "2 more"]],
    ["no nearest parent", [el("ancestor-2-page", WIKI)]],
    ["a missing number", [el("parent-page", WIKI), el("ancestor-3-page", TASKS)]],
    ["a repeated number", [el("parent-page", WIKI), el("ancestor-2-page", TASKS), el("ancestor-2-page", Q4)]],
    ["numbers in the wrong order", [el("parent-page", WIKI), el("ancestor-3-page", TASKS), el("ancestor-2-page", Q4)]],
    ["a parent after a numbered ancestor", [el("parent-page", WIKI), el("ancestor-2-page", TASKS), el("parent-page", Q4)]],
    ["a number after two parents", [el("parent-page", WIKI), el("parent-page", TASKS), el("ancestor-3-page", Q4)]],
    ["a parent above the workspace", ["<parent-workspace/>", el("parent-page", WIKI)]],
  ])("fetch: a path that Warden cannot read in full is unknown: %s", (_name, tags) => {
    expect(fetched({}, inPath(...tags)).meta.ancestors).toBeNull();
    expect(fetched({ ancestors: [] }, inPath(...tags)).meta.ancestors).toBeNull();
    expect(fetched({ ancestors: [up(WIKI)] }, inPath(...tags)).meta.ancestors).toBeNull();
  });

  it("fetch: a tag outside a full path is not dropped", () => {
    expect(fetched({}, `${path(WIKI)}${el("ancestor-2-page", DIARY)}`).meta.ancestors).toBeNull();
    expect(fetched({}, `${path(WIKI)}<parent-workspace/>`).meta.ancestors).toBeNull();
  });

  it("fetch: a title with a > does not cut the tag", () => {
    expect(ids(fetched({}, inPath(`<parent-page title="A > B" url="${link(WIKI)}"/>`)).meta.ancestors)).toEqual([WIKI]);
  });

  it("fetch: the forms that Warden read before keep their chain", () => {
    const pair = (name: string, nid: string) => `<${name} title="A &gt; B" id="${dashed(nid)}">Fictional title</${name}>`;
    expect(ids(fetched({}, inPath(el("parent-database", TASKS), el("parent-page", WIKI))).meta.ancestors)).toEqual([TASKS, WIKI]);
    expect(ids(fetched({}, inPath(pair("parent-database", TASKS), pair("parent-page", WIKI))).meta.ancestors)).toEqual([TASKS, WIKI]);
    expect(ids(fetched({}, inPath(`<parent-page url="${link(WIKI)}">`)).meta.ancestors)).toEqual([WIKI]);
    expect(ids(fetched({}, inPath(el("parent-page", WIKI), "<parent-workspace/>")).meta.ancestors)).toEqual([WIKI]);
    for (const tags of [["<parent-page/>"], [el("parent-page", WIKI), "<ancestor-2-page/>"]]) {
      expect(() => fetched({}, inPath(...tags))).toThrow("An ancestor has no ID.");
    }
  });
});

describe("the parent of a Notion result (flow)", () => {
  const search: NotionCall = { tool: "notion_search", query: "roadmap", limit: 10 };
  const allow = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "allow_once" as const])) });
  const inDiary = { ancestors: [], parent: { type: "page_id", page_id: DIARY } };

  /** `hits`: the raw search results. `chain`: the parents that the fresh lookup gives. An Error is a failed lookup. */
  function start(hits: Array<Record<string, unknown>>, chain: string[] | null | Error = null) {
    const source = new MemoryNotionSource();
    source.search = async () => parseSearch({ results: hits });
    source.metadata = async (nid) => {
      source.calls.push(`meta:${nid}`);
      if (chain instanceof Error) throw chain;
      return { id: nid, kind: "page", title: "Roadmap", ancestors: chain?.map((a) => ({ id: a, kind: "page" as const, title: `Title ${a.slice(-2)}` })) ?? null };
    };
    const app: App = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { notionSource: source });
    app.rules.setOwnerRule("bot", "notion:*", "allow");
    const ctxFor = (mode: "client" | "owner" = "client", approver = new FakeApprover("elicitation")): CallContext => {
      const { agent, token } = app.agents.add("bot", { approvalMode: mode });
      return { agent, approver, isAuthorized: () => app.agents.verify(token)?.id === "bot" } as never;
    };
    const run = (ctx: CallContext, call: NotionCall = search) => app.notion.run(ctx, { purpose: "Prepare a fictional update" }, call);
    const lookups = () => source.calls.filter((c) => c.startsWith("meta:")).length;
    return { app, source, ctxFor, run, lookups };
  }
  const outcomes = (app: App) => app.audit.tail(1)[0]!.entry.items.map((i) => i.outcome);

  it.each([
    ["page_id", { page_id: DIARY }, page(DIARY)],
    ["database_id", { database_id: TASKS }, `notion:database:${TASKS}`],
    ["data_source_id", { data_source_id: SOURCE, database_id: TASKS }, `notion:database:${SOURCE}`],
    ["the database of a data source", { data_source_id: SOURCE, database_id: TASKS }, `notion:database:${TASKS}`],
  ])("hides a hit under a denied parent: %s", async (_name, parent, rule) => {
    const { app, ctxFor, run, lookups } = start([raw({ ancestors: [], parent })], Object.values(parent));
    app.rules.setOwnerRule("bot", rule, "deny");
    expect((await run(ctxFor())).results).toEqual([]);
    expect(outcomes(app)).toEqual(["denied"]);
    expect(lookups()).toBe(1);
  });

  it("hides a hit under a denied higher ancestor, although the parent has an allow", async () => {
    const { app, ctxFor, run } = start([raw({ ancestors: [], parent: { page_id: WIKI } })], [WIKI, DIARY]);
    app.rules.setOwnerRule("bot", page(WIKI), "allow");
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    expect((await run(ctxFor())).results).toEqual([]);
  });

  it("gives a hit under an allowed parent after one lookup", async () => {
    const { app, ctxFor, run, lookups } = start([raw({ ancestors: [], parent: { page_id: WIKI } })], [WIKI]);
    app.rules.setOwnerRule("bot", "notion:*", "ask");
    app.rules.setOwnerRule("bot", page(WIKI), "allow");
    expect((await run(ctxFor())).results).toMatchObject([{ id: ROADMAP, parent: "Title 01" }]);
    expect(lookups()).toBe(1);
  });

  it.each([["fails", new Error("lookup failed")], ["gives no parents", null], ["gives the top level", []], ["gives another parent", [WIKI]]] as Array<[string, string[] | null | Error]>)(
    "hides the hit when the lookup %s", async (_name, chain) => {
      const { app, ctxFor, run } = start([raw(inDiary)], chain);
      app.rules.setOwnerRule("bot", page(WIKI), "allow");
      app.rules.setOwnerRule("bot", page(DIARY), "deny");
      expect((await run(ctxFor())).results).toEqual([]);
    });

  it("an allow does not count when the lookup leaves out the named parent", async () => {
    // The place above the named parent is not known, so a deny there could be missed.
    for (const hit of [raw(inDiary), raw({ parent: { page_id: DIARY } }), raw({ ancestors: [up(WIKI)], parent: { page_id: DIARY } })]) {
      const { app, ctxFor, run } = start([hit], [WIKI]);
      app.rules.setOwnerRule("bot", page(WIKI), "allow");
      expect((await run(ctxFor())).results).toEqual([]);
    }
  });

  it("a denied page in a wrong list still counts, when the lookup leaves it out", async () => {
    const { app, ctxFor, run } = start([raw({ ancestors: [up(DIARY)], parent: { page_id: WIKI } })], [WIKI]);
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    expect((await run(ctxFor())).results).toEqual([]);
  });

  it("an unreadable parent needs the lookup", async () => {
    for (const [chain, count] of [[[WIKI], 1], [[DIARY], 0]] as const) {
      const { app, ctxFor, run, lookups } = start([raw({ ancestors: [], parent: { page_id: "not-an-id" } })], [...chain]);
      app.rules.setOwnerRule("bot", page(DIARY), "deny");
      expect((await run(ctxFor())).results).toHaveLength(count);
      expect(lookups()).toBe(1);
    }
  });

  it.each([
    ["workspace parent", { ancestors: [], parent: { type: "workspace", workspace: true } }, null],
    ["no parent", { ancestors: [] }, null],
    ["a list that starts with the parent", { ancestors: [up(WIKI)], parent: { page_id: WIKI } }, "Title 01"],
  ])("gives a hit with known parents without a lookup: %s", async (_name, extra, parent) => {
    const { app, ctxFor, run, lookups } = start([raw(extra)], new Error("not needed"));
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    expect((await run(ctxFor())).results).toMatchObject([{ id: ROADMAP, parent }]);
    expect(lookups()).toBe(0);
  });

  it("without a page rule, the hit needs no lookup", async () => {
    const { ctxFor, run, lookups } = start([raw(inDiary)], new Error("not needed"));
    expect((await run(ctxFor())).results).toHaveLength(1);
    expect(lookups()).toBe(0);
  });

  const top = raw({ ancestors: [], parent: { type: "workspace" } });
  it.each([
    ["equal copies", [raw(inDiary), raw(inDiary)]],
    ["a top-level copy first", [top, raw(inDiary)]], ["a top-level copy last", [raw(inDiary), top]],
    ["two named parents", [raw({ ancestors: [], parent: { page_id: WIKI } }), raw(inDiary)]],
    ["two named parents, reversed", [raw(inDiary), raw({ ancestors: [], parent: { page_id: WIKI } })]],
    ["the database form", [{ ...top, type: "database" }, raw(inDiary)]],
  ])("hides all copies when one names a denied parent: %s", async (_name, hits) => {
    const { app, ctxFor, run } = start(hits, [WIKI]);
    app.rules.setOwnerRule("bot", page(DIARY), "deny");
    expect((await run(ctxFor())).results).toEqual([]);
  });

  it("hides the hit when the deny arrives during the approval", async () => {
    const s = start([raw(inDiary)]);
    s.app.rules.setOwnerRule("bot", "notion:*", "ask");
    const approver = new FakeApprover("elicitation", (p) => { s.app.rules.setOwnerRule("bot", page(DIARY), "deny"); return allow(p); });
    expect((await s.run(s.ctxFor("client", approver))).results).toEqual([]);
    expect(approver.prompts).toHaveLength(1);
  });

  it("the owner queue refuses the search after a new deny on the parent", async () => {
    const s = start([raw(inDiary)]);
    s.app.rules.setOwnerRule("bot", "notion:*", "ask");
    const request = (await s.run(s.ctxFor("owner"))).pending!.request_id;
    s.app.rules.setOwnerRule("bot", page(DIARY), "deny");
    expect(s.app.owner.decide(request, "allow_once")).toEqual({ changed: 1, denied: 1 });
  });

  it("an approved search gives nothing after a new deny on the parent", async () => {
    const s = start([raw(inDiary)], [DIARY]);
    s.app.rules.setOwnerRule("bot", "notion:*", "ask");
    const ctx = s.ctxFor("owner");
    const request = (await s.run(ctx)).pending!.request_id;
    expect(s.app.owner.decide(request, "allow_once")).toEqual({ changed: 1, denied: 0 });
    s.app.rules.setOwnerRule("bot", page(DIARY), "deny");
    expect((await s.app.notion.resume(ctx, request)).results).toEqual([]);
  });

  describe("a fetched page", () => {
    const update: NotionCall = { tool: "notion_update_page", id: ROADMAP, command: "replace_content", properties: null, new_str: "New fictional text.", selection: null };
    const fetchStart = () => {
      const s = start([]);
      s.source.fetch = async () => fetched(inDiary);
      return s;
    };

    it("is denied for a read and for a write under a denied parent", async () => {
      const s = fetchStart();
      s.app.rules.setOwnerRule("bot", page(DIARY), "deny");
      s.app.rules.setOwnerRule("bot", page(ROADMAP), "allow", "update");
      const ctx = s.ctxFor();
      const read = await s.run(ctx, { tool: "notion_fetch", id: ROADMAP });
      expect(read.page).toBeNull();
      expect(outcomes(s.app)).toEqual(["denied"]);
      expect((await s.run(ctx, update)).write).toBeNull();
      expect(outcomes(s.app)).toEqual(["denied"]);
      expect(s.source.writes).toEqual([]);
    });

    it("asks when only an allow could cover it", async () => {
      const s = fetchStart();
      s.app.rules.setOwnerRule("bot", page(ROADMAP), "allow", "update");
      const approver = new FakeApprover("elicitation", allow);
      const ctx = s.ctxFor("client", approver);
      expect((await s.run(ctx, { tool: "notion_fetch", id: ROADMAP })).page?.content).toContain("Fictional text.");
      expect((await s.run(ctx, update)).write).toMatchObject({ done: true });
      expect(approver.prompts).toHaveLength(2);
    });

    const parentTag = `<parent-page url="${link(WIKI)}"/>`;
    it.each([
      ["conflicting text next to an empty JSON list", { ancestors: [] }, `<ancestor-path/><parent-page url="${link(DIARY)}"/>`],
      ["a numbered ancestor", {}, `<ancestor-path>${parentTag}<ancestor-2-page url="${link(DIARY)}"/></ancestor-path>`],
      ["an ancestor of an unknown type", {}, `<ancestor-path>${parentTag}<ancestor-2-block url="${link(DIARY)}"/></ancestor-path>`],
    ])("is denied when the text names a denied page: %s", async (_name, extra, header) => {
      const s = start([]);
      s.source.fetch = async () => fetched(extra, header);
      s.app.rules.setOwnerRule("bot", page(WIKI), "allow");
      s.app.rules.setOwnerRule("bot", page(DIARY), "deny");
      expect((await s.run(s.ctxFor(), { tool: "notion_fetch", id: ROADMAP })).page).toBeNull();
      expect(outcomes(s.app)).toEqual(["denied"]);
    });

    it.each([
      ["ordinary text", "childCount < parentCount", true],
      ["a parent tag that is not complete", `<parent-page url="${link(WIKI)}"`, false],
    ])("without a content tag and with an unrelated deny: %s", async (_name, text, given) => {
      for (const ancestors of [[], [up(WIKI)]]) {
        const s = start([]);
        s.source.fetch = async () => parseFetch({ ...raw({ ancestors }), text }, ROADMAP);
        s.app.rules.setOwnerRule("bot", page(DIARY), "deny");
        expect((await s.run(s.ctxFor(), { tool: "notion_fetch", id: ROADMAP })).page?.content ?? null).toBe(given ? text : null);
      }
    });

    describe("that the agent duplicates", () => {
      const duplicate: NotionCall = { tool: "notion_duplicate_page", id: ROADMAP };
      const copyStart = (extra: Record<string, unknown>, header = "") => {
        const s = start([]);
        s.source.fetch = async () => fetched(extra, header);
        const approver = new FakeApprover("elicitation", allow);
        return { ...s, approver, ctx: s.ctxFor("client", approver) };
      };

      it.each([
        ["an empty list", inDiary, ""],
        ["a wrong list", { ancestors: [up(WIKI)], parent: { page_id: DIARY } }, ""],
        ["conflicting text", { ancestors: [] }, `<ancestor-path/><parent-page url="${link(DIARY)}"/>`],
        ["a numbered ancestor", {}, `<ancestor-path>${parentTag}<ancestor-2-page url="${link(DIARY)}"/></ancestor-path>`],
      ])("is denied under a denied page: %s", async (_name, extra, header) => {
        const s = copyStart(extra, header);
        s.app.rules.setOwnerRule("bot", page(WIKI), "allow", "create");
        s.app.rules.setOwnerRule("bot", page(DIARY), "deny");
        expect((await s.run(s.ctx, duplicate)).write).toBeNull();
        expect(outcomes(s.app)).toEqual(["denied"]);
        expect(s.approver.prompts).toEqual([]);
        expect(s.source.writes).toEqual([]);
      });

      it("asks when the parent is unknown, although the parent has an exact allow", async () => {
        const s = copyStart(inDiary);
        s.app.rules.setOwnerRule("bot", page(DIARY), "allow", "create");
        expect((await s.run(s.ctx, duplicate)).write).toMatchObject({ done: true });
        expect(s.approver.prompts).toHaveLength(1);
      });

      it("needs no answer when the parent is known and has an exact allow", async () => {
        const s = copyStart({ ancestors: [up(WIKI)], parent: { page_id: WIKI } });
        s.app.rules.setOwnerRule("bot", page(WIKI), "allow", "create");
        expect((await s.run(s.ctx, duplicate)).write).toMatchObject({ done: true });
        expect(s.approver.prompts).toEqual([]);
        expect(s.source.writes).toEqual([duplicate]);
      });
    });
  });
});
