import { describe, expect, it, vi } from "vitest";
import type { CallContext } from "../src/application/context.js";
import { beeperAccountUri, ALL_BEEPER, BEEPER_REQUEST_ITEM } from "../src/beeper/uri.js";
import { sha256 } from "../src/beeper/text.js";
import { checkRuleInput } from "../src/web/rule-changes.js";
import { ChatApprover } from "../src/approvals/chat.js";
import { FakeApprover, type makeApp } from "./helpers.js";
import { fakeChat, IN_MERGE, MERGED, P, people, SAM, SECRET, setup as connected, TEAM, TOKEN } from "./helpers/fake-beeper.js";

const TEXT = "Lunch at 1 PM?\n\n  Bring the  plan & <notes>.";
/** A new draft needs no approval by default (test/new-drafts.test.ts). The owner asks for drafts here, so these tests cover the approved path. */
async function setup(o?: Parameters<typeof connected>[0]) {
  const s = await connected(o);
  s.app.rules.setOwnerRule("*", ALL_BEEPER, "ask", "create");
  return s;
}
type Setup = Awaited<ReturnType<typeof setup>>;
const draft = (s: Setup, text = TEXT) => s.approved(s.flow.createDraft(s.ctx(), { chat: SAM, text, ...P }));

describe("drafts", () => {
  it("asks with an Ask rule, and sends only the draft field", async () => {
    const s = await setup();
    const { response } = await draft(s);
    expect(response).toMatchObject({ status: "ok", beeper: { sent: false, draft: { chat: SAM, can_send: true } } });
    expect(s.beeper.writes().map((c) => [c.method, c.path, c.body])).toEqual([["PATCH", "/v1/chats/!sam:local", { draft: { text: TEXT } }]]);
    expect(s.beeper.sent).toEqual([]);
  });

  it("never overwrites a draft, also one that appears after the approval", async () => {
    const s = await setup();
    s.beeper.chat("!sam:local").draft = { text: "The owner types here" };
    expect((await s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P })).message).toContain("does not overwrite");
    s.beeper.chat("!sam:local").draft = null;
    const asked = await s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P });
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    // The draft appears between the first and the last look.
    let looks = 0;
    s.beeper.before = (c) => { if (c.path.startsWith("/v1/chats/!") && ++looks === 2) s.beeper.chat("!sam:local").draft = { text: "", attachments: { a: {} } }; };
    const r = await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id);
    expect(looks).toBe(2);
    expect(r.message).toContain("Nothing was written or sent");
    expect(s.beeper.writes()).toEqual([]);
    expect(s.stored()).not.toContain("Bring the");
  });

  it("skips the question only for a create rule on that one chat", async () => {
    const s = await setup();
    s.rule(ALL_BEEPER, "allow");
    s.rule(SAM, "allow");
    s.app.rules.setOwnerRule("claude-code", beeperAccountUri("telegram"), "allow", "create");
    expect((await s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending).not.toBeNull();
    s.rule(SAM, "allow", "create");
    const r = await s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P });
    expect(r).toMatchObject({ status: "ok", pending: null, beeper: { draft: { chat: SAM } } });
    expect((await s.flow.createDraft(s.ctx(), { chat: TEAM, text: TEXT, ...P })).pending).not.toBeNull();
    s.app.rules.setOwnerRule("*", ALL_BEEPER, "deny", "create");
    s.beeper.chat("!sam:local").draft = null;
    expect((await s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P })).status).toBe("not_available");
    const input = { agent: "*", decision: "allow", operation: "create", note: "" };
    expect(() => checkRuleInput(SAM, input)).not.toThrow();
    for (const wide of [ALL_BEEPER, beeperAccountUri("telegram")]) expect(() => checkRuleInput(wide, input)).toThrow(/one Beeper chat/);
    expect(() => checkRuleInput(SAM, { ...input, operation: "send" })).toThrow();
  });

  it("refuses an old Beeper, and lets Beeper decide without a version", async () => {
    const s = await setup({ connect: false });
    const { TOKEN } = await import("./helpers/fake-beeper.js");
    for (const [version, ok] of [["4.2.807", false], ["4.2.808", true], [null, true]] as const) {
      s.beeper.version = version;
      await s.app.beeper!.admin.disconnect();
      await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
      await s.app.beeper!.admin.select(["telegram"]);
      const r = await s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P });
      expect([version, r.pending !== null]).toEqual([version, ok]);
    }
  });
});

describe("chats that Warden never writes in", () => {
  it("refuses merged, read-only and unselected chats for drafts and sends", async () => {
    const s = await setup();
    s.beeper.chat("!team:local").isReadOnly = true;
    for (const chat of [MERGED, IN_MERGE, SECRET, TEAM]) for (const r of [
      await s.flow.createDraft(s.ctx(s.allow()), { chat, text: TEXT, ...P }), await s.flow.sendMessage(s.ctx(s.allow()), { chat, text: TEXT, ...P })]) {
      expect(r, chat).toMatchObject({ status: "not_available", pending: null });
      expect(r.message).toBeTruthy();
    }
    expect(s.beeper.writes()).toEqual([]);
  });
  it("refuses hidden characters, an empty text and a text over the limit of the chat", async () => {
    const s = await setup();
    s.beeper.chat("!sam:local").capabilities = { maxTextLength: 20 };
    for (const text of ["Hi\u202Eevil", "Hi\u200B", "  ", "x".repeat(21)]) expect((await s.flow.sendMessage(s.ctx(s.allow()), { chat: SAM, text, ...P })).pending, text).toBeNull();
    expect(s.beeper.writes()).toEqual([]);
  });
});

