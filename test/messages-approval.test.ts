import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { ChatApprover } from "../src/approvals/chat.js";
import { MESSAGE_QUERY_ITEM, type QueryOperation } from "../src/messages/types.js";
import type { ApprovalPrompt, ItemAnswer } from "../src/types.js";
import { CHATS } from "./fixtures/whatsapp.js";
import { FakeApprover, makeMessagesApp, oldShapeRequest } from "./helpers.js";
import { legacyGrant } from "./legacy-grant.js";

const purpose = "Plan a fictional house visit";
const answerAll = (answer: ItemAnswer) => (p: ApprovalPrompt) =>
  ({ kind: "answered" as const, answers: Object.fromEntries(p.items.map((i) => [i.uri, answer])) });
const yes = () => new FakeApprover("elicitation", answerAll("allow_once"));
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
async function setup(now?: () => Date) {
  const { app, fixture } = await makeMessagesApp(now);
  const agent = app.agents.add("claude-code").agent;
  return { app, fixture, agent };
}
function changeFixture(path: string, sql: string, ...args: unknown[]) {
  const db = new Database(path);
  try { db.prepare(sql).run(...args); } finally { db.close(); }
}

describe("query approvals", () => {
  it("uses one generic item and runs no message or count query before approval", async () => {
    const { app, agent } = await setup();
    const methods = ["available", "read", "search", "countMatches", "since"] as const;
    const spies = methods.map((method) => vi.spyOn(app.messageSource, method));
    const approver = new FakeApprover("elicitation");
    const reply = await app.messages.search({ agent, approver }, { query: "house", purpose, limit: 50 });
    expect(spies.every((spy) => spy.mock.calls.length === 0)).toBe(true);
    expect(approver.prompts[0]).toMatchObject({ messages: { operation: "search", fieldLimit: 1, query: true },
      items: [{ uri: MESSAGE_QUERY_ITEM, description: "WhatsApp query", reason: "Approval required." }] });
    const request = app.pending.get(reply.pending!.request_id)!;
    expect(request.items).toHaveLength(1);
    expect(request.items[0]).toMatchObject({ resource: MESSAGE_QUERY_ITEM, count: null, state: "pending" });
    expect(request.payload).toMatchObject({ connector: "whatsapp", version: 2 });
    const stored = request.payload!.payload as QueryOperation;
    expect(stored).toMatchObject({ version: 2, op: "search", publicArgs: { query: "house", limit: 50 },
      query: { op: "search", query: "house", chat: null, from: null, since: null, until: null, limit: 50 } });
    expect(stored.scope).toContain(CHATS.family);
    expect(reply.pending!.items).toEqual(["WhatsApp query"]);
  });

  it("the self-hosted profile stores no hosted format and no bridge device", async () => {
    const { app, agent } = await setup();
    const first = await app.messages.read({ agent, approver: new FakeApprover("elicitation") }, { chat: CHATS.family, purpose });
    const stored = app.pending.get(first.pending!.request_id)!.payload!.payload as object;
    expect(Object.keys(stored).sort()).toEqual(["op", "output", "publicArgs", "query", "scope", "version"]);
    expect((await app.warden.checkRequest({ agent, approver: yes() }, first.pending!.request_id)).chats).toHaveLength(1);
  });

  it.each([false, true])("fresh digest delivery has a null approved count, inline or resumed: %s", async (resume) => {
    const { app, fixture, agent } = await setup(() => new Date(Date.now() - 120_000));
    const allow = new FakeApprover("elicitation", (prompt) => {
      fixture.addMessage({ chat: "family", id: "NEWF", minutesAgo: 1, text: "A fictional late reply." });
      return answerAll("allow_once")(prompt);
    });
    const first = await app.messages.digest({ agent, approver: resume ? new FakeApprover("elicitation") : allow },
      { window: "1h", per_chat: 2, purpose });
    const reply = resume ? await app.warden.checkRequest({ agent, approver: allow }, first.pending!.request_id) : first;
    const family = reply.chats!.find((chat) => chat.chat === CHATS.family)!;
    expect(family).toMatchObject({ count: 6, delivered_count: 2, approved_count: null, new_since_request: 1 });
    expect(family.messages[0]!.uri).toBe(`${CHATS.family}/msg/NEWF`);
    const entry = app.audit.tail(1)[0]!.entry;
    expect(entry.items.find((item) => item.resource === CHATS.family)).toMatchObject({
      count: 6, delivered_count: 2, approved_count: null, new_since_request: 1,
    });
    expect(app.pending.get(entry.request_id!)!.items[0]!.state).toBe("delivered");
    expect((await app.warden.checkRequest({ agent, approver: allow }, entry.request_id!)).chats).toEqual([]);
    expect(allow.prompts).toHaveLength(1);
  });

  it.each(["missing-name", "empty-range"])("consumes an authorized empty query once: %s", async (variant) => {
    const { app, agent } = await setup();
    const first = await app.messages.read({ agent, approver: new FakeApprover("elicitation") }, variant === "missing-name"
      ? { chat: "Fictional absent person", purpose } : { chat: CHATS.family, since: "2099-01-01T00:00:00Z", purpose });
    expect(first.pending).not.toBeNull();
    const reply = await app.warden.checkRequest({ agent, approver: yes() }, first.pending!.request_id);
    expect(reply).toMatchObject({ status: "ok", chats: [], pending: null });
    expect(app.pending.get(first.pending!.request_id)!.items[0]!.state).toBe("delivered");
    expect(await app.warden.checkRequest({ agent, approver: yes() }, first.pending!.request_id)).toMatchObject({ status: "not_available", chats: [] });
  });

  it("consumes clarification and requires a new request for the selected chat", async () => {
    const { app, agent } = await setup();
    const first = await app.messages.read({ agent, approver: new FakeApprover("elicitation") }, { chat: "Marta", purpose });
    expect(first).not.toHaveProperty("candidates");
    const reply = await app.warden.checkRequest({ agent, approver: yes() }, first.pending!.request_id);
    expect(reply.status).toBe("clarify");
    expect(reply.candidates).toHaveLength(2);
    expect(app.pending.get(first.pending!.request_id)!.items[0]!.state).toBe("delivered");
    const selected = await app.messages.read({ agent, approver: new FakeApprover("elicitation") }, { chat: reply.candidates![0]!.chat, purpose });
    expect(selected.pending!.request_id).not.toBe(first.pending!.request_id);
    expect(selected.chats).toEqual([]);
  });

  it("freezes the private scope before approval", async () => {
    const { app, fixture, agent } = await setup();
    changeFixture(fixture.path, "UPDATE ZWACHATSESSION SET ZHIDDEN=1 WHERE ZCONTACTJID=?", CHATS.family.slice(16));
    const first = await app.messages.digest({ agent, approver: new FakeApprover("elicitation") }, { window: "1h", purpose });
    changeFixture(fixture.path, "UPDATE ZWACHATSESSION SET ZHIDDEN=0 WHERE ZCONTACTJID=?", CHATS.family.slice(16));
    const since = vi.spyOn(app.messageSource, "since");
    const reply = await app.warden.checkRequest({ agent, approver: yes() }, first.pending!.request_id);
    expect(reply.chats!.map((chat) => chat.chat)).not.toContain(CHATS.family);
    expect(since.mock.calls[0]![1].chats).not.toContain(CHATS.family);
  });

  it("rejects permanent query answers and preserves existing exact grants", async () => {
    const { app, agent } = await setup();
    const reply = await app.messages.read({ agent, approver: new FakeApprover("elicitation", answerAll("always_allow" as never)) }, { chat: CHATS.family, purpose });
    expect(reply.chats).toEqual([]);
    expect(app.rules.list().filter((rule) => rule.source === "grant")).toEqual([]);
    legacyGrant(app.rules, agent.id, CHATS.family, "fictional-old-request", "read");
    expect((await app.messages.read({ agent, approver: new FakeApprover("none") }, { chat: CHATS.family, purpose })).chats).toHaveLength(1);
    app.labels.add(CHATS.family, "private");
    app.rules.setOwnerRule(agent.id, "label:private", "deny");
    expect((await app.messages.read({ agent, approver: new FakeApprover("none") }, { chat: CHATS.family, purpose })).chats).toEqual([]);
  });

  it("keeps the same generic request pending when the owner gives no answer", async () => {
    const { app, agent } = await setup();
    const approver = new FakeApprover("elicitation");
    const first = await app.messages.search({ agent, approver }, { query: "house", purpose });
    const second = await app.warden.checkRequest({ agent, approver }, first.pending!.request_id);
    expect(second.pending).toEqual(first.pending);
    expect(approver.prompts.map((prompt) => prompt.items)).toEqual([approver.prompts[0]!.items, approver.prompts[0]!.items]);
  });

  it("expires unanswered requests and blocks other agents", async () => {
    let clock = new Date();
    const { app, agent } = await setup(() => clock);
    const first = await app.messages.digest({ agent, approver: new FakeApprover("elicitation") }, { window: "1h", purpose });
    const approver = yes();
    const thief = app.agents.add("other").agent;
    expect((await app.warden.checkRequest({ agent: thief, approver }, first.pending!.request_id)).chats).toEqual([]);
    clock = new Date(clock.getTime() + 25 * 3_600_000);
    expect(await app.warden.checkRequest({ agent, approver }, first.pending!.request_id)).toMatchObject({ status: "not_available", chats: [] });
    expect(approver.prompts).toEqual([]);
  });

  it("rolls back answers and delivery when the audit fails", async () => {
    const { app, agent } = await setup();
    const first = await app.messages.read({ agent, approver: new FakeApprover("elicitation") }, { chat: CHATS.family, purpose });
    const fail = vi.spyOn(app.audit, "append").mockImplementation(() => { throw new Error("disk full"); });
    expect((await app.warden.checkRequest({ agent, approver: yes() }, first.pending!.request_id)).chats).toEqual([]);
    fail.mockRestore();
    expect(app.pending.get(first.pending!.request_id)!.items[0]!.state).toBe("pending");
    expect((await app.warden.checkRequest({ agent, approver: yes() }, first.pending!.request_id)).chats).toHaveLength(1);
  });

  it.each([false, true])("source failure leaves inline or saved authority unused: %s", async (saved) => {
    const { app, agent } = await setup();
    const first = await app.messages.read({ agent, approver: new FakeApprover("elicitation") }, { chat: CHATS.family, purpose });
    const id = first.pending!.request_id;
    if (saved) app.pending.answer(id, { [MESSAGE_QUERY_ITEM]: "allow_once" });
    const read = vi.spyOn(app.messageSource, "read").mockRejectedValueOnce(new Error("Fictional reader failure"));
    expect((await app.warden.checkRequest({ agent, approver: yes() }, id)).chats).toEqual([]);
    expect(app.pending.get(id)!.items[0]!.state).toBe(saved ? "approved_once" : "pending");
    read.mockRestore();
    const retry = yes();
    expect((await app.warden.checkRequest({ agent, approver: retry }, id)).chats).toHaveLength(1);
    expect(retry.prompts).toHaveLength(saved ? 0 : 1);
  });

  it.each(["ZHIDDEN", "ZREMOVED"])("removes chats changed through %s during approval", async (column) => {
    const { app, fixture, agent } = await setup();
    const approver = new FakeApprover("elicitation", (prompt) => {
      changeFixture(fixture.path, `UPDATE ZWACHATSESSION SET ${column}=1 WHERE ZCONTACTJID=?`, CHATS.family.slice(16));
      return answerAll("allow_once")(prompt);
    });
    const read = vi.spyOn(app.messageSource, "read");
    expect(await app.messages.read({ agent, approver }, { chat: CHATS.family, purpose })).toMatchObject({ status: "ok", chats: [] });
    expect(read).not.toHaveBeenCalled();
    expect(app.audit.tail(1)[0]!.entry.items[0]).toMatchObject({ outcome: "returned", delivered_count: 0 });
  });
});

