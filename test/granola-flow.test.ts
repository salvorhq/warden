import { describe, expect, it, vi } from "vitest";
import { buildApp, type App } from "../src/app.js";
import type { CallContext } from "../src/core.js";
import { parseMeetings } from "../src/granola/parse.js";
import { GranolaBlockedError, GranolaMcpSource, GranolaPageError } from "../src/granola/source.js";
import { GRANOLA_ALLOWLIST, type GranolaOperation, type MeetingDetail, type MeetingMeta } from "../src/granola/types.js";
import { UpstreamError } from "../src/upstream/mcp.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";
import { MEETINGS, MemorySource } from "./helpers/fake-granola.js";
import { legacyGrant } from "./legacy-grant.js";

const TEAM = "granola:folder:f-team";
const BOARD = "granola:folder:f-board";
const M_TEAM = "granola:meeting:m-team-1";
const M_NONE = "granola:meeting:m-none-2";
const PURPOSE = "Prepare a fictional status update";

function setup(config = "", clock?: () => Date) {
  const source = new MemorySource();
  const app: App = buildApp(testConfig(config), tempDb(), new StubResolver(), clock, { granolaSource: source });
  const ctxFor = (id: string, mode: "client" | "owner" = "client", approver?: FakeApprover, chat = false): CallContext & { approver: FakeApprover } => {
    const { agent, token } = app.agents.add(id, { approvalMode: mode, chatApproval: chat });
    return { agent, approver: approver ?? new FakeApprover("elicitation"), isAuthorized: () => app.agents.verify(token)?.id === id } as never;
  };
  return { app, source, ctxFor };
}
const allow = (...uris: string[]) => (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.filter((i) => uris.length === 0 || uris.includes(i.uri)).map((i) => [i.uri, "allow_once" as const])) });
const deny = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "deny" as const])) });
const list = { limit: 20, purpose: PURPOSE };

describe("granola_get_meeting", () => {
  it("asks in plain words, never IDs, then returns the notes once", async () => {
    const { app, source, ctxFor } = setup();
    const approver = new FakeApprover("elicitation", allow());
    const ctx = ctxFor("bot", "client", approver);
    const r = await app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE });
    expect(r).toMatchObject({ status: "ok", pending: null, meetings: [{ id: "m-team-1", title: "Q3 planning", notes: "Roadmap agreed for Q3." }] });
    const prompt = approver.prompts[0]!;
    expect(prompt.items).toHaveLength(1);
    const text = prompt.items[0]!.description;
    expect(text).toContain("Q3 planning");
    expect(text).toContain("3 Oct 2026");
    expect(text).toContain("Ana Example");
    expect(text).toContain("Bo Sample");
    expect(text).toContain("folder Team");
    expect(text).not.toMatch(/m-team-1|f-team|granola:/);
    // One approval, one delivery: a second call asks again.
    const again = await app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE });
    expect(approver.prompts).toHaveLength(2);
    expect(again.meetings).toHaveLength(1);
    expect(source.calls.filter((c) => c.startsWith("get:"))).toHaveLength(2);
  });

  it("falls back to ask for a meeting outside any folder", async () => {
    const { app, ctxFor } = setup();
    const approver = new FakeApprover("elicitation", deny);
    const r = await app.granola.getMeeting(ctxFor("bot", "client", approver), { ids: ["m-none-2"], purpose: PURPOSE });
    expect(approver.prompts[0]!.items[0]!.description).toContain("in no folder");
    expect(r.meetings).toEqual([]);
    expect(r.status).toBe("not_available");
  });

  it("returns a meeting without asking when a folder rule allows it, and still asks for the others", async () => {
    const { app, source, ctxFor } = setup();
    app.rules.setOwnerRule("bot", TEAM, "allow");
    const approver = new FakeApprover("elicitation", allow());
    const ctx = ctxFor("bot", "client", approver);
    const r = await app.granola.getMeeting(ctx, { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE });
    expect(r.meetings.map((m) => m.id).sort()).toEqual(["m-none-2", "m-team-1"]);
    expect(approver.prompts).toHaveLength(1);
    expect(approver.prompts[0]!.items.map((i) => i.uri)).toEqual([M_NONE]);
    expect(source.calls.filter((c) => c.startsWith("get:"))).toEqual(["get:m-team-1,m-none-2"]);
  });

  it("returns nothing for a denied folder, and does not even fetch the notes", async () => {
    const { app, source, ctxFor } = setup();
    app.rules.setOwnerRule("bot", BOARD, "deny");
    const approver = new FakeApprover("elicitation", allow());
    const r = await app.granola.getMeeting(ctxFor("bot", "client", approver), { ids: ["m-board-3"], purpose: PURPOSE });
    expect(r).toMatchObject({ status: "not_available", meetings: [], pending: null });
    expect(approver.prompts).toHaveLength(0);
    expect(source.calls.some((c) => c.startsWith("get:"))).toBe(false);
  });

  it("reports an unknown meeting without a prompt", async () => {
    const { app, ctxFor } = setup();
    const approver = new FakeApprover("elicitation", allow());
    const r = await app.granola.getMeeting(ctxFor("bot", "client", approver), { ids: ["nope"], purpose: PURPOSE });
    expect(r.status).toBe("not_available");
    expect(approver.prompts).toHaveLength(0);
  });

  it("rejects bad input", async () => {
    const { app, ctxFor } = setup();
    const ctx = ctxFor("bot");
    expect((await app.granola.getMeeting(ctx, { ids: ["../etc"], purpose: PURPOSE })).message).toBe("The request is not valid.");
    expect((await app.granola.getMeeting(ctx, { ids: Array.from({ length: 11 }, (_, i) => `m${i}`), purpose: PURPOSE })).message).toBe("The request is not valid.");
    expect((await app.granola.getMeeting(ctx, { ids: ["m1"], purpose: "  " })).message).toBe("The request is not valid.");
  });
});

describe("private notes", () => {
  it("strips them unless an exact private_notes rule allows them", async () => {
    const { app, ctxFor } = setup();
    app.rules.setOwnerRule("bot", "granola:*", "allow");
    const ctx = ctxFor("bot");
    const plain = await app.granola.getMeeting(ctx, { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE });
    expect(plain.meetings.map((m) => "private_notes" in m)).toEqual([false, false]);
    expect(JSON.stringify(plain)).not.toContain("budget");
    expect(JSON.stringify(plain)).not.toContain("drill");
    app.rules.setOwnerRule("bot", TEAM, "allow", "private_notes");
    const some = await app.granola.getMeeting(ctx, { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE });
    expect(some.meetings.find((m) => m.id === "m-team-1")!.private_notes).toBe("Ask Bo about the budget.");
    expect(some.meetings.find((m) => m.id === "m-none-2")).not.toHaveProperty("private_notes");
  });
});

describe("granola_get_transcript", () => {
  it("asks for each meeting, even when a read rule or a grant for any operation applies", async () => {
    const { app, ctxFor } = setup();
    app.rules.setOwnerRule("bot", TEAM, "allow", "read");
    legacyGrant(app.rules, "bot", "granola:*", "req-1");
    const approver = new FakeApprover("elicitation", allow());
    const ctx = ctxFor("bot", "client", approver);
    const first = await app.granola.getTranscript(ctx, { id: "m-team-1", purpose: PURPOSE });
    expect(approver.prompts).toHaveLength(1);
    expect(approver.prompts[0]!.items[0]!.description).toContain("The full transcript of");
    expect(first.meetings[0]).toMatchObject({ id: "m-team-1", transcript: "Ana: Let us plan Q3.\nBo: Agreed." });
    await app.granola.getTranscript(ctx, { id: "m-board-3", purpose: PURPOSE });
    await app.granola.getTranscript(ctx, { id: "m-team-1", purpose: PURPOSE });
    expect(approver.prompts).toHaveLength(3);
  });

  it("does not ask when a folder rule allows transcripts", async () => {
    const { app, ctxFor } = setup();
    app.rules.setOwnerRule("bot", TEAM, "allow", "transcript");
    const approver = new FakeApprover("elicitation", deny);
    const ctx = ctxFor("bot", "client", approver);
    expect((await app.granola.getTranscript(ctx, { id: "m-team-1", purpose: PURPOSE })).meetings[0]!.transcript).toContain("Let us plan Q3");
    expect(approver.prompts).toHaveLength(0);
    expect((await app.granola.getTranscript(ctx, { id: "m-board-3", purpose: PURPOSE })).meetings).toEqual([]);
    expect(approver.prompts).toHaveLength(1);
  });

  it("does not ask when the owner allows any operation, and audits the rule", async () => {
    const { app, ctxFor } = setup();
    app.rules.setOwnerRule("bot", "granola:*", "allow", "*");
    app.rules.setOwnerRule("bot", BOARD, "deny", "transcript");
    const approver = new FakeApprover("elicitation", allow());
    const ctx = ctxFor("bot", "client", approver);
    const r = await app.granola.getTranscript(ctx, { id: "m-team-1", purpose: PURPOSE });
    expect(r).toMatchObject({ status: "ok", pending: null });
    expect(r.meetings[0]!.transcript).toContain("Let us plan Q3");
    expect((await app.granola.getTranscript(ctx, { id: "m-board-3", purpose: PURPOSE })).meetings).toEqual([]);
    expect(approver.prompts).toHaveLength(0);
    const items = app.audit.tail(2).map((t) => t.entry.items[0]);
    expect(items[0]).toMatchObject({ resource: M_TEAM, decision: "allow", outcome: "returned", rule_source: "owner-agent", rule: "rule: allow (owner-agent, all)" });
    expect(items[1]).toMatchObject({ decision: "deny", rule_source: "owner-agent", rule: "rule: deny (owner-agent, folder)" });
  });
});

