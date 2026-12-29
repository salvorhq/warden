import { describe, expect, it, vi } from "vitest";
import { calendarAccess } from "../src/calendar/accounts.js";
import { driveAccess } from "../src/drive/accounts.js";
import { gmailAccess } from "../src/gmail/accounts.js";
import { buildInstructions } from "../src/mcp/instructions.js";
import type { RuleOperation } from "../src/messages/types.js";
import { connectors } from "../src/web/pages/connections-core.js";
import { rulesPage } from "../src/web/pages/rules.js";
import { mail } from "./helpers/fake-gmail-write.js";
import { CALLS, P, setup, TOOLS, type Setup } from "./helpers/gmail-setup.js";

/** HAR-130. A new draft sends nothing, so it needs no approval by default. Every other change keeps its approval. */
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
  it("a purpose that does not fit, no score (as in Warden Cloud), and a resolver that is down", async () => {
    for (const change of [(s: Setup) => { s.app.resolver.purposeFit = 0.1; }, (s: Setup) => { s.app.resolver.purposeFit = null; }, (s: Setup) => { s.app.resolver.fail = true; }]) {
      const s = make();
      change(s);
      asks(s, await draft(s));
    }
  });

  const SOURCES = [{ replyToMessageId: "msg1" }, { threadId: "thr1" }, { forwardMessageId: "msg1", to: ["new@third.example"] }];
  it.each(SOURCES)("%j asks until the agent can read the original message", async (source) => {
    const input = { to: undefined, subject: undefined, ...source };
    const closed = make();
    asks(closed, await draft(closed, input));
    const open = make();
    open.rule("email:work:*", "allow", "read");
    saves(open, await draft(open, input));
    const person = make();
    person.rule("email:work:*", "allow", "read");
    person.rule("email://addr/sam@partner.example", "ask", "read");
    asks(person, await draft(person, input));
  });

  it("a forward that Warden cut", async () => {
    const s = make();
    s.rule("email:work:*", "allow", "read");
    s.box.messages.set("long", mail("long", { From: "kim@partner.example", To: OWNER, Subject: "Long", "Message-ID": "<long@partner.example>" }, "x".repeat(100_001), { threadId: "thrL" }));
    asks(s, await draft(s, { forwardMessageId: "long", subject: undefined }));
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

describe("the texts", () => {
  it("say that a new draft needs no approval, and keep the words about sends and other changes", () => {
    const agent = buildInstructions(["email"], { gmailWrite: true });
    expect(agent).toContain("The owner always approves each send, each move to Trash and each deleted draft. A new draft needs no approval, unless a rule of the owner or a check of Warden asks for it. Other changes need the approval unless");
  });

  it("the owner pages say it in self-hosted Warden only: the hosted purpose check gives no score, so a new draft asks there", () => {
    const { app } = setup();
    const accounts = app.emailAccounts.list();
    const view = { whatsapp: { ok: false, cause: "not_configured", detail: "x" }, accounts, calendar: calendarAccess(app.emailAccounts, app.googleTokens), drive: driveAccess(app.emailAccounts, app.googleTokens),
      gmail: gmailAccess(app.emailAccounts, app.googleTokens), notion: { state: "not_connected" as const, workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null } } as Parameters<typeof connectors>[0];
    const now = Date.parse("2026-10-15T12:00:00Z");
    for (const hosted of [false, true]) {
      const access = connectors(view, now, hosted).find((row) => row.id === "gmail")!.access!;
      expect(access).toContain("Each send, each move to Trash and each deleted draft asks you.");
      expect(access).toContain("Other changes ask you, unless a custom rule allows them.");
      expect(access.includes("A new draft does not ask you"), String(hosted)).toBe(!hosted);
      const page = rulesPage([], [], "csrf", now, undefined, undefined, undefined, undefined, undefined, hosted).html;
      expect(page).toContain("A change to your data still asks you, unless a custom rule allows that exact change.");
      expect(page.includes("A new Gmail draft sends nothing"), String(hosted)).toBe(!hosted);
    }
  });
});
