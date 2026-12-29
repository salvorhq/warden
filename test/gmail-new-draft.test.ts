import { describe, expect, it, vi } from "vitest";
import type { AuditEntry } from "../src/audit.js";
import { calendarAccess } from "../src/calendar/accounts.js";
import { driveAccess } from "../src/drive/accounts.js";
import { gmailAccess } from "../src/gmail/accounts.js";
import { buildInstructions } from "../src/mcp/instructions.js";
import type { RuleOperation } from "../src/messages/types.js";
import { connectors } from "../src/web/pages/connections-core.js";
import { activityGroupTag, activityTag, itemDecisionText } from "../src/web/activity.js";
import { AUDIT_DECISIONS, matchesDecision } from "../src/web/pages/audit.js";
import { rulesPage } from "../src/web/pages/rules.js";
import { mail } from "./helpers/fake-gmail-write.js";
import { CALLS, P, setup as withAsk, TOOLS, type Setup } from "./helpers/gmail-setup.js";

/** HAR-130. A new draft sends nothing, so it needs no approval by default. Every other change keeps its approval. */
/** No rule at all, as in a new Warden. */
const setup = (o: Parameters<typeof withAsk>[0] = {}) => withAsk({ ...o, draftsAsk: false });
const SCOPES = ["email:work:*", "email:*", "email://addr/kim@partner.example", "email://domain/partner.example", "label:partners"];
const WHO = ["claude-code", "*"];
const OWNER = "alex@salvor.example";
const draft = (s: Setup, over: object = {}) => s.gmail.createDraft(s.ctx(), { to: ["kim@partner.example"], subject: "New", body: "Body", ...P, ...over });
const make = () => { const s = setup(); s.app.labels.add("email://domain/partner.example", "partners"); return s; };
const paths = (s: Setup) => s.box.writes.map((c) => `${c.method} ${c.path}`);
const asks = (s: Setup, r: Awaited<ReturnType<typeof draft>>) => {
  expect(r).toMatchObject({ status: "ok", written: false, pending: expect.anything() });
  expect(s.box.writes).toEqual([]);
};
const saves = (s: Setup, r: Awaited<ReturnType<typeof draft>>) => {
  expect(r).toMatchObject({ status: "ok", written: true, pending: null, draft_id: expect.any(String) });
  expect(paths(s)).toEqual(["POST /drafts"]);
  expect(s.app.owner.list()).toEqual([]);
};
/** Runs `change` during the purpose check, so after the first look at the rules. */
const duringPurpose = (s: Setup, change: () => void) => {
  const real = s.app.resolver.checkPurpose.bind(s.app.resolver);
  s.app.resolver.checkPurpose = async (input) => { change(); return real(input); };
};
/** Runs `change` while Warden gets the token of the write, so only the last check before the request can see it. */
const duringToken = (s: Setup, change: () => void) => { vi.spyOn(s.app.googleTokens, "fresh").mockImplementationOnce(async () => { change(); return "at-next"; }); };

