import { describe, expect, it, vi } from "vitest";
import { CHATS, INJECTION } from "./fixtures/whatsapp.js";
import { FakeApprover, makeApp, makeMessagesApp } from "./helpers.js";
import type { ApprovalPrompt } from "../src/types.js";
import { SourceUnavailableError, type Message, type MessageSource } from "../src/messages/types.js";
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

describe("a chat name that changes during a call under an allow rule", () => {
  const FIRST = { [CHATS.marta]: "Alma", [CHATS.family]: "Bruno" };
  const SWAPPED = { [CHATS.marta]: "Bruno", [CHATS.family]: "Alma" };
  /** The names of the first `keep` chat lists are FIRST. After that, the two chats have exchanged their names. */
  async function swapping(keep: number) {
    const { app, ctx } = await setup();
    app.rules.setOwnerRule("codex", "whatsapp:*", "allow");
    const list = app.messageSource.listChats.bind(app.messageSource);
    let calls = 0;
    vi.spyOn(app.messageSource, "listChats").mockImplementation(async (...args) => {
      const names: Record<string, string> = ++calls <= keep ? FIRST : SWAPPED;
      return (await list(...args)).map((chat) => ({ ...chat, name: names[chat.uri] ?? chat.name }));
    });
    return { app, ctx, read: vi.spyOn(app.messageSource, "read"), search: vi.spyOn(app.messageSource, "search") };
  }
  type Swapping = Awaited<ReturnType<typeof swapping>>;
  const calls: Array<[string, (s: Swapping, chat: string) => ReturnType<Swapping["app"]["messages"]["read"]>]> = [
    ["read", (s, chat) => s.app.messages.read(s.ctx, { chat, purpose })],
    ["read around a message", (s, chat) => s.app.messages.read(s.ctx, { chat, around: `${CHATS.marta}/msg/M2`, purpose })],
    ["search", (s, chat) => s.app.messages.search(s.ctx, { query: "house", chat, purpose, limit: 50 })],
  ];

  for (const [name, call] of calls) {
    it.each([1, 2])(`${name}: returns nothing when the names change after chat list %i`, async (keep) => {
      const s = await swapping(keep);
      const reply = await call(s, "Alma");
      expect(reply).toMatchObject({ status: "not_available", chats: [], pending: null });
      expect(reply).not.toHaveProperty("candidates");
      if (keep === 1) { expect(s.read).not.toHaveBeenCalled(); expect(s.search).not.toHaveBeenCalled(); }
      const entry = last(s.app);
      expect(entry).toMatchObject({ status: "not_available", note: "chat_name_changed" });
      expect(entry.items.every((item) => item.delivered_count === 0)).toBe(true);
    });
  }

  it("still reads the named chat when the names stay", async () => {
    const s = await swapping(99);
    expect((await calls[0]![1](s, "Alma")).chats.map((chat) => chat.chat)).toEqual([CHATS.marta]);
  });

  it.each([1, 2])("still reads an exact chat, whatever its name is (%i)", async (keep) => {
    const s = await swapping(keep);
    expect((await calls[0]![1](s, CHATS.marta)).chats.map((chat) => chat.chat)).toEqual([CHATS.marta]);
  });

  it("returns no candidate that the name no longer selects", async () => {
    const { app, ctx } = await setup();
    app.rules.setOwnerRule("codex", "whatsapp:*", "allow");
    const list = app.messageSource.listChats.bind(app.messageSource);
    let count = 0;
    vi.spyOn(app.messageSource, "listChats").mockImplementation(async (...args) => {
      const renamed = ++count > 1;
      return (await list(...args)).map((chat) => renamed && chat.uri === CHATS.martaSilva ? { ...chat, name: "Bruno" } : chat);
    });
    const reply = await app.messages.read(ctx, { chat: "Marta", purpose });
    expect(reply).toMatchObject({ status: "not_available", chats: [] });
    expect(reply).not.toHaveProperty("candidates");
  });

  it("a digest names no chat, so a new name does not stop it", async () => {
    const s = await swapping(1);
    const reply = await s.app.messages.digest(s.ctx, { window: "24h", purpose });
    expect(reply.status).toBe("ok");
    expect(reply.chats.map((chat) => chat.chat)).toEqual(expect.arrayContaining([CHATS.marta, CHATS.family]));
  });
});

