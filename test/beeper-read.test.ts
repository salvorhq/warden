import { describe, expect, it } from "vitest";
import { ALL_BEEPER, beeperAccountUri } from "../src/beeper/uri.js";
import { CHAT_UNAVAILABLE } from "../src/beeper/flow.js";
import { ChatApprover } from "../src/approvals/chat.js";
import { ElicitationApprover } from "../src/approvals/elicitation.js";
import { fakeChat, IN_MERGE, KIM, MERGED, message, P, SAM, SECRET, setup, TEAM } from "./helpers/fake-beeper.js";

describe("account selection", () => {
  it("starts with no account, so nothing is readable and no tool shows", async () => {
    const s = await setup({ select: null });
    expect(s.app.beeper!.status().accounts).toEqual([]);
    expect(s.app.toolSet.available("beeper")).toBe(false);
    for (const r of [await s.flow.listChats(s.ctx(s.allow()), P), await s.flow.read(s.ctx(s.allow()), { chat: SAM, ...P }), await s.flow.sendMessage(s.ctx(s.allow()), { chat: SAM, text: "Hi", ...P })]) {
      expect(r).toMatchObject({ status: "not_available", pending: null, beeper: { chats: [], messages: [] } });
    }
    expect(s.beeper.calls).toEqual([]);
    await s.app.beeper!.admin.select(["telegram"]);
    expect(s.app.toolSet.available("beeper")).toBe(true);
    expect(s.app.enabledSources()).toContain("beeper");
  });

  it("filters every list and search itself, also when Beeper returns too much", async () => {
    const s = await setup();
    const list = await s.flow.listChats(s.ctx(s.allow()), P);
    expect(list.beeper.chats.map((c) => c.chat)).toEqual([SAM, TEAM, KIM, IN_MERGE]);
    expect(s.beeper.calls.find((c) => c.path === "/v1/chats")!.query.getAll("accountIDs")).toEqual(["telegram", "signal"]);
    const found = await s.flow.search(s.ctx(s.allow()), { query: "lunch", ...P });
    expect(found.beeper.messages.map((m) => m.text)).toEqual(["Lunch at noon?", "Lunch on Friday"]);
    expect(JSON.stringify([list, found])).not.toMatch(/ecret|Merged Sam|Lunch in merge/);
  });

  it("gives one answer for an unselected account, an unknown chat, a denied chat and a merged chat", async () => {
    const s = await setup();
    s.rule(KIM, "deny", "read");
    const unknown = SAM.replace("sam", "nobody");
    for (const chat of [SECRET, unknown, KIM, MERGED]) {
      const r = await s.flow.read(s.ctx(s.allow()), { chat, ...P });
      expect(r, chat).toMatchObject({ status: "not_available", pending: null, message: CHAT_UNAVAILABLE });
      if (chat !== KIM) expect((await s.flow.search(s.ctx(s.allow()), { query: "lunch", chat, ...P })).message).toBe(CHAT_UNAVAILABLE);
    }
    expect(s.beeper.calls.some((c) => c.path.includes("secret") || c.path.includes("!kim") && c.path.endsWith("/messages"))).toBe(false);
  });

  it("refuses a chat that names another account than the URI", async () => {
    const s = await setup();
    s.beeper.chat("!sam:local").accountID = "slack";
    expect((await s.flow.read(s.ctx(s.allow()), { chat: SAM, ...P })).message).toBe(CHAT_UNAVAILABLE);
  });

  it("stops a pending read when the owner takes the account away", async () => {
    const s = await setup();
    const asked = await s.flow.read(s.ctx(), { chat: SAM, ...P });
    await s.app.beeper!.admin.select(["signal"]);
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    const r = await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id);
    expect(r.status).toBe("not_available");
    expect(JSON.stringify(r)).not.toContain("noon");
  });

  it("drops the results when the account goes away during the call", async () => {
    const s = await setup();
    s.rule(ALL_BEEPER, "allow");
    s.beeper.before = (call) => { if (call.path.endsWith("/messages")) { s.beeper.before = undefined; void s.app.beeper!.admin.select([]); } };
    const r = await s.flow.read(s.ctx(), { chat: SAM, ...P });
    expect(r).toMatchObject({ status: "not_available", beeper: { messages: [] } });
  });
});