describe("a new draft without a rule", () => {
  it("is saved without a request, sends nothing, and has its audit entries", async () => {
    const s = make();
    saves(s, await draft(s));
    expect(s.box.sends).toEqual([]);
    const entries = s.audits().filter((e) => e.tool === "gmail_create_draft");
    expect(entries.map((e) => e.write?.phase)).toEqual(expect.arrayContaining(["intent", "result"]));
    const done = entries.find((e) => e.write?.phase === "result")!;
    expect(done).toMatchObject({ status: "ok", approval_path: "none", weak: false, request_id: null, write: { outcome: "succeeded" },
      args: { account: "work", written: true, draft_id: expect.any(String), stored_sha256: expect.any(String), content_sha256: expect.any(String) } });
    expect(done.items).toEqual([expect.objectContaining({ resource: "email:work:*", decision: "allow", rule_source: "default", outcome: "written",
      rule: "rule: allow (no rule asks, and a new draft sends nothing); purpose fits (0.90)" })]);
    expect(JSON.stringify(entries)).not.toContain("kim@");
    expect(s.app.audit.verify().ok).toBe(true);
  });

  it("each other tool still asks by default", async () => {
    const s = make();
    for (const tool of TOOLS.filter((t) => t !== "gmail_create_draft")) {
      const r = await CALLS[tool](s);
      expect(r, tool).toMatchObject({ status: "ok", written: false, pending: expect.anything() });
      expect(s.box.writes, tool).toEqual([]);
    }
  });

  it("the send, the change and the deletion of that draft still ask", async () => {
    const s = make();
    const { draft_id } = await draft(s);
    const draftId = draft_id!;
    for (const r of [await s.gmail.sendDraft(s.ctx(), { draftId, ...P }), await s.gmail.updateDraft(s.ctx(), { draftId, to: ["kim@partner.example"], subject: "New", body: "Second", ...P }), await s.gmail.deleteDraft(s.ctx(), { draftId, ...P })]) {
      expect(r).toMatchObject({ written: false, pending: expect.anything() });
    }
    expect(paths(s)).toEqual(["POST /drafts"]);
  });

  it("a repeated call saves another draft and makes no request", async () => {
    const s = make();
    const [a, b] = [await draft(s), await draft(s)];
    expect(a.draft_id).not.toBe(b.draft_id);
    expect(paths(s)).toEqual(["POST /drafts", "POST /drafts"]);
    expect(s.app.owner.list()).toEqual([]);
  });

  it("a lost answer of Gmail is not tried again", async () => {
    const s = make();
    s.box.nextWrite = ["lost"];
    expect(await draft(s)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.any(String) });
    expect(paths(s)).toEqual(["POST /drafts"]);
    expect(s.audits().at(-1)).toMatchObject({ write: { outcome: "outcome_unknown" } });
  });

  it("an account that cannot write saves nothing", async () => {
    const s = setup({ path: "mcp" });
    expect(await draft(s)).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(s.box.calls).toEqual([]);
  });
});

describe("a deny rule stops a new draft", () => {
  it.each(SCOPES)("on %s", async (scope) => {
    const s = make();
    for (const who of WHO) for (const op of ["create", "read", "*"] as const) {
      const { id } = s.rule(scope, "deny", op, who);
      expect(await draft(s), `${op} ${who}`).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(s.box.writes).toEqual([]);
      expect(s.audits().at(-1)).toMatchObject({ tool: "gmail_create_draft", note: "denied" });
      s.app.rules.remove(id);
    }
    // Without a rule, the same draft goes.
    saves(s, await draft(s));
  });

  it("that comes during the purpose check or right before the write", async () => {
    for (const op of ["create", "read", "*"] as const) {
      const early = make();
      duringPurpose(early, () => early.rule("email:*", "deny", op));
      expect(await draft(early)).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(early.box.writes).toEqual([]);
      // The rule comes while Warden gets the token of the write, so only the last check can see it.
      const late = make();
      duringToken(late, () => late.rule("email:*", "deny", op));
      expect(await draft(late)).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(late.box.writes).toEqual([]);
      expect(late.audits().at(-1)).toMatchObject({ note: "denied", write: { phase: "result", outcome: "failed_before_send" } });
    }
  });
});