describe("granola_list_meetings and granola_list_folders", () => {
  it("asks once for the whole list and returns metadata only", async () => {
    const { app, ctxFor } = setup();
    const approver = new FakeApprover("elicitation", allow());
    const r = await app.granola.listMeetings(ctxFor("bot", "client", approver), list);
    expect(approver.prompts).toHaveLength(1);
    expect(approver.prompts[0]!.items).toHaveLength(1);
    expect(approver.prompts[0]!.items[0]!.description).toMatch(/^A list of 3 meetings from 3 Oct 2026 to 7 Oct 2026/);
    expect(r.meetings.map((m) => m.id)).toEqual(["m-board-3", "m-none-2", "m-team-1"]);
    for (const m of r.meetings) {
      expect(m).not.toHaveProperty("notes");
      expect(m).not.toHaveProperty("private_notes");
      expect(m).not.toHaveProperty("transcript");
    }
    expect(JSON.stringify(r)).not.toContain("Roadmap");
  });

  it("filters by folder, words and limit, and drops denied folders silently", async () => {
    const { app, ctxFor } = setup();
    app.rules.setOwnerRule("bot", BOARD, "deny");
    app.rules.setOwnerRule("bot", "granola:*", "allow");
    const ctx = ctxFor("bot");
    expect((await app.granola.listMeetings(ctx, list)).meetings.map((m) => m.id)).toEqual(["m-none-2", "m-team-1"]);
    expect((await app.granola.listMeetings(ctx, { ...list, folder: "f-team" })).meetings.map((m) => m.id)).toEqual(["m-team-1"]);
    expect((await app.granola.listMeetings(ctx, { ...list, query: "dentist" })).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
    expect((await app.granola.listMeetings(ctx, { ...list, query: "ana" })).meetings.map((m) => m.id)).toEqual(["m-team-1"]);
    expect((await app.granola.listMeetings(ctx, { ...list, limit: 1 })).meetings).toHaveLength(1);
    expect((await app.granola.listMeetings(ctx, { ...list, since: "2026-10-04T00:00:00.000Z" })).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
  });

  it("lists folders after one approval, and honours a deny rule on a folder", async () => {
    const { app, ctxFor } = setup();
    const approver = new FakeApprover("elicitation", allow());
    const ctx = ctxFor("bot", "client", approver);
    expect((await app.granola.listFolders(ctx, { purpose: PURPOSE })).folders).toEqual([{ id: "f-team", name: "Team", count: 1 }, { id: "f-board", name: "Board", count: 1 }]);
    expect(approver.prompts[0]!.items[0]!.description).toBe("A list of your 2 meeting folders: names and note counts");
    app.rules.setOwnerRule("bot", BOARD, "deny");
    app.rules.setOwnerRule("bot", TEAM, "allow");
    const second = await app.granola.listFolders(ctx, { purpose: PURPOSE });
    expect(second.folders.map((f) => f.id)).toEqual(["f-team"]);
    expect(approver.prompts).toHaveLength(1);
  });
});

describe("granola_ask", () => {
  it("is off by default and does not call Granola", async () => {
    const { app, source, ctxFor } = setup();
    const approver = new FakeApprover("elicitation", allow());
    const r = await app.granola.ask(ctxFor("bot", "client", approver), { question: "What did we agree?", purpose: PURPOSE });
    expect(r).toMatchObject({ status: "not_available", answer: null });
    expect(approver.prompts).toHaveLength(0);
    expect(source.calls).toEqual([]);
    app.rules.setOwnerRule("bot", "granola:*", "allow", "*");
    expect((await app.granola.ask(ctxFor("bot2"), { question: "q", purpose: PURPOSE })).answer).toBeNull();
    expect((await app.granola.ask(ctxFor("bot3", "client", approver), { question: "q", purpose: PURPOSE })).status).toBe("not_available");
  });

  it("answers after an ask rule and an approval, or without a prompt on an allow rule", async () => {
    const { app, source, ctxFor } = setup();
    app.rules.setOwnerRule("bot", "granola:*", "ask", "digest");
    const approver = new FakeApprover("elicitation", allow());
    const ctx = ctxFor("bot", "client", approver);
    const r = await app.granola.ask(ctx, { question: "What did we agree?", purpose: PURPOSE });
    expect(r.answer).toContain("Q3 roadmap");
    expect(approver.prompts[0]!.items[0]!.description).toContain("What did we agree?");
    app.rules.setOwnerRule("bot", "granola:*", "allow", "digest");
    expect((await app.granola.ask(ctx, { question: "Again?", purpose: PURPOSE })).answer).toContain("Q3 roadmap");
    expect(approver.prompts).toHaveLength(1);
    expect(source.calls.filter((c) => c.startsWith("ask:"))).toHaveLength(2);
  });

  it("refuses when a deny rule on a folder cannot limit the answer", async () => {
    const { app, source, ctxFor } = setup();
    app.rules.setOwnerRule("bot", "granola:*", "allow", "digest");
    app.rules.setOwnerRule("bot", BOARD, "deny");
    const r = await app.granola.ask(ctxFor("bot"), { question: "q", purpose: PURPOSE });
    expect(r.answer).toBeNull();
    expect(source.calls).toEqual([]);
  });
});

describe("approval paths", () => {
  it("queues for the owner, delivers after allow_once, and only once", async () => {
    const { app, ctxFor } = setup();
    const approver = new FakeApprover("none");
    const ctx = ctxFor("grok", "owner", approver);
    const first = await app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE });
    expect(first).toMatchObject({ status: "ok", meetings: [], pending: { request_id: expect.stringMatching(/^req_/) } });
    expect(first.pending!.message).toContain("warden approval show");
    expect(approver.prompts).toHaveLength(0);
    const id = first.pending!.request_id;
    const queued = app.owner.list();
    expect(queued).toHaveLength(1);
    expect((queued[0] as { items: Array<{ description: string }> }).items[0]!.description).not.toMatch(/m-team-1|f-team/);
    expect((await app.warden.checkRequest(ctx, id)).pending).not.toBeNull();
    expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
    const [a, b] = await Promise.all([app.warden.checkRequest(ctx, id), app.warden.checkRequest(ctx, id)]);
    const delivered = [a, b].filter((r) => (r as { meetings?: unknown[] }).meetings?.length);
    expect(delivered).toHaveLength(1);
    expect((delivered[0] as unknown as { meetings: Array<{ title: string }> }).meetings[0]!.title).toBe("Q3 planning");
    expect((await app.warden.checkRequest(ctx, id)).pending).toBeNull();
  });

  it("denies an owner request and rejects a second answer", async () => {
    const { app, ctxFor } = setup();
    const ctx = ctxFor("grok", "owner");
    const id = (await app.granola.getTranscript(ctx, { id: "m-team-1", purpose: PURPOSE })).pending!.request_id;
    app.owner.decide(id, "deny");
    expect(() => app.owner.decide(id, "allow_once")).toThrow();
    const after = await app.granola.resume(ctx, id);
    expect(after).toMatchObject({ meetings: [], pending: null });
  });

  it("lets a current deny rule defeat an approval", async () => {
    const { app, ctxFor } = setup();
    const ctx = ctxFor("grok", "owner");
    const id = (await app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
    app.owner.decide(id, "allow_once");
    app.rules.setOwnerRule("grok", TEAM, "deny");
    expect(await app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: null });
  });

  it("turns an owner allow into a deny when a rule already denies the meeting", async () => {
    const { app, ctxFor } = setup();
    const ctx = ctxFor("grok", "owner");
    const id = (await app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
    app.rules.setOwnerRule("grok", M_TEAM, "deny");
    expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 1 });
  });

  it("works with chat approval through approve_request", async () => {
    const { app, ctxFor } = setup();
    const ctx = ctxFor("chat-bot", "client", new FakeApprover("chat"), true);
    const pending = (await app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE })).pending!;
    expect(pending.message).toContain("Allow once and Deny");
    const done = await app.warden.approveRequest(ctx, pending.request_id, "allow_once");
    expect((done as unknown as { meetings: unknown[] }).meetings).toHaveLength(1);
  });

  it("does not let another agent resume a request", async () => {
    const { app, ctxFor } = setup();
    const owner = ctxFor("grok", "owner");
    const other = ctxFor("other", "owner");
    const id = (await app.granola.getMeeting(owner, { ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
    app.owner.decide(id, "allow_once");
    expect(await app.granola.resume(other, id)).toMatchObject({ meetings: [], pending: null });
  });

  it("returns the rule-allowed meetings, and queues the other for the owner when the client has no form", async () => {
    const { app, ctxFor } = setup();
    app.rules.setOwnerRule("plain", TEAM, "allow");
    const ctx = ctxFor("plain", "client", new FakeApprover("none"));
    const r = await app.granola.getMeeting(ctx, { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE });
    expect(r.meetings.map((m) => m.id)).toEqual(["m-team-1"]);
    expect(app.owner.list().map((o) => o.id)).toEqual([r.pending!.request_id]);
    const audit = app.audit.tail(1)[0]!.entry;
    expect(audit.items.find((i) => i.resource === M_NONE)!.outcome).toBe("pending");
  });

  it("expires an unanswered request", async () => {
    let now = new Date("2026-10-16T10:00:00Z");
    const { app, ctxFor } = setup("", () => now);
    const ctx = ctxFor("grok", "owner");
    const id = (await app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
    app.owner.decide(id, "allow_once");
    now = new Date("2026-10-18T10:00:00Z");
    expect(await app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: null });
  });
});

describe("a form answer is saved before the provider read", () => {
  const ids = ["m-team-1", "m-none-2"];
  const mixed = (): ApprovalResult => ({ kind: "answered", answers: { [M_TEAM]: "allow_once", [M_NONE]: "deny" } });
  const states = (app: App, id: string) => Object.fromEntries(app.pending.get(id)!.items.map((i) => [i.resource, i.state]));

  it("an owner answer during the read does not replace the denial of the form", async () => {
    const { app, source, ctxFor } = setup();
    const approver = new FakeApprover("elicitation", mixed);
    const ctx = ctxFor("bot", "client", approver);
    const read = source.getMeetings.bind(source);
    let refused: unknown;
    source.getMeetings = async (wanted) => {
      try { app.owner.decide(approver.prompts[0]!.requestId!, "allow_once"); } catch (error) { refused = error; }
      return read(wanted);
    };
    const first = await app.granola.getMeeting(ctx, { ids, purpose: PURPOSE });
    const id = approver.prompts[0]!.requestId!;
    expect(first.meetings.map((m) => m.id)).toEqual(["m-team-1"]);
    expect(refused).toMatchObject({ reason: "answered" });
    expect(states(app, id)).toEqual({ [M_TEAM]: "delivered", [M_NONE]: "denied" });
    expect(await app.warden.checkRequest(ctx, id)).toMatchObject({ meetings: [], pending: null });
    expect(states(app, id)[M_NONE]).toBe("denied");
    expect(app.audit.tail(10).some((row) => row.entry.tool === "owner_decision")).toBe(false);
  });

  it("a failed read keeps the answers and records them, and check_request delivers later", async () => {
    const { app, source, ctxFor } = setup();
    const approver = new FakeApprover("elicitation", mixed);
    const ctx = ctxFor("bot", "client", approver);
    const read = source.getMeetings.bind(source);
    source.getMeetings = async () => { throw new Error("fictional failure"); };
    expect((await app.granola.getMeeting(ctx, { ids, purpose: PURPOSE })).status).toBe("upstream_error");
    const id = approver.prompts[0]!.requestId!;
    expect(states(app, id)).toEqual({ [M_TEAM]: "approved_once", [M_NONE]: "denied" });
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ request_id: id, approval_path: "elicitation",
      items: [{ resource: M_TEAM, approval: "allow_once" }, { resource: M_NONE, approval: "deny" }] });
    source.getMeetings = read;
    expect((await app.granola.resume(ctx, id)).meetings.map((m) => m.id)).toEqual(["m-team-1"]);
  });

  it("a caller that leaves during the read gets the error, and the saved answers have an audit entry", async () => {
    const { app, source, ctxFor } = setup();
    const approver = new FakeApprover("elicitation", mixed);
    const abort = new AbortController();
    const ctx = { ...ctxFor("bot", "client", approver), signal: abort.signal };
    const read = source.getMeetings.bind(source);
    source.getMeetings = async (wanted) => { abort.abort(); return read(wanted); };
    await expect(app.granola.getMeeting(ctx, { ids, purpose: PURPOSE })).rejects.toThrow();
    const id = approver.prompts[0]!.requestId!;
    expect(states(app, id)).toEqual({ [M_TEAM]: "approved_once", [M_NONE]: "denied" });
    expect(app.audit.tail(10).map((row) => row.entry.items.map((i) => i.approval))).toEqual([["allow_once", "deny"]]);
  });

  it("a deny rule during the read defeats the approval, and the entry shows the denial only", async () => {
    const { app, source, ctxFor } = setup();
    const approver = new FakeApprover("elicitation", allow());
    const ctx = ctxFor("bot", "client", approver);
    const read = source.getMeetings.bind(source);
    source.getMeetings = async (wanted) => { app.rules.setOwnerRule("bot", M_TEAM, "deny"); return read(wanted); };
    expect(await app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE })).toMatchObject({ meetings: [], pending: null });
    expect(states(app, approver.prompts[0]!.requestId!)).toEqual({ [M_TEAM]: "denied" });
    const { items } = app.audit.tail(1)[0]!.entry;
    expect(items).toMatchObject([{ resource: M_TEAM, decision: "deny", outcome: "denied" }]);
  });
});

