import { describe, expect, it } from "vitest";
import { ChatApprover } from "../src/approvals/chat.js";
import { AUDIT_DECISIONS, matchesDecision } from "../src/web/pages/audit.js";
import { activityTag, itemDecisionText } from "../src/web/activity.js";
import type { AuditEntry } from "../src/audit.js";
import { ALL_BEEPER, beeperAccountUri } from "../src/beeper/uri.js";
import * as chats from "./helpers/fake-beeper.js";
import { mail } from "./helpers/fake-gmail-write.js";
import { CALLS, P, savedByWarden, setup as withAsk, type Setup } from "./helpers/gmail-setup.js";

/** No rule at all, as in a new Warden. */
const setup = (o: Parameters<typeof withAsk>[0] = {}) => withAsk({ ...o, draftsAsk: false });
const ACCOUNT = "email:work:*";
const NEW_DRAFT = "a new draft needs no approval";
/** The pages never say that a rule of the owner allowed this draft. */
const shownAsNoApproval = (entry: AuditEntry) => {
  expect(activityTag(entry)).toEqual({ text: "No approval needed", tone: "allow" });
  expect(itemDecisionText(entry.items[0]!)).toBe("A new draft needs no approval");
  expect(Object.keys(AUDIT_DECISIONS).filter((d) => matchesDecision(entry, d as keyof typeof AUDIT_DECISIONS))).toEqual(["no_approval"]);
};
const clearRules = (s: { app: Pick<Setup["app"], "rules"> }) => { for (const rule of s.app.rules.list()) s.app.rules.remove(rule.id); };
const fresh = (s: Setup, input: object = {}) => s.gmail.createDraft(s.ctx(), { to: ["kim@partner.example"], subject: "New", body: "Body", ...input, ...P });

