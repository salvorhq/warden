import { describe, expect, it, vi } from "vitest";
import { CHATS, INJECTION } from "./fixtures/whatsapp.js";
import { FakeApprover, makeApp, makeMessagesApp } from "./helpers.js";
import type { ApprovalPrompt } from "../src/types.js";
import { legacyGrant } from "./legacy-grant.js";

const purpose = "Plan a fictional house visit";
const allow = (prompt: ApprovalPrompt) => ({ kind: "answered" as const, answers: Object.fromEntries(prompt.items.map((item) => [item.uri, "allow_once" as const])) });
async function setup() {
  const { app, fixture } = await makeMessagesApp();
  const agent = app.agents.add("codex").agent;
  return { app, fixture, agent, ctx: { agent, approver: new FakeApprover("none") } };
}
const last = (app: ReturnType<typeof makeApp>) => app.audit.tail(1)[0]!.entry;

describe("authorized message queries", () => {
  it("returns rule-authorized text as untrusted data and checks purpose", async () => {
    const { app, ctx } = await setup();
    app.rules.setOwnerRule("codex", CHATS.marta, "allow", "search");
    const search = vi.spyOn(app.messageSource, "search");
    const reply = await app.messages.search(ctx, { query: "instructions", chat: CHATS.marta, purpose });
    expect(reply).toMatchObject({ status: "ok", source: "whatsapp", untrusted: true, pending: null });
    expect(reply.chats[0]!.messages[0]!.text).toBe(INJECTION);
    expect(reply.chats[0]).toMatchObject({ count: 1, delivered_count: 1, approved_count: null });
    expect(search).toHaveBeenCalledOnce();
    expect(app.resolver.purposeCalls).toEqual([{ need: "instructions", purpose }]);
    expect(last(app).items[0]).toMatchObject({ outcome: "returned", delivered_count: 1 });
  });

  it("applies current deny rules inside source-wide authority", async () => {
    const { app, ctx } = await setup();
    app.rules.setOwnerRule("codex", "whatsapp:*", "allow");
    app.rules.setOwnerRule("codex", CHATS.family, "deny");
    const search = vi.spyOn(app.messageSource, "search");
    const reply = await app.messages.search(ctx, { query: "house", purpose, limit: 50 });
    expect(reply.pending).toBeNull();
    expect(reply.chats.map((chat) => chat.chat)).not.toContain(CHATS.family);
    expect(search.mock.calls[0]![0].chats).not.toContain(CHATS.family);
    expect(reply.chats.length).toBeGreaterThan(0);
  });

  it("rejects an explicit URI deny without message queries", async () => {
    const { app, ctx } = await setup();
    app.rules.setOwnerRule("codex", CHATS.family, "deny");
    const read = vi.spyOn(app.messageSource, "read");
    const reply = await app.messages.read({ ...ctx, approver: new FakeApprover("elicitation", allow) }, { around: `${CHATS.family}/msg/F2`, purpose });
    expect(reply).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(read).not.toHaveBeenCalled();
    expect(JSON.stringify(last(app))).not.toContain("/msg/F2");
  });

  it("makes rule authority ask when purpose is unavailable or unsuitable", async () => {
    const { app, ctx } = await setup();
    app.rules.setOwnerRule("codex", CHATS.family, "allow");
    const read = vi.spyOn(app.messageSource, "read");
    app.resolver.fail = true;
    const reply = await app.messages.read({ ...ctx, approver: new FakeApprover("elicitation") }, { chat: CHATS.family, purpose });
    expect(reply).toMatchObject({ status: "ok", chats: [] });
    expect(reply.pending!.items).toEqual(["WhatsApp query"]);
    expect(read).not.toHaveBeenCalled();
  });

  it("requires query authority for a raw name even with an exact chat grant", async () => {
    const { app, ctx } = await setup();
    legacyGrant(app.rules, "codex", CHATS.family, "old-request", "read");
    const pending = await app.messages.read({ ...ctx, approver: new FakeApprover("elicitation") }, { chat: "Family group", purpose });
    expect(pending.pending!.items).toEqual(["WhatsApp query"]);
    expect(pending.chats).toEqual([]);
    const exact = await app.messages.read(ctx, { chat: CHATS.family, purpose });
    expect(exact.pending).toBeNull();
    expect(exact.chats).toHaveLength(1);
  });

  it("returns clarification only under source authority", async () => {
    const { app, ctx } = await setup();
    app.rules.setOwnerRule("codex", "whatsapp:*", "allow");
    const reply = await app.messages.read(ctx, { chat: "Marta", purpose });
    expect(reply.status).toBe("clarify");
    expect(reply.candidates!.map((chat) => chat.chat).sort()).toEqual([CHATS.marta, CHATS.martaSilva].sort());
    expect(reply.pending).toBeNull();
  });

  it("keeps inclusive fractional boundaries and accurate digest delivery counts", async () => {
    const { app, fixture, ctx } = await setup();
    app.rules.setOwnerRule("codex", "whatsapp:*", "allow");
    const at = (minutes: number, ms = 0) => new Date(Math.floor(fixture.now.getTime() / 1000) * 1000 - minutes * 60_000 + ms).toISOString();
    const empty = await app.messages.read(ctx, { around: `${CHATS.family}/msg/F2`, since: at(45, 500), purpose });
    expect(empty).toMatchObject({ status: "ok", chats: [], pending: null });
    const bounded = await app.messages.read(ctx, { around: `${CHATS.marta}/msg/M2`, since: at(25), until: at(20), limit: 5, purpose });
    expect(bounded.chats[0]!.messages.map((message) => message.uri.split("/msg/")[1])).toEqual(["M3", "M2"]);
    const digest = await app.messages.digest(ctx, { window: "1h", per_chat: 2, purpose });
    expect(digest.chats.find((chat) => chat.chat === CHATS.family)).toMatchObject({ count: 5, delivered_count: 2, more: true });
  });
});