describe("more messages than the limit", () => {
  const START = Date.parse("2026-12-15T10:00:00Z");
  const iso = (ms: number) => new Date(START + ms).toISOString().replace(".000Z", "Z");
  /** A source that answers as the reader: inclusive times, the newest first, and the split of a read around a message. */
  function synthetic(rows: Array<{ chat: string; ms: number }>) {
    const all: Message[] = rows.map(({ chat, ms }, i) => ({ uri: `${chat}/msg/X${i}`, chat, from: "me", at: iso(ms), text: "house" })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const inside = (m: Message, r: { since?: string; until?: string }) => (!r.since || Date.parse(m.at) >= Date.parse(r.since)) && (!r.until || Date.parse(m.at) <= Date.parse(r.until));
    const chats = [...new Set(rows.map((r) => r.chat))].map((uri) => ({ uri, name: uri, kind: "person" as const, archived: false, lastMessageAt: null }));
    const limits: number[] = [];
    const source: MessageSource = {
      name: "whatsapp", available: async () => true, listChats: async () => chats, resolveChat: async () => chats, countMatches: async () => [],
      search: async (f) => { limits.push(f.limit); return all.filter((m) => f.chats!.includes(m.chat) && inside(m, f)).slice(0, f.limit); },
      read: async (chat, r) => {
        limits.push(r.limit);
        const list = all.filter((m) => m.chat === chat && inside(m, r));
        if (!r.around) return list.slice(0, r.limit);
        const index = list.findIndex((m) => m.uri === r.around);
        const before = Math.floor((r.limit - 1) / 2);
        return index < 0 ? [] : list.slice(Math.max(0, index - (r.limit - 1 - before)), index + before + 1);
      },
      since: async (_time, o) => chats.filter((c) => o.chats!.includes(c.uri)).map((chat) => { const list = all.filter((m) => m.chat === chat.uri); return { chat, count: list.length, firstAt: list.at(-1)!.at, lastAt: list[0]!.at, messages: list.slice(0, o.perChat) }; }),
    };
    const app = makeApp({}, () => new Date("2026-12-15T12:00:00Z"), { messageSource: source });
    app.rules.setOwnerRule("codex", "whatsapp:*", "allow");
    return { app, source, limits, ctx: { agent: app.agents.add("codex").agent, approver: new FakeApprover("none") } };
  }
  const [A, B, C] = [CHATS.marta, CHATS.family, CHATS.martaSilva];
  const rows = (chat: string, count: number, step = 60_000) => Array.from({ length: count }, (_, i) => ({ chat, ms: i * step }));

  it("puts the newest chat first within one second", async () => {
    const s = synthetic([{ chat: A, ms: 0 }, { chat: B, ms: 900 }]);
    expect((await s.app.messages.digest(s.ctx, { window: "24h", purpose })).chats.map((c) => c.last_at)).toEqual([iso(900), iso(0)]);
  });

  it.each([[2, 1, true], [1, 1, false], [3, 2, true], [2, 2, false], [101, 100, true], [100, 100, false]])("a read of %i messages with the limit %i: more is %s", async (count, limit, more) => {
    const s = synthetic(rows(A, count));
    const r = await s.app.messages.read(s.ctx, { chat: A, limit, purpose });
    expect(r.chats[0]).toMatchObject({ count: limit, delivered_count: limit, more });
    expect(r.chats[0]!.messages).toHaveLength(limit);
    expect(Math.max(...s.limits)).toBeLessThanOrEqual(100);
  });

  it("counts messages with the same time, and keeps the time range of the request", async () => {
    const s = synthetic(rows(A, 3, 0));
    expect((await s.app.messages.read(s.ctx, { chat: A, limit: 2, purpose })).chats[0]!.more).toBe(true);
    expect((await s.app.messages.read(s.ctx, { chat: A, limit: 3, purpose })).chats[0]!.more).toBe(false);
    const t = synthetic(rows(A, 3));
    expect((await t.app.messages.read(t.ctx, { chat: A, limit: 2, since: iso(60_000), purpose })).chats[0]!.more).toBe(false);
    expect((await t.app.messages.read(t.ctx, { chat: A, limit: 1, until: iso(0), purpose })).chats[0]!.more).toBe(false);
  });

  it.each([[100, false], [101, true], [250, true]])("a read of %i messages with one time at the limit of the reader: more is %s", async (count, more) => {
    const s = synthetic(rows(A, count, 0));
    expect((await s.app.messages.read(s.ctx, { chat: A, limit: 100, purpose })).chats[0]).toMatchObject({ delivered_count: 100, more });
    expect(Math.max(...s.limits)).toBe(100);
  });

  it("a read around a message says it for messages with one time", async () => {
    const more = async (count: number, index: number) => { const s = synthetic(rows(A, count, 0)); return (await s.app.messages.read(s.ctx, { around: `${A}/msg/X${index}`, limit: 100, purpose })).chats[0]!.more; };
    // 49 older and 50 newer messages fit. The first row is the newest here.
    expect(await more(100, 50)).toBe(false);
    expect(await more(101, 50)).toBe(true);
    expect(await more(101, 51)).toBe(true);
  });

  // 50 matches with one time fill the largest search, so the reader cannot prove that there are no more: more is true.
  it.each([[49, 49, false], [50, 49, true], [50, 50, true], [51, 50, true], [120, 50, true]])("a search with %i matches at one time and the limit %i: more is %s", async (count, limit, more) => {
    const s = synthetic([...rows(A, count, 0), { chat: B, ms: -60_000 }]);
    const r = await s.app.messages.search(s.ctx, { query: "house", limit, purpose });
    expect(r.chats).toMatchObject([{ chat: A, delivered_count: limit, more }]);
    expect(Math.max(...s.limits)).toBe(50);
  });

  it("a search with exactly 50 matches at different times proves that there are no more", async () => {
    const s = synthetic(rows(A, 50));
    expect((await s.app.messages.search(s.ctx, { query: "house", limit: 50, purpose })).chats[0]).toMatchObject({ delivered_count: 50, more: false });
  });

  it("a search says it for each chat when all matches have one time", async () => {
    const s = synthetic([...rows(A, 20, 0), ...rows(B, 40, 0)]);
    const r = await s.app.messages.search(s.ctx, { query: "house", limit: 50, purpose });
    expect(Object.fromEntries(r.chats.map((c) => [c.chat, [c.delivered_count, c.more]]))).toEqual({ [A]: [20, false], [B]: [30, true] });
    expect(Math.max(...s.limits)).toBe(50);
  });

  it("a search of 50 chats with one match each at one time needs few reads", async () => {
    const s = synthetic(Array.from({ length: 50 }, (_, i) => ({ chat: `whatsapp://chat/1555000${100 + i}@s.whatsapp.net`, ms: 0 })));
    const r = await s.app.messages.search(s.ctx, { query: "house", limit: 50, purpose });
    expect(r.chats).toHaveLength(50);
    expect(r.chats.every((c) => !c.more)).toBe(true);
    // The answer, one read of all chats, and one read of each half.
    expect(s.limits).toEqual([50, 50, 50, 50]);
  });

  it("the real reader agrees at both limits for messages with one time", async () => {
    const { app, fixture, ctx } = await setup();
    app.rules.setOwnerRule("codex", "whatsapp:*", "allow");
    const add = (id: string) => fixture.addMessage({ chat: "marta", id, minutesAgo: 25, text: "A fictional xylograph." });
    const since = new Date(Math.floor(fixture.now.getTime() / 1000) * 1000 - 25 * 60_000).toISOString();
    const search = async (limit: number) => (await app.messages.search(ctx, { query: "xylograph", chat: CHATS.marta, limit, purpose })).chats[0];
    const read = async () => (await app.messages.read(ctx, { chat: CHATS.marta, since, until: since, limit: 100, purpose })).chats[0];
    for (let i = 0; i < 49; i++) add(`XY${i}`);
    expect(await search(49)).toMatchObject({ delivered_count: 49, more: false });
    add("XY49");
    expect(await search(49)).toMatchObject({ delivered_count: 49, more: true });
    // The largest search cannot show a message past 50 with one time.
    expect(await search(50)).toMatchObject({ delivered_count: 50, more: true });
    add("XY50");
    expect(await search(50)).toMatchObject({ delivered_count: 50, more: true });
    const others = (await read())!.count - 51;
    for (let i = 51; i < 100 - others; i++) add(`XY${i}`);
    expect(await read()).toMatchObject({ delivered_count: 100, more: false });
    add("XY100");
    expect(await read()).toMatchObject({ delivered_count: 100, more: true });
  });

  it("looks at both sides of a read around a message", async () => {
    const s = synthetic(rows(A, 5));
    const more = async (index: number, limit: number, range = {}) => (await s.app.messages.read(s.ctx, { around: `${A}/msg/X${index}`, limit, ...range, purpose })).chats[0]!.more;
    expect(await more(0, 4)).toBe(true);
    expect(await more(4, 4)).toBe(true);
    expect(await more(2, 5)).toBe(false);
    expect(await more(2, 1)).toBe(true);
    expect(await more(2, 3, { since: iso(60_000), until: iso(180_000) })).toBe(false);
  });

  it("a search says it for each chat", async () => {
    // The newest three: two of A and one of B. A has an older one, and B has none. C has only older ones.
    const s = synthetic([{ chat: A, ms: 9_000 }, { chat: B, ms: 8_000 }, { chat: A, ms: 7_000 }, { chat: C, ms: 6_000 }, { chat: A, ms: 1_000 }]);
    const r = await s.app.messages.search(s.ctx, { query: "house", limit: 3, purpose });
    expect(r.chats.map((c) => [c.chat, c.count, c.more])).toEqual([[A, 2, true], [B, 1, false]]);
    const full = synthetic([...rows(A, 40), ...rows(B, 20).map((r) => ({ ...r, ms: r.ms + 3_600_000 }))]);
    const most = await full.app.messages.search(full.ctx, { query: "house", limit: 50, purpose });
    expect(most.chats.reduce((sum, c) => sum + c.delivered_count, 0)).toBe(50);
    expect(most.chats.map((c) => [c.chat, c.more]).sort()).toEqual([[A, true], [B, false]].sort());
    expect(Math.max(...full.limits)).toBeLessThanOrEqual(50);
  });

  it("agrees with the real reader", async () => {
    const { app, ctx } = await setup();
    app.rules.setOwnerRule("codex", "whatsapp:*", "allow");
    expect((await app.messages.read(ctx, { chat: CHATS.marta, limit: 1, purpose })).chats[0]).toMatchObject({ delivered_count: 1, more: true });
    expect((await app.messages.read(ctx, { chat: CHATS.marta, limit: 5, purpose })).chats[0]).toMatchObject({ delivered_count: 5, more: false });
    expect((await app.messages.search(ctx, { query: "house", chat: CHATS.marta, limit: 1, purpose })).chats[0]).toMatchObject({ delivered_count: 1, more: true });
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

  it("the self-hosted profile gives no bridge text, and an absent WhatsApp has no result", async () => {
    const app = makeApp();
    const ctx = { agent: app.agents.add("codex").agent, approver: new FakeApprover("none") };
    app.rules.setOwnerRule("codex", CHATS.family, "allow");
    expect(await app.messages.read(ctx, { chat: CHATS.family, purpose })).toMatchObject({ status: "not_available", chats: [], message: null });
  });
});