describe("a new Gmail draft", () => {
  it("is saved without a request by default, sends nothing, and gets its audit entries", async () => {
    const s = setup();
    const r = await fresh(s);
    expect(r).toMatchObject({ status: "ok", written: true, pending: null, draft_id: expect.any(String) });
    expect(s.box.writes.map((c) => [c.method, c.path])).toEqual([["POST", "/drafts"]]);
    expect(s.box.sends).toEqual([]);
    expect(s.app.owner.list()).toEqual([]);
    const [intent, result] = s.audits().filter((e) => e.tool === "gmail_create_draft");
    const item = { decision: "allow", rule_source: "default", rule: expect.stringContaining(NEW_DRAFT), account: "work" };
    expect(intent!.items).toEqual([expect.objectContaining({ ...item, outcome: "intent" })]);
    expect(result!.items).toEqual([expect.objectContaining({ ...item, outcome: "written", content_sha256: expect.any(String) })]);
    shownAsNoApproval(result!);
    expect(result!.args).toMatchObject({ written: true, draft_id: r.draft_id, stored_sha256: expect.any(String) });
    expect(JSON.stringify([intent, result])).not.toContain("kim@partner.example");
  });

  it("a draft that an Allow rule covers still shows the rule", async () => {
    const s = setup();
    s.rule(ACCOUNT, "allow", "create");
    expect(await fresh(s)).toMatchObject({ written: true, pending: null });
    const entry = s.audits().at(-1)!;
    expect(entry.items[0]).toMatchObject({ decision: "allow", rule_source: "owner-agent-account" });
    expect(activityTag(entry)!.text).toBe("Allowed by rule");
  });

  it("the tools that change, delete or send still ask", async () => {
    for (const tool of ["gmail_update_draft", "gmail_delete_draft", "gmail_send_draft", "gmail_send_message", "gmail_modify_labels", "gmail_trash_message"] as const) {
      const s = setup();
      // gmail_update_draft: also for an own, unchanged draft of the agent.
      if (tool === "gmail_update_draft") await savedByWarden(s);
      const r = await CALLS[tool](s);
      expect(r, tool).toMatchObject({ written: false, pending: { request_id: expect.any(String) } });
      expect(s.box.writes.filter((c) => c.path !== "/drafts"), tool).toEqual([]);
    }
  });

  it.each(["email://addr/kim@partner.example", "email://domain/partner.example", "label:partners", "email:*", ACCOUNT])("on %s, only an Ask for drafts asks, and each Deny blocks", async (scope) => {
    const asks = setup();
    asks.app.labels.add("email://domain/partner.example", "partners");
    for (const who of ["claude-code", "*"]) {
      clearRules(asks);
      asks.box.calls = [];
      // "Ask me" under Default rules is an Ask for any kind of request on email:*.
      asks.rule(scope, "ask", "*", who);
      expect(await fresh(asks), `ask ${who} *`).toMatchObject({ written: true, pending: null });
      expect(asks.audits().at(-1)!.items[0]).toMatchObject({ decision: "allow", rule_source: "default" });
      asks.box.calls = [];
      asks.rule(scope, "ask", "create", who);
      const r = await fresh(asks);
      expect(r, `ask ${who} create`).toMatchObject({ written: false, pending: { request_id: expect.any(String) } });
      expect(asks.box.writes).toEqual([]);
      expect(asks.audits().at(-1)!.items[0]).toMatchObject({ decision: "ask", rule: expect.stringContaining("rule: ask (owner-") });
      expect(asks.audits().at(-1)!.items[0]!.rule_source).not.toBe("default");
      expect(await asks.approve(r)).toMatchObject({ written: true });
    }
    const denied = setup();
    denied.app.labels.add("email://domain/partner.example", "partners");
    for (const who of ["claude-code", "*"]) for (const op of ["*", "create", "read"] as const) {
      clearRules(denied);
      denied.rule(scope, "deny", op, who);
      expect(await fresh(denied), `deny ${who} ${op}`).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(denied.box.writes).toEqual([]);
    }
  });

  it("an Ask for drafts on an address of the owner, or on another person of the thread, still asks", async () => {
    const own = setup();
    own.rule("email://addr/alex@salvor.example", "ask");
    expect(await fresh(own)).toMatchObject({ written: true, pending: null });
    own.rule("email://addr/alex@salvor.example", "ask", "create");
    expect((await fresh(own)).pending).not.toBeNull();
    const thread = setup();
    thread.rule(ACCOUNT, "allow", "read");
    thread.rule("email://addr/sam@partner.example", "ask", "create");
    expect((await fresh(thread, { subject: undefined, replyToMessageId: "msg1", to: ["new@third.example"] })).pending).not.toBeNull();
  });

  it.each(["email://addr/alex@salvor.example", "email://domain/salvor.example", "label:mine"])("an Allow for drafts on the account does not pass over an Ask for drafts on an address of the owner: %s", async (scope) => {
    for (const allowed of ["claude-code", "*"]) for (const asked of ["claude-code", "*"]) {
      const s = setup();
      s.app.labels.add("email://addr/alex@salvor.example", "mine");
      s.rule(ACCOUNT, "allow", "create", allowed);
      s.rule(scope, "ask", "*", asked);
      expect(await fresh(s)).toMatchObject({ written: true, pending: null });
      s.box.calls = [];
      s.rule(scope, "ask", "create", asked);
      expect(await fresh(s), `${allowed} ${asked}`).toMatchObject({ written: false, pending: { request_id: expect.any(String) } });
      expect(s.box.writes).toEqual([]);
    }
  });

  it("an Ask on an address of the owner does not change the answer of another tool with an exact Allow", async () => {
    const s = setup();
    s.rule(ACCOUNT, "allow", "move");
    for (const op of ["*", "create", "move"] as const) s.rule("email://addr/alex@salvor.example", "ask", op);
    expect(await s.gmail.modifyLabels(s.ctx(), { messageId: "msg1", removeLabels: ["INBOX"], ...P })).toMatchObject({ written: true, pending: null });
  });

  it("an Ask for another kind of request, or of another agent, does not count", async () => {
    const s = setup();
    for (const op of ["read", "search", "update", "delete", "move"] as const) s.rule(ACCOUNT, "ask", op);
    s.rule(ACCOUNT, "ask", "*", "other-bot");
    expect(await fresh(s)).toMatchObject({ written: true, pending: null });
  });

  it("an exact Allow for any agent passes next to an Ask for any kind of request, but not next to an Ask for drafts", async () => {
    for (const scope of [ACCOUNT, "email:*"]) {
      const s = setup();
      s.rule(ACCOUNT, "allow", "create", "*");
      s.rule(scope, "ask", "*");
      expect(await fresh(s)).toMatchObject({ written: true, pending: null });
      s.rule(scope, "ask", "create");
      expect((await fresh(s)).pending).not.toBeNull();
    }
  });

  it("asks when the purpose does not fit or the check is unavailable", async () => {
    for (const fit of [0.1, null]) {
      const s = setup();
      s.app.resolver.purposeFit = fit;
      expect(await fresh(s)).toMatchObject({ written: false, pending: { request_id: expect.any(String) } });
      expect(s.box.writes).toEqual([]);
    }
  });

  const SOURCES = [{ replyToMessageId: "msg1" }, { threadId: "thr1" }, { forwardMessageId: "msg1", to: ["new@third.example"] }];
  /** As the agent calls it: a reply takes its recipients and its subject from the original message. */
  const from = (source: object) => ({ to: undefined, subject: undefined, ...source });

  it.each(SOURCES)("%j is saved without a request, also when a read of the original would ask, and gives the agent only ids", async (source) => {
    for (const readsAsk of [false, true]) {
      const s = setup();
      if (readsAsk) s.rule(ACCOUNT, "ask", "read");
      const r = await fresh(s, from(source));
      expect(r).toMatchObject({ status: "ok", written: true, pending: null });
      expect(s.box.writes.map((c) => [c.method, c.path])).toEqual([["POST", "/drafts"]]);
      expect(s.box.sends).toEqual([]);
      expect(s.app.owner.list()).toEqual([]);
      shownAsNoApproval(s.audits().at(-1)!);
      expect(r).toEqual({ status: "ok", source: "gmail", account: "work", draft_id: expect.any(String), message_id: expect.any(String), thread_id: expect.any(String), label_ids: null, written: true, pending: null, message: null });
      // Neither the answer nor the audit log holds a person, the subject or the text of the original message.
      expect(JSON.stringify([r, s.audits()])).not.toMatch(/partner\.example|Fictional budget|fictional numbers/);
    }
  });

  it.each(SOURCES)("a Deny on a person of the original blocks %j", async (source) => {
    for (const person of ["kim", "sam"]) for (const op of ["*", "create", "read"] as const) {
      const s = setup();
      s.rule(`email://addr/${person}@partner.example`, "deny", op);
      expect(await fresh(s, { ...from(source), to: ["new@third.example"] }), `${person} ${op}`).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(s.box.writes).toEqual([]);
      expect(s.audits().at(-1)).toMatchObject({ note: "denied" });
    }
  });

  it.each(SOURCES)("an Ask for drafts on a person of the original still asks for %j, also next to an Allow on the account", async (source) => {
    for (const allowed of [false, true]) for (const op of ["*", "create"] as const) {
      const s = setup();
      s.rule(ACCOUNT, "allow", "read");
      if (allowed) s.rule(ACCOUNT, "allow", "create");
      s.rule("email://addr/sam@partner.example", "ask", op);
      const r = await fresh(s, { ...from(source), to: ["new@third.example"] });
      // An Ask for any kind of request does not ask before a new draft.
      expect(r.pending === null, `${allowed} ${op}`).toBe(op === "*");
      expect(s.box.writes).toHaveLength(op === "*" ? 1 : 0);
    }
  });

  it("people that Warden cannot read stay refused", async () => {
    const s = setup();
    s.box.messages.set("bad", mail("bad", { From: "kim@partner.example", To: "alex@salvor.example", Cc: "broken <", Subject: "Bad", "Message-ID": "<bad@partner.example>" }, "Text", { threadId: "thr-bad" }));
    for (const source of [{ replyToMessageId: "bad" }, { forwardMessageId: "bad" }]) {
      expect(await fresh(s, { subject: undefined, ...source })).toMatchObject({ status: "not_available", written: false, pending: null });
    }
    expect(s.box.writes).toEqual([]);
  });

  it.each(SOURCES)("is saved also when the agent could read the draft but not the original, and no later read gives the copied text: %j", async (source) => {
    // The people of the draft decide who can read it. This person is open for reads, and the people of the original are not.
    for (const op of ["read", "search", "digest", "*"] as const) for (const allowed of [false, true]) {
      const s = setup();
      s.rule("email://addr/new@third.example", "allow", op);
      if (allowed) { s.rule("email:work:*", "allow", op); s.rule("email://domain/partner.example", "ask", op); }
      expect(await fresh(s, { ...from(source), to: ["new@third.example"] }), `${op} ${allowed}`).toMatchObject({ written: true, pending: null });
      const mail = s.app.emailMessages;
      const back = [await mail.read(s.ctx(), { chat: "new@third.example", ...P }), await mail.search(s.ctx(), { query: "numbers", chat: "new@third.example", ...P }), await mail.digest(s.ctx(), { window: "7d", ...P })];
      expect(JSON.stringify(back), `${op} ${allowed}`).not.toMatch(/fictional numbers|Fictional budget/);
    }
  });

  it("each person of the original counts for a Deny or an Ask for drafts, also one that a read does not show", async () => {
    const headers = { From: "kim@partner.example", To: "alex@salvor.example", Bcc: "bcc@fourth.example", "Reply-To": "reply@fourth.example", Sender: "sender@fourth.example", "Delivered-To": "delivered@fourth.example", Subject: "More", "Message-ID": "<more@partner.example>" };
    const start = () => {
      const s = setup();
      s.box.messages.set("more", mail("more", headers, "Text", { threadId: "thr-more" }));
      s.rule("email://addr/new@third.example", "allow", "read");
      return s;
    };
    for (const source of [{ replyToMessageId: "more" }, { forwardMessageId: "more" }]) {
      const input = { subject: undefined, to: ["new@third.example"], ...source };
      const open = start();
      open.rule("email://addr/kim@partner.example", "allow", "read");
      expect(await fresh(open, input)).toMatchObject({ written: true, pending: null });
      for (const person of ["bcc", "reply", "sender", "delivered"]) for (const decision of ["deny", "ask"] as const) {
        const s = start();
        s.rule("email://addr/kim@partner.example", "allow", "read");
        s.rule(`email://addr/${person}@fourth.example`, decision, "create");
        const r = await fresh(s, input);
        expect(r, `${person} ${decision}`).toMatchObject({ status: decision === "deny" ? "not_available" : "ok", written: false });
        expect(r.pending === null).toBe(decision === "deny");
      }
    }
  });

  it("a forward that Warden cut is saved, and the draft says so. A send of it still asks", async () => {
    const s = setup();
    s.box.messages.set("long", mail("long", { From: "kim@partner.example", To: "alex@salvor.example", Subject: "Long", "Message-ID": "<long@partner.example>" }, "x".repeat(150_000), { threadId: "thr-long" }));
    const input = { subject: undefined, forwardMessageId: "long", to: ["new@third.example"] };
    expect(await fresh(s, input)).toMatchObject({ written: true, pending: null });
    expect(Buffer.from([...s.box.drafts.values()].at(-1)!.payload.body.data!, "base64url").toString("utf8")).toContain("[The original message is longer. The rest of it is not in this forward.]");
    expect((await s.gmail.sendMessage(s.ctx(), { ...input, ...P })).pending).not.toBeNull();
    // The people of the cut message still count.
    s.rule("email://addr/kim@partner.example", "deny", "read");
    expect(await fresh(s, input)).toMatchObject({ status: "not_available", written: false, pending: null });
  });

  it("a change of a reply draft, and a reply or a forward that goes out, still ask", async () => {
    const s = setup();
    const { draft_id } = await fresh(s, from({ replyToMessageId: "msg1" }));
    s.rule(ACCOUNT, "allow", "*");
    expect((await s.gmail.updateDraft(s.ctx(), { draftId: draft_id!, to: ["kim@partner.example"], subject: "Re: Fictional budget", body: "New", ...P })).pending).not.toBeNull();
    for (const source of SOURCES) expect((await s.gmail.sendMessage(s.ctx(), { body: "Body", ...from(source), ...P })).pending).not.toBeNull();
    expect(s.box.sends).toEqual([]);
  });

  it("a Deny or an Ask that arrives while the call runs stops the draft", async () => {
    for (const decision of ["deny", "ask"] as const) {
      const s = setup();
      s.rule(ACCOUNT, "allow", "read");
      let reads = 0;
      // Two reads of the thread before the decision, and one right before the write.
      s.box.before = (call) => { if (call.path === "/threads/thr1" && ++reads === 3) s.rule("email:*", decision, "create"); };
      expect(await fresh(s, { subject: undefined, threadId: "thr1" })).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(reads).toBe(3);
      expect(s.box.writes).toEqual([]);
      expect(s.audits().at(-1)).toMatchObject({ note: decision === "deny" ? "denied" : "rules_changed", write: { phase: "result", outcome: "failed_before_send" } });
    }
  });

  it("an account that cannot write saves nothing", async () => {
    const s = setup();
    s.app.emailAccounts.setStatus("work", "needs_reconnect");
    expect(await fresh(s)).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(s.box.writes).toEqual([]);
  });

  it("a request from before this change waits for the owner, and runs one time", async () => {
    const waiting = async () => {
      const s = setup({ chat: true });
      s.rule(ACCOUNT, "ask", "create");
      const r = await fresh(s);
      // Without the rule, the request is like one that the old default made.
      clearRules(s);
      return { s, r, id: r.pending!.request_id };
    };
    const { s, r, id } = await waiting();
    expect(await s.check(id)).toMatchObject({ written: false, pending: { request_id: id } });
    expect(await s.app.warden.approveRequest(s.ctx(new ChatApprover()), id, "allow_once")).toMatchObject({ written: false });
    expect(s.box.writes).toEqual([]);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(await s.check(id)).toMatchObject({ written: false, pending: null });
    expect(s.box.writes).toHaveLength(1);
    const no = await waiting();
    no.s.app.owner.decide(no.id, "deny");
    expect(await no.s.check(no.id)).toMatchObject({ written: false, pending: null });
    expect(no.s.box.writes).toEqual([]);
  });
});