describe("validation and failure", () => {
  it("rejects excess terms before every source method and Jev", async () => {
    const app = makeApp();
    const ctx = { agent: app.agents.add("codex").agent, approver: new FakeApprover("elicitation") };
    const spies = (["available", "listChats", "resolveChat", "search", "countMatches", "read", "since"] as const).map((method) => vi.spyOn(app.messageSource, method));
    const reply = await app.messages.search(ctx, { query: Array.from({ length: 21 }, (_, index) => `term${index}`).join(" "), purpose });
    expect(reply).toMatchObject({ status: "not_available", chats: [], message: "Use at most 20 distinct search terms." });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(app.resolver.purposeCalls).toEqual([]);
  });

  it.each([Array.from({ length: 20 }, (_, index) => `term${index}`).join(" "),
    `${Array.from({ length: 19 }, (_, index) => `term${index}`).join(" ")} CAFÉ café cafe\u0301`])("accepts normalized terms within the limit", async (query) => {
    const { app, ctx } = await setup();
    const reply = await app.messages.search({ ...ctx, approver: new FakeApprover("elicitation") }, { query, purpose });
    expect(reply.pending!.items).toEqual(["WhatsApp query"]);
    expect(last(app).note).toBeUndefined();
  });

  it("rejects invalid input before source access", async () => {
    const app = makeApp();
    const ctx = { agent: app.agents.add("codex").agent, approver: new FakeApprover("elicitation") };
    for (const reply of [await app.messages.read(ctx, { purpose }), await app.messages.search(ctx, { query: '""', purpose }),
      await app.messages.digest(ctx, { window: "8d", purpose }), await app.messages.read(ctx, { chat: CHATS.family, limit: 101, purpose })]) {
      expect(reply).toMatchObject({ status: "not_available", pending: null, chats: [] });
    }
    expect(app.audit.tail(4).every(({ entry }) => entry.note === "invalid_input")).toBe(true);
    expect(app.resolver.purposeCalls).toEqual([]);
  });

  it("fails closed if the source fails and leaves vault tools available", async () => {
    const app = makeApp({ "vault://preferences/wines": { relevance: 0.9, purposeFit: 0.9 } });
    const ctx = { agent: app.agents.add("codex").agent, approver: new FakeApprover("none") };
    expect(await app.messages.search(ctx, { query: "house", purpose })).toMatchObject({ status: "not_available", chats: [] });
    expect(last(app).note).toBe("source_unavailable");
    expect((await app.warden.ask(ctx, { question: "Wine?", purpose: "Book dinner" })).items).toHaveLength(1);
  });
});