describe("message delivery guards", () => {
  it.each(["allow_once", "deny"] as const)("keeps the first allow before a concurrent %s answer", async (secondAnswer) => {
    const { app, agent } = await setup();
    const first = await app.messages.read({ agent, approver: new FakeApprover("elicitation") }, { chat: CHATS.family, purpose });
    const original = app.messageSource.read.bind(app.messageSource);
    const entered = deferred<void>();
    const release = deferred<void>();
    const read = vi.spyOn(app.messageSource, "read").mockImplementationOnce(async (...args) => {
      entered.resolve(); await release.promise; return original(...args);
    });
    const one = app.warden.checkRequest({ agent, approver: yes() }, first.pending!.request_id);
    await entered.promise;
    const answered = deferred<void>();
    const two = app.warden.checkRequest({ agent, approver: new FakeApprover("elicitation", (prompt) => {
      answered.resolve(); return answerAll(secondAnswer)(prompt);
    }) }, first.pending!.request_id);
    await answered.promise;
    release.resolve();
    expect((await one).chats).toHaveLength(1);
    expect((await two).chats).toEqual([]);
    expect(read).toHaveBeenCalledOnce();
    expect(app.audit.tail(1)[0]!.entry.items[0]).toMatchObject({ outcome: "already_delivered", delivered_count: 0, ignored_answer: secondAnswer });
  });

  it.each(["token", "expiry", "deny"])("rechecks %s after the fresh text read", async (change) => {
    let clock = new Date();
    const { app } = await makeMessagesApp(() => clock);
    const { agent, token } = app.agents.add("claude-code");
    const ctx = { agent, approver: new FakeApprover("elicitation"), isAuthorized: () => app.agents.verify(token)?.id === agent.id };
    const first = await app.messages.read(ctx, { chat: CHATS.family, purpose });
    const original = app.messageSource.read.bind(app.messageSource);
    vi.spyOn(app.messageSource, "read").mockImplementationOnce(async (...args) => {
      const messages = await original(...args);
      if (change === "token") app.agents.rotate(agent.id);
      if (change === "expiry") clock = new Date(clock.getTime() + 25 * 3_600_000);
      if (change === "deny") app.rules.setOwnerRule(agent.id, CHATS.family, "deny");
      return messages;
    });
    expect((await app.warden.checkRequest({ ...ctx, approver: yes() }, first.pending!.request_id)).chats).toEqual([]);
    expect(app.pending.get(first.pending!.request_id)!.items[0]!.state).toBe(change === "token" ? "pending" : change === "expiry" ? "expired" : "denied");
    expect(app.rules.list().filter((rule) => rule.source === "grant")).toEqual([]);
    expect(app.audit.tail(1)[0]!.entry.items.every((item) => item.delivered_count === 0)).toBe(true);
  });

  it("redacts around URI on an empty result after a late deny", async () => {
    const { app, agent } = await setup();
    const original = app.messageSource.read.bind(app.messageSource);
    vi.spyOn(app.messageSource, "read").mockImplementationOnce(async (...args) => {
      await original(...args); app.rules.setOwnerRule(agent.id, CHATS.family, "deny"); return [];
    });
    await app.messages.read({ agent, approver: yes() }, { around: `${CHATS.family}/msg/F2`, purpose });
    expect(app.audit.tail(1)[0]!.entry.args!.around).toBe("withheld");
  });

  it("rechecks current deny before it returns authorized clarification", async () => {
    const { app, agent } = await setup();
    const first = await app.messages.read({ agent, approver: new FakeApprover("elicitation") }, { chat: "Marta", purpose });
    const list = app.messageSource.listChats.bind(app.messageSource);
    let calls = 0;
    vi.spyOn(app.messageSource, "listChats").mockImplementation(async (...args) => {
      const result = await list(...args);
      if (++calls === 2) app.rules.setOwnerRule(agent.id, CHATS.martaSilva, "deny");
      return result;
    });
    const reply = await app.warden.checkRequest({ agent, approver: yes() }, first.pending!.request_id);
    expect(reply.candidates!.map((candidate) => candidate.chat)).toEqual([CHATS.marta]);
  });
});