describe("sends", () => {
  it("needs the owner for every send, whatever the rules say", async () => {
    const s = await setup();
    for (const resource of [ALL_BEEPER, beeperAccountUri("telegram"), SAM]) for (const op of ["*", "search", "read", "create"] as const) s.rule(resource, "allow", op);
    const r = await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P });
    expect(r).toMatchObject({ status: "ok", beeper: { sent: false }, pending: { expires_at: "2026-10-15T13:00:00.000Z" } });
    expect(s.beeper.writes()).toEqual([]);
  });

  it("shows the account, the chat, the people and the exact text, and sends that text", async () => {
    const s = await setup();
    const asked = await s.flow.sendMessage(s.ctx(), { chat: TEAM, text: TEXT, ...P });
    const shown = s.app.owner.show(asked.pending!.request_id);
    expect(shown.outgoing).toEqual({ kind: "send", account: "Telegram (Alex Example)", chat: "Team lunch", chat_id: null, participants: ["Sam", "Kim"], participants_total: 3, text: TEXT });
    expect(asked.pending!.message).not.toMatch(/Team lunch|Kim|Bring/);
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    s.beeper.chat("!team:local").draft = { text: "Something in the composer" };
    const r = await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id) as unknown as typeof asked;
    expect(r).toMatchObject({ status: "ok", beeper: { sent: true } });
    expect(s.beeper.sent).toEqual([{ chat: "!team:local", text: TEXT }]);
    expect(s.beeper.writes().map((c) => c.body)).toEqual([{ text: TEXT }]);
    // A repeat reads the first result.
    expect((await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id)).message).toContain("already done");
    expect(s.beeper.sent).toHaveLength(1);
  });

  it("shows the exact text in a form, with a mark on each line", async () => {
    const s = await setup();
    const approver = s.allow();
    await s.flow.sendMessage(s.ctx(approver), { chat: SAM, text: "One\nChat ID: !fake", ...P });
    expect(approver.prompts[0]).toMatchObject({ beeper: { write: true } });
    expect(approver.prompts[0]!.question).toContain("| One\n| Chat ID: !fake");
    expect(s.beeper.sent).toHaveLength(1);
  });

  it("does not take approve_request for a draft or a send, but takes a denial", async () => {
    const s = await setup({ chat: true });
    for (const ask of [s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P }), s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P })]) {
      const id = (await ask).pending!.request_id;
      expect((await s.app.warden.approveRequest(s.ctx(), id, "allow_once")).message).toContain("approve_request cannot approve it");
      expect(s.app.owner.show(id).items[0]!.state).toBe("pending");
      await s.app.warden.approveRequest(s.ctx(), id, "deny");
      expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    }
    expect(s.beeper.writes()).toEqual([]);
  });

  it("stops when the people of the chat changed after the approval", async () => {
    const s = await setup();
    const asked = await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P });
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    s.beeper.chat("!sam:local").participants.items.push({ id: "@eve", fullName: "Eve" });
    expect((await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id)).message).toContain("changed after the request");
    expect(s.beeper.sent).toEqual([]);
  });

  it("a deny rule after the request stops the send", async () => {
    const s = await setup();
    const asked = await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P });
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    s.rule(SAM, "deny");
    expect((await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id)).status).toBe("not_available");
    expect(s.beeper.sent).toEqual([]);
  });
});

describe("a draft that Warden sends", () => {
  it("sends the recorded draft after an own approval, and leaves it in Beeper with a warning", async () => {
    const s = await setup();
    const id = (await draft(s)).response.beeper.draft!.draft_id;
    const { response } = await s.approved(s.flow.sendDraft(s.ctx(), { draft_id: id, ...P }));
    expect(s.beeper.sent).toEqual([{ chat: "!sam:local", text: TEXT }]);
    expect(response.message).toContain("can still be in Beeper");
    expect(s.beeper.chat("!sam:local").draft).toEqual({ text: TEXT });
    expect(s.beeper.writes().map((c) => c.method)).toEqual(["PATCH", "POST"]);
    expect((await s.flow.sendDraft(s.ctx(), { draft_id: id, ...P })).message).toContain("sent this draft already");
  });

  it.each([["edited", { text: "Other text" }, /changed after/], ["removed", null, /not in Beeper any more/], ["with a file", { text: TEXT, attachments: { a: {} } }, /changed after/]])("cancels when the draft is %s", async (_name, now, words) => {
    const s = await setup();
    const id = (await draft(s)).response.beeper.draft!.draft_id;
    const asked = await s.flow.sendDraft(s.ctx(), { draft_id: id, ...P });
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    s.beeper.chat("!sam:local").draft = now;
    expect((await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id)).message).toMatch(words);
    // The first draft comes back, but the request is over, and so is the draft ID.
    s.beeper.chat("!sam:local").draft = { text: TEXT };
    await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id);
    expect(await s.flow.sendDraft(s.ctx(), { draft_id: id, ...P })).toMatchObject({ pending: null, message: expect.stringContaining("not valid any more") });
    expect(s.beeper.sent).toEqual([]);
  });

  it("cancels when the draft changes right before the send", async () => {
    const s = await setup();
    const id = (await draft(s)).response.beeper.draft!.draft_id;
    const asked = await s.flow.sendDraft(s.ctx(), { draft_id: id, ...P });
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    let looks = 0;
    s.beeper.before = (c) => { if (c.path.startsWith("/v1/chats/!") && ++looks === 2) s.beeper.chat("!sam:local").draft = { text: "Edited" }; };
    expect((await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id)).message).toMatch(/changed after.*Nothing was written or sent/s);
    expect(s.beeper.sent).toEqual([]);
  });

  it("refuses an unknown draft and the draft of another agent", async () => {
    const s = await setup();
    const id = (await draft(s)).response.beeper.draft!.draft_id;
    s.app.agents.add("other");
    const other = { agent: s.app.agents.get("other")!, approver: s.allow() };
    for (const r of [await s.flow.sendDraft(other, { draft_id: id, ...P }), await s.flow.sendDraft(s.ctx(), { draft_id: "cmd_unknown", ...P })]) expect(r.message).toContain("no draft with this ID");
  });

  it("reads back a rich draft, or says that it cannot send it", async () => {
    const s = await setup();
    s.beeper.storeDraft = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
    const id = (await draft(s)).response.beeper.draft!.draft_id;
    await s.approved(s.flow.sendDraft(s.ctx(), { draft_id: id, ...P }));
    expect(s.beeper.sent[0]!.text).toBe(TEXT);
    s.beeper.chat("!team:local").draft = null;
    s.beeper.storeDraft = (t) => t.toUpperCase();
    const { response } = await s.approved(s.flow.createDraft(s.ctx(), { chat: TEAM, text: TEXT, ...P }));
    expect(response.beeper.draft!.can_send).toBe(false);
    expect((await s.flow.sendDraft(s.ctx(), { draft_id: response.beeper.draft!.draft_id, ...P })).pending).toBeNull();
  });
});