describe("an explicit Ask rule still asks", () => {
  it.each(SCOPES)("on %s", async (scope) => {
    const s = make();
    let r: Awaited<ReturnType<typeof draft>> | undefined;
    for (const who of WHO) for (const op of ["create", "*"] as const) {
      const { id } = s.rule(scope, "ask", op, who);
      r = await draft(s);
      asks(s, r);
      const item = s.audits().at(-1)!.items[0]!;
      expect(item, `${op} ${who}`).toMatchObject({ decision: "ask" });
      expect(item.rule_source).not.toBe("default");
      if (who !== "*" || op !== "*") s.app.rules.remove(id);
    }
    expect(await s.approve(r!)).toMatchObject({ written: true });
    expect(paths(s)).toEqual(["POST /drafts"]);
  });

  it.each([`email://addr/${OWNER}`, "email://domain/salvor.example"])("on the sender: %s", async (scope) => {
    const s = make();
    s.rule(scope, "ask", "create");
    asks(s, await draft(s));
  });

  it("on a person of the thread who gets no copy", async () => {
    const s = make();
    s.rule("email:work:*", "allow", "read");
    // Reads of this person stay allowed, so only the Ask for "create" counts.
    s.rule("email://addr/sam@partner.example", "allow", "read");
    s.rule("email://addr/sam@partner.example", "ask", "create");
    asks(s, await draft(s, { replyToMessageId: "msg1", subject: undefined, to: ["new@third.example"] }));
  });

  it("an Ask of this agent wins over an exact allow for any agent", async () => {
    for (const scope of ["email:work:*", "email:*"]) {
      const s = make();
      s.rule("email:work:*", "allow", "create", "*");
      s.rule(scope, "ask", "*");
      asks(s, await draft(s));
    }
  });

  it("an Ask for another agent, another account, another person or another operation does not cover the draft", async () => {
    const other: Array<[string, RuleOperation, string]> = [["email:*", "*", "codex"], ["email:home:*", "*", "*"], ["email://addr/else@third.example", "*", "*"],
      ...(["read", "search", "update", "move", "delete"] as const).map((op): [string, RuleOperation, string] => ["email:*", op, "*"])];
    const s = make();
    for (const [scope, op, who] of other) {
      const { id } = s.rule(scope, "ask", op, who);
      expect(await draft(s), `${scope} ${op} ${who}`).toMatchObject({ written: true, pending: null });
      s.app.rules.remove(id);
    }
    expect(paths(s)).toEqual(other.map(() => "POST /drafts"));
    expect(s.app.owner.list()).toEqual([]);
  });

  it("that comes during the write stops it, and the next call asks", async () => {
    const s = make();
    duringToken(s, () => s.rule("email:*", "ask"));
    expect(await draft(s)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("needs the approval of the owner now") });
    expect(s.box.writes).toEqual([]);
    expect(s.audits().at(-1)).toMatchObject({ note: "rules_changed", items: [{ decision: "ask", rule_source: "owner-agent-source" }], write: { phase: "result", outcome: "failed_before_send" } });
    expect(await draft(s)).toMatchObject({ written: false, pending: expect.anything() });
  });
});

describe("the other reasons to ask stay", () => {
  it("a purpose that does not fit, no score, and a resolver that is down", async () => {
    for (const change of [(s: Setup) => { s.app.resolver.purposeFit = 0.1; }, (s: Setup) => { s.app.resolver.purposeFit = null; }, (s: Setup) => { s.app.resolver.fail = true; }]) {
      const s = make();
      change(s);
      asks(s, await draft(s));
    }
  });
});

