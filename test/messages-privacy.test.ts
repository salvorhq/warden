import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { ChatApprover } from "../src/approvals/chat.js";
import type { ApprovalPrompt, ItemAnswer } from "../src/types.js";
import { CHAT_NAMES, CHATS, FIXTURE_TEXTS, SENDER_NAMES } from "./fixtures/whatsapp.js";
import { FakeApprover, makeMessagesApp } from "./helpers.js";

const purpose = "Plan a fictional house visit";
const clock = new Date("2026-10-13T12:00:00Z");
const answerAll = (answer: ItemAnswer) => (p: ApprovalPrompt) =>
  ({ kind: "answered" as const, answers: Object.fromEntries(p.items.map((i) => [i.uri, answer])) });
const withoutIds = (value: unknown) => JSON.parse(JSON.stringify(value).replace(/req_[A-Za-z0-9_-]+/g, "request-id"));
function updateFixture(path: string, sql: string, ...args: unknown[]) {
  const db = new Database(path);
  try { db.prepare(sql).run(...args); } finally { db.close(); }
}

async function exercise() {
  const { app } = await makeMessagesApp();
  const local = app.agents.add("claude-code").agent;
  const chat = app.agents.add("codex", { chatApproval: true }).agent;
  const owner = app.agents.add("grok-bot", { approvalMode: "owner" }).agent;
  app.rules.setOwnerRule("claude-code", CHATS.marta, "allow");
  app.rules.setOwnerRule("claude-code", CHATS.lawyer, "deny");
  await app.messages.search({ agent: local, approver: new FakeApprover("elicitation", answerAll("always_allow" as never)) }, { query: "house", purpose, limit: 50 });
  await app.messages.digest({ agent: local, approver: new FakeApprover("elicitation", answerAll("deny")) }, { window: "24h", purpose });
  const pending = await app.messages.digest({ agent: local, approver: new FakeApprover("elicitation") }, { window: "1h", purpose, task_id: "task-1" });
  await app.warden.checkRequest({ agent: local, approver: new FakeApprover("elicitation", answerAll("allow_once")) }, pending.pending!.request_id);
  await app.messages.read({ agent: local, approver: new FakeApprover("none") }, { around: `${CHATS.lawyer}/msg/L1`, purpose });
  await app.messages.read({ agent: local, approver: new FakeApprover("none") }, { around: `${CHATS.marta}/msg/M3`, purpose });
  const named = await app.messages.read({ agent: local, approver: new FakeApprover("elicitation") }, { chat: "Marta", purpose });
  await app.warden.checkRequest({ agent: local, approver: new FakeApprover("elicitation", answerAll("allow_once")) }, named.pending!.request_id);
  const viaChat = await app.messages.search({ agent: chat, approver: new ChatApprover() }, { query: "house", from: "Ana Example", purpose });
  await app.warden.approveRequest({ agent: chat, approver: new ChatApprover() }, viaChat.pending!.request_id, "allow_once");
  const viaOwner = await app.messages.digest({ agent: owner, approver: new FakeApprover("none") }, { window: "1h", purpose });
  app.owner.decide(viaOwner.pending!.request_id, "deny");
  await app.warden.checkRequest({ agent: owner, approver: new FakeApprover("none") }, viaOwner.pending!.request_id);
  return app;
}