describe("audit", () => {
  it("stores hashes and URIs, never meeting text, questions or transcripts", async () => {
    const { app, ctxFor } = setup();
    app.rules.setOwnerRule("bot", "granola:*", "allow", "*");
    app.rules.setOwnerRule("bot", "granola:*", "allow", "digest");
    app.rules.setOwnerRule("bot", "granola:*", "allow", "transcript");
    const ctx = ctxFor("bot");
    await app.granola.listMeetings(ctx, { ...list, query: "secret-query-text" });
    await app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE });
    await app.granola.getTranscript(ctx, { id: "m-team-1", purpose: PURPOSE });
    await app.granola.ask(ctx, { question: "secret-question-text", purpose: PURPOSE });
    const log = JSON.stringify(app.audit.tail(10));
    for (const secret of ["Roadmap agreed", "Let us plan Q3", "secret-query-text", "secret-question-text", "Ask Bo", "Ana Example", "Q3 roadmap"]) expect(log).not.toContain(secret);
    const entries = app.audit.tail(10).map((t) => t.entry);
    expect(entries.map((e) => e.tool)).toEqual(["granola_list_meetings", "granola_get_meeting", "granola_get_transcript", "granola_ask"]);
    expect(entries[1]!.items[0]).toMatchObject({ resource: M_TEAM, outcome: "returned", content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(entries[0]!.args).toMatchObject({ query_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(entries[3]!.args).toMatchObject({ question_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(entries.every((e) => e.source === "granola")).toBe(true);
    expect(app.audit.verify()).toEqual({ ok: true });
  });
});

describe("limits and failures", () => {
  it("caps the calls of each agent in a minute", async () => {
    let now = new Date("2026-10-16T10:00:00Z");
    const { app, source, ctxFor } = setup("granola: { calls_per_minute: 3 }\n", () => now);
    app.rules.setOwnerRule("*", "granola:*", "allow");
    const ctx = ctxFor("bot");
    const other = ctxFor("other");
    for (let i = 0; i < 3; i++) expect((await app.granola.listFolders(ctx, { purpose: PURPOSE })).status).toBe("ok");
    const limited = await app.granola.listFolders(ctx, { purpose: PURPOSE });
    expect(limited).toMatchObject({ status: "rate_limited", retry_after_s: expect.any(Number) });
    expect(limited.retry_after_s).toBeGreaterThanOrEqual(1);
    const callsBefore = source.calls.length;
    expect((await app.granola.listFolders(ctx, { purpose: PURPOSE })).status).toBe("rate_limited");
    expect(source.calls.length).toBe(callsBefore);
    expect((await app.granola.listFolders(other, { purpose: PURPOSE })).status).toBe("ok");
    now = new Date(now.getTime() + 61_000);
    expect((await app.granola.listFolders(ctx, { purpose: PURPOSE })).status).toBe("ok");
    expect(app.audit.tail(20).some((t) => t.entry.note === "rate_limited")).toBe(true);
  });

  it("reports an upstream rate limit with its wait", async () => {
    const { app, source, ctxFor } = setup();
    app.rules.setOwnerRule("bot", "granola:*", "allow");
    source.failWith = new UpstreamError("quota", 429, undefined, 2000);
    expect(await app.granola.listFolders(ctxFor("bot"), { purpose: PURPOSE })).toMatchObject({ status: "rate_limited", retry_after_s: 2 });
  });

  it("hides upstream failure details, and tells the owner to check a blocked tool", async () => {
    const { app, source, ctxFor } = setup();
    app.rules.setOwnerRule("bot", "granola:*", "allow");
    source.failWith = new Error("token SECRET-123 rejected by https://internal.example");
    const failed = await app.granola.listFolders(ctxFor("bot"), { purpose: PURPOSE });
    expect(failed).toMatchObject({ status: "upstream_error", message: "Granola is not available now. Tell the owner." });
    expect(JSON.stringify(failed)).not.toContain("SECRET-123");
    source.failWith = new GranolaBlockedError("A Granola tool changed.");
    expect((await app.granola.listFolders(ctxFor("bot2"), { purpose: PURPOSE })).message).toContain("warden granola check");
    expect(app.audit.verify()).toEqual({ ok: true });
  });
});

describe("a list that does not name the folders", () => {
  it("still applies a folder deny rule to get_meeting and the transcript, because the folders come from get_meetings", async () => {
    const { app, source, ctxFor } = setup();
    // search_meetings names no folders for this meeting. Its real folder is f-board.
    const original = source.listMeetings.bind(source);
    source.listMeetings = async () => (await original()).map((m) => (m.id === "m-board-3" ? { ...m, folders: null } : m));
    app.rules.setOwnerRule("bot", BOARD, "deny");
    app.rules.setOwnerRule("bot", "granola:*", "allow");
    app.rules.setOwnerRule("bot", "granola:*", "allow", "transcript");
    const ctx = ctxFor("bot");
    const note = await app.granola.getMeeting(ctx, { ids: ["m-board-3"], purpose: PURPOSE });
    expect(note.meetings).toEqual([]);
    expect(source.calls.some((c) => c === "meta:m-board-3")).toBe(true);
    const transcript = await app.granola.getTranscript(ctx, { id: "m-board-3", purpose: PURPOSE } as never);
    expect(transcript.meetings).toEqual([]);
    expect(source.calls.filter((c) => c.startsWith("transcript:"))).toEqual([]);
  });
});

type World = ReturnType<typeof setup>;
/** The fictional meetings, with a change to one of them. */
const changed = (id: string, change: Partial<MeetingDetail>) => MEETINGS.map((m) => (m.id === id ? { ...m, ...change } : m));
const board = { folders: [{ id: "f-board", name: "Board" }] };
/** Runs `act` when this read returned its value. */
function after(source: MemorySource, method: "listMeetings" | "metadata" | "getMeetings" | "transcript", act: () => void) {
  const real = (source[method] as (...args: unknown[]) => Promise<unknown>).bind(source);
  Object.assign(source, { [method]: async (...args: unknown[]) => { const value = await real(...args); act(); return value; } });
}
const listGives = (source: MemorySource, rows: MeetingMeta[]) => { source.listMeetings = async () => { source.calls.push("list"); return rows; }; };
const payloadOf = ({ app }: World, id: string) => app.pending.get(id)!.payload!.payload as GranolaOperation;
const statesOf = ({ app }: World, id: string) => Object.fromEntries(app.pending.get(id)!.items.map((i) => [i.resource, i.state]));
const last = ({ app }: World) => app.audit.tail(1)[0]!.entry;

describe("every folder set of a call counts", () => {
  it.each(["getMeeting", "getTranscript"] as const)("denies when only the list names a denied folder (%s)", async (tool) => {
    const w = setup();
    listGives(w.source, changed("m-team-1", board));
    w.app.rules.setOwnerRule("bot", "granola:*", "allow");
    w.app.rules.setOwnerRule("bot", BOARD, "deny");
    expect((await w.app.granola[tool](w.ctxFor("bot"), { id: "m-team-1", ids: ["m-team-1"], purpose: PURPOSE })).meetings).toEqual([]);
    expect(w.source.calls.filter((c) => /^(get|transcript):/.test(c))).toEqual([]);
  });

  it("counts a folder that the list named while its folders were unknown", async () => {
    const w = setup();
    listGives(w.source, changed("m-team-1", { folders: null, partialFolders: ["f-board"] }));
    w.app.rules.setOwnerRule("bot", "granola:*", "allow");
    w.app.rules.setOwnerRule("bot", BOARD, "deny");
    expect((await w.app.granola.getMeeting(w.ctxFor("bot"), { ids: ["m-team-1"], purpose: PURPOSE })).meetings).toEqual([]);
  });

  it.each(["deny", "ask"] as const)("stops a meeting with unknown folders under a folder %s rule", async (decision) => {
    const w = setup();
    w.source.meetings = changed("m-team-1", { folders: null });
    w.app.rules.setOwnerRule("bot", "granola:*", "allow");
    w.app.rules.setOwnerRule("bot", BOARD, decision);
    const approver = new FakeApprover("elicitation", deny);
    const r = await w.app.granola.getMeeting(w.ctxFor("bot", "client", approver), { ids: ["m-team-1"], purpose: PURPOSE });
    expect(r.meetings).toEqual([]);
    expect(approver.prompts).toHaveLength(decision === "ask" ? 1 : 0);
  });

  it("hides a listed meeting with unknown folders under a folder deny, and shows it without one", async () => {
    const w = setup();
    w.source.meetings = changed("m-team-1", { folders: null });
    w.app.rules.setOwnerRule("bot", "granola:*", "allow");
    const ctx = w.ctxFor("bot");
    expect((await w.app.granola.listMeetings(ctx, list)).meetings).toHaveLength(3);
    w.app.rules.setOwnerRule("bot", BOARD, "deny");
    expect((await w.app.granola.listMeetings(ctx, list)).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
  });

  it("denies copies that disagree, also when a later read gives one clean copy", async () => {
    const w = setup();
    listGives(w.source, changed("m-team-1", { folders: null, conflict: true }));
    w.app.rules.setOwnerRule("bot", "granola:*", "allow");
    const ctx = w.ctxFor("bot");
    expect((await w.app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE })).meetings).toEqual([]);
    expect(last(w).items[0]).toMatchObject({ resource: M_TEAM, decision: "deny", outcome: "denied", rule: expect.stringContaining("different copies") });
    expect((await w.app.granola.listMeetings(ctx, list)).meetings.map((m) => m.id)).not.toContain("m-team-1");
  });
});

describe("the check at delivery", () => {
  it.each([["getMeeting", "metadata"], ["getTranscript", "transcript"]] as const)("denies a meeting that moved to a denied folder during the read (%s)", async (tool, read) => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", BOARD, "deny");
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola[tool](ctx, { id: "m-team-1", ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    after(w.source, read, () => { w.source.meetings = changed("m-team-1", board); });
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: null });
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "denied" });
  });

  it("does not take back a denied folder when the notes name another one", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("bot", "granola:*", "allow");
    after(w.source, "getMeetings", () => { w.app.rules.setOwnerRule("bot", TEAM, "deny"); });
    after(w.source, "metadata", () => { w.source.meetings = changed("m-team-1", board); });
    expect((await w.app.granola.getMeeting(w.ctxFor("bot"), { ids: ["m-team-1"], purpose: PURPOSE })).meetings).toEqual([]);
  });

  it("strips the private notes when their rule changes during the read, and hashes what leaves", async () => {
    const run = async (change: boolean) => {
      const w = setup();
      w.app.rules.setOwnerRule("bot", "granola:*", "allow");
      if (change) {
        w.app.rules.setOwnerRule("bot", TEAM, "allow", "private_notes");
        after(w.source, "getMeetings", () => { w.app.rules.setOwnerRule("bot", TEAM, "deny", "private_notes"); });
      }
      const [m] = (await w.app.granola.getMeeting(w.ctxFor("bot"), { ids: ["m-team-1"], purpose: PURPOSE })).meetings;
      expect(m).toMatchObject({ notes: "Roadmap agreed for Q3." });
      expect(m).not.toHaveProperty("private_notes");
      return last(w).items[0]!.content_sha256;
    };
    expect(await run(true)).toBe(await run(false));
  });

  it("needs a private_notes allow for every folder set, and one that was there before the read", async () => {
    const moved = setup();
    moved.app.rules.setOwnerRule("bot", "granola:*", "allow");
    moved.app.rules.setOwnerRule("bot", TEAM, "allow", "private_notes");
    after(moved.source, "metadata", () => { moved.source.meetings = changed("m-team-1", board); });
    expect((await moved.app.granola.getMeeting(moved.ctxFor("bot"), { ids: ["m-team-1"], purpose: PURPOSE })).meetings[0]).not.toHaveProperty("private_notes");
    const late = setup();
    late.app.rules.setOwnerRule("bot", "granola:*", "allow");
    after(late.source, "getMeetings", () => { late.app.rules.setOwnerRule("bot", TEAM, "allow", "private_notes"); });
    expect((await late.app.granola.getMeeting(late.ctxFor("bot"), { ids: ["m-team-1"], purpose: PURPOSE })).meetings[0]).not.toHaveProperty("private_notes");
  });

  it.each([["getMeeting", "metadata"], ["getTranscript", "transcript"]] as const)("keeps the approval when Granola does not give the meeting at the end (%s)", async (tool, read) => {
    const w = setup();
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola[tool](ctx, { id: "m-team-1", ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    let gone = true;
    after(w.source, read, () => { if (gone) w.source.meetings = []; });
    const r = await w.app.granola.resume(ctx, id);
    expect(r).toMatchObject({ meetings: [], pending: { request_id: id }, message: "Granola did not find some meetings." });
    expect(last(w).items.at(-1)).toMatchObject({ outcome: "not_returned" });
    // Also when the first lookup does not find it.
    expect((await w.app.granola.resume(ctx, id)).meetings).toEqual([]);
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "approved_once" });
    gone = false;
    w.source.meetings = MEETINGS;
    expect((await w.app.granola.resume(ctx, id)).meetings).toHaveLength(1);
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "delivered" });
  });
});