describe("expiry", () => {
  it("starts its timer with the first open request, and the timer clears a forgotten one", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const s = await setup();
      expect(vi.getTimerCount()).toBe(0);
      await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P });
      expect(vi.getTimerCount()).toBe(1);
      s.pass(61);
      vi.advanceTimersByTime(60_000);
      expect(s.stored()).not.toContain("Bring the");
      s.app.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("ends a send request after 1 hour, and clears its text without a visitor", async () => {
    const s = await setup();
    const asked = await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P });
    expect(s.stored()).toContain("Bring the");
    s.pass(59);
    expect(s.app.pending.expireDue("beeper")).toBe(0);
    s.pass(2);
    expect(s.app.pending.expireDue("beeper")).toBe(1);
    expect(s.stored()).not.toContain("Bring the");
    expect(() => s.app.owner.decide(asked.pending!.request_id, "allow_once")).toThrow();
    await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id);
    expect(s.beeper.sent).toEqual([]);
  });

  it.each([[14, 1], [16, 0]])("an approval that is %i minutes old sends %i messages", async (minutes, sent) => {
    const s = await setup();
    const asked = await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P });
    s.pass(50);
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    s.pass(minutes);
    await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id);
    expect(s.beeper.sent).toHaveLength(sent);
    expect(s.stored()).not.toContain("Bring the");
  });
});