describe("a reply draft and a forward draft", () => {
  const SOURCES = [{ replyToMessageId: "msg1" }, { threadId: "thr1" }, { forwardMessageId: "msg1", to: ["new@third.example"] }];
  /** As the agent calls it: a reply takes its recipients and its subject from the original message. */
  const from = (source: object) => ({ to: undefined, subject: undefined, ...source });

  it.each(SOURCES)("%j is saved without a request, also when a read of the original would ask, and gives the agent only ids", async (source) => {
    for (const readsAsk of [false, true]) {
      const s = make();
      if (readsAsk) s.rule("email:work:*", "ask", "read");
      const r = await draft(s, from(source));
      expect(r).toMatchObject({ status: "ok", written: true, pending: null });
      expect(s.box.writes.map((c) => [c.method, c.path])).toEqual([["POST", "/drafts"]]);
      expect(s.box.sends).toEqual([]);
      expect(s.app.owner.list()).toEqual([]);
      expect(s.audits().at(-1)!.items[0]).toMatchObject({ decision: "allow", rule_source: "default" });
      expect(r).toEqual({ status: "ok", source: "gmail", account: "work", draft_id: expect.any(String), message_id: expect.any(String), thread_id: expect.any(String), label_ids: null, written: true, pending: null, message: null });
      // Neither the answer nor the audit log holds a person, the subject or the text of the original message.
      expect(JSON.stringify([r, s.audits()])).not.toMatch(/partner\.example|Fictional budget|fictional numbers/);
    }
  });

  it.each(SOURCES)("a Deny on a person of the original blocks %j", async (source) => {
    for (const person of ["kim", "sam"]) for (const op of ["*", "create", "read"] as const) {
      const s = make();
      s.rule(`email://addr/${person}@partner.example`, "deny", op);
      expect(await draft(s, { ...from(source), to: ["new@third.example"] }), `${person} ${op}`).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(s.box.writes).toEqual([]);
      expect(s.audits().at(-1)).toMatchObject({ note: "denied" });
    }
  });

  it.each(SOURCES)("an Ask for drafts on a person of the original still asks for %j, also next to an Allow on the account", async (source) => {
    for (const allowed of [false, true]) for (const op of ["*", "create"] as const) {
      const s = make();
      s.rule("email:work:*", "allow", "read");
      if (allowed) s.rule("email:work:*", "allow", "create");
      s.rule("email://addr/sam@partner.example", "ask", op);
      expect((await draft(s, { ...from(source), to: ["new@third.example"] })).pending, `${allowed} ${op}`).not.toBeNull();
      expect(s.box.writes).toEqual([]);
    }
  });

  it("people that Warden cannot read stay refused", async () => {
    const s = make();
    s.box.messages.set("bad", mail("bad", { From: "kim@partner.example", To: "alex@salvor.example", Cc: "broken <", Subject: "Bad", "Message-ID": "<bad@partner.example>" }, "Text", { threadId: "thr-bad" }));
    for (const source of [{ replyToMessageId: "bad" }, { forwardMessageId: "bad" }]) {
      expect(await draft(s, { subject: undefined, ...source })).toMatchObject({ status: "not_available", written: false, pending: null });
    }
    expect(s.box.writes).toEqual([]);
  });

  it.each(SOURCES)("asks when the agent could read the original in the draft, but not in the mailbox: %j", async (source) => {
    // The people of the draft decide who can read it. This person is open for reads, and the people of the original are not.
    for (const op of ["read", "search"] as const) for (const allowed of [false, true]) {
      const s = make();
      s.rule("email://addr/new@third.example", "allow", op);
      if (allowed) s.rule("email:work:*", "allow", "create");
      const open = { ...from(source), to: ["new@third.example"] };
      expect((await draft(s, open)).pending, `${op} ${allowed}`).not.toBeNull();
      expect(s.audits().at(-1)!.items[0]!.rule).toContain("the agent could read the original message in the draft");
      // With a person who is not open in the draft too, a read of the draft asks. A Bcc does not count, because a read does not see it.
      expect((await draft(s, { ...open, bcc: ["else@fourth.example"] })).pending).not.toBeNull();
      expect(s.box.writes).toEqual([]);
      expect(await draft(s, { ...open, cc: ["else@fourth.example"] })).toMatchObject({ written: true, pending: null });
      // A new email takes nothing from another message.
      expect(await draft(s, { to: ["new@third.example"] })).toMatchObject({ written: true, pending: null });
    }
  });

  it("counts a digest as a digest does: only with a permission for the account, and only when no Ask rule makes each digest ask", async () => {
    const input = { subject: undefined, forwardMessageId: "msg1", to: ["new@third.example"] };
    // A rule for one person never lets a digest run without a question, so the agent cannot read the draft.
    const person = make();
    person.rule("email://addr/new@third.example", "allow", "digest");
    expect(await draft(person, input)).toMatchObject({ written: true, pending: null });
    const account = make();
    account.rule("email:work:*", "allow", "digest");
    account.rule("email://addr/kim@partner.example", "deny", "digest");
    expect((await draft(account, input)).pending).not.toBeNull();
    expect(account.box.writes).toEqual([]);
    // Now each digest asks first, for the draft too.
    account.rule("email://addr/else@fourth.example", "ask", "digest");
    expect(await draft(account, input)).toMatchObject({ written: true, pending: null });
  });

  it("looks at From, To and Cc of the original, as a read does. The other people of it count for a Deny or an Ask for drafts", async () => {
    const headers = { From: "kim@partner.example", To: "alex@salvor.example", Bcc: "bcc@fourth.example", "Reply-To": "reply@fourth.example", Sender: "sender@fourth.example", "Delivered-To": "delivered@fourth.example", Subject: "More", "Message-ID": "<more@partner.example>" };
    const start = () => {
      const s = make();
      s.box.messages.set("more", mail("more", headers, "Text", { threadId: "thr-more" }));
      s.rule("email://addr/new@third.example", "allow", "read");
      return s;
    };
    for (const source of [{ replyToMessageId: "more" }, { forwardMessageId: "more" }]) {
      const input = { subject: undefined, to: ["new@third.example"], ...source };
      const open = start();
      open.rule("email://addr/kim@partner.example", "allow", "read");
      expect(await draft(open, input)).toMatchObject({ written: true, pending: null });
      expect((await draft(start(), input)).pending).not.toBeNull();
      for (const person of ["bcc", "reply", "sender", "delivered"]) for (const decision of ["deny", "ask"] as const) {
        const s = start();
        s.rule("email://addr/kim@partner.example", "allow", "read");
        s.rule(`email://addr/${person}@fourth.example`, decision, "create");
        const r = await draft(s, input);
        expect(r, `${person} ${decision}`).toMatchObject({ status: decision === "deny" ? "not_available" : "ok", written: false });
        expect(r.pending === null).toBe(decision === "deny");
      }
    }
  });

  it("a forward to nobody or to another account of the owner asks too, when only the account is open for reads", async () => {
    // Only addresses of the owner, also of another account: the rule on the account decides about a read of the draft.
    for (const to of [[], ["alex@home.example"]]) {
      const s = make();
      s.app.emailAccounts.add("home", "alex@home.example", "api");
      s.rule("email:work:*", "allow", "read");
      s.rule("email://domain/partner.example", "ask", "read");
      expect((await draft(s, { account: "work", subject: undefined, forwardMessageId: "msg1", to })).pending).not.toBeNull();
    }
  });

  it("a forward that Warden cut is saved, and the draft says so. A send of it still asks", async () => {
    const s = make();
    s.box.messages.set("long", mail("long", { From: "kim@partner.example", To: "alex@salvor.example", Subject: "Long", "Message-ID": "<long@partner.example>" }, "x".repeat(150_000), { threadId: "thr-long" }));
    const input = { subject: undefined, forwardMessageId: "long", to: ["new@third.example"] };
    expect(await draft(s, input)).toMatchObject({ written: true, pending: null });
    expect(Buffer.from([...s.box.drafts.values()].at(-1)!.payload.body.data!, "base64url").toString("utf8")).toContain("[The original message is longer. The rest of it is not in this forward.]");
    expect((await s.gmail.sendMessage(s.ctx(), { ...input, ...P })).pending).not.toBeNull();
    // The people of the cut message still count.
    s.rule("email://addr/kim@partner.example", "deny", "read");
    expect(await draft(s, input)).toMatchObject({ status: "not_available", written: false, pending: null });
  });

  it("a change of a reply draft, and a reply or a forward that goes out, still ask", async () => {
    const s = make();
    const { draft_id } = await draft(s, from({ replyToMessageId: "msg1" }));
    s.rule("email:work:*", "allow", "*");
    expect((await s.gmail.updateDraft(s.ctx(), { draftId: draft_id!, to: ["kim@partner.example"], subject: "Re: Fictional budget", body: "New", ...P })).pending).not.toBeNull();
    for (const source of SOURCES) expect((await s.gmail.sendMessage(s.ctx(), { body: "Body", ...from(source), ...P })).pending).not.toBeNull();
    expect(s.box.sends).toEqual([]);
  });
});