describe("denied meetings are not looked up", () => {
  it("skips a meeting that a rule denies without its folders", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("bot", "granola:*", "allow");
    w.app.rules.setOwnerRule("bot", M_TEAM, "deny");
    const ctx = w.ctxFor("bot");
    expect((await w.app.granola.getMeeting(ctx, { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE })).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
    expect(w.source.calls).toEqual(["list", "meta:m-none-2", "get:m-none-2", "list"]);
    w.source.calls = [];
    expect(await w.app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE })).toMatchObject({ status: "not_available", meetings: [] });
    expect(w.source.calls).toEqual([]);
    expect(last(w).items).toEqual([expect.objectContaining({ resource: M_TEAM, decision: "deny", outcome: "denied" })]);
  });

  it("skips a meeting that the owner denied, also after a rule allows it", async () => {
    const w = setup();
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola.getMeeting(ctx, { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE })).pending!.request_id;
    w.app.owner.decide(id, "deny", M_TEAM);
    w.app.owner.decide(id, "allow_once", M_NONE);
    w.app.rules.setOwnerRule("grok", TEAM, "allow");
    w.source.calls = [];
    expect((await w.app.granola.resume(ctx, id)).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
    expect(w.source.calls).toEqual(["list", "meta:m-none-2", "get:m-none-2", "list"]);
  });
});