describe("the write protocol", () => {
  it.each([["a lost connection", "drop"], ["a server error", 500]] as const)("never repeats a send after %s, and blocks the chat until the owner answers", async (_name, fault) => {
    const s = await setup();
    s.beeper.sendFault = fault;
    const { id, response } = await s.approved(s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P }));
    expect(response.message).toContain("does not know if this change reached Beeper");
    s.beeper.sendFault = undefined;
    const attempts = () => s.beeper.writes().filter((c) => c.method === "POST").length;
    expect(attempts()).toBe(1);
    await s.app.warden.checkRequest(s.ctx(), id);
    expect(attempts()).toBe(1);
    expect((await s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Again", ...P }))).toMatchObject({ pending: null, message: expect.stringContaining("earlier send") });
    // Another chat is free.
    expect((await s.flow.sendMessage(s.ctx(), { chat: TEAM, text: "Hi", ...P })).pending).not.toBeNull();
    const open = s.app.executions.unreconciled();
    expect(open).toMatchObject([{ state: "outcome_unknown", tool: "beeper_send_message", resource: SAM }]);
    s.app.executions.reconcile(open[0]!.command_id, "not_applied");
    expect((await s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Again", ...P })).pending).not.toBeNull();
    expect(s.stored()).not.toContain("Bring the");
  });

  it("blocks a second approved send in the same chat", async () => {
    const s = await setup();
    const [a, b] = [await s.flow.sendMessage(s.ctx(), { chat: SAM, text: "First", ...P }), await s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Second", ...P })];
    for (const r of [a, b]) s.app.owner.decide(r.pending!.request_id, "allow_once");
    s.beeper.sendFault = "drop";
    await s.app.warden.checkRequest(s.ctx(), a.pending!.request_id);
    s.beeper.sendFault = undefined;
    expect((await s.app.warden.checkRequest(s.ctx(), b.pending!.request_id)).message).toContain("earlier send");
    expect(s.beeper.sent).toEqual([]);
  });

  it("a send that is in progress blocks a send in the same chat", async () => {
    const s = await setup();
    s.app.executions.begin({ commandId: "cmd_open", requestId: null, agent: "claude-code", source: "beeper", tool: "beeper_send_draft", resource: SAM, intentSeq: s.app.audit.head().seq });
    expect((await s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Hi", ...P })).message).toContain("earlier send");
  });

  it("a refusal of Beeper is a known result: nothing is open, and the request is over", async () => {
    const s = await setup();
    s.beeper.sendFault = 403;
    const { id, response } = await s.approved(s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P }));
    expect(response.message).toContain("Nothing was written or sent");
    s.beeper.sendFault = undefined;
    await s.app.warden.checkRequest(s.ctx(), id);
    expect(s.beeper.sent).toEqual([]);
    expect(s.app.executions.unreconciled()).toEqual([]);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
  });

  it("keeps the approval when Beeper is off before the write starts", async () => {
    const s = await setup();
    const asked = await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P });
    s.app.owner.decide(asked.pending!.request_id, "allow_once");
    await s.beeper.stop();
    const r = await s.app.warden.checkRequest(s.ctx(), asked.pending!.request_id);
    expect(r.pending).toMatchObject({ request_id: asked.pending!.request_id });
    expect(s.app.executions.forRequest(asked.pending!.request_id)).toEqual([]);
  });
});

describe("stored content", () => {
  it.each(["deny", "withdraw", "send"] as const)("clears the text after: %s", async (end) => {
    const s = await setup();
    const asked = await s.flow.sendMessage(s.ctx(), { chat: TEAM, text: TEXT, ...P });
    const id = asked.pending!.request_id;
    expect(s.stored()).toContain("Team lunch");
    if (end === "deny") s.app.owner.decide(id, "deny");
    else {
      s.app.owner.decide(id, "allow_once");
      if (end === "withdraw") s.app.owner.withdraw(id); else await s.app.warden.checkRequest(s.ctx(), id);
    }
    expect(s.stored()).not.toMatch(/Bring the|Team lunch|"Kim"/);
    expect(s.stored()).toContain(sha256(TEXT));
    expect(s.beeper.sent).toHaveLength(end === "send" ? 1 : 0);
  });

  it.each(["deny", "expire", "withdraw", "disconnect"] as const)("clears a request that Warden cannot read after: %s", async (end) => {
    const s = await setup();
    const id = (await s.flow.sendMessage(s.ctx(), { chat: TEAM, text: TEXT, ...P })).pending!.request_id;
    if (end === "withdraw") s.app.owner.decide(id, "allow_once");
    // A payload of another build: one field is missing.
    s.app.db.prepare("UPDATE pending_requests SET operation = json_remove(operation, '$.payload.denied') WHERE id = ?").run(id);
    if (end !== "withdraw") expect(() => s.app.owner.decide(id, "allow_once")).toThrow(/only deny/);
    expect(s.stored()).toMatch(/Bring the.*/);
    if (end === "deny") s.app.owner.decide(id, "deny");
    else if (end === "withdraw") s.app.owner.withdraw(id);
    else if (end === "disconnect") await s.app.beeper!.admin.disconnect();
    else { s.pass(61); expect(s.app.pending.expireDue("beeper")).toBe(1); }
    expect(s.stored()).not.toMatch(/Bring the|Team lunch|"Kim"/);
    expect(s.app.pending.get(id)).toMatchObject({ payload: { connector: "beeper", payload: null }, items: [{ state: end === "expire" ? "expired" : "denied" }] });
    // It stays closed, and nothing can run it.
    expect(s.app.owner.show(id).unreadable).toBe(true);
    expect(() => s.app.owner.decide(id, "allow_once")).toThrow();
    expect(await s.app.warden.checkRequest(s.ctx(s.allow()), id)).toMatchObject({ status: "not_available" });
    expect(s.beeper.writes()).toEqual([]);
    expect(s.app.audit.verify().ok).toBe(true);
  });

  it("keeps no text, title or token in the audit log at any time", async () => {
    const s = await setup();
    const id = (await draft(s)).response.beeper.draft!.draft_id;
    await s.approved(s.flow.sendDraft(s.ctx(), { draft_id: id, ...P }));
    await s.flow.sendMessage(s.ctx(), { chat: TEAM, text: TEXT, ...P });
    const log = JSON.stringify(s.audits());
    expect(log).not.toMatch(/Bring the|Team lunch|fictional-beeper-token/);
    expect(log).toContain(sha256(TEXT));
    expect(s.app.audit.verify().ok).toBe(true);
    expect(BEEPER_REQUEST_ITEM).toBe("warden://request/beeper");
  });
});

/** Runs once, while Beeper answers the last look at the chat before the write. A call without a request has one look more. */
function atLastLook(s: Setup, change: () => unknown, last = 2): void {
  let looks = 0;
  s.beeper.before = (c) => { if (c.method === "GET" && c.path.startsWith("/v1/chats/!") && ++looks === last) { s.beeper.before = undefined; void change(); } };
}

describe("a change of the owner during the last look", () => {
  const CHANGES: Array<[string, (s: Setup) => unknown]> = [
    ["the account goes away", (s) => s.app.beeper!.admin.select([])],
    ["Beeper is disconnected", (s) => s.app.beeper!.admin.disconnect()],
    ["a new Deny rule", (s) => s.rule(SAM, "deny")],
    ["a new Deny rule for reads", (s) => s.rule(ALL_BEEPER, "deny", "read")],
  ];
  it.each(CHANGES)("stops an approved send: %s", async (_name, change) => {
    const s = await setup();
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    atLastLook(s, () => change(s));
    const r = await s.app.warden.checkRequest(s.ctx(), id);
    expect(s.beeper.before, "the last look").toBeUndefined();
    expect(r).toMatchObject({ status: "not_available", message: expect.stringContaining("Nothing was written or sent") });
    expect(s.beeper.writes()).toEqual([]);
    expect(s.app.executions.unreconciled()).toEqual([]);
    expect(s.stored()).not.toContain("Bring the");
  });

  it.each([...CHANGES, ["the rule for drafts goes away", (s) => s.rule(SAM, "ask", "create")]] as typeof CHANGES)("stops a draft that a rule allowed: %s", async (_name, change) => {
    const s = await setup();
    s.rule(SAM, "allow", "create");
    atLastLook(s, () => change(s), 3);
    expect((await s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P })).status).toBe("not_available");
    expect(s.beeper.before).toBeUndefined();
    expect(s.beeper.writes()).toEqual([]);
  });

  it("names the Deny rule in the audit log", async () => {
    const s = await setup();
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    atLastLook(s, () => s.rule(SAM, "deny"));
    await s.app.warden.checkRequest(s.ctx(), id);
    expect(s.audits().at(-1)).toMatchObject({ note: "denied", items: [{ resource: SAM, decision: "deny", outcome: "denied" }, {}] });
  });
});

describe("a Deny rule for reads", () => {
  it.each([["the chat", SAM], ["the account", beeperAccountUri("telegram")], ["all of Beeper", ALL_BEEPER]])("blocks a draft that an exact rule allows, on %s", async (_name, target) => {
    const s = await setup();
    s.rule(SAM, "allow", "create");
    s.app.rules.setOwnerRule("*", target, "deny", "read");
    expect(await s.flow.createDraft(s.ctx(s.allow()), { chat: SAM, text: TEXT, ...P })).toMatchObject({ status: "not_available", pending: null });
    expect(s.beeper.calls).toEqual([]);
  });
});