describe("read approvals and rules", () => {
  it("asks by default, delivers once, and names no chat to the agent before that", async () => {
    const s = await setup();
    const asked = await s.flow.read(s.ctx(), { chat: SAM, ...P });
    expect(asked.pending!.message).not.toContain("Sam\"");
    expect(asked.beeper.messages).toEqual([]);
    const shown = s.app.owner.show(asked.pending!.request_id);
    expect(shown.question).toContain("Sam");
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    const r = await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id) as unknown as typeof asked;
    expect(r.beeper.messages).toMatchObject([{ chat: SAM, text: "Lunch at noon?", sender: "Sam" }]);
    expect((await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id)).message).toContain("already used");
  });

  it("reads without a question with an allow rule, and a deny at any level wins", async () => {
    const s = await setup();
    s.rule(ALL_BEEPER, "allow");
    expect((await s.flow.read(s.ctx(), { chat: SAM, ...P })).beeper.messages).toHaveLength(1);
    expect((await s.flow.listChats(s.ctx(), P)).beeper.chats).toHaveLength(4);
    s.rule(SAM, "deny");
    expect((await s.flow.read(s.ctx(), { chat: SAM, ...P })).status).toBe("not_available");
    expect((await s.flow.listChats(s.ctx(), P)).beeper.chats.map((c) => c.chat)).not.toContain(SAM);
    expect((await s.flow.search(s.ctx(), { query: "lunch", ...P })).beeper.messages.map((m) => m.text)).toEqual(["Lunch on Friday"]);
    s.app.rules.setOwnerRule("*", beeperAccountUri("signal"), "deny");
    s.rule(KIM, "allow");
    expect((await s.flow.read(s.ctx(), { chat: KIM, ...P })).status).toBe("not_available");
  });

  it("a deny during the request stops an approved read", async () => {
    const s = await setup();
    const asked = await s.flow.read(s.ctx(), { chat: SAM, ...P });
    s.rule(SAM, "deny");
    expect(s.app.owner.decide(asked.pending!.request_id, "allow_once")).toMatchObject({ changed: 1 });
    const r = await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id);
    expect(JSON.stringify(r)).not.toContain("noon");
  });

  it.each(["search", "list"] as const)("keeps a denial from the start of a %s, also when the owner removes the rule during the call", async (kind) => {
    const s = await setup();
    s.rule(ALL_BEEPER, "allow");
    s.rule(SAM, "deny");
    const removed = () => { for (const row of s.app.rules.list()) if (row.resource === SAM) s.app.rules.remove(row.id); };
    s.beeper.before = (c) => { if (c.path === (kind === "search" ? "/v1/messages/search" : "/v1/chats")) removed(); };
    const run = () => kind === "search" ? s.flow.search(s.ctx(), { query: "lunch", ...P }) : s.flow.listChats(s.ctx(), P);
    const uris = (r: Awaited<ReturnType<typeof run>>) => [...r.beeper.messages, ...r.beeper.chats].map((x) => x.chat);
    expect(uris(await run())).toEqual(kind === "search" ? [KIM] : [TEAM, KIM, IN_MERGE]);
    expect(s.app.rules.list()).toHaveLength(1);
    // The next read starts without the rule.
    expect(uris(await run())).toContain(SAM);
  });

  it("keeps the denial for an approved search too", async () => {
    const s = await setup();
    s.rule(SAM, "deny");
    s.beeper.before = (c) => { if (c.path === "/v1/messages/search") for (const row of s.app.rules.list()) s.app.rules.remove(row.id); };
    const { response } = await s.approved(s.flow.search(s.ctx(), { query: "lunch", ...P }));
    expect(response.beeper.messages.map((m) => m.chat)).toEqual([KIM]);
  });

  it("lets the chat approval answer a read", async () => {
    const s = await setup({ chat: true });
    const asked = await s.flow.read(s.ctx(), { chat: SAM, ...P });
    const r = await s.app.warden.approveRequest(s.ctx(), asked.pending!.request_id, "allow_once") as unknown as typeof asked;
    expect(r.beeper.messages).toHaveLength(1);
  });

  it("leaves a read for the chat when the client declines its form, and denies a send", async () => {
    const s = await setup({ chat: true });
    const declines = () => new ElicitationApprover(async () => ({ action: "decline" }), 1000, () => "item", true);
    const first = await s.flow.read({ ...s.ctx(), approver: declines() }, { chat: SAM, ...P });
    expect(first.pending!.message).toContain("Ask the owner in chat");
    const done = await s.app.warden.approveRequest(s.ctx(new ChatApprover()), first.pending!.request_id, "allow_once") as { beeper?: { messages: unknown[] } };
    expect(done.beeper!.messages).toHaveLength(1);
    const send = await s.flow.sendMessage({ ...s.ctx(), approver: declines() }, { chat: SAM, text: "Hi", ...P });
    expect(send).toMatchObject({ status: "not_available", pending: null });
    expect(s.app.owner.list()).toEqual([]);
    expect(s.beeper.sent).toEqual([]);
  });

  it("keeps an approved read for a retry when Beeper is off", async () => {
    const s = await setup();
    const asked = await s.flow.read(s.ctx(), { chat: SAM, ...P });
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    await s.beeper.stop();
    const r = await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id);
    expect(r).toMatchObject({ status: "not_available", pending: { request_id: asked.pending!.request_id } });
    expect(r.message).toContain("open Beeper");
  });

  it("clears the search words and names when a read ends", async () => {
    const s = await setup();
    const { response } = await s.approved(s.flow.search(s.ctx(), { query: "zebra lunch", ...P }));
    expect(response.status).toBe("ok");
    expect(s.stored()).not.toMatch(/zebra|noon/);
    const denied = await s.flow.search(s.ctx(), { query: "zebra two", ...P });
    expect(s.stored()).toContain("zebra two");
    s.app.owner.decide(denied.pending!.request_id, "deny");
    expect(s.stored()).not.toContain("zebra");
  });
});