describe("a failed read", () => {
  it.each(["listMeetings", "metadata"] as const)("opens no form, makes no request and tries no single meeting (%s)", async (read) => {
    for (const [error, status, note] of [[new UpstreamError("bad", 500), "upstream_error", "operation_failed"], [new UpstreamError("quota", 429, undefined, 2000), "rate_limited", "rate_limited_upstream"],
      [new GranolaPageError(), "upstream_error", "unreadable_response"]] as const) {
      const w = setup();
      w.app.rules.setOwnerRule("bot", M_NONE, "allow");
      const failing = vi.fn(async () => { throw error; });
      Object.assign(w.source, { [read]: failing });
      const approver = new FakeApprover("elicitation", allow());
      expect(await w.app.granola.getMeeting(w.ctxFor("bot", "client", approver), { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE })).toMatchObject({ status, meetings: [], pending: null });
      expect(failing).toHaveBeenCalledTimes(1);
      expect(approver.prompts).toEqual([]);
      expect(last(w)).toMatchObject({ note, request_id: null });
    }
  });

  it("of the notes delivers nothing, tries no single meeting and keeps the approval", async () => {
    const w = setup();
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola.getMeeting(ctx, { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE })).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    const real = w.source.getMeetings.bind(w.source);
    const failing = vi.fn(async () => { throw new UpstreamError("bad", 500); });
    w.source.getMeetings = failing;
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ status: "upstream_error", meetings: [] });
    expect(failing).toHaveBeenCalledTimes(1);
    w.source.getMeetings = real;
    expect((await w.app.granola.resume(ctx, id)).meetings).toHaveLength(2);
  });
});

describe("one request for one set of meetings", () => {
  it("stores the folders of the meetings of the question only, never changes them, and gives another set another ID", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", TEAM, "allow");
    const ctx = w.ctxFor("grok", "owner");
    const first = await w.app.granola.getMeeting(ctx, { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE });
    expect(first.meetings.map((m) => m.id)).toEqual(["m-team-1"]);
    const id = first.pending!.request_id, stored = payloadOf(w, id);
    expect(stored).toMatchObject({ version: 4, ids: ["m-team-1", "m-none-2"], folders: { [M_NONE]: [] } });
    expect(Object.keys(stored.folders)).toEqual([M_NONE]);
    w.source.meetings = changed("m-none-2", board);
    await w.app.granola.resume(ctx, id);
    expect(payloadOf(w, id)).toEqual(stored);
    const other = await w.app.granola.getMeeting(ctx, { ids: ["m-board-3"], purpose: PURPOSE });
    expect(other.pending!.request_id).not.toBe(id);
  });

  it("delivers under a list approval only the meetings that the owner was asked about", async () => {
    const w = setup();
    w.source.meetings = MEETINGS.slice(0, 2);
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola.listMeetings(ctx, list)).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    w.source.meetings = MEETINGS;
    expect((await w.app.granola.resume(ctx, id)).meetings.map((m) => m.id)).toEqual(["m-none-2", "m-team-1"]);
  });

  it("keeps the place of a pending meeting when a rule allows a newer one and the limit is 1", async () => {
    const w = setup();
    w.source.meetings = MEETINGS.slice(0, 1);
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola.listMeetings(ctx, { ...list, limit: 1 })).pending!.request_id;
    w.source.meetings = MEETINGS;
    w.app.rules.setOwnerRule("grok", M_NONE, "allow");
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: { request_id: id } });
    w.app.owner.decide(id, "allow_once");
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [{ id: "m-team-1" }], pending: null });
  });

  it("gives a free place to a new meeting that a rule allows, in the order by date", async () => {
    const w = setup();
    w.source.meetings = MEETINGS.slice(0, 1);
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola.listMeetings(ctx, { ...list, limit: 2 })).pending!.request_id;
    w.source.meetings = MEETINGS;
    w.app.rules.setOwnerRule("grok", M_NONE, "allow");
    w.app.owner.decide(id, "allow_once");
    expect((await w.app.granola.resume(ctx, id)).meetings.map((m) => m.id)).toEqual(["m-none-2", "m-team-1"]);
  });

  it("does not cover a meeting of the first answer whose rule asks now", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", M_TEAM, "allow");
    w.source.meetings = MEETINGS.slice(0, 2);
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola.listMeetings(ctx, list)).pending!.request_id;
    expect(payloadOf(w, id)).toMatchObject({ folders: { [M_NONE]: [] }, listed: [M_NONE, M_TEAM] });
    expect(Object.keys(payloadOf(w, id).folders)).toEqual([M_NONE]);
    w.app.rules.setOwnerRule("grok", M_TEAM, "ask");
    w.app.owner.decide(id, "allow_once");
    expect((await w.app.granola.resume(ctx, id)).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
  });

  it("does not cover it either when its rule changes during the check", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", M_TEAM, "allow");
    w.source.meetings = MEETINGS.slice(0, 2);
    let answer: (p: ApprovalPrompt) => ApprovalResult = () => ({ kind: "unanswered" }) as never;
    const ctx = w.ctxFor("grok", "client", new FakeApprover("elicitation", (p: ApprovalPrompt) => answer(p)));
    const id = (await w.app.granola.listMeetings(ctx, list)).pending!.request_id;
    answer = (p) => { w.app.rules.setOwnerRule("grok", M_TEAM, "ask"); return allow()(p); };
    expect((await w.app.granola.resume(ctx, id)).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
  });

  // The form of the first call can stay open for a long time. Its approval covers the rows of its question only, as in a later check.
  it.each(["ask", "deny"] as const)("does not cover a meeting whose rule changes to %s during the form of the first call", async (decision) => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", M_TEAM, "allow");
    w.source.meetings = MEETINGS.slice(0, 2);
    const ctx = w.ctxFor("grok", "client", new FakeApprover("elicitation", (p: ApprovalPrompt) => { w.app.rules.setOwnerRule("grok", M_TEAM, decision); return allow()(p); }));
    const answer = await w.app.granola.listMeetings(ctx, list);
    expect(ctx.approver.prompts).toHaveLength(1);
    expect(answer).toMatchObject({ status: "ok", pending: null });
    expect(answer.meetings.map((m) => m.id)).toEqual(["m-none-2"]);
    expect(last(w).items.filter((i) => i.outcome === "returned").map((i) => i.resource)).toEqual([M_NONE]);
    expect(last(w).items).toContainEqual(expect.objectContaining({ resource: M_TEAM, decision, outcome: decision === "ask" ? "not_returned" : "denied" }));
  });

  it.each(["ask", "deny"] as const)("does not cover a folder whose rule changes to %s during the form of the first call", async (decision) => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", TEAM, "allow");
    const ctx = w.ctxFor("grok", "client", new FakeApprover("elicitation", (p: ApprovalPrompt) => { w.app.rules.setOwnerRule("grok", TEAM, decision); return allow()(p); }));
    const answer = await w.app.granola.listFolders(ctx, { purpose: PURPOSE });
    expect(ctx.approver.prompts).toHaveLength(1);
    expect(answer).toMatchObject({ status: "ok", pending: null });
    expect(answer.folders.map((f) => f.id)).toEqual(["f-board"]);
    expect(last(w).items.filter((i) => i.outcome === "returned").map((i) => i.resource)).toEqual([BOARD]);
    expect(last(w).items).toContainEqual(expect.objectContaining({ resource: TEAM, decision, outcome: decision === "ask" ? "not_returned" : "denied" }));
  });

  it("gives the rows that a rule still allows and the rows of the question after the form of the first call", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", TEAM, "allow");
    w.source.meetings = MEETINGS.slice(0, 2);
    expect((await w.app.granola.listMeetings(w.ctxFor("grok", "client", new FakeApprover("elicitation", allow())), list)).meetings.map((m) => m.id)).toEqual(["m-none-2", "m-team-1"]);
  });

  it("stores the folder sets of a meeting that a rule allowed apart from the scope of the approval", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", TEAM, "allow");
    w.source.meetings = MEETINGS.slice(0, 2);
    const id = (await w.app.granola.listMeetings(w.ctxFor("grok", "owner"), list)).pending!.request_id;
    expect(payloadOf(w, id)).toMatchObject({ listed: [M_NONE, M_TEAM], listedSets: { [M_TEAM]: [["f-team"]] } });
    expect(payloadOf(w, id).folders).toEqual({ [M_NONE]: [] });
  });

  it("closes a list approval when none of its meetings is there", async () => {
    const w = setup();
    w.source.meetings = MEETINGS.slice(0, 1);
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola.listMeetings(ctx, list)).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    w.source.meetings = MEETINGS.slice(1);
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: null });
  });

  it("closes a list approval when a meeting that a rule allows replaces the one of the question", async () => {
    const w = setup();
    w.source.meetings = MEETINGS.slice(0, 1);
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola.listMeetings(ctx, list)).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    w.source.meetings = MEETINGS.slice(1, 2);
    w.app.rules.setOwnerRule("grok", M_NONE, "allow");
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ status: "ok", meetings: [{ id: "m-none-2" }], pending: null });
    expect(Object.values(statesOf(w, id))).toEqual(["denied"]);
  });

  it("closes a list approval when only a meeting that a rule allowed in the first answer is left", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", M_NONE, "allow");
    w.source.meetings = MEETINGS.slice(0, 2);
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola.listMeetings(ctx, list)).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    w.source.meetings = MEETINGS.slice(1, 2);
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [{ id: "m-none-2" }], pending: null });
    expect(Object.values(statesOf(w, id))).toEqual(["denied"]);
  });

  it("keeps the owner's answer in the audit entry when the same call closes the approval of a replaced meeting", async () => {
    const w = setup();
    w.source.meetings = MEETINGS.slice(0, 1);
    const ctx = w.ctxFor("grok", "client", undefined, true);
    const id = (await w.app.granola.listMeetings(ctx, list)).pending!.request_id;
    w.source.meetings = MEETINGS.slice(1, 2);
    w.app.rules.setOwnerRule("grok", M_NONE, "allow");
    expect(await w.app.granola.resume(ctx, id, "allow_once")).toMatchObject({ meetings: [{ id: "m-none-2" }], pending: null });
    expect(Object.values(statesOf(w, id))).toEqual(["denied"]);
    expect(last(w).items).toContainEqual(expect.objectContaining({ resource: "granola:meetings", approval: "allow_once" }));
  });
});