describe("legacy and approval modes", () => {
  it("preserves legacy authority and delivery while it hides old summaries", async () => {
    const { app, agent } = await setup();
    const request = oldShapeRequest(app.db, app.pending, { agent: agent.id, question: `PRIVATE SUMMARY ${CHATS.family}`, purpose, taskId: null,
      operation: { op: "digest", since: new Date(Date.now() - 3_600_000).toISOString(), include_archived: true, per_chat: 2 },
      items: [{ uri: CHATS.family, description: "Private Family name (999 messages)", reason: "private reason", count: 999 },
        { uri: CHATS.marta, description: "Private Marta name", reason: "private reason", count: 123 }] }, 24);
    app.pending.answer(request.id, { [CHATS.family]: "allow_once", [CHATS.marta]: "allow_once" });
    // Old databases hold approved_always rows. No code writes that state now.
    app.db.prepare("UPDATE pending_items SET state = 'approved_always' WHERE request_id = ? AND resource = ?").run(request.id, CHATS.marta);
    app.pending.claimDelivery(request.id, [CHATS.marta]);
    const approver = new FakeApprover("elicitation");
    const reply = await app.warden.checkRequest({ agent, approver }, request.id);
    expect(approver.prompts).toEqual([]);
    expect(reply.chats!.map((chat) => chat.chat)).toEqual([CHATS.family]);
    expect(reply.chats![0]!.approved_count).toBe(999);
    expect(app.pending.get(request.id)!.items.every((item) => item.state === "delivered")).toBe(true);
  });

  it("uses one safe form for a legacy request and consumes an empty response", async () => {
    const { app, agent } = await setup();
    const request = oldShapeRequest(app.db, app.pending, { agent: agent.id, question: "PRIVATE QUESTION", purpose, taskId: null,
      operation: { op: "read", chat: CHATS.family, around: null, since: "2099-01-01T00:00:00Z", until: null, limit: 30 },
      items: [{ uri: CHATS.family, description: "PRIVATE DESCRIPTION 999", reason: "PRIVATE REASON", count: 999 }] }, 24);
    const approver = new FakeApprover("elicitation");
    const first = await app.warden.checkRequest({ agent, approver }, request.id);
    const publicData = JSON.stringify([first, approver.prompts]);
    for (const marker of ["PRIVATE", "999", CHATS.family]) expect(publicData).not.toContain(marker);
    expect(approver.prompts[0]!.items).toHaveLength(1);
    expect(await app.warden.checkRequest({ agent, approver: yes() }, request.id)).toMatchObject({ status: "ok", chats: [] });
    expect(app.pending.get(request.id)!.items[0]!.state).toBe("delivered");
  });

  it.each<[string, object, string[]]>([
    ["an item of another chat", { op: "read", chat: CHATS.family, around: null, since: null, until: null, limit: 30 }, [CHATS.marta]],
    ["a message ID of another chat", { op: "read", chat: CHATS.family, around: `${CHATS.marta}/msg/M1`, since: null, until: null, limit: 30 }, [CHATS.family]],
    ["a start that is no time", { op: "digest", since: "7d", include_archived: true, per_chat: 2 }, [CHATS.family]],
    ["a limit over the largest one", { op: "search", query: "house", chat: null, from: null, since: null, until: null, limit: 51 }, [CHATS.family]],
  ])("refuses a legacy request with %s and reads nothing", async (_name, operation, chats) => {
    const { app, agent } = await setup();
    const request = oldShapeRequest(app.db, app.pending, { agent: agent.id, question: null, purpose, taskId: null, operation,
      items: chats.map((uri) => ({ uri, description: "chat", reason: "ask", count: 1 })) }, 24);
    app.pending.answer(request.id, Object.fromEntries(chats.map((uri) => [uri, "allow_once"])));
    const list = vi.spyOn(app.messageSource, "listChats");
    const reply = await app.warden.checkRequest({ agent, approver: yes() }, request.id);
    expect(reply.status).toBe("not_available");
    expect(reply.chats ?? []).toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });

  const legacyRead = (app: Awaited<ReturnType<typeof setup>>["app"], agent: string, chat: string, chats: string[], around: string | null = null) =>
    oldShapeRequest(app.db, app.pending, { agent, question: null, purpose, taskId: null, operation: { op: "read", chat, around, since: null, until: null, limit: 30 },
      items: chats.map((uri) => ({ uri, description: "chat", reason: "ask", count: 1 })) }, 24);

  it.each<[string, string[], string | null]>([
    ["one item of another chat", [CHATS.family], null],
    ["one item more than the name selects", [CHATS.marta, CHATS.family], null],
    ["a message ID of another chat", [CHATS.family], `${CHATS.family}/msg/F2`],
  ])("a legacy request with a name and %s reads nothing and ends", async (_name, chats, around) => {
    const { app, agent } = await setup();
    const request = legacyRead(app, agent.id, "Marta", chats, around);
    app.pending.answer(request.id, Object.fromEntries(chats.map((uri) => [uri, "allow_once"])));
    const read = vi.spyOn(app.messageSource, "read");
    const reply = await app.warden.checkRequest({ agent, approver: yes() }, request.id);
    expect(reply).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(read).not.toHaveBeenCalled();
    expect(app.pending.get(request.id)!.items.map((item) => item.state)).toEqual(chats.map(() => "denied"));
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ note: "chat_name_changed" });
  });

  it("a legacy request with a name still delivers the chats that the name selects", async () => {
    const { app, agent } = await setup();
    const request = legacyRead(app, agent.id, "Marta", [CHATS.marta, CHATS.martaSilva]);
    app.pending.answer(request.id, { [CHATS.marta]: "allow_once", [CHATS.martaSilva]: "allow_once" });
    const reply = await app.warden.checkRequest({ agent, approver: yes() }, request.id);
    expect(reply.status).toBe("ok");
    expect(reply.chats!.map((chat) => chat.chat).sort()).toEqual([CHATS.marta, CHATS.martaSilva].sort());
  });

  it("a legacy request for a denied chat shows no form", async () => {
    const { app, agent } = await setup();
    const request = legacyRead(app, agent.id, CHATS.family, [CHATS.family]);
    app.rules.setOwnerRule(agent.id, CHATS.family, "deny");
    const form = yes();
    expect(await app.warden.checkRequest({ agent, approver: form }, request.id)).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(form.prompts).toEqual([]);
    expect(app.pending.get(request.id)!.items[0]!.state).toBe("denied");
  });

  it("a deny of one legacy item during a read that fails ends that item only", async () => {
    const { app, agent } = await setup();
    const request = oldShapeRequest(app.db, app.pending, { agent: agent.id, question: null, purpose, taskId: null,
      operation: { op: "digest", since: new Date(Date.now() - 3_600_000).toISOString(), include_archived: true, per_chat: 2 },
      items: [CHATS.family, CHATS.marta].map((uri) => ({ uri, description: "chat", reason: "ask", count: 1 })) }, 24);
    app.pending.answer(request.id, { [CHATS.family]: "allow_once", [CHATS.marta]: "allow_once" });
    vi.spyOn(app.messageSource, "since").mockImplementationOnce(async () => { app.rules.setOwnerRule(agent.id, CHATS.marta, "deny"); throw new Error("Fictional source failure"); });
    await app.warden.checkRequest({ agent, approver: new FakeApprover("elicitation") }, request.id);
    expect(app.pending.get(request.id)!.items.map((item) => item.state)).toEqual(["approved_once", "denied"]);
    expect(app.audit.tail(1)[0]!.entry.items.find((item) => item.resource === CHATS.marta)).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("delivers one weak chat approval without a grant", async () => {
    const { app } = await makeMessagesApp();
    const agent = app.agents.add("agent", { chatApproval: true }).agent;
    const ctx = { agent, approver: new ChatApprover() };
    const first = await app.messages.read(ctx, { chat: CHATS.family, purpose });
    expect(first.chats).toEqual([]);
    expect(first.pending!.message).toContain("approve_request");
    expect((await app.warden.approveRequest(ctx, first.pending!.request_id, "allow_once")).chats).toHaveLength(1);
    expect(app.rules.list().filter((rule) => rule.source === "grant")).toEqual([]);
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ approval_path: "chat", weak: true });
    expect((await app.warden.checkRequest(ctx, first.pending!.request_id)).chats).toEqual([]);
  });
});