describe("absence and metadata privacy", () => {
  it.each(["form", "chat", "owner"] as const)("keeps all four query replies equal before %s approval", async (mode) => {
    for (const operation of ["read", "scoped-search", "search", "digest"] as const) {
      const replies: unknown[] = [];
      const forms: unknown[] = [];
      for (const empty of [false, true]) {
        const { app, fixture } = await makeMessagesApp(() => clock);
        if (empty) updateFixture(fixture.path, "DELETE FROM ZWAMESSAGE");
        const agent = app.agents.add("privacy-test", mode === "chat" ? { chatApproval: true }
          : { approvalMode: mode === "form" ? "client" : mode }).agent;
        const approver = new FakeApprover(mode === "chat" ? "chat" : mode === "owner" ? "none" : "elicitation");
        const ctx = { agent, approver };
        const spies = (["available", "read", "search", "countMatches", "since"] as const).map((method) => vi.spyOn(app.messageSource, method));
        const reply = operation === "read" ? await app.messages.read(ctx, { chat: "Marta", since: "1h", purpose })
          : operation === "digest" ? await app.messages.digest(ctx, { window: "1h", purpose })
          : await app.messages.search(ctx, { query: "house", ...(operation === "scoped-search" ? { chat: "Marta" } : {}), purpose });
        expect(reply).toMatchObject({ status: "ok", chats: [], pending: { items: ["WhatsApp query"] } });
        expect(reply).not.toHaveProperty("candidates");
        expect(spies.every((spy) => spy.mock.calls.length === 0)).toBe(true);
        const serialized = JSON.stringify([reply, approver.prompts]);
        for (const value of [...CHAT_NAMES, ...SENDER_NAMES, ...FIXTURE_TEXTS, ...Object.values(CHATS).flat()]) {
          expect(serialized).not.toContain(value);
        }
        const request = app.pending.get(reply.pending!.request_id)!;
        expect(request.items).toMatchObject([{ resource: "warden://request/messages", count: null, description: "WhatsApp query" }]);
        const resumed = await app.warden.checkRequest(ctx, request.id);
        expect(withoutIds(resumed.pending)).toEqual(withoutIds(reply.pending));
        replies.push(withoutIds(reply));
        forms.push(withoutIds(approver.prompts));
      }
      expect(replies[1]).toEqual(replies[0]);
      expect(forms[1]).toEqual(forms[0]);
    }
  });

  it("makes absent, denied, single, and ambiguous names produce the same generic request", async () => {
    const replies: unknown[] = [];
    const forms: unknown[] = [];
    for (const state of ["absent", "denied", "single", "ambiguous"]) {
      const { app, fixture } = await makeMessagesApp(() => clock);
      const agent = app.agents.add("names").agent;
      if (state === "absent") updateFixture(fixture.path, "UPDATE ZWACHATSESSION SET ZHIDDEN=1 WHERE ZPARTNERNAME LIKE 'Marta%'");
      if (state === "denied") {
        app.rules.setOwnerRule(agent.id, CHATS.marta, "deny");
        app.rules.setOwnerRule(agent.id, CHATS.martaSilva, "deny");
      }
      if (state === "single") updateFixture(fixture.path, "UPDATE ZWACHATSESSION SET ZHIDDEN=1 WHERE ZCONTACTJID=?", CHATS.martaSilva.slice(16));
      const approver = new FakeApprover("elicitation");
      const reply = await app.messages.read({ agent, approver }, { chat: "Marta", purpose });
      expect(reply).toMatchObject({ status: "ok", chats: [], pending: { items: ["WhatsApp query"] } });
      expect(reply).not.toHaveProperty("candidates");
      replies.push(withoutIds(reply));
      forms.push(withoutIds(approver.prompts));
    }
    for (let index = 1; index < replies.length; index++) {
      expect(replies[index]).toEqual(replies[0]);
      expect(forms[index]).toEqual(forms[0]);
    }
  });

  it("echoes caller arguments but never replaces them with discovered metadata", async () => {
    const { app } = await makeMessagesApp(() => clock);
    const agent = app.agents.add("caller-args").agent;
    const approver = new FakeApprover("elicitation");
    const around = `${CHATS.family}/msg/F2`;
    const reply = await app.messages.read({ agent, approver }, { chat: "Family", around, since: "1h", limit: 3, purpose });
    const publicData = JSON.stringify([reply, approver.prompts]);
    expect(publicData).toContain("Family");
    for (const text of [reply.pending!.message, approver.prompts[0]!.question]) {
      expect(text).toContain(`around="${around.slice("whatsapp://".length)}"`);
    }
    expect(publicData).toContain("1h");
    expect(publicData).not.toContain("Family group");
    expect(publicData).not.toContain("2026-10-13T11:00:00.000Z");
    expect(publicData).not.toContain("last_at");
    expect(publicData).not.toContain("count");
    expect(approver.prompts[0]!.items).toHaveLength(1);
  });
});