describe("a Warden without a purpose check, as Warden Cloud", () => {
  /** The resolver says that this product has no purpose check, and it gives no score. */
  const cloud = () => { const s = make(); Object.assign(s.app.resolver, { noPurposeCheck: true, purposeFit: null }); return s; };

  it("saves a new draft, a reply and a forward without a request", async () => {
    for (const source of [{}, { replyToMessageId: "msg1", to: undefined, subject: undefined }, { forwardMessageId: "msg1", subject: undefined }]) {
      const s = cloud();
      saves(s, await draft(s, source));
      expect(s.box.sends).toEqual([]);
      const done = s.audits().at(-1)!;
      expect(done.items[0]).toMatchObject({ decision: "allow", rule_source: "default", rule: expect.stringContaining("this Warden has no purpose check") });
      expect(done.jev).toMatchObject({ purpose_fit: null });
    }
  });

  it("still asks when the check is down, gives no score without the statement, or gives a score that does not fit or is not valid", async () => {
    const cases: Array<[string, (s: Setup) => void]> = [
      ["down, with the statement", (s) => { Object.assign(s.app.resolver, { noPurposeCheck: true }); s.app.resolver.fail = true; }],
      ["down", (s) => { s.app.resolver.fail = true; }],
      ["no score, without the statement", (s) => { s.app.resolver.purposeFit = null; }],
      ["the statement is false", (s) => { Object.assign(s.app.resolver, { noPurposeCheck: false, purposeFit: null }); }],
      ...[0.1, Number.NaN, 7, undefined as unknown as number].map((fit): [string, (s: Setup) => void] => [`${fit}, with the statement`, (s) => {
        Object.assign(s.app.resolver, { noPurposeCheck: true, checkPurpose: async () => ({ fit }) });
      }]),
    ];
    for (const [name, change] of cases) {
      const s = make();
      change(s);
      const r = await draft(s);
      expect(r, name).toMatchObject({ status: "ok", written: false, pending: expect.anything() });
      expect(s.box.writes, name).toEqual([]);
    }
  });

  it("an Allow rule for new drafts passes as the default does, and shows the rule", async () => {
    for (const who of WHO) {
      const s = cloud();
      s.rule("email:work:*", "allow", "create", who);
      saves(s, await draft(s));
      expect(s.audits().at(-1)!.items[0]).toMatchObject({ decision: "allow", rule_source: who === "*" ? "owner-all-account" : "owner-agent-account", rule: expect.stringContaining("this Warden has no purpose check") });
      expect(activityTag(s.audits().at(-1)!)!.text).toBe("Allowed by rule");
    }
  });

  it("an Allow rule for new drafts still asks on a low score, on an outage, and on no score without the statement", async () => {
    for (const change of [(s: Setup) => { s.app.resolver.purposeFit = 0.1; }, (s: Setup) => { s.app.resolver.purposeFit = null; }, (s: Setup) => { s.app.resolver.fail = true; },
      (s: Setup) => { Object.assign(s.app.resolver, { noPurposeCheck: true, purposeFit: 0.1 }); }, (s: Setup) => { Object.assign(s.app.resolver, { noPurposeCheck: true }); s.app.resolver.fail = true; }]) {
      const s = make();
      s.rule("email:work:*", "allow", "create");
      change(s);
      asks(s, await draft(s));
    }
  });

  it("does not ask because of a read of the draft: there, each read asks", async () => {
    for (const source of [{ replyToMessageId: "msg1" }, { forwardMessageId: "msg1" }]) {
      const s = cloud();
      s.rule("email://addr/new@third.example", "allow", "*");
      saves(s, await draft(s, { ...source, subject: undefined, to: ["new@third.example"] }));
      expect((await s.app.emailMessages.read(s.ctx(), { chat: "new@third.example", ...P })).pending).not.toBeNull();
    }
  });

  it("an Allow rule still asks for each other change", async () => {
    const s = cloud();
    for (const op of ["*", "create", "update", "move", "delete"] as const) for (const who of WHO) s.rule("email:work:*", "allow", op, who);
    for (const tool of TOOLS.filter((t) => t !== "gmail_create_draft")) {
      const before = s.box.writes.length;
      const r = await CALLS[tool](s);
      expect(r, tool).toMatchObject({ status: "ok", written: false, pending: expect.anything() });
      if (tool !== "gmail_send_draft") expect(s.box.writes.length, tool).toBe(before);
      expect(s.box.sends, tool).toEqual([]);
    }
  });

  it("a read still asks, also with an Allow rule", async () => {
    const s = cloud();
    s.rule("email:*", "allow", "*", "*");
    const r = await s.app.emailMessages.search(s.ctx(), { query: "budget", ...P });
    expect(r).toMatchObject({ pending: expect.anything() });
    expect(s.box.calls).toEqual([]);
  });

  it.each(SCOPES)("a Deny blocks and an Ask asks on %s", async (scope) => {
    for (const op of ["create", "*"] as const) {
      const denied = cloud();
      denied.rule(scope, "deny", op);
      expect(await draft(denied)).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(denied.box.writes).toEqual([]);
      const asked = cloud();
      asked.rule(scope, "ask", op);
      asks(asked, await draft(asked));
    }
  });

  it("a Deny or an Ask that comes late stops the draft", async () => {
    for (const decision of ["deny", "ask"] as const) {
      const late = cloud();
      duringToken(late, () => late.rule("email:*", decision, "create"));
      expect(await draft(late)).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(late.box.writes).toEqual([]);
    }
  });
});