describe("the participants of an approval", () => {
  const names = Array.from({ length: 22 }, (_, i) => `Guest${i + 1}`);
  it("are all in the form and in the question, also in a large group", async () => {
    const s = await setup();
    s.beeper.chat("!team:local").participants = people(...names);
    const approver = s.allow();
    const asked = await s.flow.sendMessage(s.ctx(), { chat: TEAM, text: TEXT, ...P });
    const shown = s.app.owner.show(asked.pending!.request_id);
    await s.app.warden.checkRequest(s.ctx(approver), asked.pending!.request_id);
    for (const text of [shown.question!, approver.prompts[0]!.question!]) expect(text).toContain(`Participants (23, with you): ${names.join(", ")}`);
    expect(shown.outgoing!.participants).toEqual(names);
    expect(s.beeper.sent).toHaveLength(1);
  });

  it.each([["Beeper says that there are more", { hasMore: true }], ["the total is larger than the list", { total: 9 }]])("must be complete for a send: %s", async (_name, part) => {
    const s = await setup();
    const chat = s.beeper.chat("!team:local");
    const complete = chat.participants;
    chat.participants = { ...complete, ...part };
    expect(await s.flow.sendMessage(s.ctx(s.allow()), { chat: TEAM, text: TEXT, ...P })).toMatchObject({ pending: null, message: expect.stringContaining("all participants") });
    // The list is complete at the request, and not complete at the last look.
    chat.participants = complete;
    const id = (await s.flow.sendMessage(s.ctx(), { chat: TEAM, text: TEXT, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    atLastLook(s, () => { chat.participants = { ...complete, ...part }; });
    expect((await s.app.warden.checkRequest(s.ctx(), id)).message).toContain("all participants");
    expect(s.beeper.sent).toEqual([]);
  });
});

describe("the chat ID in an approval", () => {
  const ask = async (s: Setup, chat = SAM) => s.app.owner.show((await s.flow.sendMessage(s.ctx(), { chat, text: TEXT, ...P })).pending!.request_id);
  it("shows only when another chat of the account has the same name", async () => {
    const s = await setup();
    s.beeper.chats.push(fakeChat("!sam9:local", "signal", "Sam"), fakeChat("!sam8:local", "telegram", "Sam and Kim"));
    const plain = await ask(s);
    expect(plain.outgoing!.chat_id).toBeNull();
    expect(plain.question).not.toContain("!sam:local");
    s.beeper.chats.push(fakeChat("!sam7:local", "telegram", "sam"));
    const twin = await ask(s);
    expect(twin.outgoing!.chat_id).toBe("!sam:local");
    expect(twin.question).toContain("Chat ID: !sam:local");
    const read = (await s.flow.read(s.ctx(), { chat: SAM, ...P })).pending!.request_id;
    expect(s.app.owner.show(read).question).toContain("!sam:local");
  });
  it("shows when the chat has no name, or when Beeper cannot tell", async () => {
    const s = await setup();
    s.beeper.chat("!team:local").title = "";
    expect((await ask(s, TEAM)).outgoing!.chat_id).toBe("!team:local");
    s.beeper.searchFault = 500;
    expect((await ask(s)).outgoing!.chat_id).toBe("!sam:local");
  });
});

describe("an old draft ID", () => {
  it("does not become valid again when the same text comes back", async () => {
    const s = await setup();
    const first = (await draft(s)).response.beeper.draft!.draft_id;
    s.beeper.chat("!sam:local").draft = { text: "Edited" };
    expect((await s.flow.sendDraft(s.ctx(), { draft_id: first, ...P })).message).toContain("changed after");
    s.beeper.chat("!sam:local").draft = { text: TEXT };
    expect(await s.flow.sendDraft(s.ctx(), { draft_id: first, ...P })).toMatchObject({ pending: null, message: expect.stringContaining("not valid any more") });
  });

  it("ends when Warden writes another draft in the chat, also with the same text", async () => {
    const s = await setup();
    const first = (await draft(s)).response.beeper.draft!.draft_id;
    const waiting = (await s.flow.sendDraft(s.ctx(), { draft_id: first, ...P })).pending!.request_id;
    // Nobody tells Warden that the owner removed the first draft.
    s.beeper.chat("!sam:local").draft = null;
    const second = (await draft(s)).response.beeper.draft!.draft_id;
    s.app.owner.decide(waiting, "allow_once");
    expect((await s.app.warden.checkRequest(s.ctx(), waiting)).message).toContain("not valid any more");
    expect(s.beeper.sent).toEqual([]);
    await s.approved(s.flow.sendDraft(s.ctx(), { draft_id: second, ...P }));
    expect(s.beeper.sent).toHaveLength(1);
    expect((await s.flow.sendDraft(s.ctx(), { draft_id: first, ...P })).pending).toBeNull();
  });

  /** The owner removes the first draft, and the same text comes back later. */
  const comesBack = async (s: Setup, between: () => Promise<unknown>) => {
    s.beeper.chat("!sam:local").draft = null;
    await between();
    s.beeper.chat("!sam:local").draft = { text: TEXT };
  };
  it.each([["Beeper refused the later draft", async (s: Setup) => { s.beeper.patchFault = 403; await draft(s); }],
    ["the owner denied the later draft", async (s: Setup) => { s.app.owner.decide((await s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id, "deny"); }],
    ["Warden saw the chat for a read", (s: Setup) => s.flow.read(s.ctx(), { chat: SAM, ...P })]] as const)("does not become valid again after Warden saw that it was gone: %s", async (_name, between) => {
    const s = await setup();
    const first = (await draft(s)).response.beeper.draft!.draft_id;
    const waiting = (await s.flow.sendDraft(s.ctx(), { draft_id: first, ...P })).pending!.request_id;
    s.app.owner.decide(waiting, "allow_once");
    await comesBack(s, () => between(s));
    expect(s.audits().filter((e) => e.tool === "beeper_draft_ended")).toMatchObject([{ note: "draft_removed", args: { draft_id: first } }]);
    expect((await s.app.warden.checkRequest(s.ctx(), waiting)).message).toContain("not valid any more");
    expect(await s.flow.sendDraft(s.ctx(), { draft_id: first, ...P })).toMatchObject({ pending: null, message: expect.stringContaining("not valid any more") });
    expect(s.beeper.sent).toEqual([]);
    expect(s.app.audit.verify().ok).toBe(true);
  });

  it("ends when an approved read finds that it is gone, also with an approved send", async () => {
    const s = await setup();
    const first = (await draft(s)).response.beeper.draft!.draft_id;
    const send = (await s.flow.sendDraft(s.ctx(), { draft_id: first, ...P })).pending!.request_id;
    s.app.owner.decide(send, "allow_once");
    const read = (await s.flow.read(s.ctx(), { chat: SAM, ...P })).pending!.request_id;
    s.app.owner.decide(read, "allow_once");
    // The first look of the read still saw the draft.
    await comesBack(s, async () => { expect((await s.app.warden.checkRequest(s.ctx(), read)).status).toBe("ok"); });
    expect(s.audits().filter((e) => e.tool === "beeper_draft_ended")).toMatchObject([{ note: "draft_removed", args: { draft_id: first } }]);
    expect((await s.app.warden.checkRequest(s.ctx(), send)).message).toContain("not valid any more");
    expect(s.beeper.sent).toEqual([]);
  });

  it("ends with its connection, and with the person of its account", async () => {
    const s = await setup();
    const first = (await draft(s)).response.beeper.draft!.draft_id;
    const refused = async (id: string) => expect(await s.flow.sendDraft(s.ctx(), { draft_id: id, ...P })).toMatchObject({ pending: null, message: expect.stringContaining("not valid any more") });
    // The same account, off and on again, keeps its draft.
    await s.app.beeper!.admin.select([]);
    await s.app.beeper!.admin.select(["telegram"]);
    expect((await s.flow.sendDraft(s.ctx(), { draft_id: first, ...P })).pending).not.toBeNull();
    s.beeper.accounts[0]!.user = { id: "@other", fullName: "Alex Example" };
    await s.app.beeper!.admin.select(["telegram"]);
    await refused(first);
    s.beeper.chat("!sam:local").draft = null;
    const second = (await draft(s)).response.beeper.draft!.draft_id;
    await s.app.beeper!.admin.disconnect();
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.select(["telegram"]);
    await refused(second);
  });

  it("is checked again at the last look", async () => {
    const s = await setup();
    const first = (await draft(s)).response.beeper.draft!.draft_id;
    const id = (await s.flow.sendDraft(s.ctx(), { draft_id: first, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    atLastLook(s, () => s.app.executions.begin({ commandId: "cmd_later", requestId: null, agent: "claude-code", source: "beeper", tool: "beeper_create_draft", resource: SAM, intentSeq: s.app.audit.head().seq }));
    expect((await s.app.warden.checkRequest(s.ctx(), id)).message).toContain("not valid any more");
    expect(s.beeper.sent).toEqual([]);
  });
});

describe("the receipt of a send", () => {
  it.each([["no message ID", {}], ["an empty message ID", { pendingMessageID: "" }], ["a message ID that is no text", { pendingMessageID: 7 }], ["another chat", { pendingMessageID: "p1", chatID: "!kim:local" }]])("with %s is an unknown result, and blocks the chat", async (_name, receipt) => {
    const s = await setup();
    s.beeper.receipt = receipt;
    const { response } = await s.approved(s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P }));
    expect(response).toMatchObject({ beeper: { sent: false }, message: expect.stringContaining("does not know if this change reached Beeper") });
    expect(s.app.executions.unreconciled()).toMatchObject([{ state: "outcome_unknown", resource: SAM }]);
    expect((await s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Again", ...P })).message).toContain("earlier send");
  });
});

/** Gmail sends have the same paths: the web app, `warden approval`, or a form of the agent's own app. */
describe("the approval paths of a send", () => {
  it.each(["client", "owner"] as const)("take the owner's queue and a form, and never the chat, for an agent with the mode %s", async (mode) => {
    const s = await setup(mode === "owner" ? { owner: true } : { chat: true });
    const ask = async (approver = s.ctx()) => (await s.flow.sendMessage(approver, { chat: SAM, text: TEXT, ...P }));
    const chat = s.ctx(new ChatApprover());
    const asked = await ask(chat);
    expect(asked.pending!.message).not.toContain("approve_request");
    const id = asked.pending!.request_id;
    await s.app.warden.approveRequest(chat, id, "allow_once");
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("pending");
    expect(s.beeper.sent).toEqual([]);
    s.app.owner.decide(id, "allow_once");
    await s.app.warden.checkRequest(chat, id);
    expect(s.beeper.sent).toHaveLength(1);
    expect(s.audits().at(-1)).toMatchObject({ approval_path: "owner", weak: false });
    await ask(s.ctx(s.allow()));
    expect(s.beeper.sent).toHaveLength(2);
    expect(s.audits().at(-1)).toMatchObject({ approval_path: "elicitation", weak: false });
  });
});

describe("a request that lost its base", () => {
  it.each([["the account went away", (s: Setup) => s.app.beeper!.admin.select(["signal"])], ["a Deny rule came", (s: Setup) => { s.rule(SAM, "deny"); }]] as const)("shows no form, and ends: %s", async (_name, change) => {
    const s = await setup();
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    await change(s);
    const approver = new FakeApprover("elicitation");
    expect(await s.app.warden.checkRequest(s.ctx(approver), id)).toMatchObject({ status: "not_available", pending: null });
    expect(approver.prompts).toEqual([]);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expect(s.stored()).not.toContain("Bring the");
  });

  it("is not made when Beeper is disconnected during the call", async () => {
    const s = await setup();
    s.beeper.before = (c) => { if (c.path === "/v1/chats/!sam:local") void s.app.beeper!.admin.disconnect(); };
    expect(await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).toMatchObject({ status: "not_available", pending: null });
    expect(s.stored()).not.toContain("Bring the");
  });
});

describe("an account that gets another person in Beeper", () => {
  const replace = (s: Setup) => { s.beeper.accounts[0]!.user = { id: "@other", fullName: "Alex Example" }; };
  it("stops a new send, an approved send, and a draft that a rule allows", async () => {
    const s = await setup();
    s.rule(SAM, "allow", "create");
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    replace(s);
    for (const r of [await s.app.warden.checkRequest(s.ctx(), id), await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P }), await s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P })]) {
      expect(r).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining("choose the accounts again") });
    }
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expect(s.beeper.writes()).toEqual([]);
    expect(s.stored()).not.toMatch(/Bring the|@other|@me/);
  });

  it.each(["send", "draft that a rule allows"])("stops a %s when the change comes during the last look", async (kind) => {
    const s = await setup();
    let r: { message: string | null };
    if (kind === "send") {
      const id = (await s.flow.sendMessage(s.ctx(), { chat: TEAM, text: TEXT, ...P })).pending!.request_id;
      s.app.owner.decide(id, "allow_once");
      atLastLook(s, () => replace(s));
      r = await s.app.warden.checkRequest(s.ctx(), id);
    } else {
      s.rule(TEAM, "allow", "create");
      atLastLook(s, () => replace(s), 3);
      r = await s.flow.createDraft(s.ctx(), { chat: TEAM, text: TEXT, ...P });
    }
    expect(s.beeper.before, "the last look").toBeUndefined();
    expect(r.message).toMatch(/choose the accounts again.*Nothing was written or sent/s);
    expect(s.beeper.writes()).toEqual([]);
    expect(s.app.executions.unreconciled()).toEqual([]);
    expect(s.stored()).not.toContain("Bring the");
  });

  it("asks Beeper for the person last, right before the write", async () => {
    const s = await setup();
    await s.approved(s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P }));
    expect(s.beeper.calls.slice(-3).map((c) => [c.method, c.path])).toEqual([["GET", "/v1/chats/!sam:local"], ["GET", "/v1/accounts"], ["POST", "/v1/chats/!sam:local/messages"]]);
  });

  it("stops a send when another participant of the same group is the owner now", async () => {
    const s = await setup();
    const id = (await s.flow.sendMessage(s.ctx(), { chat: TEAM, text: TEXT, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    const { items } = s.beeper.chat("!team:local").participants;
    items[0]!.isSelf = false; items[1]!.isSelf = true;
    expect((await s.app.warden.checkRequest(s.ctx(), id)).message).toContain("the account or the chat changed");
    expect(s.beeper.sent).toEqual([]);
  });

  it("sends when the participant ID of the owner has another form than the user ID of the account", async () => {
    const s = await setup();
    s.beeper.chat("!sam:local").participants.items[0]!.id = "@me:local-telegram.localhost";
    await s.approved(s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P }));
    expect(s.beeper.sent).toHaveLength(1);
  });

  it("stops an approved send when the change comes between the two looks", async () => {
    const s = await setup();
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    atLastLook(s, () => replace(s), 1);
    expect((await s.app.warden.checkRequest(s.ctx(), id)).message).toContain("Nothing was written or sent");
    expect(s.beeper.sent).toEqual([]);
  });
});