describe("message privacy", () => {
  it("keeps text, private names, and denied message URIs out of the audit", async () => {
    const app = await exercise();
    const audit = JSON.stringify(app.audit.tail(1000).map((row) => row.entry));
    expect(app.audit.tail(1000).length).toBeGreaterThan(8);
    for (const text of FIXTURE_TEXTS) expect(audit).not.toContain(text);
    expect(audit).toContain('"from":"Ana Example"');
    for (const name of [...SENDER_NAMES.filter((name) => name !== "Ana Example"), ...CHAT_NAMES]) expect(audit).not.toContain(name);
    expect(audit).not.toContain('"Marta"');
    expect(audit).not.toContain(`${CHATS.lawyer}/msg/`);
    expect(audit).toContain(`${CHATS.marta}/msg/M3`);
    expect(app.audit.verify()).toEqual({ ok: true });
  });

  it("sends Jev only the need and the purpose", async () => {
    const app = await exercise();
    const sent = JSON.stringify(app.resolver.purposeCalls);
    expect(app.resolver.purposeCalls.length).toBeGreaterThan(4);
    for (const call of app.resolver.purposeCalls) expect(Object.keys(call).sort()).toEqual(["need", "purpose"]);
    for (const text of FIXTURE_TEXTS) expect(sent).not.toContain(text);
    for (const name of [...SENDER_NAMES, ...CHAT_NAMES]) expect(sent).not.toContain(name);
    expect(sent).not.toContain("whatsapp://");
    expect(app.resolver.calls).toBe(0);
  });

  it("stores private scope separately and no discovered names, counts, or text in the generic item", async () => {
    const app = await exercise();
    const rows = JSON.stringify([
      app.db.prepare("SELECT * FROM pending_requests").all(),
      app.db.prepare("SELECT * FROM pending_items").all(),
      app.db.prepare("SELECT * FROM rules").all(),
      app.db.prepare("SELECT * FROM chat_labels").all(),
    ]);
    for (const text of FIXTURE_TEXTS) expect(rows).not.toContain(text);
    const summaries = JSON.stringify(app.db.prepare("SELECT resource, description, reason, count FROM pending_items").all());
    for (const name of [...CHAT_NAMES, ...SENDER_NAMES]) expect(summaries).not.toContain(name);
    expect(summaries).not.toContain("whatsapp://chat/");
    expect(summaries).toContain('"count":null');
  });

  it("keeps caller chat names out of initial and resumed audit records", async () => {
    const { app } = await makeMessagesApp();
    const agent = app.agents.add("claude-code").agent;
    const ctx = { agent, approver: new FakeApprover("elicitation") };
    for (const name of ["Marta Example", "Family group", "Marta"]) {
      const first = await app.messages.read(ctx, { chat: name, purpose });
      expect(first.pending!.message).toContain(name);
      await app.warden.checkRequest({ agent, approver: new FakeApprover("elicitation", answerAll("allow_once")) }, first.pending!.request_id);
    }
    app.rules.setOwnerRule(agent.id, "whatsapp:*", "allow");
    await app.messages.search(ctx, { query: "house", chat: "Family group", purpose });
    const audit = JSON.stringify(app.audit.tail(100).map(({ entry }) => entry));
    for (const name of [...CHAT_NAMES, '"Marta"']) expect(audit).not.toContain(name);
  });

  it("keeps an around URI withheld after a source failure and a late deny", async () => {
    const { app } = await makeMessagesApp();
    const agent = app.agents.add("failure-audit").agent;
    const around = `${CHATS.family}/msg/F2`;
    const first = await app.messages.read({ agent, approver: new FakeApprover("elicitation") }, { around, purpose });
    vi.spyOn(app.messageSource, "read").mockImplementationOnce(async () => {
      app.rules.setOwnerRule(agent.id, CHATS.family, "deny");
      throw new Error("Fictional source failure");
    });
    expect((await app.warden.checkRequest({ agent, approver: new FakeApprover("elicitation", answerAll("allow_once")) }, first.pending!.request_id)).chats).toEqual([]);
    expect(JSON.stringify(app.audit.tail(10))).not.toContain(around);
    // The rule ends the request, also when the read fails after it.
    expect(app.pending.get(first.pending!.request_id)!.items[0]!.state).toBe("denied");
  });
});