describe("a request from before this change", () => {
  /** The stored row has the same form as one of an earlier version: an open request, and no rule. */
  const old = async () => {
    const s = make();
    const row = s.rule("email:work:*", "ask", "create");
    const r = await draft(s);
    asks(s, r);
    s.app.rules.remove(row.id);
    return { s, r, id: r.pending!.request_id };
  };

  it("stays open until the owner answers, and then runs one time", async () => {
    const { s, r, id } = await old();
    expect(await s.check(id)).toMatchObject({ written: false, pending: expect.anything() });
    expect(s.box.writes).toEqual([]);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(await s.check(id)).toMatchObject({ written: false, pending: null });
    expect(paths(s)).toEqual(["POST /drafts"]);
  });

  it("saves nothing after a denial, also when a deny rule closes it", async () => {
    const denied = await old();
    denied.s.app.owner.decide(denied.id, "deny");
    expect(await denied.s.check(denied.id)).toMatchObject({ status: "not_available", written: false });
    const ruled = await old();
    ruled.s.app.owner.decide(ruled.id, "allow_once");
    ruled.s.rule("email:*", "deny", "read");
    expect(await ruled.s.check(ruled.id)).toMatchObject({ status: "not_available", written: false });
    for (const { s } of [denied, ruled]) expect(s.box.writes).toEqual([]);
  });

  it("the agent cannot approve it in the chat", async () => {
    const s = setup({ chat: true });
    s.rule("email:work:*", "ask", "create");
    const r = await draft(s);
    expect(await s.gmail.resume(s.ctx(), r.pending!.request_id, "allow_once")).toMatchObject({ written: false, message: expect.stringContaining("needs the owner's own answer") });
    expect(s.box.writes).toEqual([]);
  });
});