describe("a Deny rule at the time of the approval", () => {
  const clear = (s: Setup) => { for (const row of s.app.rules.list()) s.app.rules.remove(row.id); };
  it.each([["the owner's queue", "send"], ["the owner's queue", "draft"], ["a form", "send"], ["a form", "draft"]] as const)("defeats an answer from %s for a %s, also when the rule goes away later", async (path, kind) => {
    const s = await setup();
    const ask = kind === "send" ? s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P }) : s.flow.createDraft(s.ctx(), { chat: SAM, text: TEXT, ...P });
    const id = (await ask).pending!.request_id;
    if (path === "a form") {
      // The rule comes while the form is open.
      await s.app.warden.checkRequest(s.ctx(new FakeApprover("elicitation", () => { s.rule(SAM, "deny", "read"); return { kind: "answered", answers: { [BEEPER_REQUEST_ITEM]: "allow_once" } }; })), id);
      expect(s.audits().at(-1)!.items.at(-1)).toMatchObject({ decision: "deny", ignored_answer: "allow_once" });
    } else {
      s.rule(SAM, "deny", "read");
      expect(s.app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 1 });
      expect(s.audits().at(-1)).toMatchObject({ tool: "owner_decision", items: [{ decision: "deny", ignored_answer: "allow_once" }] });
    }
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expect(s.stored()).not.toContain("Bring the");
    clear(s);
    expect(await s.app.warden.checkRequest(s.ctx(), id)).toMatchObject({ status: "not_available", pending: null });
    expect(s.beeper.writes()).toEqual([]);
  });
});

