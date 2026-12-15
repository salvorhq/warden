import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectGranola } from "../src/granola/connect.js";
import { GranolaVault } from "../src/granola/credentials.js";
import { GranolaBlockedError, GranolaMcpSource } from "../src/granola/source.js";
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
