import { MESSAGE_QUERY_ITEM } from "../src/messages/types.js";
import { CHATS } from "./fixtures/whatsapp.js";
import { describe, expect, it, vi } from "vitest";
import { FakeApprover, makeApp, makeMessagesApp, oldShapeRequest } from "./helpers.js";

const DOB = "vault://person/dob";
const NAME = "vault://person/full_name";
const fits = { relevance: 0.95, purposeFit: 0.95 };

async function setup(now?: () => Date) {
  const app = makeApp({ [DOB]: fits }, now);
  const { agent, token } = app.agents.add("grok-bot", { approvalMode: "owner" });
  const approver = new FakeApprover("none");
  const ctx = { agent, approver, isAuthorized: () => app.agents.verify(token)?.id === agent.id };
  const reply = await app.warden.ask(ctx, { question: "When was Alex born?", purpose: "Complete a fictional tax form" });
  return { app, ctx, approver, id: reply.pending!.request_id, reply };
}

it("queues without a form, waits for the owner, and delivers only once", async () => {
  const { app, ctx, approver, id, reply } = await setup();
  expect(reply).toMatchObject({ status: "ok", items: [], pending: { request_id: id } });
  expect(reply.pending!.message).toContain(`warden approval show ${id}`);
  expect(approver.prompts).toHaveLength(0);
  expect(app.owner.list().map(r => r.id)).toEqual([id]);
  expect((await app.warden.checkRequest(ctx, id)).pending).not.toBeNull();
  expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
  const answers = await Promise.all([app.warden.checkRequest(ctx, id), app.warden.checkRequest(ctx, id)]);
  expect(answers.flatMap(r => r.items)).toEqual([{ resource: DOB, description: expect.any(String), value: "1980-02-29" }]);
  expect(approver.prompts).toHaveLength(0);
  expect(app.audit.tail(20).every(r => !JSON.stringify(r.entry).includes("1980-02-29"))).toBe(true);
  expect(app.audit.tail(20).find(r => r.entry.tool === "owner_decision")!.entry).toMatchObject({ approval_path: "owner", weak: false });
  expect(app.audit.verify()).toEqual({ ok: true });
});

it("denies without a value and rejects a second owner answer", async () => {
  const { app, ctx, id } = await setup();
  app.owner.decide(id, "deny");
  expect(() => app.owner.decide(id, "allow_once")).toThrow(/already answered/);
  expect(await app.warden.checkRequest(ctx, id)).toMatchObject({ status: "not_available", items: [], pending: null });
});

it.each([false, true])("expires before or after owner approval: %s", async (approve) => {
  let clock = new Date("2026-01-01T00:00:00Z");
  const { app, ctx, id } = await setup(() => clock);
  if (approve) app.owner.decide(id, "allow_once");
  clock = new Date("2026-01-02T00:00:00Z");
  expect(app.owner.list()).toEqual([]);
  expect(() => app.owner.decide(id, "allow_once")).toThrow();
  expect(await app.warden.checkRequest(ctx, id)).toMatchObject({ status: "not_available", items: [], pending: null });
});

it.each([false, true])("current denial defeats approval before or after the decision: %s", async (approve) => {
  const { app, ctx, id } = await setup();
  if (approve) app.owner.decide(id, "allow_once");
  app.rules.setOwnerRule(ctx.agent.id, DOB, "deny");
  if (!approve) expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 1 });
  expect(app.rules.list().filter(r => r.source === "grant")).toHaveLength(0);
  expect(await app.warden.checkRequest(ctx, id)).toMatchObject({ items: [], pending: null });
});

it("rolls back the owner decision if the audit fails, and never creates a grant", async () => {
  const { app, id } = await setup();
  const fail = vi.spyOn(app.audit, "append").mockImplementation(() => { throw new Error("disk full"); });
  expect(() => app.owner.decide(id, "allow_once")).toThrow("disk full");
  expect(app.pending.get(id)!.items[0]!.state).toBe("pending");
  fail.mockRestore();
  app.owner.decide(id, "allow_once");
  expect(app.rules.list()).toEqual([]);
});

it("rejects an always_allow decision", async () => {
  const { app, id } = await setup();
  expect(() => app.owner.decide(id, "always_allow" as never)).toThrow(/Invalid owner decision/);
  expect(app.pending.get(id)!.items[0]!.state).toBe("pending");
});

it("rolls back delivery when its audit fails, then permits a retry", async () => {
  const { app, ctx, id } = await setup();
  app.owner.decide(id, "allow_once");
  const fail = vi.spyOn(app.audit, "append").mockImplementation(() => { throw new Error("disk full"); });
  expect((await app.warden.checkRequest(ctx, id)).items).toEqual([]);
  expect(app.pending.get(id)!.items[0]!.state).toBe("approved_once");
  fail.mockRestore();
  expect((await app.warden.checkRequest(ctx, id)).items).toHaveLength(1);
});