describe("Activity", () => {
  const filters = (entry: AuditEntry) => Object.keys(AUDIT_DECISIONS).filter((d) => matchesDecision(entry, d as keyof typeof AUDIT_DECISIONS));

  it("says that a new draft needs no approval, in the detail, the grouped entries and the filter", async () => {
    for (const noPurposeCheck of [false, true]) {
      const s = make();
      if (noPurposeCheck) Object.assign(s.app.resolver, { noPurposeCheck: true, purposeFit: null });
      await draft(s);
      await draft(s);
      const done = s.audits().filter((e) => e.write?.phase === "result");
      expect(done).toHaveLength(2);
      expect(activityTag(done[0]!)).toEqual({ text: "No approval needed", tone: "allow" });
      expect(itemDecisionText(done[0]!.items[0]!)).toBe("A new draft needs no approval");
      expect(activityGroupTag(done)).toEqual({ text: "No approval needed", tone: "allow" });
      expect(filters(done[0]!)).toEqual(["no_approval"]);
    }
  });

  it("still names the rule for a draft that an Allow rule covers", async () => {
    const s = make();
    s.rule("email:work:*", "allow", "create");
    await draft(s);
    const done = s.audits().at(-1)!;
    expect(activityTag(done)!.text).toBe("Allowed by rule");
    expect(itemDecisionText(done.items[0]!)).toBe("Your rules allow it");
    expect(filters(done)).toEqual(["allow"]);
  });
});

describe("the texts", () => {
  it("say that a new draft needs no approval, and keep the words about sends and other changes", () => {
    const agent = buildInstructions(["email"], { gmailWrite: true });
    expect(agent).toContain("The owner always approves each send, each move to Trash and each deleted draft. A new draft needs no approval, unless a rule of the owner or a check of Warden asks for it. Other changes need the approval unless");
  });

  it("the owner pages say it in self-hosted Warden and in Warden Cloud", () => {
    const { app } = setup();
    const accounts = app.emailAccounts.list();
    const view = { whatsapp: { ok: false, cause: "not_configured", detail: "x" }, accounts, calendar: calendarAccess(app.emailAccounts, app.googleTokens), drive: driveAccess(app.emailAccounts, app.googleTokens),
      gmail: gmailAccess(app.emailAccounts, app.googleTokens), notion: { state: "not_connected" as const, workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null } } as Parameters<typeof connectors>[0];
    const now = Date.parse("2026-10-15T12:00:00Z");
    for (const hosted of [false, true]) {
      const access = connectors(view, now, hosted).find((row) => row.id === "gmail")!.access!;
      expect(access).toContain("Each send, each move to Trash and each deleted draft asks you.");
      expect(access).toContain("Other changes ask you, unless a custom rule allows them.");
      expect(access, String(hosted)).toContain("A new draft does not ask you, unless a rule or a check needs your approval.");
      const page = rulesPage([], [], "csrf", now, undefined, undefined, undefined, undefined, undefined, hosted).html;
      expect(page).toContain("A change to your data still asks you, unless a custom rule allows that exact change.");
      expect(page, String(hosted)).toContain("A new Gmail draft sends nothing, so it does not ask you");
    }
  });
});
