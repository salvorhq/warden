import { describe, expect, it } from "vitest";
import { buildApp, type App } from "../src/app.js";
import type { CallContext } from "../src/core.js";
import { GranolaBlockedError } from "../src/granola/source.js";
import { UpstreamError } from "../src/upstream/mcp.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";
import { MemorySource } from "./helpers/fake-granola.js";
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