describe("a new Beeper draft", () => {
  const { SAM } = chats;
  type Beeper = Awaited<ReturnType<typeof chats.setup>>;
  const write = (s: Beeper, text = "Lunch at 1 PM?", chat = SAM) => s.flow.createDraft(s.ctx(), { chat, text, ...chats.P });

  it("is written without a request by default, sends nothing, and gets its audit entries", async () => {
    const s = await chats.setup();
    const r = await write(s);
    expect(r).toMatchObject({ status: "ok", pending: null, beeper: { sent: false, draft: { chat: SAM, can_send: true } } });
    expect(s.beeper.writes().map((c) => [c.method, c.path, c.body])).toEqual([["PATCH", "/v1/chats/!sam:local", { draft: { text: "Lunch at 1 PM?" } }]]);
    expect(s.beeper.sent).toEqual([]);
    expect(s.app.owner.list()).toEqual([]);
    const [intent, result] = s.audits().filter((e) => e.tool === "beeper_create_draft");
    const item = { resource: SAM, decision: "allow", rule_source: "default", rule: expect.stringContaining(NEW_DRAFT), account: "telegram" };
    expect(intent!.items).toEqual([expect.objectContaining({ ...item, outcome: "intent" })]);
    expect(result!.items).toEqual([expect.objectContaining({ ...item, outcome: "drafted" })]);
    shownAsNoApproval(result!);
    expect(s.stored()).not.toContain("Lunch at 1 PM?");
    // The sends of this chat still ask.
    for (const send of [s.flow.sendDraft(s.ctx(), { draft_id: r.beeper.draft!.draft_id, ...chats.P }), s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Hi", ...chats.P })]) expect((await send).pending).not.toBeNull();
    expect(s.beeper.sent).toEqual([]);
  });

  it("on the chat, the account or all of Beeper, only an Ask for drafts asks", async () => {
    const s = await chats.setup();
    for (const scope of [SAM, beeperAccountUri("telegram"), ALL_BEEPER]) for (const who of ["claude-code", "*"]) {
      clearRules(s);
      s.beeper.calls.length = 0;
      s.beeper.chat("!sam:local").draft = null;
      // "Ask me" under Default rules is an Ask for any kind of request on all of Beeper.
      s.app.rules.setOwnerRule(who, scope, "ask", "*");
      expect(await write(s), `${scope} ${who} *`).toMatchObject({ status: "ok", pending: null });
      expect(s.audits().at(-1)!.items[0]).toMatchObject({ decision: "allow", rule_source: "default" });
      s.beeper.calls.length = 0;
      s.beeper.chat("!sam:local").draft = null;
      s.app.rules.setOwnerRule(who, scope, "ask", "create");
      expect((await write(s)).pending, `${scope} ${who} create`).not.toBeNull();
      expect(s.beeper.writes()).toEqual([]);
      expect(s.audits().at(-1)!.items[0]).toMatchObject({ decision: "ask", rule: expect.stringContaining("rule: ask (owner-") });
    }
  });

  it("an Ask for drafts counts next to an Allow that is too wide for a draft", async () => {
    const s = await chats.setup();
    s.rule(beeperAccountUri("telegram"), "allow", "create");
    s.rule(ALL_BEEPER, "ask", "create");
    expect((await write(s)).pending).not.toBeNull();
    // Only an exact Allow on the chat comes before it.
    s.rule(SAM, "allow", "create");
    expect(await write(s)).toMatchObject({ status: "ok", pending: null });
  });

  it("an Ask for reads does not count, and a Deny for drafts or reads blocks", async () => {
    const reads = await chats.setup();
    for (const op of ["read", "search"] as const) reads.rule(ALL_BEEPER, "ask", op);
    expect(await write(reads)).toMatchObject({ status: "ok", pending: null });
    const s = await chats.setup();
    for (const scope of [SAM, beeperAccountUri("telegram"), ALL_BEEPER]) for (const op of ["*", "create", "read"] as const) {
      clearRules(s);
      s.rule(scope, "deny", op);
      expect(await write(s), `${scope} ${op}`).toMatchObject({ status: "not_available", pending: null });
      expect(s.beeper.writes()).toEqual([]);
    }
  });

  it("asks when the purpose does not fit or the check is unavailable", async () => {
    for (const fit of [0.1, null]) {
      const s = await chats.setup();
      (s.app as unknown as Pick<Setup["app"], "resolver">).resolver.purposeFit = fit;
      expect((await write(s)).pending).not.toBeNull();
      expect(s.beeper.writes()).toEqual([]);
    }
  });

  it("never overwrites a draft: one that is there, one that appears late, and one of a parallel call", async () => {
    const s = await chats.setup();
    const chat = s.beeper.chat("!sam:local");
    chat.draft = { text: "The owner types here" };
    expect((await write(s)).message).toContain("does not overwrite");
    chat.draft = null;
    let looks = 0;
    s.beeper.before = (c) => { if (c.path.startsWith("/v1/chats/!") && ++looks === 3) chat.draft = { text: "The owner types here" }; };
    expect((await write(s)).message).toContain("Nothing was written or sent");
    expect(looks).toBe(3);
    expect(s.beeper.writes()).toEqual([]);
    s.beeper.before = undefined;
    chat.draft = null;
    const both = await Promise.all([write(s, "One"), write(s, "Two")]);
    expect(both.filter((r) => r.status === "ok")).toHaveLength(1);
    // The fake refuses a second draft too, so the calls prove that Warden did not try it.
    expect(s.beeper.writes()).toHaveLength(1);
  });

  it("a merged or a read-only chat gets no draft", async () => {
    const s = await chats.setup();
    s.beeper.chat("!team:local").isReadOnly = true;
    for (const chat of [chats.MERGED, chats.IN_MERGE, chats.TEAM, chats.SECRET]) expect(await write(s, "Hi", chat)).toMatchObject({ status: "not_available", pending: null });
    expect(s.beeper.writes()).toEqual([]);
  });

  it("a Deny or an Ask that arrives while the call runs stops the draft", async () => {
    for (const decision of ["deny", "ask"] as const) {
      const s = await chats.setup();
      let looks = 0;
      s.beeper.before = (c) => { if (c.path.startsWith("/v1/chats/!") && ++looks === 3) s.rule(SAM, decision, "create"); };
      expect(await write(s)).toMatchObject({ status: "not_available", pending: null });
      expect(looks).toBe(3);
      expect(s.beeper.writes()).toEqual([]);
      expect(s.audits().at(-1)).toMatchObject({ note: decision === "deny" ? "denied" : "rules_changed" });
    }
  });

  it("a request from before this change waits for the owner, and does not overwrite a newer draft", async () => {
    const s = await chats.setup();
    s.rule(ALL_BEEPER, "ask", "create");
    const id = (await write(s, "Old")).pending!.request_id;
    clearRules(s);
    expect((await s.app.warden.checkRequest(s.ctx(), id)).pending).toMatchObject({ request_id: id });
    expect(s.beeper.writes()).toEqual([]);
    expect(await write(s, "New")).toMatchObject({ status: "ok", pending: null });
    s.app.owner.decide(id, "allow_once");
    expect(await s.app.warden.checkRequest(s.ctx(), id)).toMatchObject({ status: "not_available" });
    expect(s.beeper.chat("!sam:local").draft).toEqual({ text: "New" });
    expect(s.beeper.writes()).toHaveLength(1);
  });
});
