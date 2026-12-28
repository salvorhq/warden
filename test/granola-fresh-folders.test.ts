import { describe, expect, it } from "vitest";
import { buildApp, type App } from "../src/app.js";
import type { CallContext } from "../src/core.js";
import { GranolaMcpSource } from "../src/granola/source.js";
import { ALL_GRANOLA, GRANOLA_ALLOWLIST } from "../src/granola/types.js";
import { UpstreamError } from "../src/upstream/mcp.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";

/**
 * A meeting that moves to a denied folder before the cache time ends (HAR-73). The real source, its cache, the parser and the flow run here.
 * Only the MCP session is scripted. Granola can name the new folder in the list before get_meetings does, so the two have their own folders.
 */
const TEAM = "f-team", BOARD = "f-board";
const MEETING = "granola:meeting:m-1";
const PURPOSE = "Prepare a fictional status update";
const input = { id: "m-1", ids: ["m-1"], purpose: PURPOSE };
const list = { limit: 20, purpose: PURPOSE };
const READS = ["getMeeting", "getTranscript"] as const;
const CONTENT = { getMeeting: "get_meetings", getTranscript: "get_meeting_transcript" } as const;
const SECRET = /Fictional (notes|transcript)/;

function setup() {
  /** The folder of m-1 in search_meetings and in get_meetings. null: the response does not name the folders. */
  const granola = { listed: TEAM as string | null, detailed: TEAM, gone: false,
    /** search_meetings leaves out m-1, as it does for a meeting outside the default 30 days. */
    old: false,
    /** search_meetings gives a second copy of m-1 with another title. */
    conflict: false };
  const calls: string[] = [];
  const hooks: Record<string, () => void> = {};
  const rows = (folder: string | null) => [
    ...(granola.gone ? [] : [{ id: "m-1", title: "Fictional planning", date: "2026-10-03T09:00:00Z", ...(folder === null ? {} : { folders: [{ id: folder }] }) }]),
    { id: "m-2", title: "Fictional retro", date: "2026-10-04T09:00:00Z", folders: [{ id: TEAM }] },
  ];
  const answer = (tool: string, args: Record<string, unknown>): Record<string, unknown> => {
    if (tool === "search_meetings") {
      const listed = rows(granola.listed).filter((m) => !granola.old || m.id !== "m-1");
      return { meetings: [...listed, ...(granola.conflict ? listed.filter((m) => m.id === "m-1").map((m) => ({ ...m, title: "Fictional other title" })) : [])] };
    }
    if (tool === "get_meetings") return { meetings: rows(granola.detailed).filter((m) => (args.meeting_ids as string[]).includes(m.id)).map((m) => ({ ...m, notes: "Fictional notes" })) };
    if (tool === "get_meeting_transcript") return { transcript: "Fictional transcript" };
    throw new Error(`unexpected tool ${tool}`);
  };
  const fingerprint = { all: "h", tools: Object.fromEntries(GRANOLA_ALLOWLIST.map((t) => [t, "h"])) };
  const session = { fingerprint: async () => fingerprint, call: async (tool: string, args: Record<string, unknown>) => {
    calls.push(tool);
    const value = answer(tool, args);
    hooks[tool]?.();
    return value;
  } };
  // The clock stands still, so a cached value never expires in these tests.
  const now = new Date("2026-10-10T09:00:00Z");
  const source = new GranolaMcpSource({ upstream: { url: "http://127.0.0.1", session: (work: (s: unknown) => unknown) => work(session) } as never,
    vault: { load: () => ({ fingerprint }), acceptTools: async () => undefined } as never, cacheMs: 180_000, now: () => now.getTime() });
  const app: App = buildApp(testConfig(""), tempDb(), new StubResolver(), () => now, { granolaSource: source });
  const ctxFor = (mode: "client" | "owner" = "client", approver = new FakeApprover("elicitation"), signal?: AbortSignal): CallContext => {
    const { agent, token } = app.agents.add("bot", { approvalMode: mode });
    return { agent, approver, signal, isAuthorized: () => app.agents.verify(token)?.id === "bot" } as never;
  };
  const rule = (folder: string, decision: "allow" | "ask" | "deny") => app.rules.setOwnerRule("bot", `granola:folder:${folder}`, decision, "*");
  const states = (id: string) => app.pending.get(id)!.items.map((i) => i.state);
  return { app, granola, calls, hooks, ctxFor, rule, states, lastEntry: () => app.audit.tail(1)[0]!.entry };
}
type World = ReturnType<typeof setup>;
const MOVES = {
  "only the list names the new folder": (w: World) => { w.granola.listed = BOARD; },
  "both reads name the new folder": (w: World) => { w.granola.listed = BOARD; w.granola.detailed = BOARD; },
};
const moves = Object.entries(MOVES);
/** The two ways in which the last list stops confirming the folder that the first list named. */
const LOST = {
  "names no folders": (w: World) => { w.granola.listed = null; },
  "leaves out the meeting": (w: World) => { w.granola.old = true; },
};
const lost = Object.entries(LOST);
/** Runs `act` after the first list of the call, so only the second list shows the change. */
const afterFirstList = (w: World, act: () => void) => {
  let lists = 0;
  w.hooks.search_meetings = () => { if (++lists === 1) act(); };
};
/** Runs `act` while the form is open, then allows every item. */
const allowAfter = (act: () => void) => new FakeApprover("elicitation", (p: ApprovalPrompt): ApprovalResult => {
  act();
  return { kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "allow_once" as const])) };
});