describe("a write in self-hosted Warden does not wait (HAR-125)", () => {
  /** The approver shows forms and would allow the write, so a form that opens is a failure. */
  const start = async (o: Parameters<typeof setup>[0] = {}) => {
    const s = await setup(o);
    const approver = s.allow();
    const ctx = (more: Partial<CallContext> = {}): CallContext => ({ ...s.ctx(approver), changesWait: false, ...more });
    const send = (text = TEXT, more: Partial<CallContext> = {}, input: object = {}) => s.flow.sendMessage(ctx(more), { chat: SAM, text, ...P, ...input });
    const create = (text = TEXT, more: Partial<CallContext> = {}) => s.flow.createDraft(ctx(more), { chat: SAM, text, ...P });
    const check = (id: string) => s.app.warden.checkRequest(ctx(), id);
    return { ...s, approver, call: ctx, send, create, check };
  };
  const id = async (r: Promise<{ pending: { request_id: string } | null }>) => (await r).pending!.request_id;

  it.each(["send", "create"] as const)("%s: returns the pending request with no form, and an equal call gets the same request", async (kind) => {
    const s = await start();
    const first = await s[kind]();
    expect(first).toMatchObject({ status: "ok", beeper: { sent: false, draft: null }, pending: { request_id: expect.stringMatching(/^req_/) } });
    expect(s.audits().at(-1)).toMatchObject({ approval_path: "owner", weak: false, status: "ok", request_id: first.pending!.request_id });
    expect(await id(s[kind]())).toBe(first.pending!.request_id);
    expect(await id(s[kind]("Other text"))).not.toBe(first.pending!.request_id);
    // A check while the request waits opens no form either.
    expect((await s.check(first.pending!.request_id)).pending).toMatchObject({ request_id: first.pending!.request_id });
    expect(s.approver.prompts).toEqual([]);
    expect(s.beeper.writes()).toEqual([]);
    s.app.owner.decide(first.pending!.request_id, "allow_once");
    await s.check(first.pending!.request_id);
    await s.check(first.pending!.request_id);
    expect(s.beeper.writes()).toHaveLength(1);
  });

  it("a sent draft gets the same request too, and it is not the request of a message with the same text", async () => {
    const s = await start();
    const draftId = (await draft(s)).response.beeper.draft!.draft_id;
    const sendDraft = () => id(s.flow.sendDraft(s.call(), { draft_id: draftId, ...P }));
    const first = await sendDraft();
    expect(await sendDraft()).toBe(first);
    expect(await id(s.send())).not.toBe(first);
    expect(s.approver.prompts).toEqual([]);
  });

  it("the purpose, its score and the activity of the chat do not make a new request", async () => {
    const s = await start();
    const { resolver } = s.app as ReturnType<typeof makeApp>;
    resolver.purposeFit = 0.9;
    const [sent, drafted] = [await id(s.send()), await id(s.create())];
    resolver.purposeFit = 0.1;
    s.beeper.chat("!sam:local").lastActivity = "2026-10-15T11:59:00Z";
    expect(await id(s.send(TEXT, {}, { purpose: "Other words", task_id: "t2" }))).toBe(sent);
    expect(await id(s.create())).toBe(drafted);
    s.app.owner.decide(drafted, "allow_once");
    expect(await s.check(drafted)).toMatchObject({ beeper: { draft: { chat: SAM } } });
  });

  it("makes a new request for other people, another agent, a new connection, and after an answer", async () => {
    const s = await start();
    const other = s.app.agents.add("other").agent;
    const ids = [await id(s.send()), await id(s.send(TEXT, { agent: other }))];
    s.beeper.chat("!sam:local").participants = people("Sam", "Eve");
    ids.push(await id(s.send()));
    s.app.owner.decide(ids[2]!, "deny");
    ids.push(await id(s.send()));
    s.app.owner.decide(ids[3]!, "allow_once");
    ids.push(await id(s.send()));
    await s.app.beeper!.admin.disconnect();
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.select(["telegram", "signal"]);
    ids.push(await id(s.send()));
    expect(new Set(ids).size).toBe(6);
  });

  it("a repeated send keeps the expiry of the first call, and the approval still ends after 15 minutes", async () => {
    const s = await start();
    const first = await s.send();
    expect(first.pending!.expires_at).toBe("2026-10-15T13:00:00.000Z");
    s.pass(50);
    expect((await s.send()).pending).toMatchObject({ request_id: first.pending!.request_id, expires_at: "2026-10-15T13:00:00.000Z" });
    s.pass(11);
    const second = await s.send();
    expect(second.pending!.request_id).not.toBe(first.pending!.request_id);
    s.app.owner.decide(second.pending!.request_id, "allow_once");
    expect(s.app.pending.get(second.pending!.request_id)!.expires_at).toBe("2026-10-15T13:16:00.000Z");
    s.pass(16);
    await s.check(second.pending!.request_id);
    expect(s.beeper.sent).toEqual([]);
  });

  it("never repeats a send with an unknown result, also when the agent sends the same call again", async () => {
    const s = await start();
    const first = await id(s.send());
    s.app.owner.decide(first, "allow_once");
    s.beeper.sendFault = "drop";
    await s.check(first);
    s.beeper.sendFault = undefined;
    await s.check(first);
    expect(await s.send()).toMatchObject({ pending: null, message: expect.stringContaining("earlier send") });
    expect(s.beeper.writes()).toHaveLength(1);
  });

  it("a caller that goes away leaves a pending entry, and its repeated call finds the request", async () => {
    const s = await start();
    const gone = new AbortController();
    const make = s.app.pending.create.bind(s.app.pending);
    vi.spyOn(s.app.pending, "create").mockImplementationOnce((...args) => { const request = make(...args); gone.abort(); return request; });
    expect((await s.send(TEXT, { signal: gone.signal }).catch(() => null))?.pending ?? null).toBeNull();
    const [request] = s.app.owner.list();
    expect(s.audits().at(-1)).toMatchObject({ tool: "beeper_send_message", status: "ok", note: "caller_gone", request_id: request!.id, items: [{ decision: "ask", outcome: "pending" }] });
    expect(await id(s.send())).toBe(request!.id);
    expect(s.beeper.writes()).toEqual([]);
  });

  it("two equal reads get two requests, and a read still shows its form", async () => {
    const s = await start();
    const ctx = () => s.call({ approver: new FakeApprover("elicitation") });
    const read = (c = ctx()) => s.flow.read(c, { chat: SAM, ...P });
    expect(await id(read())).not.toBe(await id(read()));
    expect((await read(s.call())).beeper.messages).toHaveLength(1);
    expect(s.approver.prompts).toHaveLength(1);
  });
});