describe("the folder names of a question", () => {
  it("come from the list when the metadata does not name the folders", async () => {
    const w = setup();
    listGives(w.source, MEETINGS);
    w.source.meetings = changed("m-team-1", { folders: null });
    const approver = new FakeApprover("elicitation", deny);
    await w.app.granola.getMeeting(w.ctxFor("bot", "client", approver), { ids: ["m-team-1"], purpose: PURPOSE });
    expect(approver.prompts[0]!.items[0]!.description).toContain("folder Team");
  });
});

describe("the owner queue", () => {
  it("lets a new folder deny defeat an approval of a meeting with unknown folders", async () => {
    const w = setup();
    w.source.meetings = changed("m-team-1", { folders: null });
    const id = (await w.app.granola.getMeeting(w.ctxFor("grok", "owner"), { ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
    expect(payloadOf(w, id).folders).toEqual({ [M_TEAM]: null });
    w.app.rules.setOwnerRule("grok", BOARD, "deny");
    expect(w.app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 1 });
  });

  /** The request as the version before stored it: every row in `folders`, and [] for unknown folders. */
  function old(w: World, id: string) {
    w.app.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?")
      .run(JSON.stringify({ warden_payload: 1, connector: "granola", version: 3, payload: { ...payloadOf(w, id), version: 3, folders: { [M_TEAM]: [] } } }), id);
  }

  it("reads an empty folder list of an old request as unknown", async () => {
    const w = setup();
    const ctx = w.ctxFor("grok", "owner");
    const ids = [];
    for (let n = 0; n < 2; n++) ids.push((await w.app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id);
    for (const id of ids) old(w, id);
    w.app.owner.decide(ids[0]!, "allow_once");
    expect((await w.app.granola.resume(ctx, ids[0]!)).meetings).toHaveLength(1);
    w.app.rules.setOwnerRule("grok", BOARD, "deny");
    expect(w.app.owner.decide(ids[1]!, "allow_once")).toEqual({ changed: 1, denied: 1 });
  });

  it("can only deny an old list request, because its approval has no exact scope", async () => {
    const w = setup();
    const id = (await w.app.granola.listMeetings(w.ctxFor("grok", "owner"), list)).pending!.request_id;
    old(w, id);
    expect(() => w.app.owner.decide(id, "allow_once")).toThrow("The owner can only deny it");
    expect(w.app.owner.decide(id, "deny")).toMatchObject({ denied: 1 });
  });
});

const READS = ["getMeeting", "getTranscript"] as const;
const team = { folders: [{ id: "f-team", name: "Team" }] };
const contentReads = (source: MemorySource) => source.calls.filter((c) => /^(meta|get|transcript):/.test(c));

describe("a request keeps every folder set that its call saw", () => {
  /** The list names Board and the metadata names Team. */
  async function twoSets(tool: (typeof READS)[number]) {
    const w = setup();
    listGives(w.source, changed("m-team-1", board));
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola[tool](ctx, { id: "m-team-1", ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
    return { w, ctx, id };
  }

  it.each(READS)("lets a deny on a folder that only the list named defeat the owner's allow (%s)", async (tool) => {
    const { w, ctx, id } = await twoSets(tool);
    expect(payloadOf(w, id).folderSets).toEqual({ [M_TEAM]: [["f-team"], ["f-board"]] });
    w.app.rules.setOwnerRule("grok", BOARD, "deny");
    expect(w.app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 1 });
    listGives(w.source, changed("m-team-1", team));
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: null });
  });

  it.each(READS)("denies an approved request by a stored folder that no later read names (%s)", async (tool) => {
    const { w, ctx, id } = await twoSets(tool);
    expect(w.app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
    w.app.rules.setOwnerRule("grok", BOARD, "deny");
    listGives(w.source, changed("m-team-1", team));
    w.source.calls = [];
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: null });
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "denied" });
    expect(contentReads(w.source)).toEqual([]);
    expect(last(w).items).toEqual([expect.objectContaining({ resource: M_TEAM, decision: "deny", outcome: "denied" })]);
  });

  it.each([["getMeeting", "getMeetings"], ["getTranscript", "transcript"]] as const)("denies by a stored folder when its rule arrives during the read (%s)", async (tool, read) => {
    const { w, ctx, id } = await twoSets(tool);
    w.app.owner.decide(id, "allow_once");
    listGives(w.source, changed("m-team-1", team));
    after(w.source, read, () => { w.app.rules.setOwnerRule("grok", BOARD, "deny"); });
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: null });
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "denied" });
  });

  it.each(READS)("delivers after the approval when no rule denies a stored folder (%s)", async (tool) => {
    const { w, ctx, id } = await twoSets(tool);
    w.app.owner.decide(id, "allow_once");
    expect((await w.app.granola.resume(ctx, id)).meetings).toHaveLength(1);
  });

  it("counts them for a list approval too", async () => {
    const w = setup();
    listGives(w.source, changed("m-team-1", { folders: null, partialFolders: ["f-board"] }));
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola.listMeetings(ctx, list)).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    w.app.rules.setOwnerRule("grok", BOARD, "deny");
    listGives(w.source, changed("m-team-1", team));
    expect((await w.app.granola.resume(ctx, id)).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
  });
});