describe.each(READS)("a meeting that moves to a denied folder before the cache expires: %s", (tool) => {
  it.each(moves)("is denied in a direct read (%s)", async (_name, move) => {
    const w = setup();
    w.rule(TEAM, "allow");
    w.rule(BOARD, "deny");
    const ctx = w.ctxFor();
    expect(JSON.stringify(await w.app.granola[tool](ctx, input))).toMatch(SECRET);
    move(w);
    w.calls.length = 0;
    const r = await w.app.granola[tool](ctx, input);
    expect(r).toMatchObject({ status: "not_available", meetings: [], pending: null });
    // The fresh list alone denies it. No content was fetched.
    expect(w.calls).toEqual(["search_meetings"]);
    expect(w.lastEntry().items).toEqual([expect.objectContaining({ resource: MEETING, decision: "deny", outcome: "denied" })]);
  });

  it.each(moves)("is denied after the owner approved it (%s)", async (_name, move) => {
    const w = setup();
    w.rule(BOARD, "deny");
    const ctx = w.ctxFor("owner");
    const id = (await w.app.granola[tool](ctx, input)).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    move(w);
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: null });
    expect(w.calls).not.toContain("get_meeting_transcript");
    expect(w.states(id)).toEqual(["denied"]);
  });

  it.each(moves)("is denied when it moves while the form is open (%s)", async (_name, move) => {
    const w = setup();
    w.rule(BOARD, "deny");
    const approver = allowAfter(() => move(w));
    const r = await w.app.granola[tool](w.ctxFor("client", approver), input);
    expect(approver.prompts).toHaveLength(1);
    expect(r).toMatchObject({ meetings: [], pending: null });
    expect(JSON.stringify(r)).not.toMatch(SECRET);
    expect(w.states(approver.prompts[0]!.requestId!)).toEqual(["denied"]);
  });

  it.each(moves)("is denied when it moves during the content read (%s)", async (_name, move) => {
    const w = setup();
    w.rule(TEAM, "allow");
    w.rule(BOARD, "deny");
    let reads = 0;
    // get_meetings gives the metadata first and the notes second.
    w.hooks[CONTENT[tool]] = () => { if (++reads === (tool === "getMeeting" ? 2 : 1)) move(w); };
    const r = await w.app.granola[tool](w.ctxFor(), input);
    expect(w.calls).toContain(CONTENT[tool]);
    expect(r).toMatchObject({ status: "not_available", meetings: [], pending: null });
  });

  it("follows each folder change, also back to the allowed folder", async () => {
    const w = setup();
    w.rule(TEAM, "allow");
    w.rule(BOARD, "deny");
    const ctx = w.ctxFor();
    const got: number[] = [];
    for (const folder of [TEAM, BOARD, TEAM, BOARD]) {
      w.granola.listed = folder;
      got.push((await w.app.granola[tool](ctx, input)).meetings.length);
    }
    expect(got).toEqual([1, 0, 1, 0]);
  });

  it("asks when the new folder has an ask rule", async () => {
    const w = setup();
    w.rule(TEAM, "allow");
    w.rule(BOARD, "ask");
    const ctx = w.ctxFor("owner");
    expect((await w.app.granola[tool](ctx, input)).meetings).toHaveLength(1);
    w.granola.listed = BOARD;
    const asked = await w.app.granola[tool](ctx, input);
    expect(asked).toMatchObject({ meetings: [], pending: { request_id: expect.any(String) } });
    w.app.owner.decide(asked.pending!.request_id, "allow_once");
    expect((await w.app.granola.resume(ctx, asked.pending!.request_id)).meetings).toHaveLength(1);
  });

  it.each([[new UpstreamError("down", 500), "upstream_error"], [new UpstreamError("quota", 429, undefined, 2000), "rate_limited"]] as const)(
    "returns nothing when the fresh list fails, and does not use the older one (%s)", async (error, status) => {
      const w = setup();
      w.rule(TEAM, "allow");
      w.rule(BOARD, "deny");
      const ctx = w.ctxFor();
      expect((await w.app.granola[tool](ctx, input)).meetings).toHaveLength(1);
      w.granola.listed = BOARD;
      w.calls.length = 0;
      w.hooks.search_meetings = () => { throw error; };
      expect(await w.app.granola[tool](ctx, input)).toMatchObject({ status, meetings: [], pending: null });
      expect(w.calls).toEqual(["search_meetings"]);
    });

  it("returns nothing when the list at the end fails, and keeps the approval as for any failed read", async () => {
    const w = setup();
    w.rule(BOARD, "deny");
    const ctx = w.ctxFor("owner");
    const id = (await w.app.granola[tool](ctx, input)).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    let lists = 0;
    w.hooks.search_meetings = () => { if (++lists === 2) throw new UpstreamError("down", 500); };
    const r = await w.app.granola.resume(ctx, id);
    expect(r).toMatchObject({ status: "upstream_error", meetings: [] });
    expect(JSON.stringify(r)).not.toMatch(SECRET);
    expect(w.states(id)).toEqual(["approved_once"]);
    expect((await w.app.granola.resume(ctx, id)).meetings).toHaveLength(1);
    expect(w.states(id)).toEqual(["delivered"]);
  });

  it("returns nothing when the caller leaves during the fresh list", async () => {
    const w = setup();
    w.rule(TEAM, "allow");
    const gone = new AbortController();
    const ctx = w.ctxFor("client", undefined, gone.signal);
    expect((await w.app.granola[tool](ctx, input)).meetings).toHaveLength(1);
    w.calls.length = 0;
    w.hooks.search_meetings = () => { gone.abort(); throw new Error("fictional abort"); };
    await expect(w.app.granola[tool](ctx, input)).rejects.toThrow("fictional abort");
    expect(w.calls).toEqual(["search_meetings"]);
  });

  it("denies an older meeting that the default list leaves out, when get_meetings names a denied folder", async () => {
    const w = setup();
    w.rule(TEAM, "allow");
    w.rule(BOARD, "deny");
    w.granola.old = true;
    const ctx = w.ctxFor();
    expect(JSON.stringify(await w.app.granola[tool](ctx, input))).toMatch(SECRET);
    w.granola.detailed = BOARD;
    w.calls.length = 0;
    expect(await w.app.granola[tool](ctx, input)).toMatchObject({ status: "not_available", meetings: [], pending: null });
    // The metadata read denies it. No content was fetched.
    expect(w.calls).toEqual(["search_meetings", "get_meetings"]);
    expect(w.lastEntry().items).toEqual([expect.objectContaining({ resource: MEETING, decision: "deny", outcome: "denied" })]);
  });

  it.each(lost)("withholds a meeting when the first list named its folder and the last list %s", async (_name, lose) => {
    for (const [rule, outcome] of [["deny", "denied"], ["ask", "not_returned"]] as const) {
      const w = setup();
      w.rule(TEAM, "allow");
      w.rule(BOARD, rule);
      afterFirstList(w, () => lose(w));
      const r = await w.app.granola[tool](w.ctxFor(), input);
      expect(r).toMatchObject({ status: "not_available", meetings: [], pending: null });
      // The content read ran, so the last list is what stopped the meeting.
      expect(w.calls).toContain(CONTENT[tool]);
      expect(w.calls.at(-1)).toBe("search_meetings");
      expect(w.lastEntry().items).toEqual([expect.objectContaining({ resource: MEETING, decision: rule, outcome })]);
    }
  });

  it.each(lost)("still returns a meeting when the last list %s and no folder has a rule", async (_name, lose) => {
    const w = setup();
    w.app.rules.setOwnerRule("bot", ALL_GRANOLA, "allow", "*");
    afterFirstList(w, () => lose(w));
    expect(JSON.stringify(await w.app.granola[tool](w.ctxFor(), input))).toMatch(SECRET);
  });

  it("returns a meeting whose folders only get_meetings names, in every list", async () => {
    const w = setup();
    w.rule(TEAM, "allow");
    w.rule(BOARD, "deny");
    w.granola.listed = null;
    expect(JSON.stringify(await w.app.granola[tool](w.ctxFor(), input))).toMatch(SECRET);
    expect(w.calls.filter((c) => c === "search_meetings")).toHaveLength(2);
  });

  it("does not stop an allowed meeting next to a denied folder", async () => {
    const w = setup();
    w.rule(TEAM, "allow");
    w.rule(BOARD, "deny");
    const ctx = w.ctxFor();
    w.granola.listed = w.granola.detailed = BOARD;
    for (let n = 0; n < 2; n++) expect(JSON.stringify(await w.app.granola[tool](ctx, { ...input, id: "m-2", ids: ["m-2"] }))).toMatch(SECRET);
  });
});