it("isolates owner requests from another agent and from chat authority", async () => {
  const { app, ctx, id } = await setup();
  const other = app.agents.add("other", { approvalMode: "owner" }).agent;
  expect((await app.warden.checkRequest({ ...ctx, agent: other }, id)).pending).toBeNull();
  expect((await app.warden.approveRequest({ ...ctx, agent: { ...ctx.agent, chat_approval: true } }, id, "allow_once")).items).toEqual([]);
  app.agents.setApprovalMode(ctx.agent.id, "client");
  const chatCtx = { ...ctx, agent: { ...app.agents.get(ctx.agent.id)!, chat_approval: true } };
  expect((await app.warden.approveRequest(chatCtx, id, "allow_once")).items).toEqual([]);
  expect(app.pending.get(id)!.items[0]!.state).toBe("pending");
});

it("lets the owner answer a request that began with a client form, and keeps explicit declines denied", async () => {
  const app = makeApp({ [DOB]: fits });
  const agent = app.agents.add("forms").agent;
  const pending = app.pending.create({ agent: agent.id, question: null, purpose: "Test", taskId: null,
    items: [{ uri: DOB, description: "Date of birth", reason: "ask" }] }, 24);
  expect(app.owner.list().map((r) => r.id)).toEqual([pending.id]);
  expect(app.owner.decide(pending.id, "allow_once")).toEqual({ changed: 1, denied: 0 });
  const reply = await app.warden.ask({ agent, approver: new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [DOB]: "deny" } })) },
    { question: "When was Alex born?", purpose: "Test" });
  expect(reply).toMatchObject({ status: "not_available", pending: null });
  expect(app.owner.list()).toEqual([]);
});

it("supports per-item decisions without granting the other item", async () => {
  const { app, ctx } = await setup();
  app.resolver.table[NAME] = fits;
  app.rules.setOwnerRule(ctx.agent.id, NAME, "ask");
  const reply = await app.warden.ask(ctx, { question: "Name and date of birth", purpose: "Test a fictional form" });
  const id = reply.pending!.request_id;
  app.owner.decide(id, "allow_once", NAME);
  const first = await app.warden.checkRequest(ctx, id);
  expect(first.items.map(i => i.resource)).toEqual([NAME]);
  expect(first.pending).not.toBeNull();
  app.owner.decide(id, "deny", DOB);
  expect((await app.warden.checkRequest(ctx, id)).items).toEqual([]);
});

it("does not deliver after revocation or after a resource disappears", async () => {
  const { app, ctx, id } = await setup();
  app.owner.decide(id, "allow_once");
  app.agents.rotate(ctx.agent.id);
  expect((await app.warden.checkRequest(ctx, id)).items).toEqual([]);
  app.vault.clear("person_dob");
  expect((await app.warden.checkRequest({ ...ctx, isAuthorized: () => true }, id)).items).toEqual([]);
});

it("keeps a concurrent owner approval available when it arrives after value selection", async () => {
  const wines = "vault://preferences/wines";
  const app = makeApp({ [DOB]: fits, [wines]: fits });
  const agent = app.agents.add("grok-bot", { approvalMode: "owner" }).agent;
  const ctx = { agent, approver: new FakeApprover("none") };
  const read = app.vault.read.bind(app.vault);
  const source = vi.spyOn(app.vault, "read").mockImplementation(async uri => {
    if (uri === wines) app.owner.decide(app.owner.list()[0]!.id, "allow_once");
    return read(uri);
  });
  const reply = await app.warden.ask(ctx, { question: "DOB and wines", purpose: "A fictional test" });
  expect(reply.items.map(item => item.resource)).toEqual([wines]);
  expect(reply.pending!.message).toContain("Approval is saved");
  source.mockRestore();
  expect((await app.warden.checkRequest(ctx, reply.pending!.request_id)).items.map(item => item.resource)).toEqual([DOB]);
});