describe("a folder denial of the list", () => {
  /** An approved request for a meeting in Team. */
  async function approvedTeam(tool: (typeof READS)[number]) {
    const w = setup();
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola[tool](ctx, { id: "m-team-1", ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    return { w, ctx, id };
  }

  it("stops the metadata lookup of that meeting only", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("bot", "granola:*", "allow");
    w.app.rules.setOwnerRule("bot", BOARD, "deny");
    const r = await w.app.granola.getMeeting(w.ctxFor("bot"), { ids: ["m-board-3", "m-none-2"], purpose: PURPOSE });
    expect(r.meetings.map((m) => m.id)).toEqual(["m-none-2"]);
    expect(w.source.calls).toEqual(["list", "meta:m-none-2", "get:m-none-2", "list"]);
  });

  it.each(READS)("closes the approval without a metadata lookup, also when the metadata would omit the meeting (%s)", async (tool) => {
    const { w, ctx, id } = await approvedTeam(tool);
    w.app.rules.setOwnerRule("grok", BOARD, "deny");
    listGives(w.source, changed("m-team-1", board));
    w.source.meetings = [];
    w.source.calls = [];
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ status: "not_available", meetings: [], pending: null });
    expect(w.source.calls).toEqual(["list"]);
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "denied" });
    expect(last(w).items).toEqual([expect.objectContaining({ resource: M_TEAM, decision: "deny", outcome: "denied" })]);
  });

  it.each(READS)("closes the approval when the metadata omits the meeting and the rule arrives during that read (%s)", async (tool) => {
    const { w, ctx, id } = await approvedTeam(tool);
    listGives(w.source, changed("m-team-1", board));
    w.source.meetings = [];
    after(w.source, "metadata", () => { w.app.rules.setOwnerRule("grok", BOARD, "deny"); });
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: null });
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "denied" });
    expect(last(w).items).toEqual([expect.objectContaining({ resource: M_TEAM, decision: "deny", outcome: "denied" })]);
  });

  it.each(READS)("closes the approval without a metadata lookup when an allow replaces the deny during the list read (%s)", async (tool) => {
    const { w, ctx, id } = await approvedTeam(tool);
    w.app.rules.setOwnerRule("grok", BOARD, "deny", "*");
    listGives(w.source, changed("m-team-1", board));
    after(w.source, "listMeetings", () => { w.app.rules.setOwnerRule("grok", BOARD, "allow", "*"); });
    w.source.meetings = [];
    w.source.calls = [];
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ status: "not_available", meetings: [], pending: null });
    expect(w.source.calls).toEqual(["list"]);
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "denied" });
    expect(last(w).items).toEqual([expect.objectContaining({ resource: M_TEAM, decision: "deny", outcome: "denied" })]);
  });

  it.each(READS)("keeps the approval when the list does not name the folders and the metadata omits the meeting (%s)", async (tool) => {
    const { w, ctx, id } = await approvedTeam(tool);
    w.app.rules.setOwnerRule("grok", BOARD, "deny");
    listGives(w.source, changed("m-team-1", { folders: null }));
    w.source.meetings = [];
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: { request_id: id } });
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "approved_once" });
  });
});

describe("an allow that arrives during the metadata lookup", () => {
  const input = { id: "m-team-1", ids: ["m-team-1"], purpose: PURPOSE };
  const textReads = (source: MemorySource) => source.calls.filter((c) => /^(get|transcript):/.test(c));

  it.each(READS)("leaves a pending approval pending and returns nothing (%s)", async (tool) => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", TEAM, "ask", "*");
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola[tool](ctx, input)).pending!.request_id;
    after(w.source, "metadata", () => { w.app.rules.setOwnerRule("grok", TEAM, "allow", "*"); });
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [], pending: { request_id: id } });
    expect(textReads(w.source)).toEqual([]);
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "pending" });
    expect(last(w).items).toEqual([expect.objectContaining({ resource: M_TEAM, decision: "ask", outcome: "pending" })]);
    // The next call starts with the new rule.
    expect((await w.app.granola[tool](ctx, input)).meetings).toHaveLength(1);
  });

  it.each(READS)("does not open the question of a first call when only the metadata names the folder (%s)", async (tool) => {
    const w = setup();
    listGives(w.source, changed("m-team-1", { folders: null }));
    w.app.rules.setOwnerRule("grok", TEAM, "ask", "*");
    after(w.source, "metadata", () => { w.app.rules.setOwnerRule("grok", TEAM, "allow", "*"); });
    expect(await w.app.granola[tool](w.ctxFor("grok", "owner"), input)).toMatchObject({ meetings: [], pending: { request_id: expect.any(String) } });
    expect(textReads(w.source)).toEqual([]);
  });

  it.each(READS)("does not replace an ask that arrived during the list read (%s)", async (tool) => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", TEAM, "allow", "*");
    after(w.source, "listMeetings", () => { w.app.rules.setOwnerRule("grok", TEAM, "ask", "*"); });
    after(w.source, "metadata", () => { w.app.rules.setOwnerRule("grok", TEAM, "allow", "*"); });
    expect(await w.app.granola[tool](w.ctxFor("grok", "owner"), input)).toMatchObject({ meetings: [], pending: { request_id: expect.any(String) } });
    expect(textReads(w.source)).toEqual([]);
  });

  it.each(READS)("still delivers under an approval of the owner (%s)", async (tool) => {
    const w = setup();
    w.app.rules.setOwnerRule("grok", TEAM, "ask", "*");
    const ctx = w.ctxFor("grok", "owner");
    const id = (await w.app.granola[tool](ctx, input)).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    after(w.source, "metadata", () => { w.app.rules.setOwnerRule("grok", TEAM, "allow", "*"); });
    expect((await w.app.granola.resume(ctx, id)).meetings).toHaveLength(1);
    expect(statesOf(w, id)).toEqual({ [M_TEAM]: "delivered" });
  });
});

describe("a folder that only the last read names", () => {
  const input = { id: "m-team-1", ids: ["m-team-1"], purpose: PURPOSE };
  /** Team is allowed. Board has the given rule. */
  function teamAllowed(boardRule: "allow" | "ask" | "deny") {
    const w = setup();
    w.app.rules.setOwnerRule("grok", TEAM, "allow", "*");
    w.app.rules.setOwnerRule("grok", BOARD, boardRule, "*");
    return w;
  }
  const setBoard = (w: World, decision: "allow" | "ask") => w.app.rules.setOwnerRule("grok", BOARD, decision, "*");
  const CONTENT_READ = { getMeeting: "getMeetings", getTranscript: "transcript" } as const;
  /** The meeting is in Board from the end of the first metadata read. */
  const moveToBoard = (w: World) => after(w.source, "metadata", () => { w.source.meetings = changed("m-team-1", board); });

  describe.each(READS)("%s", (tool) => {
    it.each(["listMeetings", "metadata", CONTENT_READ[tool]] as const)("is not opened by an allow that arrives during %s", async (read) => {
      for (const rule of ["ask", "deny"] as const) {
        const w = teamAllowed(rule);
        moveToBoard(w);
        after(w.source, read, () => { setBoard(w, "allow"); });
        expect(await w.app.granola[tool](w.ctxFor("grok", "owner"), input)).toMatchObject({ status: "not_available", meetings: [] });
        // The content read ran, so the last read is what stopped the meeting.
        expect(w.source.calls.some((c) => /^(get|transcript):/.test(c))).toBe(true);
        expect(last(w).items).toEqual([expect.objectContaining({ resource: M_TEAM, decision: rule, outcome: rule === "ask" ? "not_returned" : "denied" })]);
      }
    });

    it("is still withheld when no rule changes, and delivered when Board was always allowed", async () => {
      const asked = teamAllowed("ask"), open = teamAllowed("allow");
      for (const w of [asked, open]) moveToBoard(w);
      expect((await asked.app.granola[tool](asked.ctxFor("grok", "owner"), input)).meetings).toEqual([]);
      expect((await open.app.granola[tool](open.ctxFor("grok", "owner"), input)).meetings).toHaveLength(1);
    });
  });

  it("counts an ask that was there only between the form and the content read", async () => {
    const w = teamAllowed("allow");
    moveToBoard(w);
    const approver = new FakeApprover("elicitation", (p) => { setBoard(w, "ask"); return allow()(p); });
    after(w.source, "getMeetings", () => { setBoard(w, "allow"); });
    const r = await w.app.granola.getMeeting(w.ctxFor("grok", "client", approver), { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE });
    expect(r.meetings.map((m) => m.id)).toEqual(["m-none-2"]);
  });

  it("keeps its private notes when their allow arrives during the call", async () => {
    const w = teamAllowed("allow");
    w.app.rules.setOwnerRule("grok", TEAM, "allow", "private_notes");
    w.app.rules.setOwnerRule("grok", BOARD, "deny", "private_notes");
    moveToBoard(w);
    after(w.source, "listMeetings", () => { w.app.rules.setOwnerRule("grok", BOARD, "allow", "private_notes"); });
    const r = await w.app.granola.getMeeting(w.ctxFor("grok"), input);
    expect(r.meetings).toHaveLength(1);
    expect(r.meetings[0]).not.toHaveProperty("private_notes");
  });
});

