import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { CallContext } from "../src/core.js";
import type { Decision } from "../src/types.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";
import { MEETINGS, MemorySource } from "./helpers/fake-granola.js";
import { MemoryNotionSource, ROADMAP } from "./helpers/fake-notion.js";

/**
 * Hosted Warden replaces methods on the policy instances of a context, and it wraps the `commit` of a call. It makes decisions
 * stricter there, and it knows each decision by its object. So each decision of a flow must come from the methods of the live
 * instance, also when the flow decides by a snapshot of the rules, and `commit` must get the list of these decisions.
 */
const PURPOSE = "Prepare a fictional project update";
const DENY: Decision = { kind: "deny", ruleSource: "default", reason: "rule: deny (the wrapper)" };

function setup() {
  const granola = new MemorySource();
  const app = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { granolaSource: granola, notionSource: new MemoryNotionSource() });
  const ctxFor = (id: string): CallContext => {
    const { agent, token } = app.agents.add(id, { approvalMode: "owner" });
    return { agent, approver: new FakeApprover("elicitation"), isAuthorized: () => app.agents.verify(token)?.id === id };
  };
  const ctx = ctxFor("bot");
  app.rules.setOwnerRule("bot", "granola:*", "allow");
  app.rules.setOwnerRule("bot", "granola:*", "allow", "digest");
  app.rules.setOwnerRule("bot", "notion:*", "allow");
  /** Each result of a delivery transaction's `current`, as a wrapper of the call sees it. */
  const committed: unknown[] = [];
  const run = app.lifecycle.run.bind(app.lifecycle);
  app.lifecycle.run = (c, connector, opening, stages) => run(c, connector, opening, { ...stages, work: (call) => {
    const commit = call.commit.bind(call);
    call.commit = (current, record) => commit(() => { const fresh = current(); committed.push(fresh); return fresh; }, record);
    return stages.work(call);
  } });
  return { app, ctx, ctxFor, granola, committed };
}
type World = ReturnType<typeof setup>;
const granolaCalls: Array<[string, "meeting" | "folder" | "digest", (w: World) => Promise<unknown>]> = [
  ["a meeting", "meeting", (w) => w.app.granola.getMeeting(w.ctx, { ids: ["m-team-1"], purpose: PURPOSE })],
  ["a transcript", "meeting", (w) => w.app.granola.getTranscript(w.ctx, { id: "m-team-1", purpose: PURPOSE })],
  ["the meeting list", "meeting", (w) => w.app.granola.listMeetings(w.ctx, { purpose: PURPOSE, limit: 20 })],
  ["the folder list", "folder", (w) => w.app.granola.listFolders(w.ctx, { purpose: PURPOSE })],
  ["an answer", "digest", (w) => w.app.granola.ask(w.ctx, { question: "What is new?", purpose: PURPOSE })],
];
const notionCalls: Array<[string, "read" | "people", (w: World) => Promise<unknown>]> = [
  ["a search", "read", (w) => w.app.notion.run(w.ctx, { purpose: PURPOSE }, { tool: "notion_search", query: "roadmap", limit: 10 })],
  ["a page", "read", (w) => w.app.notion.run(w.ctx, { purpose: PURPOSE }, { tool: "notion_fetch", id: ROADMAP })],
  ["the people", "people", (w) => w.app.notion.run(w.ctx, { purpose: PURPOSE }, { tool: "notion_get_users", query: null })],
];
const policyOf = (w: World, method: string) => (["read", "people"].includes(method) ? w.app.notionPolicy : w.app.granolaPolicy) as unknown as Record<string, (...args: unknown[]) => Decision>;
const EMPTY = { meetings: [], folders: [], answer: null };
const NOTHING = { results: [], page: null, people: [] };