/** The account ID stays, and another person has it now. The connection of Warden does not change. */
const replace = (s: Awaited<ReturnType<typeof setup>>, account = "telegram") => { s.beeper.accounts.find((a) => a.accountID === account)!.user = { id: "@other", fullName: "Alex Example" }; };

describe("an account that gets another person in Beeper", () => {
  const calls = [["a read", (s: Awaited<ReturnType<typeof setup>>) => s.flow.read(s.ctx(), { chat: SAM, ...P })], ["a search", (s: Awaited<ReturnType<typeof setup>>) => s.flow.search(s.ctx(), { query: "lunch", ...P })],
    ["a list", (s: Awaited<ReturnType<typeof setup>>) => s.flow.listChats(s.ctx(), P)]] as const;
  it.each(calls)("gives nothing to %s that a rule allows, until the owner chooses it again", async (_name, run) => {
    const s = await setup();
    s.rule(ALL_BEEPER, "allow");
    expect((await run(s)).status).toBe("ok");
    replace(s);
    s.beeper.calls.length = 0;
    expect(await run(s)).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining("choose the accounts again"), beeper: { chats: [], messages: [] } });
    expect(s.beeper.calls.map((c) => c.path)).toEqual(["/v1/accounts"]);
    expect((await s.app.beeper!.admin.accounts()).filter((a) => a.selected).map((a) => a.id)).toEqual(["signal"]);
    await s.app.beeper!.admin.select(["telegram", "signal"]);
    expect((await run(s)).status).toBe("ok");
  });

  it.each(calls)("gives nothing to %s when the change comes during the call", async (_name, run) => {
    const s = await setup();
    s.rule(ALL_BEEPER, "allow");
    s.beeper.before = (c) => { if (c.path.endsWith("/messages") || c.path === "/v1/messages/search" || c.path === "/v1/chats") replace(s); };
    expect(await run(s)).toMatchObject({ status: "not_available", beeper: { chats: [], messages: [] } });
  });

  it("does not use an approval for the earlier person, also after a new choice", async () => {
    const s = await setup();
    const id = (await s.flow.read(s.ctx(), { chat: SAM, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    replace(s);
    await s.app.beeper!.admin.select(["telegram"]);
    const r = await s.app.warden.checkRequest(s.ctx(), id);
    expect(r).toMatchObject({ status: "not_available", pending: null });
    expect(JSON.stringify(r)).not.toContain("noon");
  });

  it("keeps the approval when the account is only missing for a moment", async () => {
    const s = await setup();
    const id = (await s.flow.read(s.ctx(), { chat: SAM, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    const all = s.beeper.accounts;
    s.beeper.accounts = [];
    expect((await s.app.warden.checkRequest(s.ctx(), id)).pending).toMatchObject({ request_id: id });
    s.beeper.accounts = all;
    expect((await s.app.warden.checkRequest(s.ctx(), id)).status).toBe("ok");
  });
});

describe("a denied chat in a search or a list", () => {
  type S = Awaited<ReturnType<typeof setup>>;
  const texts = (r: Awaited<ReturnType<S["flow"]["search"]>>) => r.beeper.messages.map((m) => m.text);
  /** `hidden`: messages of the denied chat before each of the two permitted ones, and after them. */
  async function world(hidden: number, decision: "deny" | null = "deny") {
    const s = await setup();
    s.rule(ALL_BEEPER, "allow");
    if (decision) s.rule(TEAM, decision);
    const noise = (n: string) => Array.from({ length: hidden }, (_, i) => message(`x${n}${i}`, "!team:local", "telegram", "Hidden lunch"));
    s.beeper.messages = [...noise("a"), message("m1", "!sam:local", "telegram", "First lunch"), ...noise("b"), message("m2", "!kim:local", "signal", "Second lunch"), ...noise("c")];
    return s;
  }

  it.each([0, 1, 25, 60])("%i denied matches around the permitted ones change nothing in the answers", async (hidden) => {
    const s = await world(hidden);
    const first = await s.flow.search(s.ctx(), { query: "lunch", limit: 1, ...P });
    expect(texts(first)).toEqual(["First lunch"]);
    const cursor = first.beeper.next_cursor!;
    expect(cursor).toMatch(/^[\w-]+$/);
    // The cursor of Beeper names a message, so the agent does not see it.
    expect(Buffer.from(cursor, "base64url").toString("latin1")).not.toContain("at-");
    const second = await s.flow.search(s.ctx(), { query: "lunch", limit: 1, cursor, ...P });
    expect(texts(second)).toEqual(["Second lunch"]);
    // Only denied matches are left, so there is no next page.
    expect(second.beeper.next_cursor).toBeNull();
    expect((await s.flow.search(s.ctx(), { query: "lunch", limit: 2, ...P })).beeper).toMatchObject({ next_cursor: null, messages: [{}, {}] });
  });

  it("gives cursors of one length, and takes no cursor that Warden did not make", async () => {
    const lengths = new Set<number>();
    for (const hidden of [0, 60]) lengths.add((await (await world(hidden)).flow.search((await world(0)).ctx(), { query: "lunch", limit: 1, ...P })).beeper.next_cursor!.length);
    expect(lengths.size).toBe(1);
    const s = await world(0);
    const { next_cursor } = (await s.flow.search(s.ctx(), { query: "lunch", limit: 1, ...P })).beeper;
    for (const cursor of ["at-m1", `${next_cursor!.slice(0, -2)}AA`]) expect((await s.flow.search(s.ctx(), { query: "lunch", cursor, ...P })).message).toContain("next_cursor");
    expect((await s.flow.listChats(s.ctx(), { cursor: next_cursor!, ...P })).message).toContain("next_cursor");
  });

  it("does the same for an approved search, and for the list of chats", async () => {
    const s = await setup();
    s.rule(TEAM, "deny");
    s.beeper.messages = [message("x1", "!team:local", "telegram", "Hidden lunch"), message("m1", "!sam:local", "telegram", "First lunch"), message("x2", "!team:local", "telegram", "Hidden lunch")];
    const { response } = await s.approved(s.flow.search(s.ctx(), { query: "lunch", limit: 1, ...P }));
    expect(response.beeper).toMatchObject({ next_cursor: null, messages: [{ text: "First lunch" }] });
    s.rule(ALL_BEEPER, "allow");
    s.beeper.chats = [s.beeper.chat("!team:local"), ...Array.from({ length: 70 }, (_, i) => fakeChat(`!slack${i}:local`, "slack", "Other")), s.beeper.chat("!sam:local"), fakeChat("!last:local", "slack", "Other")];
    expect((await s.flow.listChats(s.ctx(), { limit: 1, ...P })).beeper).toMatchObject({ next_cursor: null, chats: [{ chat: SAM }] });
  });

  it("drops the cursor when a rule changes during the search", async () => {
    const s = await world(0, null);
    s.beeper.before = (c) => { if (c.path === "/v1/messages/search") s.rule(KIM, "deny"); };
    expect((await s.flow.search(s.ctx(), { query: "lunch", limit: 1, ...P })).beeper).toMatchObject({ next_cursor: null, messages: [{ text: "First lunch" }] });
  });
});

describe("a Deny rule at the time of the approval of a read", () => {
  it("ends the request, also when the chat gives the answer and the rule goes away later", async () => {
    const s = await setup({ chat: true });
    const id = (await s.flow.read(s.ctx(), { chat: SAM, ...P })).pending!.request_id;
    s.rule(SAM, "deny");
    await s.app.warden.approveRequest(s.ctx(), id, "allow_once");
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expect(s.audits().at(-1)!.items.at(-1)).toMatchObject({ decision: "deny", ignored_answer: "allow_once", outcome: "denied" });
    for (const row of s.app.rules.list()) s.app.rules.remove(row.id);
    expect(JSON.stringify(await s.app.warden.checkRequest(s.ctx(), id))).not.toContain("noon");
  });
});

describe("a cursor belongs to its query", () => {
  type S = Awaited<ReturnType<typeof setup>>;
  const refused = { status: "not_available", pending: null, message: expect.stringContaining("next_cursor"), beeper: { messages: [], chats: [], next_cursor: null } };
  /** "alpha" finds two permitted messages, with `hidden` denied ones between them. "beta" finds two permitted messages. */
  async function world(hidden: number) {
    const s = await setup();
    s.rule(ALL_BEEPER, "allow");
    s.rule(TEAM, "deny");
    s.beeper.findWords = true;
    s.beeper.messages = [message("a1", "!sam:local", "telegram", "alpha 1"), ...Array.from({ length: hidden }, (_, i) => message(`h${i}`, "!team:local", "telegram", "alpha hidden")), message("a2", "!kim:local", "signal", "alpha 2"),
      message("b1", "!sam:local", "telegram", "beta 1"), message("b2", "!kim:local", "signal", "beta 2")];
    return s;
  }

  it.each([0, 1])("so another search cannot tell that the first one hid %i matches", async (hidden) => {
    const s = await world(hidden);
    const cursor = (await s.flow.search(s.ctx(), { query: "alpha", limit: 1, ...P })).beeper.next_cursor!;
    s.beeper.calls.length = 0;
    expect(await s.flow.search(s.ctx(), { query: "beta", cursor, ...P })).toMatchObject(refused);
    expect(s.beeper.calls).toEqual([]);
    expect((await s.flow.search(s.ctx(), { query: "alpha", limit: 5, cursor, ...P })).beeper.messages.map((m) => m.text)).toEqual(["alpha 2"]);
  });

  it("and to its accounts, chat, times and agent", async () => {
    const s = await world(1);
    const cursor = (await s.flow.search(s.ctx(), { query: "alpha", limit: 1, ...P })).beeper.next_cursor!;
    for (const change of [{ account: "telegram" }, { chat: SAM }, { after: "2026-10-01T00:00:00Z" }, { before: "2026-11-01T00:00:00Z" }]) {
      expect(await s.flow.search(s.ctx(), { query: "alpha", cursor, ...change, ...P }), JSON.stringify(change)).toMatchObject(refused);
    }
    s.app.agents.add("other");
    s.app.rules.setOwnerRule("other", ALL_BEEPER, "allow");
    expect(await s.flow.search({ agent: s.app.agents.get("other")!, approver: s.allow() }, { query: "alpha", cursor, ...P })).toMatchObject(refused);
    await s.app.beeper!.admin.select(["telegram"]);
    expect(await s.flow.search(s.ctx(), { query: "alpha", cursor, ...P })).toMatchObject(refused);
  });

  it("for a list of chats too", async () => {
    const s = await world(0);
    const cursor = (await s.flow.listChats(s.ctx(), { limit: 1, ...P })).beeper.next_cursor!;
    expect(await s.flow.listChats(s.ctx(), { query: "Kim", cursor, ...P })).toMatchObject(refused);
    expect((await s.flow.listChats(s.ctx(), { cursor, ...P })).beeper.chats.map((c) => c.chat)).toEqual([KIM, IN_MERGE]);
  });

  it("and for the messages of one chat, where the cursor of Beeper stays hidden", async () => {
    const s = await world(0);
    s.beeper.moreMessages = "at-secret";
    const cursor = (await s.flow.read(s.ctx(), { chat: SAM, ...P })).beeper.next_cursor!;
    expect(Buffer.from(cursor, "base64url").toString("latin1")).not.toContain("at-");
    expect(await s.flow.read(s.ctx(), { chat: KIM, cursor, ...P })).toMatchObject(refused);
    s.beeper.calls.length = 0;
    expect((await s.flow.read(s.ctx(), { chat: SAM, cursor, ...P })).status).toBe("ok");
    expect(s.beeper.calls.find((c) => c.path.endsWith("/messages"))!.query.get("cursor")).toBe("at-secret");
  });

  it("also when an approval comes between", async () => {
    const s: S = await world(0);
    const cursor = (await s.flow.search(s.ctx(), { query: "alpha", limit: 1, ...P })).beeper.next_cursor!;
    s.rule(ALL_BEEPER, "ask");
    const { response } = await s.approved(s.flow.search(s.ctx(), { query: "alpha", cursor, ...P }));
    expect(response.beeper.messages.map((m) => m.text)).toEqual(["alpha 2"]);
  });
});

describe("a denied target in a list or a search that needs an approval", () => {
  type S = Awaited<ReturnType<typeof setup>>;
  const clear = (s: S) => { for (const row of s.app.rules.list()) s.app.rules.remove(row.id); };
  const ask = (s: S, kind: "search" | "list") => kind === "search" ? s.flow.search(s.ctx(), { query: "lunch", ...P }) : s.flow.listChats(s.ctx(), P);
  const uris = (r: unknown) => { const { beeper } = r as Awaited<ReturnType<typeof ask>>; return [...beeper.messages, ...beeper.chats].map((x) => x.chat); };
  const kinds = ["search", "list"] as const;

  it.each(kinds.flatMap((kind) => [[kind, "chat", SAM], [kind, "account", beeperAccountUri("telegram")]] as const))("stays out of a %s when the owner removes the rule of the %s after the approval", async (kind, _level, target) => {
    const s = await setup();
    s.app.rules.setOwnerRule("*", target, "deny");
    const id = (await ask(s, kind)).pending!.request_id;
    expect(s.app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
    clear(s);
    const got = uris(await s.app.warden.checkRequest(s.ctx(), id));
    expect(got).toContain(KIM);
    expect(got).not.toContain(SAM);
    // A new request starts without the rule.
    expect(uris((await s.approved(ask(s, kind))).response)).toContain(SAM);
  });

  it.each(kinds.flatMap((kind) => [[kind, "chat", SAM], [kind, "account", beeperAccountUri("telegram")]] as const))("ends a %s when the rule of the %s is new since the request, also when it goes away after the answer", async (kind, _level, target) => {
    const s = await setup();
    const id = (await ask(s, kind)).pending!.request_id;
    s.rule(target, "deny");
    expect(s.app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 1 });
    clear(s);
    expect(await s.app.warden.checkRequest(s.ctx(), id)).toMatchObject({ status: "not_available", pending: null, beeper: { chats: [], messages: [] } });
  });

  it("does not end for a new rule in an account that the request does not use", async () => {
    const s = await setup();
    const id = (await s.flow.search(s.ctx(), { query: "lunch", account: "signal", ...P })).pending!.request_id;
    s.rule(SAM, "deny");
    expect(s.app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
    expect(uris(await s.app.warden.checkRequest(s.ctx(), id))).toEqual([KIM]);
  });

  it("leaves no denied target in a request that is over", async () => {
    const s = await setup();
    s.rule(SAM, "deny");
    const id = (await ask(s, "search")).pending!.request_id;
    s.app.owner.decide(id, "deny");
    expect(s.app.pending.get(id)!.payload!.payload).toMatchObject({ finished: true, denied: [] });
  });

  // Superlist clears the purpose with the content (PayloadCodec.finished). Beeper clears only the content (PayloadCodec.clean).
  it("keeps the purpose and the task ID in the request and in the audit log after the request is over", async () => {
    const s = await setup();
    const id = (await s.flow.search(s.ctx(), { query: "lunch", ...P, task_id: "task-7" })).pending!.request_id;
    s.app.owner.decide(id, "deny");
    expect(s.app.pending.get(id)).toMatchObject({ purpose: P.purpose, task_id: "task-7", payload: { payload: { finished: true } } });
    const entries = s.app.audit.page({ limit: 20, filter: { requestId: id } }).map(({ entry }) => entry);
    expect(entries.map((e) => e.tool)).toContain("owner_decision");
    for (const entry of entries) expect(entry).toMatchObject({ purpose: P.purpose, task_id: "task-7" });
  });
});

describe("the approval of a list of chats", () => {
  it("says what the agent gets, also contact details", async () => {
    const s = await setup();
    s.beeper.chat("!kim:local").participants.items[1] = { id: "@kim", phoneNumber: "+15550123", isSelf: false };
    const asked = await s.flow.listChats(s.ctx(), P);
    const { question } = s.app.owner.show(asked.pending!.request_id);
    expect(question).not.toContain("Names only");
    expect(question!.split("\n")[0]).toContain("with participants and last activity");
    for (const words of ["name, IDs, network, type, participants and time of the last activity", "phone number or an email address", "no messages"]) expect(question).toContain(words);
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    const { beeper } = await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id) as unknown as typeof asked;
    const kim = beeper.chats.find((c) => c.chat === KIM)!;
    expect(kim.participants).toEqual(["+15550123"]);
    // A new field in the answer needs new words in the approval.
    expect(Object.keys(kim).sort()).toEqual(["account", "chat", "last_activity", "network", "participant_count", "participants", "title", "type"]);
  });

  const DISCLOSURE = ["name, IDs, network, type, participants and time of the last activity", "phone number or an email address", "no messages"];

  it("says it in the form of the client too", async () => {
    const s = await setup();
    s.beeper.chat("!kim:local").participants.items[1] = { id: "@kim", phoneNumber: "+15550123", isSelf: false };
    const forms: string[] = [];
    const approver = new ElicitationApprover(async ({ message: form }) => { forms.push(form); return { action: "accept", content: { query: "allow_once" } }; }, 1000, (uri) => uri);
    const agent = s.app.agents.get("claude-code")!;
    const { beeper } = await s.flow.listChats({ agent, approver }, P);
    expect(beeper.chats.find((c) => c.chat === KIM)!.participants).toEqual(["+15550123"]);
    expect(forms).toHaveLength(1);
    for (const words of DISCLOSURE) expect(forms[0]).toContain(words);
  });

  it("says it in the chat approval, without a name or an account", async () => {
    const s = await setup({ chat: true });
    s.beeper.chat("!kim:local").participants.items[1] = { id: "@kim", phoneNumber: "+15550123", isSelf: false };
    const agent = s.app.agents.get("claude-code")!;
    const ctx = { agent, approver: new ChatApprover() };
    const asked = await s.flow.listChats(ctx, { query: "Kim", ...P });
    expect(asked.pending!.message).toContain("Ask the owner in chat");
    // The agent names only the listed items to the owner, so the item holds the words too.
    for (const shown of [asked.pending!.message, asked.pending!.items.join()]) for (const words of DISCLOSURE) expect(shown).toContain(words);
    expect(JSON.stringify(asked)).not.toMatch(/15550123|Kim|Sam Example|Alex Example|telegram|signal/i);
    const r = await s.app.warden.approveRequest(ctx, asked.pending!.request_id, "allow_once") as unknown as typeof asked;
    expect(r.beeper.chats.find((c) => c.chat === KIM)!.participants).toEqual(["+15550123"]);
  });
});