it("reads the rules a fixed number of times for any number of meetings", async () => {
  const count = async (meetings: number) => {
    const w = setup();
    w.source.meetings = Array.from({ length: meetings }, (_, n) => ({ ...MEETINGS[0]!, id: `m${n}`, folders: null }));
    w.app.rules.setOwnerRule("bot", "granola:*", "allow");
    const lists = vi.spyOn(w.app.rules, "list"), finds = vi.spyOn(w.app.rules, "find");
    await w.app.granola.listMeetings(w.ctxFor("bot"), { ...list, limit: 500 });
    return [lists.mock.calls.length, finds.mock.calls.length];
  };
  expect(await count(5)).toEqual(await count(300));
  expect((await count(5))[1]).toBe(0);
});

// HAR-64: the reader took these responses as the whole folder list, and the notes went out next to a deny on a folder that they do not name.
describe("a response with a folder list that is not whole", () => {
  const meeting = (folders: string, attributes = "") =>
    `<meetings_data><meeting id="m-team-1" title="Q3 planning" date="Oct 3, 2026 2:00 PM UTC"${attributes}>${folders}<summary>Roadmap agreed for Q3.</summary></meeting></meetings_data>`;
  const json = (extra: object) => ({ meetings: [{ id: "m-team-1", title: "Q3 planning", folders: [{ id: "f-team", name: "Team" }], summary: "Roadmap agreed for Q3.", ...extra }] });
  const team = '<folder id="f-team" title="Team"/>';

  it.each([
    ["folders_complete: false in JSON", json({ folders_complete: false })], ["a folder_count that is too high in JSON", json({ folder_count: 2 })],
    ["folders_complete=false in text", { text: meeting(`<folders>${team}</folders>`, ' folders_complete="false"') }],
    ["a count that is too high in text", { text: meeting(`<folders count="2">${team}</folders>`) }],
    ["a folder without an ID in JSON", json({ folders: [{ id: "f-team", name: "Team" }, { name: "Board" }] })],
    ["a folder without an ID in text", { text: meeting(`<folders>${team}<folder title="Board"/></folders>`) }],
  ])("gives nothing under a deny on another folder: %s", async (_name, response) => {
    const w = setup();
    const read = async () => { w.source.calls.push("read"); return parseMeetings(response); };
    Object.assign(w.source, { listMeetings: read, metadata: read, getMeetings: read });
    w.app.rules.setOwnerRule("bot", "granola:*", "allow");
    w.app.rules.setOwnerRule("bot", BOARD, "deny");
    const r = await w.app.granola.getMeeting(w.ctxFor("bot"), { ids: ["m-team-1"], purpose: PURPOSE });
    expect(r).toMatchObject({ meetings: [], pending: null });
    expect(JSON.stringify(r)).not.toContain("Roadmap agreed");
    expect(w.source.calls).toContain("read");
  });
});

describe("private notes inside a transcript", () => {
  const SECRET = "Fictional secret";
  /** The real source and parser. Granola gives these transcript pages, one for each call. */
  async function read(...pages: Array<Record<string, unknown>>) {
    const fingerprint = { tools: Object.fromEntries(GRANOLA_ALLOWLIST.map((t) => [t, "h"])) };
    const meetings = MEETINGS.map((m) => ({ id: m.id, title: m.title, date: m.at, folders: m.folders }));
    const sent: unknown[] = [];
    const session = { fingerprint: async () => fingerprint, call: async (tool: string, args: Record<string, unknown>) => {
      if (tool !== "get_meeting_transcript") return { meetings: tool === "get_meetings" ? meetings.filter((m) => (args.meeting_ids as string[]).includes(m.id)) : meetings };
      sent.push(args.offset);
      return pages[sent.length - 1]!;
    } };
    const source = new GranolaMcpSource({ upstream: { url: "http://127.0.0.1", session: (work: (s: unknown) => unknown) => work(session) } as never,
      vault: { load: () => ({ fingerprint }), acceptTools: async () => undefined } as never, cacheMs: 180_000 });
    const app = buildApp(testConfig(""), tempDb(), new StubResolver(), undefined, { granolaSource: source });
    app.rules.setOwnerRule("bot", TEAM, "allow", "transcript");
    app.rules.setOwnerRule("bot", TEAM, "deny", "private_notes");
    const { agent, token } = app.agents.add("bot", { approvalMode: "client", chatApproval: false });
    const approver = new FakeApprover("elicitation", deny);
    const ctx = { agent, approver, isAuthorized: () => app.agents.verify(token)?.id === "bot" } as never;
    const reply = await app.granola.getTranscript(ctx, { id: "m-team-1", purpose: PURPOSE });
    expect(approver.prompts).toHaveLength(0);
    return { app, reply, sent };
  }
  const xml = (body: string, next?: number) => ({ text: `<transcript${next ? ` truncated="true" next_offset="${next}"` : ""}>${body}</transcript>` });

  it.each<[string, Array<Record<string, unknown>>]>([
    ["an XML element", [xml(`Ana: hi <private_notes>${SECRET}</private_notes>`)]],
    ["an escaped XML element", [xml(`Ana: hi &lt;private_notes&gt;${SECRET}&lt;/private_notes&gt;`)]],
    ["a JSON string", [{ transcript: `<private_notes>${SECRET}</private_notes>` }]],
    ["JSON text", [{ text: JSON.stringify({ transcript: `<my_notes>${SECRET}</my_notes>` }) }]],
    ["a list of lines", [{ transcript: [{ speaker: "Ana", text: `<user_notes>${SECRET}</user_notes>` }] }]],
    ["an element next to the transcript", [{ text: `<private_notes>${SECRET}</private_notes><transcript>Ana: hi</transcript>` }]],
    ["a later JSON page", [{ transcript: "Ana: hi ", next_offset: 8 }, { transcript: `<private_notes>${SECRET}</private_notes>` }]],
    ["a later XML page", [xml("Ana: hi ", 8), xml(`&lt;private_notes&gt;${SECRET}`)]],
    ["a later page of lines", [{ transcript: ["Ana: hi"], next_offset: 7 }, { transcript: ["Bo: ok"], next_offset: 14 }, { transcript: [`<private_notes>${SECRET}</private_notes>`] }]],
    ["a tag that two JSON pages split", [{ transcript: "Ana: hi <priv", next_offset: 13 }, { transcript: `ate_notes>${SECRET}` }]],
    ["a tag that three pages split", [{ transcript: "<", next_offset: 1 }, { transcript: "my_no", next_offset: 6 }, { transcript: `tes>${SECRET}` }]],
    ["an escape that two XML pages split", [xml("Ana: hi &l", 10), xml(`t;private_notes&gt;${SECRET}`)]],
    ["a JSON field after a word that two pages split", [{ transcript: 'Ana: hi "private_no', next_offset: 19 }, { transcript: `tes": "${SECRET}"` }]],
    ["a JSON field that two pages split", [{ transcript: '{"private_', next_offset: 10 }, { transcript: `notes": "${SECRET}"}` }]],
  ])("never leave under a transcript allow rule and a private_notes deny rule: %s", async (_name, pages) => {
    const { app, reply, sent } = await read(...pages);
    expect(sent).toHaveLength(pages.length);
    expect(JSON.stringify(reply)).not.toContain(SECRET);
    expect(reply).toMatchObject({ status: "upstream_error", meetings: [] });
    const audit = app.audit.tail(1)[0]!.entry;
    expect(audit).toMatchObject({ tool: "granola_get_transcript", note: "unreadable_response" });
    expect(JSON.stringify(audit)).not.toContain(SECRET);
  });

  it.each<[string, Array<Record<string, unknown>>, string]>([
    ["JSON pages", [{ transcript: "Ana: 1 < 2, ", next_offset: 12 }, { transcript: "<b>my_notes</b> > 3?" }], "Ana: 1 < 2, <b>my_notes</b> > 3?"],
    ["XML pages", [xml("Ana: Q&amp;A, ", 10), xml("a &lt; b &gt; c.")], "Ana: Q&A, a < b > c."],
    ["a field name that people say", [{ transcript: 'Ana: Rename "private_', next_offset: 21 }, { transcript: 'notes": use "notes" instead.' }], 'Ana: Rename "private_notes": use "notes" instead.'],
    ["pages of lines", [{ transcript: ["Ana: private notes?"], next_offset: 19 }, { transcript: [{ speaker: "Bo", text: "No." }] }], "Ana: private notes?\nBo: No."],
  ])("do not stop an ordinary transcript: %s", async (_name, pages, transcript) => {
    expect((await read(...pages)).reply).toMatchObject({ status: "ok", meetings: [{ id: "m-team-1", transcript }] });
  });
});