describe("owner mode for message requests", () => {
  const purpose = "Summarize the fictional family plans";

  async function messageSetup() {
    const { app, fixture } = await makeMessagesApp();
    const { agent, token } = app.agents.add("grok-bot", { approvalMode: "owner" });
    const ctx = { agent, approver: new FakeApprover("none"), isAuthorized: () => app.agents.verify(token)?.id === agent.id };
    const reply = await app.messages.search(ctx, { query: "house", purpose, limit: 50 });
    return { app, fixture, ctx, id: reply.pending!.request_id, reply };
  }

  it("shows one query with caller inputs and no private snapshot", async () => {
    const { app, ctx, id, reply } = await messageSetup();
    expect(ctx.approver.prompts).toHaveLength(0);
    expect(reply.pending!.message).toContain(`warden approval show ${id}`);
    const request = app.owner.show(id);
    expect(request.items).toEqual([{ resource: MESSAGE_QUERY_ITEM, description: "WhatsApp query", reason: expect.any(String), state: "pending", count: null }]);
    expect(request).toMatchObject({ question: expect.stringContaining("house"), purpose, operation: { op: "search", args: { query: "house" } } });
    const publicText = JSON.stringify([request, app.owner.list()]);
    expect(publicText).not.toMatch(/Family group|Marta|Friend|whatsapp:\/\/chat|"scope"|"output"/);
  });

  it("allows one query response and delivers it once", async () => {
    const { app, ctx, id } = await messageSetup();
    expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
    const first = await app.warden.checkRequest(ctx, id);
    expect(first.chats!.map((c) => c.chat)).toContain(CHATS.family);
    expect(first.pending).toBeNull();
    expect(await app.warden.checkRequest(ctx, id)).toMatchObject({ status: "not_available", chats: [] });
  });

  it("rejects a private chat selection", async () => {
    const { app, id } = await messageSetup();
    expect(() => app.owner.decide(id, "allow_once", CHATS.marta)).toThrow(/whole WhatsApp query/);
    expect(app.pending.get(id)!.items[0]!.state).toBe("pending");
    expect(app.rules.list().filter((r) => r.source === "grant")).toEqual([]);
  });

  it("applies a current deny when the approved query executes", async () => {
    const { app, ctx, id } = await messageSetup();
    app.rules.setOwnerRule("grok-bot", CHATS.marta, "deny");
    expect(app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
    const reply = await app.warden.checkRequest(ctx, id);
    expect(reply.chats!.map((chat) => chat.chat)).not.toContain(CHATS.marta);
    expect(reply.chats!.map((chat) => chat.chat)).toContain(CHATS.family);
    expect(app.rules.list().filter((r) => r.source === "grant")).toEqual([]);
  });

  it("redacts legacy owner requests and creates no grant", async () => {
    const { app } = await makeMessagesApp();
    app.agents.add("grok-bot", { approvalMode: "owner" });
    const legacy = oldShapeRequest(app.db, app.pending, {
      agent: "grok-bot", approvalMode: "owner", question: `read ${CHATS.family}`, purpose, taskId: null,
      operation: { op: "read", chat: CHATS.family, around: null, since: null, until: null, limit: 30 },
      items: [{ uri: CHATS.family, description: "Family group (5 messages)", reason: "private reason", count: 5 }],
    }, 24);
    const publicText = JSON.stringify([app.owner.show(legacy.id), app.owner.list()]);
    expect(publicText).not.toMatch(/Family group|whatsapp:\/\/chat|5 messages|private reason|"count":5/);
    expect(() => app.owner.decide(legacy.id, "always_allow" as never)).toThrow(/Invalid owner decision/);
    expect(app.rules.list().filter((rule) => rule.source === "grant")).toEqual([]);
  });
});

it("records the query decision and explicit sender without discovered counts or message text", async () => {
  const { app } = await makeMessagesApp();
  const { agent } = app.agents.add("owner-bot", { approvalMode: "owner" });
  const result = await app.messages.search({ agent, approver: new FakeApprover("none") }, {
    query: "house", from: "Ana Example", purpose: "Plan a fictional family visit",
  });
  app.owner.decide(result.pending!.request_id, "allow_once");
  const entry = app.audit.tail(1)[0]!.entry;
  expect(entry).toMatchObject({ tool: "owner_decision", source: "whatsapp", args: { query: "house", from: "Ana Example" },
    items: [{ resource: MESSAGE_QUERY_ITEM, delivered_count: 0, outcome: "approved" }],
  });
  expect(entry.items[0]!.count).toBeUndefined();
  expect(entry.items[0]!.approved_count).toBeUndefined();
  expect(JSON.stringify(entry)).not.toContain("Dinner at the house on Sunday?");
  expect(JSON.stringify(entry)).not.toContain("Family group");
});

it("omits the caller chat name from an owner decision audit", async () => {
  const { app } = await makeMessagesApp();
  const agent = app.agents.add("owner-bot", { approvalMode: "owner" }).agent;
  const reply = await app.messages.read({ agent, approver: new FakeApprover("none") }, {
    chat: "Family group", purpose: "Plan a fictional visit",
  });
  app.owner.decide(reply.pending!.request_id, "allow_once");
  expect(JSON.stringify(app.audit.tail(1)[0]!.entry)).not.toContain("Family group");
});

it("audits an effective denial for a legacy query and keeps the public decision count fixed", async () => {
  const { app } = await makeMessagesApp();
  app.agents.add("owner-bot", { approvalMode: "owner" });
  const legacy = oldShapeRequest(app.db, app.pending, { agent: "owner-bot", approvalMode: "owner", question: 'search "house"',
    purpose: "Plan a fictional visit", taskId: null,
    operation: { op: "search", query: "house", chat: null, from: null, since: null, until: null, limit: 20 },
    items: CHATS.friends.map((uri) => ({ uri, description: "Private name (1 message)", reason: "ask", count: 1 })),
  }, 24);
  app.rules.setOwnerRule("owner-bot", "whatsapp:*", "deny");
  expect(app.owner.decide(legacy.id, "allow_once")).toEqual({ changed: 1, denied: 1 });
  expect(app.pending.get(legacy.id)!.items.every((item) => item.state === "denied")).toBe(true);
  expect(app.audit.tail(1)[0]!.entry.items).toEqual([{ resource: MESSAGE_QUERY_ITEM, rule: "query approval",
    decision: "deny", approval: "deny", ignored_answer: "allow_once", outcome: "denied", delivered_count: 0,
  }]);
});