describe("the meeting list after a move to a denied folder before the cache expires", () => {
  const ids = (r: { meetings: Array<{ id: string }> }) => r.meetings.map((m) => m.id);

  it("leaves the meeting out of a direct list", async () => {
    const w = setup();
    w.rule(TEAM, "allow");
    w.rule(BOARD, "deny");
    const ctx = w.ctxFor();
    expect(ids(await w.app.granola.listMeetings(ctx, list))).toEqual(["m-2", "m-1"]);
    w.granola.listed = BOARD;
    const r = await w.app.granola.listMeetings(ctx, list);
    expect(ids(r)).toEqual(["m-2"]);
    expect(JSON.stringify(r)).not.toContain("Fictional planning");
  });

  it("leaves it out of a list that the owner approved before the move", async () => {
    const w = setup();
    w.rule(BOARD, "deny");
    const ctx = w.ctxFor("owner");
    const id = (await w.app.granola.listMeetings(ctx, list)).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    w.granola.listed = BOARD;
    expect(ids(await w.app.granola.resume(ctx, id))).toEqual(["m-2"]);
  });

  it.each([["moves to a denied folder", (w: World) => { w.granola.listed = BOARD; }], ["is not in Granola any more", (w: World) => { w.granola.gone = true; }]] as const)(
    "leaves out a meeting that %s while the form is open", async (_name, change) => {
      const w = setup();
      w.rule(BOARD, "deny");
      expect(ids(await w.app.granola.listMeetings(w.ctxFor("client", allowAfter(() => change(w))), list))).toEqual(["m-2"]);
    });

  const denied = expect.objectContaining({ resource: MEETING, decision: "deny", outcome: "denied", rule: expect.stringContaining("different copies") });

  it("denies a meeting when the second list gives conflicting copies", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("bot", ALL_GRANOLA, "allow", "*");
    afterFirstList(w, () => { w.granola.conflict = true; });
    expect(ids(await w.app.granola.listMeetings(w.ctxFor(), list))).toEqual(["m-2"]);
    expect(w.calls).toEqual(["search_meetings", "search_meetings"]);
    expect(w.lastEntry().items).toContainEqual(denied);
  });

  it("denies a meeting when conflicting copies appear while the form is open", async () => {
    const w = setup();
    const approver = allowAfter(() => { w.granola.conflict = true; });
    expect(ids(await w.app.granola.listMeetings(w.ctxFor("client", approver), list))).toEqual(["m-2"]);
    expect(approver.prompts).toHaveLength(1);
    expect(w.lastEntry().items).toContainEqual(denied);
  });

  it("leaves a meeting that moved to another allowed folder out of a list of one folder", async () => {
    const w = setup();
    w.rule(TEAM, "allow");
    w.rule(BOARD, "allow");
    const ctx = w.ctxFor();
    expect(ids(await w.app.granola.listMeetings(ctx, { ...list, folder: TEAM }))).toEqual(["m-2", "m-1"]);
    afterFirstList(w, () => { w.granola.listed = BOARD; });
    expect(ids(await w.app.granola.listMeetings(ctx, { ...list, folder: TEAM }))).toEqual(["m-2"]);
    expect(w.lastEntry().items).toContainEqual(expect.objectContaining({ resource: MEETING, decision: "allow", outcome: "not_returned" }));
  });

  it("still denies conflicting copies in a list of one folder", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("bot", ALL_GRANOLA, "allow", "*");
    afterFirstList(w, () => { w.granola.conflict = true; });
    expect(ids(await w.app.granola.listMeetings(w.ctxFor(), { ...list, folder: TEAM }))).toEqual(["m-2"]);
    expect(w.lastEntry().items).toContainEqual(denied);
  });

  it("returns nothing when the fresh list fails", async () => {
    const w = setup();
    w.rule(TEAM, "allow");
    const ctx = w.ctxFor();
    expect(ids(await w.app.granola.listMeetings(ctx, list))).toHaveLength(2);
    w.hooks.search_meetings = () => { throw new UpstreamError("down", 500); };
    expect(await w.app.granola.listMeetings(ctx, list)).toMatchObject({ status: "upstream_error", meetings: [], pending: null });
  });

  it("returns nothing when only the second list fails, and keeps the approval", async () => {
    const w = setup();
    w.rule(BOARD, "deny");
    const ctx = w.ctxFor("owner");
    const id = (await w.app.granola.listMeetings(ctx, list)).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    let lists = 0;
    w.hooks.search_meetings = () => { if (++lists === 2) throw new UpstreamError("down", 500); };
    const r = await w.app.granola.resume(ctx, id);
    expect(lists).toBe(2);
    expect(r).toMatchObject({ status: "upstream_error", meetings: [] });
    expect(JSON.stringify(r)).not.toContain("Fictional planning");
    expect(w.states(id)).toEqual(["approved_once"]);
    expect(ids(await w.app.granola.resume(ctx, id))).toEqual(["m-2", "m-1"]);
    expect(w.states(id)).toEqual(["delivered"]);
  });

  describe.each([["deny", "denied"], ["ask", "not_returned"]] as const)("an allow that replaces the %s rule of the new folder during the call", (rule, outcome) => {
    it.each([1, 2])("does not open the meeting when it arrives during list %i", async (during) => {
      const w = setup();
      w.rule(TEAM, "allow");
      w.rule(BOARD, rule);
      let lists = 0;
      w.hooks.search_meetings = () => {
        if (++lists === 1) w.granola.listed = BOARD;
        if (lists === during) w.rule(BOARD, "allow");
      };
      const ctx = w.ctxFor();
      expect(ids(await w.app.granola.listMeetings(ctx, list))).toEqual(["m-2"]);
      expect(lists).toBe(2);
      expect(w.lastEntry().items).toContainEqual(expect.objectContaining({ resource: MEETING, decision: rule, outcome }));
      // The next call starts with the new rule.
      expect(ids(await w.app.granola.listMeetings(ctx, list))).toEqual(["m-2", "m-1"]);
    });
  });

  it("counts a deny that was there only between the form and the second list", async () => {
    const w = setup();
    w.rule(BOARD, "allow");
    const approver = allowAfter(() => { w.granola.listed = BOARD; w.rule(BOARD, "deny"); });
    let lists = 0;
    w.hooks.search_meetings = () => { if (++lists === 2) w.rule(BOARD, "allow"); };
    expect(ids(await w.app.granola.listMeetings(w.ctxFor("client", approver), list))).toEqual(["m-2"]);
    expect(approver.prompts).toHaveLength(1);
  });
});
