import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectGranola } from "../src/granola/connect.js";
import { GranolaVault } from "../src/granola/credentials.js";
import { GranolaPageError } from "../src/granola/parse.js";
import { GranolaBlockedError, GranolaFormatError, GranolaMcpSource } from "../src/granola/source.js";
import { GRANOLA_ALLOWLIST } from "../src/granola/types.js";
import { UpstreamError, UpstreamMcp } from "../src/upstream/mcp.js";
import { startFakeGranola } from "./helpers/fake-granola.js";

let dir: string;
let fake: Awaited<ReturnType<typeof startFakeGranola>>;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-gsrc-")); });
afterEach(async () => { rmSync(dir, { recursive: true, force: true }); await fake?.close(); });

async function connected(opts: Parameters<typeof startFakeGranola>[0] = {}) {
  fake = await startFakeGranola(opts);
  const vault = new GranolaVault(dir);
  await connectGranola({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
  const upstream = new UpstreamMcp({ url: fake.mcpUrl, allowlist: GRANOLA_ALLOWLIST, textResult: true, bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
  let clock = Date.now();
  const source = new GranolaMcpSource({ upstream, vault, cacheMs: 180_000, now: () => clock });
  return { vault, upstream, source, tick: (ms: number) => { clock += ms; } };
}
const calls = (tool: string) => fake.mcpCalls.filter((c) => c.tool === tool);

describe("GranolaMcpSource", () => {
  it("reads meetings, details, transcripts, folders and answers through the five allowed tools", async () => {
    const { source } = await connected();
    expect((await source.listMeetings({ since: null, until: null })).map((m) => m.id)).toEqual(["m-team-1", "m-none-2", "m-board-3"]);
    const [detail] = await source.getMeetings(["m-team-1"]);
    expect(detail).toMatchObject({ notes: "Roadmap agreed for Q3.", privateNotes: "Ask Bo about the budget." });
    expect(await source.transcript("m-board-3")).toBe("Cy: Slides first.");
    expect(await source.folders()).toEqual([{ id: "f-team", name: "Team", count: 1 }, { id: "f-board", name: "Board", count: 1 }]);
    // Granola removed its ask tool, so only granola_ask fails closed.
    await expect(source.ask("What did the team agree?")).rejects.toBeInstanceOf(GranolaBlockedError);
  });

  it("follows every transcript page so a long meeting is not cut at the first page", async () => {
    const { source } = await connected();
    fake.state.transcriptPage = 5;
    expect(await source.transcript("m-board-3")).toBe("Cy: Slides first.");
    const pages = calls("get_meeting_transcript");
    expect(pages.map((c) => (c.args as { offset?: number }).offset ?? 0)).toEqual([0, 5, 10, 15]);
  });

  it("drops the notes from metadata", async () => {
    const { source } = await connected();
    const [m] = await source.metadata(["m-team-1"]);
    expect(m).not.toHaveProperty("notes");
    expect(m).not.toHaveProperty("privateNotes");
  });

  it("never calls switch_workspace or sign_out, and ignores tools it does not know", async () => {
    const { upstream } = await connected();
    await expect(upstream.call("switch_workspace", { workspace_id: "x" })).rejects.toBeInstanceOf(UpstreamError);
    await expect(upstream.call("sign_out", {})).rejects.toBeInstanceOf(UpstreamError);
    expect(calls("switch_workspace")).toEqual([]);
    expect(calls("sign_out")).toEqual([]);
    expect(GRANOLA_ALLOWLIST).not.toContain("switch_workspace");
    expect(GRANOLA_ALLOWLIST).not.toContain("sign_out");
  });

  it("keeps a new upstream tool hidden and still works", async () => {
    const { source, tick } = await connected();
    fake.state.extraTool = true;
    tick(2 * 3_600_000);
    expect(await source.folders()).toHaveLength(2);
    expect(calls("delete_everything")).toEqual([]);
  });

  it("blocks every call after a schema change of an allowed tool, until the owner pins it again", async () => {
    const { source, vault, upstream, tick } = await connected();
    await source.folders();
    fake.state.schema = "v2";
    tick(2 * 3_600_000);
    const before = fake.mcpCalls.length;
    await expect(source.transcript("m-team-1")).rejects.toBeInstanceOf(GranolaBlockedError);
    expect(fake.mcpCalls.length).toBe(before);
    vault.pin(await upstream.fingerprint());
    tick(2 * 3_600_000);
    expect(await source.transcript("m-team-1")).toContain("Ana");
  });

  it("refuses to work before the tools are pinned", async () => {
    const { source, vault } = await connected();
    vault.pin(null);
    await expect(source.folders()).rejects.toBeInstanceOf(GranolaBlockedError);
  });

  it("caches list calls for a few minutes, then asks again", async () => {
    const { source, tick } = await connected();
    await source.listMeetings({ since: null, until: null });
    await source.listMeetings({ since: null, until: null });
    await source.folders();
    await source.folders();
    expect(calls("search_meetings")).toHaveLength(1);
    expect(calls("list_meeting_folders")).toHaveLength(1);
    await source.listMeetings({ since: "2026-10-01T00:00:00.000Z", until: null });
    expect(calls("search_meetings")).toHaveLength(2);
    tick(181_000);
    await source.listMeetings({ since: null, until: null });
    expect(calls("search_meetings")).toHaveLength(3);
  });

  it("does not cache content: details and transcripts always go to Granola", async () => {
    const { source } = await connected();
    await source.getMeetings(["m-team-1"]);
    await source.getMeetings(["m-team-1"]);
    await source.transcript("m-team-1");
    await source.transcript("m-team-1");
    expect(calls("get_meetings")).toHaveLength(2);
    expect(calls("get_meeting_transcript")).toHaveLength(2);
  });

  it("refreshes an expired token after a 401 and goes on", async () => {
    const { source } = await connected();
    fake.expireAccess();
    expect(await source.folders()).toHaveLength(2);
    expect(fake.tokenRequests.some((t) => t.get("grant_type") === "refresh_token")).toBe(true);
  });

  it("honours Retry-After once, then reports the wait", async () => {
    const { source } = await connected();
    fake.state.rateLeft = 1;
    const started = Date.now();
    expect(await source.folders()).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it("surfaces a second 429 with the Retry-After delay", async () => {
    const { source } = await connected();
    fake.state.rateLeft = 5;
    const error = await source.listMeetings({ since: null, until: "2026-10-30T00:00:00.000Z" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).status).toBe(429);
  });
});

describe("search_meetings replaces list_meetings", () => {
  it("lists meetings from search_meetings with a date range, folders from folder_ids, and skips upcoming meetings", async () => {
    const { source } = await connected();
    const list = await source.listMeetings({ since: "2026-10-01T00:00:00.000Z", until: "2026-10-31T00:00:00.000Z" });
    expect(list.map((m) => m.id)).toEqual(["m-team-1", "m-none-2", "m-board-3"]);
    expect(list[0]).toMatchObject({ title: "Q3 planning", at: "2026-10-03T09:00:00.000Z", folders: [{ id: "f-team", name: "Team" }] });
    expect(list.filter((m) => m.id === "m-team-1")).toHaveLength(1);
    expect(list[0]!.attendees.map((a) => a.email)).toEqual(["ana@team.example", null]);
    // A meeting without folder_ids has unknown folders in a list.
    expect(list[1]!.folders).toBeNull();
    expect(calls("search_meetings")[0]!.args).toMatchObject({ from_date: "2026-10-01", to_date: "2026-10-31", limit: 100 });
    expect(calls("list_meetings")).toEqual([]);
  });

  it("uses the last 30 days without a range, and follows the cursor to every page", async () => {
    const { source } = await connected();
    fake.state.pages = true;
    expect((await source.listMeetings({ since: null, until: null })).map((m) => m.id)).toEqual(["m-team-1", "m-none-2", "m-board-3"]);
    const searches = calls("search_meetings").map((c) => c.args as Record<string, unknown>);
    expect(searches).toHaveLength(2);
    expect(String(searches[0]!.from_date)).toMatch(/^\d{4}-\d\d-\d\d$/);
    expect(searches[0]).not.toHaveProperty("to_date");
    expect(searches[1]).toMatchObject({ cursor: "page-2" });
  });

  it("keeps working when the old list_meetings and ask tools are gone, and still reads one meeting and its transcript", async () => {
    const { source } = await connected();
    expect(fake.state.legacyAsk).toBe(false);
    expect((await source.getMeetings(["m-team-1"]))[0]).toMatchObject({ id: "m-team-1" });
    expect(await source.transcript("m-team-1")).toContain("Ana");
    expect(await source.folders()).toHaveLength(2);
  });
});

describe("a response that is not complete", () => {
  /** A source whose upstream gives these pages, one for each call. */
  function scripted(...pages: Array<Record<string, unknown> | Error>) {
    const args: Array<Record<string, unknown>> = [];
    const session = { fingerprint: async () => ({ tools: Object.fromEntries(GRANOLA_ALLOWLIST.map((t) => [t, "h"])) }),
      call: async (_tool: string, sent: Record<string, unknown>) => { args.push(sent); const page = pages.shift(); if (!page) throw new Error("no page left"); if (page instanceof Error) throw page; return page; } };
    const fingerprint = { tools: Object.fromEntries(GRANOLA_ALLOWLIST.map((t) => [t, "h"])) };
    const source = new GranolaMcpSource({ upstream: { url: "http://127.0.0.1", session: (work: (s: unknown) => unknown) => work(session) } as never,
      vault: { load: () => ({ fingerprint }), acceptTools: async () => undefined } as never, cacheMs: 180_000 });
    return { source, args };
  }
  const range = { since: null, until: null };
  const row = (id: string, folder = "f1") => ({ id, title: id, folders: [{ id: folder }] });

  it("fails the whole list when a later page is malformed, cut short or not available, and caches nothing", async () => {
    for (const bad of [{ meetings: [{ title: "no ID" }] }, { meetings: [], truncated: true }, new UpstreamError("down", 500)]) {
      const { source, args } = scripted({ meetings: [row("m1")], next_cursor: "c" }, bad, { meetings: [row("m2")] });
      await expect(source.listMeetings(range)).rejects.toBeInstanceOf(bad instanceof Error ? UpstreamError : GranolaFormatError);
      expect(args).toHaveLength(2);
      expect((await source.listMeetings(range)).map((m) => m.id)).toEqual(["m2"]);
    }
  });

  it("refuses a repeated cursor, an endless list, and a total that does not agree with all pages", async () => {
    await expect(scripted({ meetings: [], next_cursor: "c" }, { meetings: [], next_cursor: "c" }).source.listMeetings(range)).rejects.toBeInstanceOf(GranolaPageError);
    await expect(scripted(...Array.from({ length: 11 }, (_, n) => ({ meetings: [], next_cursor: `c${n}` }))).source.listMeetings(range)).rejects.toBeInstanceOf(GranolaPageError);
    await expect(scripted({ meetings: [row("m1")], total_count: 3, next_cursor: "c" }, { meetings: [row("m2")] }).source.listMeetings(range)).rejects.toBeInstanceOf(GranolaPageError);
  });

  it("joins the copies of a meeting on two pages, and marks a conflict", async () => {
    const { source } = scripted({ meetings: [row("m1"), row("m2")], next_cursor: "c" }, { meetings: [row("m1"), row("m2", "f2")] });
    const list = await source.listMeetings(range);
    expect(list).toHaveLength(2);
    expect(list[0]).not.toHaveProperty("conflict");
    expect(list[1]).toMatchObject({ id: "m2", conflict: true, folders: null });
  });

  it("joins the copies in get_meetings, and drops a meeting that was not asked for", async () => {
    const { source } = scripted({ meetings: [row("m1"), row("m1", "f2"), row("m9")] });
    expect(await source.getMeetings(["m1"])).toEqual([expect.objectContaining({ id: "m1", conflict: true })]);
  });

  it("makes one call for a batch that fails", async () => {
    const { source, args } = scripted(new UpstreamError("bad meeting", 500), { meetings: [row("m1")] });
    await expect(source.metadata(["m1", "m2"])).rejects.toBeInstanceOf(UpstreamError);
    expect(args).toEqual([{ meeting_ids: ["m1", "m2"] }]);
  });

  it("follows every folder page, and refuses a repeated page or a total that does not agree", async () => {
    const good = scripted({ folders: [{ id: "f1" }], next_offset: 1, total_count: 2 }, { folders: [{ id: "f2" }] });
    expect((await good.source.folders()).map((f) => f.id)).toEqual(["f1", "f2"]);
    expect(good.args.map((a) => a.offset)).toEqual([undefined, 1]);
    await expect(scripted({ folders: [], next_offset: 1 }, { folders: [], next_offset: 1 }).source.folders()).rejects.toBeInstanceOf(GranolaPageError);
    await expect(scripted({ folders: [{ id: "f1" }], total_count: 2 }).source.folders()).rejects.toBeInstanceOf(GranolaPageError);
    await expect(scripted({ folders: [{ id: "f1", title: "A" }], next_offset: 1 }, { folders: [{ id: "f1", title: "B" }] }).source.folders()).rejects.toBeInstanceOf(GranolaFormatError);
  });

  it("never gives a part of a transcript", async () => {
    const cases: Array<Array<Record<string, unknown>>> = [
      [{ transcript: "ab", next_offset: 2 }, { transcript: "cd", next_offset: 2 }],
      [{ transcript: "ab", total_chars: 9 }],
      Array.from({ length: 26 }, (_, n) => ({ transcript: "a", next_offset: n + 1 })),
    ];
    for (const pages of cases) await expect(scripted(...pages).source.transcript("m1")).rejects.toBeInstanceOf(GranolaPageError);
    expect(await scripted({ transcript: "ab", next_offset: 2, total_chars: 3 }, { transcript: "c", total_chars: 3 }).source.transcript("m1")).toBe("abc");
    expect(await scripted({ transcript: ["a"], next_offset: 1 }, { transcript: ["b"] }).source.transcript("m1")).toBe("a\nb");
  });

  it.each<[string, Array<Record<string, unknown>>]>([
    ["a gap", [{ transcript: "ab", next_offset: 4 }, { transcript: "ef" }]],
    ["an overlap", [{ transcript: "abcd", next_offset: 2 }, { transcript: "cd" }]],
    ["a gap after the second page", [{ transcript: "ab", next_offset: 2 }, { transcript: "cd", next_offset: 5 }, { transcript: "f" }]],
    ["an overlap after the second page", [{ transcript: "ab", next_offset: 2 }, { transcript: "cd", next_offset: 3 }, { transcript: "d" }]],
    ["a gap between list pages", [{ transcript: ["ab"], next_offset: 5 }, { transcript: ["ef"] }]],
    ["an overlap between list pages", [{ transcript: ["abcd"], next_offset: 2 }, { transcript: ["cd"] }]],
    ["an empty page before a gap", [{ transcript: "", next_offset: 3 }, { transcript: "d" }]],
    // The first page counts UTF-16 units (3) and the second one code points (4), so one of them is a gap or an overlap.
    ["a change of the way to count", [{ transcript: "a\u{1F600}", next_offset: 3 }, { transcript: "bc", next_offset: 4 }, { transcript: "d" }]],
  ])("refuses a transcript without a total that has %s", async (_name, pages) => {
    await expect(scripted(...pages).source.transcript("m1")).rejects.toBeInstanceOf(GranolaPageError);
  });

  it.each<[string, Array<Record<string, unknown>>]>([
    ["an empty list page that moves the offset", [{ transcript: [], next_offset: 1 }, { transcript: ["b"] }]],
    ["an empty list page after a page with text", [{ transcript: ["a"], next_offset: 1 }, { transcript: [], next_offset: 2 }, { transcript: ["b"] }]],
    ["an empty text page after a list page", [{ transcript: ["a"], next_offset: 1 }, { transcript: "", next_offset: 2 }, { transcript: "b" }]],
    ["two totals", [{ transcript: "a\u{1F600}", next_offset: 3, total_chars: 4 }, { transcript: "b", total_chars: 3 }]],
    ["two totals before the last page", [{ transcript: "a", next_offset: 1, total_chars: 3 }, { transcript: "b", next_offset: 2, total_chars: 4 }, { transcript: "c" }]],
    ["an offset in UTF-16 units and a total in code points", [{ transcript: "a\u{1F600}", next_offset: 3 }, { transcript: "b", total_chars: 3 }]],
    ["an offset in code points and a total in UTF-16 units", [{ transcript: "a\u{1F600}", next_offset: 2, total_chars: 4 }, { transcript: "b" }]],
  ])("refuses a transcript with %s", async (_name, pages) => {
    await expect(scripted(...pages).source.transcript("m1")).rejects.toBeInstanceOf(GranolaPageError);
  });

  it("accepts a transcript whose offsets and total count in one way, and one that is empty", async () => {
    for (const [next, total] of [[2, 3], [3, 4]]) {
      expect(await scripted({ transcript: "a\u{1F600}", next_offset: next, total_chars: total }, { transcript: "b", total_chars: total }).source.transcript("m1")).toBe("a\u{1F600}b");
    }
    expect(await scripted({ transcript: [], total_chars: 0 }).source.transcript("m1")).toBe("");
  });

  it("compares the folder names that the copies of a meeting give, and uses the ID only when no copy gives a name", async () => {
    const named = (name?: string) => ({ id: "m1", title: "One", folders: [{ id: "f1", ...(name ? { name } : {}) }] });
    const read = async (one: unknown, two: unknown) => (await scripted({ meetings: [one], next_cursor: "c" }, { meetings: [two] }).source.listMeetings(range))[0]!;
    for (const [one, two] of [["f1", "Team"], ["Team", "f1"]]) expect(await read(named(one), named(two))).toMatchObject({ conflict: true, folders: null });
    for (const [one, two] of [[undefined, "Team"], ["Team", undefined]]) expect((await read(named(one), named(two))).folders).toEqual([{ id: "f1", name: "Team" }]);
    expect((await read(named(), named())).folders).toEqual([{ id: "f1", name: "f1" }]);
  });

  it("joins transcript pages that follow each other, in code points or UTF-16 units, and with the line break of a list page", async () => {
    for (const next of [2, 3]) expect(await scripted({ transcript: "a\u{1F600}", next_offset: next }, { transcript: "b", next_offset: next + 1 }, { transcript: "c" }).source.transcript("m1")).toBe("a\u{1F600}bc");
    for (const [one, two] of [[2, 5], [3, 6]]) expect(await scripted({ transcript: ["ab"], next_offset: one }, { transcript: ["cd"], next_offset: two }, { transcript: ["e"] }).source.transcript("m1")).toBe("ab\ncd\ne");
  });

  it.each<[string, Array<Record<string, unknown>>]>([
    ["an offset after the total", [{ transcript: ["a"], next_offset: 2, total_chars: 1 }, { transcript: [], total_chars: 1 }]],
    ["an offset after a total that only the last page gives", [{ transcript: ["a"], next_offset: 2 }, { transcript: [], total_chars: 1 }]],
    ["a counted line break before an empty list page", [{ transcript: ["a"], next_offset: 2 }, { transcript: [] }]],
    ["a counted line break before an empty text page", [{ transcript: ["a"], next_offset: 2 }, { transcript: "" }]],
    ["a counted line break before a text page without it", [{ transcript: ["a"], next_offset: 2 }, { transcript: "b" }]],
    ["a counted line break before a text page without it, with a total", [{ transcript: ["a"], next_offset: 2, total_chars: 2 }, { transcript: "b", total_chars: 2 }]],
    ["a counted line break before a text page that is not the last page", [{ transcript: ["a"], next_offset: 2 }, { transcript: "b", next_offset: 3 }, { transcript: "c" }]],
  ])("refuses a transcript that has %s", async (_name, pages) => {
    await expect(scripted(...pages).source.transcript("m1")).rejects.toBeInstanceOf(GranolaPageError);
  });

  it("joins a list page and a text page when the counted line break is there, or when no line break is counted", async () => {
    expect(await scripted({ transcript: ["a"], next_offset: 2, total_chars: 3 }, { transcript: "\nb", total_chars: 3 }).source.transcript("m1")).toBe("a\nb");
    expect(await scripted({ transcript: ["a"], next_offset: 1, total_chars: 2 }, { transcript: "b", total_chars: 2 }).source.transcript("m1")).toBe("ab");
    // The offset 2 is one emoji in UTF-16 units, or one code point and a line break. Only the first way fits an empty last page.
    expect(await scripted({ transcript: ["\u{1F600}"], next_offset: 2, total_chars: 2 }, { transcript: [], total_chars: 2 }).source.transcript("m1")).toBe("\u{1F600}");
    await expect(scripted({ transcript: ["\u{1F600}"], next_offset: 2 }, { transcript: [], total_chars: 1 }).source.transcript("m1")).rejects.toBeInstanceOf(GranolaPageError);
  });

  it("uses the ID as a folder name only after it joined all folder pages, in any order", async () => {
    const read = (...names: Array<string | undefined>) => scripted(...names.map((name, n) => ({ folders: [{ id: "f1", ...(name ? { name } : {}) }], ...(n < names.length - 1 ? { next_offset: n + 1 } : {}) }))).source.folders();
    for (const names of [[undefined, "Team"], ["Team", undefined], [undefined, "Team", undefined]]) expect(await read(...names)).toEqual([{ id: "f1", name: "Team", count: null }]);
    expect(await read(undefined, undefined)).toEqual([{ id: "f1", name: "f1", count: null }]);
    for (const names of [["f1", "Team"], ["Team", "f1"], ["Team", undefined, "Board"]]) await expect(read(...names)).rejects.toBeInstanceOf(GranolaFormatError);
  });

  it.each<[string, Array<Record<string, unknown>>]>([
    ["a gap", [{ folders: [{ id: "f1" }], next_offset: 3 }, { folders: [{ id: "f4" }] }]],
    ["an overlap", [{ folders: [{ id: "f1" }, { id: "f2" }], next_offset: 1 }, { folders: [{ id: "f2" }] }]],
    ["a gap after the second page", [{ folders: [{ id: "f1" }], next_offset: 1 }, { folders: [{ id: "f2" }], next_offset: 3 }, { folders: [{ id: "f4" }] }]],
    ["an overlap after the second page", [{ folders: [{ id: "f1" }], next_offset: 1 }, { folders: [{ id: "f2" }, { id: "f3" }], next_offset: 2 }, { folders: [{ id: "f3" }] }]],
  ])("refuses a folder list without a total that has %s", async (_name, pages) => {
    await expect(scripted(...pages).source.folders()).rejects.toBeInstanceOf(GranolaPageError);
  });

  it("joins folder pages that follow each other, and counts each copy of a folder", async () => {
    const { source } = scripted({ folders: [{ id: "f1" }, { id: "f1" }], next_offset: 2 }, { folders: [{ id: "f2" }], next_offset: 3 }, { folders: [{ id: "f3" }] });
    expect((await source.folders()).map((f) => f.id)).toEqual(["f1", "f2", "f3"]);
  });

  it("compares the total of a folder list with its entries, and not with the folders that are left after the copies are joined", async () => {
    const pages = (total: number) => [{ folders: [{ id: "f1" }], next_offset: 1, total_count: total }, { folders: [{ id: "f1", name: "Team" }], total_count: total }];
    expect(await scripted(...pages(2)).source.folders()).toEqual([{ id: "f1", name: "Team", count: null }]);
    await expect(scripted(...pages(3)).source.folders()).rejects.toBeInstanceOf(GranolaPageError);
  });

  describe("the folder names of XML pages", () => {
    const xml = (body: string, cursor?: string) => ({ text: `${cursor ? `<pagination has_more="true" next_cursor="${cursor}" />` : ""}<meetings_data>${body}</meetings_data>` });
    const block = (name: string) => `<folders><folder id="f1" title="${name}" /></folders>`;
    const byId = (id: string) => `<meeting id="${id}" title="${id}" folder_ids="f1"></meeting>`;
    const own = (id: string, name: string) => `<meeting id="${id}" title="${id}">${block(name)}</meeting>`;
    const names = async (...pages: string[]) => (await scripted(...pages.map((page, n) => xml(page, n < pages.length - 1 ? `c${n}` : undefined))).source.listMeetings(range))
      .map((m) => m.folders!.map((f) => f.name));

    it.each<[string, string, string]>([
      ["above the meetings", block("Team") + byId("m1"), byId("m2")],
      ["above the meetings of a later page", byId("m1"), block("Team") + byId("m2")],
      ["in a meeting", own("m1", "Team"), byId("m2")],
      ["in a meeting of a later page", byId("m1"), own("m2", "Team")],
    ])("are used on every page when a page gives them %s", async (_where, one, two) => {
      expect(await names(one, two)).toEqual([["Team"], ["Team"]]);
    });

    it("become the ID only when no page gives a name", async () => {
      expect(await names(byId("m1"), byId("m2"))).toEqual([["f1"], ["f1"]]);
    });

    it("are an error when two pages disagree, also when one name is the ID or a page between them gives no name", async () => {
      for (const [one, two] of [["Team", "Board"], ["f1", "Team"], ["Team", "f1"]] as const) {
        for (const first of [block(one) + byId("m1"), own("m1", one)]) for (const second of [block(two) + byId("m2"), own("m2", two)]) {
          await expect(names(first, second)).rejects.toBeInstanceOf(GranolaFormatError);
          await expect(names(first, byId("m3"), second)).rejects.toBeInstanceOf(GranolaFormatError);
        }
      }
    });
  });

  /** Every shape in which a page can name its meeting. The words are fictional. */
  const naming: Array<[string, (id: string, words: string) => Record<string, unknown>]> = [
    ["id in JSON", (id, words) => ({ id, transcript: words })],
    ["meeting_id in JSON", (id, words) => ({ meeting_id: id, transcript: words })],
    ["meeting_id next to a list of lines", (id, words) => ({ meeting_id: id, transcript: [{ speaker: "Ana", text: words }] })],
    ["id in JSON in text", (id, words) => ({ text: JSON.stringify({ id, transcript: words }) })],
    ["meeting_id in JSON in text", (id, words) => ({ text: JSON.stringify({ meeting_id: id, text: words }) })],
    ["meeting_id next to XML", (id, words) => ({ meeting_id: id, text: `<transcript>${words}</transcript>` })],
    ["id on the transcript element", (id, words) => ({ text: `<transcript id="${id}">${words}</transcript>` })],
    ["meeting_id on the transcript element", (id, words) => ({ text: `<transcript meeting_id="${id}">${words}</transcript>` })],
    ["an element in XML", (id, words) => ({ text: `<transcript><meeting_id>${id}</meeting_id>${words}</transcript>` })],
    ["an element before plain text", (id, words) => ({ text: `<meeting_id>${id}</meeting_id>\n${words}` })],
    ["an attribute of an unknown element", (id, words) => ({ text: `<meeting_transcript id="${id}">${words}</meeting_transcript>` })],
    ["a list in JSON in text", (id, words) => ({ text: JSON.stringify([{ meeting_id: id, text: words }]) })],
    ["two JSON objects in text", (id, words) => ({ text: `{"title":"Fictional"}\n${JSON.stringify({ meeting_id: id, transcript: words })}` })],
  ];
  async function failure(read: Promise<string>): Promise<Error> {
    return read.then((text) => { throw new Error(`The read gave: ${text}`); }, (error: Error) => error);
  }

  async function refuses(pages: Array<Record<string, unknown>>, sent: number) {
    const { source, args } = scripted(...pages, { transcript: "rest" });
    const error = await failure(source.transcript("m1"));
    expect(error).toBeInstanceOf(GranolaFormatError);
    expect(error.message).not.toMatch(/secret|m2/);
    expect(args).toHaveLength(sent);
  }

  it.each(naming)("refuses a first transcript page of another meeting: %s", (_name, page) => refuses([page("m2", "Other secret")], 1));
  it.each(naming)("refuses a later transcript page of another meeting: %s", (_name, page) => refuses([{ id: "m1", transcript: "Ana: ", next_offset: 5 }, page("m2", "Other secret")], 2));
  it("asks for no more pages after a page of another meeting", () => refuses([{ id: "m2", transcript: "Other secret", next_offset: 12 }], 1));

  it.each(naming)("reads a transcript page that names the requested meeting: %s", async (_name, page) => {
    expect(await scripted(page("m1", "Hello")).source.transcript("m1")).toContain("Hello");
  });

  it("keeps quoted JSON and XML in the words of the first and later pages", async () => {
    const json = 'Ana: The order response was {"id":42}. ', xml = "Bo: Write <meeting_id>m2</meeting_id> there.";
    expect(await scripted({ transcript: json, next_offset: json.length }, { transcript: xml }).source.transcript("m1")).toBe(json + xml);
  });

  it("joins pages that name the requested meeting and pages that name none", async () => {
    const pages = [{ id: "m1", meeting_id: "m1", transcript: "ab", next_offset: 2 }, { id: null, transcript: "cd", next_offset: 4 }, { text: "<transcript>ef</transcript>" }];
    expect(await scripted(...pages).source.transcript("m1")).toBe("abcdef");
  });
});