describe("a method that a wrapper replaced on the policy instance", () => {
  it.each([...granolaCalls, ...notionCalls])("decides %s", async (_name, method, call) => {
    const w = setup();
    policyOf(w, method)[method] = () => DENY;
    expect(await call(w)).toMatchObject(["read", "people"].includes(method) ? NOTHING : EMPTY);
  });

  it.each([...granolaCalls, ...notionCalls])("gives its own decision objects to the delivery transaction of %s", async (_name, method, call) => {
    const w = setup();
    const known = new WeakSet<Decision>();
    const policy = policyOf(w, method), real = policy[method]!.bind(policy);
    policy[method] = (...args) => { const d = { ...real(...args) }; known.add(d); return d; };
    await call(w);
    expect(w.committed).toHaveLength(1);
    const fresh = w.committed[0] as Decision[];
    expect(Array.isArray(fresh)).toBe(true);
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.every((d) => known.has(d))).toBe(true);
  });

  it("decides about the private notes", async () => {
    const w = setup();
    w.app.rules.setOwnerRule("bot", "granola:folder:f-team", "allow", "private_notes");
    const read = async () => (await w.app.granola.getMeeting(w.ctx, { ids: ["m-team-1"], purpose: PURPOSE })).meetings[0];
    expect(await read()).toHaveProperty("private_notes");
    const real = w.app.granolaPolicy.meeting.bind(w.app.granolaPolicy);
    w.app.granolaPolicy.meeting = (agent, op, id, folders) => (op === "private_notes" ? DENY : real(agent, op, id, folders));
    const meeting = await read();
    expect(meeting).toMatchObject({ id: "m-team-1" });
    expect(meeting).not.toHaveProperty("private_notes");
  });

  it("gets null for unknown folders", async () => {
    const w = setup();
    w.granola.meetings = MEETINGS.map((m) => (m.id === "m-team-1" ? { ...m, folders: null } : m));
    const seen: unknown[] = [];
    const real = w.app.granolaPolicy.meeting.bind(w.app.granolaPolicy);
    w.app.granolaPolicy.meeting = (agent, op, id, folders) => { if (id === "m-team-1") seen.push(folders); return real(agent, op, id, folders); };
    await w.app.granola.listMeetings(w.ctx, { purpose: PURPOSE, limit: 20 });
    expect(new Set(seen)).toEqual(new Set([null]));
  });

  it("decides the answer of the owner", async () => {
    const w = setup();
    const meeting = (await w.app.granola.getMeeting(w.ctxFor("asker"), { ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
    w.app.granolaPolicy.meeting = () => DENY;
    expect(w.app.owner.decide(meeting, "allow_once")).toEqual({ changed: 1, denied: 1 });
  });
});

describe("a stored request", () => {
  // Hosted Warden stores no title, name or folder of a meeting: it replaces the description when the core creates the request.
  it("keeps the words that a wrapper of the store wrote, in the form, the answer and a later check", async () => {
    const w = setup();
    const create = w.app.pending.create.bind(w.app.pending);
    w.app.pending.create = (input, ttlHours) => create({ ...input, items: input.items.map((item) => ({ ...item, description: "The stored words" })) }, ttlHours);
    const { agent } = w.app.agents.add("asker", { approvalMode: "client" });
    const approver = new FakeApprover("elicitation");
    const ctx = { ...w.ctxFor("other"), agent, approver, isAuthorized: () => true };
    const first = await w.app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE });
    const later = await w.app.granola.resume(ctx, first.pending!.request_id);
    for (const answer of [first, later]) {
      expect(answer.pending!.items).toEqual(["The stored words"]);
      expect(JSON.stringify(answer)).not.toMatch(/Q3 planning|Ana Example|Team/);
    }
    expect(approver.prompts.map((p) => p.items.map((i) => i.description))).toEqual([["The stored words"], ["The stored words"]]);
  });

  // Hosted Warden can hold back the first answer, and then a check gives the meetings that a rule allows.
  it("keeps the meetings that a rule allows, and its approval covers only the meetings of the question", async () => {
    const w = setup();
    const ctx = w.ctxFor("asker");
    w.app.rules.setOwnerRule("asker", "granola:meeting:m-team-1", "allow");
    const id = (await w.app.granola.getMeeting(ctx, { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE })).pending!.request_id;
    expect(w.app.pending.get(id)!.payload!.payload).toMatchObject({ ids: ["m-team-1", "m-none-2"], folders: { "granola:meeting:m-none-2": [] } });
    w.app.owner.decide(id, "allow_once");
    // Without its rule, the first meeting needs its own question.
    w.app.rules.setOwnerRule("asker", "granola:meeting:m-team-1", "ask");
    expect((await w.app.granola.resume(ctx, id)).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
    const next = (await w.app.granola.getMeeting(ctx, { ids: ["m-none-2"], purpose: PURPOSE })).pending!.request_id;
    expect(next).not.toBe(id);
  });

  it("gives a meeting that a rule allows to a check before the approval", async () => {
    const w = setup();
    const ctx = w.ctxFor("asker");
    w.app.rules.setOwnerRule("asker", "granola:meeting:m-team-1", "allow");
    const id = (await w.app.granola.getMeeting(ctx, { ids: ["m-team-1", "m-none-2"], purpose: PURPOSE })).pending!.request_id;
    expect(await w.app.granola.resume(ctx, id)).toMatchObject({ meetings: [{ id: "m-team-1" }], pending: { request_id: id } });
  });
});

/**
 * The delivery control of hosted Warden (hosted-pending.ts, deliverOnce), without the parts that these tests do not need. In a check, an allow for an
 * item that has an answer becomes an ask, so the row leaves by the approval. The strictest decision of a row in the call counts. An item that waits is
 * closed when the rules allow all its rows, and held back as a whole when they do not.
 */
function deliverOnce(app: World["app"]) {
  let checked: string | undefined;
  const asks: string[] = [];
  const history = new Map<string, Decision["kind"]>();
  const rows = new WeakMap<Decision, { item: string; kind: Decision["kind"] }>();
  const strictness = { allow: 0, ask: 1, deny: 2 };
  const stateOf = (item: string) => app.pending.peek(checked!)?.items.find((i) => i.resource === item)?.state;
  const decide = (byRule: Decision, uri: string, item: string): Decision => {
    if (checked === undefined) return byRule;
    const state = stateOf(item);
    const decision: Decision = byRule.kind === "allow" && state !== undefined && state !== "pending" ? { ...byRule, kind: "ask", reason: "approval" } : { ...byRule };
    if (byRule.kind === "ask") asks.push(uri);
    const past = history.get(uri) ?? "allow", kind = strictness[past] >= strictness[decision.kind] ? past : decision.kind;
    history.set(uri, kind);
    rows.set(decision, { item, kind });
    return decision;
  };
  const policy = app.granolaPolicy, meeting = policy.meeting.bind(policy), folder = policy.folder.bind(policy);
  policy.meeting = (agent, op, id, folders) => {
    const byRule = meeting(agent, op, id, folders), uri = `granola:meeting:${id}`;
    return op === "private_notes" ? byRule : decide(byRule, uri, op === "search" ? "granola:meetings" : uri);
  };
  policy.folder = (agent, id) => decide(folder(agent, id), `granola:folder:${id}`, "granola:folders");
  const run = app.lifecycle.run.bind(app.lifecycle);
  app.lifecycle.run = (c, connector, opening, stages) => run(c, connector, opening, { ...stages, work: (call) => {
    const commit = call.commit.bind(call);
    call.commit = (current, record) => {
      if (checked === undefined) return commit(current, record);
      let close: string[] = [];
      return commit(() => {
        const fresh = current() as Decision[];
        const all = fresh.flatMap((d) => rows.get(d) ?? []).filter((r) => r.kind !== "deny");
        const waiting = [...new Set(all.map((r) => r.item))].filter((item) => stateOf(item) === "pending");
        close = waiting.filter((item) => all.every((r) => r.item !== item || r.kind === "allow"));
        const hold = waiting.filter((item) => !close.includes(item));
        return fresh.map((d) => (d.kind === "allow" && hold.includes(rows.get(d)?.item ?? "") ? { ...d, kind: "ask", reason: "approval" } : d)) as never;
      }, (ledger, fresh) => {
        ledger.answer(Object.fromEntries(close.map((item) => [item, "allow_once" as const])));
        ledger.claim(close);
        return record(ledger, fresh);
      });
    };
    return stages.work(call);
  } });
  return {
    asks,
    check: (ctx: CallContext, id: string) => { checked = id; asks.length = 0; history.clear(); return app.granola.resume(ctx, id); },
    state: () => app.pending.peek(checked!)!.items.map((i) => i.state),
  };
}

describe("the delivery control of hosted Warden", () => {
  const TEAM_1 = "granola:meeting:m-team-1", NONE_2 = "granola:meeting:m-none-2";
  async function listed(limit = 20) {
    const w = setup(), ctx = w.ctxFor("asker"), hosted = deliverOnce(w.app);
    w.granola.meetings = MEETINGS.slice(0, 2);
    w.app.rules.setOwnerRule("asker", TEAM_1, "allow");
    const id = (await w.app.granola.listMeetings(ctx, { purpose: PURPOSE, limit })).pending!.request_id;
    return { ...w, ctx, hosted, id };
  }

  it("holds an approved list back as a whole, and then gives the meetings that a rule allowed too", async () => {
    const w = await listed();
    expect(await w.hosted.check(w.ctx, w.id)).toMatchObject({ meetings: [], pending: { request_id: w.id } });
    w.app.owner.decide(w.id, "allow_once");
    // A new meeting is not in the first answer, so the approval does not cover it, also when a rule allows it.
    w.granola.meetings = MEETINGS;
    w.app.rules.setOwnerRule("asker", "granola:meeting:m-board-3", "allow");
    expect((await w.hosted.check(w.ctx, w.id)).meetings.map((m) => m.id)).toEqual(["m-none-2", "m-team-1"]);
    expect(w.hosted.state()).toEqual(["delivered"]);
    expect((await w.hosted.check(w.ctx, w.id)).meetings).toEqual([]);
  });

  it.each(["ask", "deny"] as const)("does not give a meeting of the first answer when its rule is now %s", async (decision) => {
    const w = await listed();
    w.app.owner.decide(w.id, "allow_once");
    w.app.rules.setOwnerRule("asker", TEAM_1, decision);
    expect((await w.hosted.check(w.ctx, w.id)).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
  });

  it("covers only the meetings of the question for a request that did not store the first answer", async () => {
    const w = await listed();
    w.app.db.prepare("UPDATE pending_requests SET operation = json_remove(operation, '$.payload.listed') WHERE id = ?").run(w.id);
    expect(w.app.pending.get(w.id)!.payload!.payload).not.toHaveProperty("listed");
    w.app.owner.decide(w.id, "allow_once");
    expect((await w.hosted.check(w.ctx, w.id)).meetings.map((m) => m.id)).toEqual(["m-none-2"]);
  });

  describe("a meeting of the first answer that moved to another folder", () => {
    const X = "granola:folder:f-team", Y = "granola:folder:f-board";
    /** A wrapper that keeps every folder set of a meeting, decides by all of them, and lets an approved list leave by its approval. */
    async function moved() {
      const w = setup(), ctx = w.ctxFor("asker"), sets = new Map<string, Array<readonly string[] | null>>(), kinds: string[] = [];
      const policy = w.app.granolaPolicy, meeting = policy.meeting.bind(policy);
      let approved = false;
      policy.meeting = (agent, op, id, folders) => {
        sets.set(id, [...(sets.get(id) ?? []), folders]);
        const all = sets.get(id)!.map((known) => meeting(agent, op, id, known));
        const strictest = all.find((d) => d.kind === "deny") ?? all.find((d) => d.kind === "ask") ?? all[0]!;
        const decision: Decision = approved && strictest.kind === "allow" ? { ...strictest, kind: "ask", reason: "approval" } : strictest;
        if (approved && id === "m-team-1") kinds.push(decision.kind);
        return decision;
      };
      w.granola.meetings = MEETINGS.slice(0, 2);
      w.app.rules.setOwnerRule("asker", X, "allow");
      w.app.rules.setOwnerRule("asker", Y, "allow");
      const id = (await w.app.granola.listMeetings(ctx, { purpose: PURPOSE, limit: 20 })).pending!.request_id;
      w.granola.meetings = w.granola.meetings.map((m) => (m.id === "m-team-1" ? { ...m, folders: [{ id: "f-board", name: "Board" }] } : m));
      w.app.owner.decide(id, "allow_once");
      approved = true;
      return { ...w, id, kinds, check: async () => (await w.app.granola.resume(ctx, id)).meetings.map((m) => m.id) };
    }

    it("needs its own question when the rule for the first folder asks now", async () => {
      const w = await moved();
      w.app.rules.setOwnerRule("asker", X, "ask");
      expect(await w.check()).toEqual(["m-none-2"]);
      expect(new Set(w.kinds)).toEqual(new Set(["ask"]));
    });

    it("needs its own question when the rule for the folder of now asks", async () => {
      const w = await moved();
      w.app.rules.setOwnerRule("asker", Y, "ask");
      expect(await w.check()).toEqual(["m-none-2"]);
    });

    it("leaves by the approval while the rules allow both folders", async () => {
      const w = await moved();
      expect(await w.check()).toEqual(["m-none-2", "m-team-1"]);
      expect(new Set(w.kinds)).toEqual(new Set(["ask"]));
    });

    it("has unknown first folders when its request did not store them", async () => {
      const w = await moved();
      w.app.db.prepare("UPDATE pending_requests SET operation = json_remove(operation, '$.payload.listedSets') WHERE id = ?").run(w.id);
      expect(w.app.pending.get(w.id)!.payload!.payload).not.toHaveProperty("listedSets");
      w.app.rules.setOwnerRule("asker", X, "ask");
      expect(await w.check()).toEqual(["m-none-2"]);
    });
  });

  it("gives the folders that a rule allowed too", async () => {
    const w = setup(), ctx = w.ctxFor("asker"), hosted = deliverOnce(w.app);
    w.app.rules.setOwnerRule("asker", "granola:folder:f-team", "allow");
    const id = (await w.app.granola.listFolders(ctx, { purpose: PURPOSE })).pending!.request_id;
    w.app.owner.decide(id, "allow_once");
    expect((await hosted.check(ctx, id)).folders.map((f) => f.id)).toEqual(["f-team", "f-board"]);
  });

  it("does not close a list request for a newer meeting that a rule allows", async () => {
    const w = setup(), ctx = w.ctxFor("asker"), hosted = deliverOnce(w.app);
    w.granola.meetings = MEETINGS.slice(0, 1);
    const id = (await w.app.granola.listMeetings(ctx, { purpose: PURPOSE, limit: 1 })).pending!.request_id;
    w.granola.meetings = MEETINGS.slice(0, 2);
    w.app.rules.setOwnerRule("asker", NONE_2, "allow");
    expect(await hosted.check(ctx, id)).toMatchObject({ meetings: [], pending: { request_id: id } });
    expect(hosted.state()).toEqual(["pending"]);
    w.app.owner.decide(id, "allow_once");
    expect((await hosted.check(ctx, id)).meetings.map((m) => m.id)).toEqual(["m-team-1"]);
  });

  it.each([["getMeeting", "*"], ["getTranscript", "transcript"]] as const)("sees no ask for a meeting whose folder a new rule allows (%s)", async (tool, operation) => {
    const w = setup(), ctx = w.ctxFor("asker"), hosted = deliverOnce(w.app);
    const input = { ids: ["m-team-1"], id: "m-team-1", purpose: PURPOSE };
    const id = (await w.app.granola[tool](ctx, input)).pending!.request_id;
    w.app.rules.setOwnerRule("asker", "granola:folder:f-team", "allow", operation);
    expect(await hosted.check(ctx, id)).toMatchObject({ meetings: [{ id: "m-team-1" }], pending: null });
    expect(hosted.asks).toEqual([]);
    expect(hosted.state()).toEqual(["delivered"]);
  });

  it("still denies a meeting with a folder allow when a rule for the meeting or for all of Granola denies it, without a lookup", async () => {
    for (const resource of [TEAM_1, "granola:*"]) {
      const w = setup(), ctx = w.ctxFor("asker"), hosted = deliverOnce(w.app);
      const id = (await w.app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE })).pending!.request_id;
      w.app.rules.setOwnerRule("asker", "granola:folder:f-team", "allow");
      w.app.rules.setOwnerRule("asker", resource, "deny");
      w.granola.calls = [];
      expect((await hosted.check(ctx, id)).meetings).toEqual([]);
      expect(w.granola.calls).toEqual([]);
    }
  });
});

describe("a snapshot of the live instance", () => {
  it("keeps the rules of its moment, and leaves the live rules in place", () => {
    const { app } = setup();
    const before = app.granolaPolicy.snapshot(), pages = app.notionPolicy.snapshot();
    app.rules.setOwnerRule("bot", "granola:*", "deny");
    app.rules.setOwnerRule("bot", "notion:*", "deny");
    expect(before.meeting("bot", "read", "m-team-1", []).kind).toBe("allow");
    expect(app.granolaPolicy.meeting("bot", "read", "m-team-1", []).kind).toBe("deny");
    expect(pages.read("bot", "read", { id: ROADMAP, ancestors: [] }).kind).toBe("allow");
    expect(app.notionPolicy.read("bot", "read", { id: ROADMAP, ancestors: [] }).kind).toBe("deny");
  });
});
