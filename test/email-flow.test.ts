import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentStore } from "../src/agents.js";
import { ChatApprover, NoApprover } from "../src/approvals/chat.js";
import { SqliteAuditLog } from "../src/audit.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { EmailFlow } from "../src/messages/email/flow.js";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "../src/messages/email/gmail-mcp.js";
import { EmailPolicy } from "../src/messages/email/policy.js";
import { AccountFailure, EmailSource } from "../src/messages/email/source.js";
import { LabelStore } from "../src/messages/labels.js";
import { MESSAGE_QUERY_ITEM, type EmailOperation } from "../src/messages/types.js";
import { PendingStore } from "../src/pending.js";
import { RuleStore } from "../src/rules.js";
import { UpstreamMcp } from "../src/upstream/mcp.js";
import { FIXTURE_SUBJECTS, FIXTURE_TEXTS, MAILBOX, type FixtureMessage } from "./fixtures/mailbox.js";
import { FakeApprover, StubResolver, tempDb, testConfig, lifecycleFor } from "./helpers.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";

let fake: Awaited<ReturnType<typeof startFakeGmail>>;
afterEach(async () => { await fake?.close(); });

async function setup(opts: { failAccount?: "salvor" | "personal"; config?: string; now?: () => Date; mailbox?: FixtureMessage[]; beforeTransaction?: (rules: RuleStore, accounts: EmailAccountStore) => void } = {}) {
  fake = await startFakeGmail(opts);
  const db = tempDb();
  const config = testConfig(opts.config ?? "");
  const rules = new RuleStore(db);
  const labels = new LabelStore(db);
  const accounts = new EmailAccountStore(db);
  accounts.add("salvor", "alex@salvor.example", "mcp");
  accounts.add("personal", "alex@gmail.example", "api");
  const api = (id: string) => new GmailApiAdapter({ base: fake.restBase, bearer: async () => fake.tokenFor(id as "salvor"), refresh: async () => {} });
  const source = new EmailSource({
    // As in Warden: both paths read the Gmail API for attachments and for the original email of a draft.
    attachmentAdapterFor: (a) => api(a.id),
    accounts, ensureReady: async () => {}, ownerAliases: () => [], config: config.email,
    adapterFor: (a) => a.path === "api"
      ? api(a.id)
      : new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} }), async () => {}),
  });
  const resolver = new StubResolver({});
  // A fixed clock keeps the fixture inside every 7-day window.
  const now = opts.now ?? (() => new Date("2026-10-14T00:00:00Z"));
  const pending = new PendingStore(db, now);
  const audit = new SqliteAuditLog(db);
  const lifecycle = lifecycleFor(db, { pending, audit, resolver, now, approvalTtlHours: config.approval_ttl_hours,
    transaction: (w) => { opts.beforeTransaction?.(rules, accounts); return db.transaction(w).immediate(); } });
  const flow = new EmailFlow({ source, policy: new EmailPolicy(rules, labels, 0.7), config, now, lifecycle });
  const agents = new AgentStore(db);
  const agent = agents.add("claude-code").agent;
  const ctx = (approver = new FakeApprover("elicitation")) => ({ agent: agents.get(agent.id)!, approver });
  const allow = () => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
  return { db, rules, accounts, flow, ctx, allow, audit, pending, resolver, agents, source };
}
const P = { purpose: "Review the SPA" };

describe("EmailFlow approval", () => {
  it("a name needs approval before any Google call", async () => {
    const s = await setup();
    const r = await s.flow.read(s.ctx(), { chat: "Marta", ...P });
    expect(r.status).toBe("ok");
    expect(r.pending?.items).toEqual(["Email query"]);
    expect(r.chats).toEqual([]);
    expect(fake.queries).toEqual([]);
  });

  it("the pending response holds no mailbox data", async () => {
    const s = await setup();
    const r = await s.flow.search(s.ctx(), { query: "SPA draft", ...P });
    const text = JSON.stringify(r);
    expect(text).not.toContain("Marta Example");
    expect(text).not.toContain("lawfirm.example");
    for (const subject of FIXTURE_SUBJECTS) if (subject !== "SPA draft v4") expect(text).not.toContain(subject);
  });

  it("an approved search returns grouped mail with email fields", async () => {
    const s = await setup();
    const r = await s.flow.search(s.ctx(s.allow()), { query: "SPA draft", ...P });
    expect(r.status).toBe("ok");
    const marta = r.chats.find((c) => c.chat === "email://addr/marta@lawfirm.example")!;
    expect(marta).toMatchObject({ kind: "email", source: "email", approved_count: null });
    expect(marta.messages.map((m) => m.uri)).toEqual(["email://salvor/msg/m2", "email://salvor/msg/m1"]);
    expect(marta.messages[1]).toMatchObject({ subject: "SPA draft v4", folder: "inbox", account: "salvor", thread: "email://salvor/thread/t1",
      from: "Marta Example <marta@lawfirm.example>", to: ["me"], attachments: [{ name: "SPA_draft_v4.pdf", type: "application/pdf", size: null }] });
    expect(marta.messages[0]).toMatchObject({ folder: "sent", from: "me" });
  });

  it("rules can authorize a request with no prompt", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const approver = new FakeApprover("elicitation");
    const r = await s.flow.digest(s.ctx(approver), { window: "7d", ...P });
    expect(approver.prompts).toHaveLength(0);
    expect(r.chats.length).toBeGreaterThan(0);
  });

  it("a statically denied correspondent ends the request with no Google call", async () => {
    const s = await setup();
    s.rules.setOwnerRule("*", "email://domain/lawfirm.example", "deny");
    const r = await s.flow.read(s.ctx(s.allow()), { chat: "marta@lawfirm.example", ...P });
    expect(r.status).toBe("not_available");
    expect(fake.queries).toEqual([]);
  });
});

describe("EmailFlow data rules", () => {
  it("drops a message with a denied Cc and never reads its body", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    s.rules.setOwnerRule("claude-code", "email://domain/denied.example", "deny");
    const r = await s.flow.digest(s.ctx(), { window: "7d", ...P });
    expect(r.chats.flatMap((c) => c.messages.map((m) => m.uri))).not.toContain("email://salvor/msg/m3");
    expect(fake.bodyReads.some((b) => b.endsWith(":m3"))).toBe(false);
    expect(fake.queries.some((q) => q.includes("-from:denied.example -to:denied.example -cc:denied.example"))).toBe(true);
  });

  it("the post-filter catches a deny beyond the filter limit and counts it in the audit", async () => {
    const s = await setup({ config: "email:\n  max_query_excludes: 0\n" });
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    s.rules.setOwnerRule("claude-code", "email://domain/denied.example", "deny");
    const r = await s.flow.digest(s.ctx(), { window: "7d", ...P });
    expect(r.chats.flatMap((c) => c.messages.map((m) => m.uri))).not.toContain("email://salvor/msg/m3");
    expect(fake.bodyReads.some((b) => b.endsWith(":m3"))).toBe(false);
    const items = s.audit.tail(1)[0]!.entry.items;
    expect(items.find((i) => i.resource === "email://addr/lawyer@denied.example")).toMatchObject({ decision: "deny", outcome: "denied", count: 1 });
  });

  it("covers spam and trash and names each folder", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const r = await s.flow.digest(s.ctx(), { window: "7d", ...P });
    const all = r.chats.flatMap((c) => c.messages);
    expect(all.find((m) => m.uri === "email://salvor/msg/m5")?.folder).toBe("spam");
    expect(all.find((m) => m.uri === "email://personal/msg/p2")?.folder).toBe("trash");
    expect(r.untrusted).toBe(true);
  });

  it("include_archived false limits the digest to the inbox", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const r = await s.flow.digest(s.ctx(), { window: "7d", include_archived: false, ...P });
    expect(r.chats.flatMap((c) => c.messages.map((m) => m.folder))).toEqual(expect.arrayContaining(["inbox"]));
    expect(r.chats.flatMap((c) => c.messages.map((m) => m.folder))).not.toContain("spam");
  });

  it("categories narrow the scope", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const r = await s.flow.digest(s.ctx(), { window: "7d", categories: ["promotions"], ...P });
    expect(r.chats.map((c) => c.chat)).toEqual(["email://addr/news@shop.example"]);
  });

  it("around returns the whole thread, newest first", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const r = await s.flow.read(s.ctx(), { around: "email://salvor/msg/m1", ...P });
    expect(r.chats.flatMap((c) => c.messages.map((m) => m.uri))).toEqual(["email://salvor/msg/m2", "email://salvor/msg/m1"]);
  });

  it("an ambiguous name asks for clarification after approval", async () => {
    const s = await setup();
    const r = await s.flow.read(s.ctx(s.allow()), { chat: "example", ...P });
    expect(r.status).toBe("clarify");
    expect(r.candidates!.length).toBeGreaterThan(1);
    expect(r.candidates!.every((c) => c.kind === "email")).toBe(true);
  });

  it("one failed account does not stop the other", async () => {
    const s = await setup({ failAccount: "personal" });
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const r = await s.flow.digest(s.ctx(), { window: "7d", ...P });
    expect(r.chats.length).toBeGreaterThan(0);
    expect(r.chats.flatMap((c) => c.messages.map((m) => m.account))).not.toContain("personal");
    expect(String(s.audit.tail(1)[0]!.entry.args?.failed_accounts)).toContain("personal");
  });

  it("a failure in every account leaves the approval unused", async () => {
    const s = await setup({ failAccount: "personal" });
    s.accounts.setStatus("salvor", "unavailable");
    const r = await s.flow.search(s.ctx(s.allow()), { query: "Dinner", ...P });
    expect(r.status).toBe("not_available");
    const states = s.db.prepare("SELECT state FROM pending_items").all() as Array<{ state: string }>;
    expect(states.map((x) => x.state)).toEqual(["approved_once"]);
  });
});

describe("EmailFlow approval paths, expiry and the log (spec §10, §13)", () => {
  it("owner mode: pending, the owner decides, then check_request delivers", async () => {
    const s = await setup();
    const agent = s.agents.add("grok-bot", { approvalMode: "owner" }).agent;
    const ctx = { agent, approver: new NoApprover() };
    const first = await s.flow.search(ctx, { query: "Dinner", ...P });
    expect(first.pending?.message).toContain("warden approval show");
    s.pending.answer(first.pending!.request_id, { [MESSAGE_QUERY_ITEM]: "allow_once" });  // what `warden approval allow` records
    const r = await s.flow.resume(ctx, first.pending!.request_id);
    expect(r.chats.flatMap((c) => c.messages.map((m) => m.uri))).toEqual(["email://personal/msg/p1"]);
  });

  it("chat approval: the agent passes the owner's answer, and the log marks it weak", async () => {
    const s = await setup();
    const agent = s.agents.add("codex", { chatApproval: true }).agent;
    const ctx = { agent, approver: new ChatApprover() };
    const first = await s.flow.search(ctx, { query: "Dinner", ...P });
    expect(first.pending?.message).toContain("approve_request");
    const r = await s.flow.resume(ctx, first.pending!.request_id, "allow_once");
    expect(r.chats).toHaveLength(1);
    expect(s.audit.tail(1)[0]!.entry).toMatchObject({ approval_path: "chat", weak: true });
  });

  it("an expired request returns nothing", async () => {
    let now = new Date("2026-10-14T00:00:00Z");
    const s = await setup({ now: () => now });
    const first = await s.flow.search(s.ctx(), { query: "Dinner", ...P });
    now = new Date("2026-10-15T00:00:01Z");
    const r = await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id);
    expect(r).toMatchObject({ status: "not_available", chats: [] });
  });

  it("the log records the rule, the account and the path", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:salvor:*", "allow");
    s.rules.setOwnerRule("claude-code", "email:personal:*", "allow");
    await s.flow.digest(s.ctx(), { window: "7d", ...P });
    const entry = s.audit.tail(1)[0]!.entry;
    expect(entry.items.filter((i) => i.resource === "email://addr/marta@lawfirm.example"))
      .toEqual(expect.arrayContaining([expect.objectContaining({ decision: "allow", rule_source: "owner-agent-account", account: "personal" }),
        expect.objectContaining({ decision: "allow", rule_source: "owner-agent-account", account: "salvor" })]));
    expect(JSON.parse(String(entry.args!.paths))).toEqual({ salvor: "mcp", personal: "api" });
  });
});

describe("EmailFlow resume and privacy", () => {
  it("check_request delivers once", async () => {
    const s = await setup();
    const first = await s.flow.search(s.ctx(), { query: "Dinner", ...P });
    const id = first.pending!.request_id;
    const second = await s.flow.resume(s.ctx(s.allow()), id);
    expect(second.chats.flatMap((c) => c.messages.map((m) => m.uri))).toEqual(["email://personal/msg/p1"]);
    const third = await s.flow.resume(s.ctx(s.allow()), id);
    expect(third.chats).toEqual([]);
  });

  it("the audit and Jev never see mail text or subjects", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    await s.flow.digest(s.ctx(), { window: "7d", ...P });
    const audit = JSON.stringify(s.audit.tail(20));
    const jev = JSON.stringify(s.resolver.purposeCalls);
    for (const t of [...FIXTURE_TEXTS, ...FIXTURE_SUBJECTS, "SPA_draft_v4.pdf"]) {
      expect(audit).not.toContain(t);
      expect(jev).not.toContain(t);
    }
  });
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
const messages = (r: Awaited<ReturnType<EmailFlow["digest"]>>) => r.chats.flatMap((c) => c.messages);
const ids = (r: Awaited<ReturnType<EmailFlow["digest"]>>) => messages(r).map((m) => m.uri);
const requestId = (s: Awaited<ReturnType<typeof setup>>) => s.audit.tail(1)[0]!.entry.request_id!;

// These tests use real stores and the real EmailSource. Only the awaited source method is controlled.
describe("EmailFlow current rules and authority", () => {
  it.each(["direct", "inline", "resume"] as const)("removes an account denied during a body read: %s", async (mode) => {
    const s = await setup();
    if (mode === "direct") s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const first = mode === "resume" ? await s.flow.digest(s.ctx(), { window: "7d", ...P }) : null;
    const entered = deferred<void>(); const release = deferred<void>();
    const original = s.source.body.bind(s.source);
    vi.spyOn(s.source, "body").mockImplementation(async (account, id) => {
      const result = await original(account, id);
      if (account.id === "salvor") { entered.resolve(); await release.promise; }
      return result;
    });
    const work = first ? s.flow.resume(s.ctx(s.allow()), first.pending!.request_id) :
      s.flow.digest(s.ctx(mode === "direct" ? undefined : s.allow()), { window: "7d", ...P });
    await entered.promise;
    s.rules.setOwnerRule("claude-code", "email:salvor:*", "deny"); release.resolve();
    const result = await work;
    expect(messages(result).every((m) => m.account === "personal")).toBe(true);
    expect(result.chats.reduce((n, c) => n + c.count, 0)).toBe(2);
    expect(JSON.stringify(result)).not.toContain("email://salvor/");
    expect(s.audit.tail(1)[0]!.entry.items.some((i) => i.resource === "email:salvor:*" && i.outcome === "denied")).toBe(true);
  });

  it.each(["direct", "inline", "resume"] as const)("stops later Cc body batches and removes earlier results: %s", async (mode) => {
    const mailbox: FixtureMessage[] = Array.from({ length: 8 }, (_, index) => ({ ...MAILBOX[0]!, id: `r${index}`, threadId: `r${index}`,
      cc: ["legal@blocked.example"], date: `2026-10-13T00:00:0${index}Z` }));
    const s = await setup({ mailbox });
    if (mode === "direct") s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const first = mode === "resume" ? await s.flow.digest(s.ctx(), { window: "7d", ...P }) : null;
    const entered = deferred<void>(); const release = deferred<void>(); const original = s.source.body.bind(s.source);
    const body = vi.spyOn(s.source, "body").mockImplementation(async (...args) => { const value = await original(...args); entered.resolve(); await release.promise; return value; });
    const work = first ? s.flow.resume(s.ctx(s.allow()), first.pending!.request_id) :
      s.flow.digest(s.ctx(mode === "direct" ? undefined : s.allow()), { window: "7d", ...P });
    await entered.promise;
    s.rules.setOwnerRule("claude-code", "email://addr/legal@blocked.example", "deny"); release.resolve();
    const result = await work;
    expect(result.chats).toEqual([]);
    expect(body).toHaveBeenCalledTimes(5);
    expect(s.audit.tail(1)[0]!.entry.items.filter((i) => i.outcome === "returned").every((i) => i.delivered_count === 0)).toBe(true);
  });

  it("removes a direct read when allow changes to ask during the body read", async () => {
    const s = await setup(); s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const original = s.source.body.bind(s.source);
    vi.spyOn(s.source, "body").mockImplementation(async (...args) => {
      const value = await original(...args); s.rules.setOwnerRule("claude-code", "email:*", "ask"); return value;
    });
    expect((await s.flow.read(s.ctx(), { chat: "marta@lawfirm.example", ...P })).chats).toEqual([]);
  });

  it("preserves an exact allow before an account deny", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:salvor:*", "deny");
    s.rules.setOwnerRule("claude-code", "email://addr/marta@lawfirm.example", "allow");
    const approver = new FakeApprover("none");
    const result = await s.flow.read(s.ctx(approver), { chat: "marta@lawfirm.example", account: "salvor", ...P });
    expect(result.status).toBe("ok"); expect(ids(result)).toEqual(["email://salvor/msg/d-dr-m6", "email://salvor/msg/m2", "email://salvor/msg/m1"]);
    expect(approver.prompts).toEqual([]);
  });

  it.each(["direct", "resume"] as const)("removes candidates whose evidence account is denied after lookup: %s", async (mode) => {
    const s = await setup();
    if (mode === "direct") s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const first = mode === "resume" ? await s.flow.read(s.ctx(), { chat: "example", ...P }) : null;
    const original = s.source.collect.bind(s.source); const entered = deferred<void>(); const release = deferred<void>();
    vi.spyOn(s.source, "collect").mockImplementation(async (...args) => {
      const value = await original(...args); if (args[0].id === "salvor") { entered.resolve(); await release.promise; } return value;
    });
    const work = first ? s.flow.resume(s.ctx(s.allow()), first.pending!.request_id) : s.flow.read(s.ctx(), { chat: "example", ...P });
    await entered.promise; s.rules.setOwnerRule("claude-code", "email:salvor:*", "deny"); release.resolve();
    const result = await work;
    expect(result.status).toBe("clarify");
    expect(result.candidates!.map((c) => c.chat).sort()).toEqual(["email://addr/marta@lawfirm.example", "email://addr/old@trash.example"]);
    expect(JSON.stringify(result)).not.toContain("news@shop.example");
  });

  it.each(["token", "expiry"] as const)("rechecks %s after the body read and stops later batches", async (change) => {
    let clock = new Date("2026-10-14T00:00:00Z"); const s = await setup({ now: () => clock });
    const issued = s.agents.add("guarded");
    const ctx = { agent: issued.agent, approver: new FakeApprover("elicitation"), isAuthorized: () => s.agents.verify(issued.token)?.id === issued.agent.id };
    const first = await s.flow.digest(ctx, { window: "7d", ...P });
    const original = s.source.body.bind(s.source);
    const body = vi.spyOn(s.source, "body").mockImplementation(async (...args) => {
      const result = await original(...args);
      if (change === "token") s.agents.rotate(issued.agent.id);
      if (change === "expiry") clock = new Date("2026-10-16T00:00:00Z");
      return result;
    });
    const result = await s.flow.resume({ ...ctx, approver: s.allow() }, first.pending!.request_id);
    expect(result.chats).toEqual([]); expect(body.mock.calls.length).toBeLessThanOrEqual(5);
    expect(s.pending.get(first.pending!.request_id)!.items[0]!.state).toBe(change === "expiry" ? "expired" : "pending");
  });

  it.each(["allow_once", "deny"] as const)("keeps the first answer before a concurrent %s", async (secondAnswer) => {
    const s = await setup(); const first = await s.flow.search(s.ctx(), { query: "Dinner", ...P });
    const entered = deferred<void>(); const release = deferred<void>(); const original = s.source.body.bind(s.source);
    const body = vi.spyOn(s.source, "body").mockImplementation(async (...args) => { entered.resolve(); await release.promise; return original(...args); });
    const one = s.flow.resume(s.ctx(s.allow()), first.pending!.request_id); await entered.promise;
    const answered = deferred<void>();
    const two = s.flow.resume(s.ctx(new FakeApprover("elicitation", () => {
      answered.resolve(); return { kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: secondAnswer } };
    })), first.pending!.request_id);
    await answered.promise; release.resolve();
    expect(ids(await one)).toEqual(["email://personal/msg/p1"]); expect((await two).chats).toEqual([]);
    expect(body).toHaveBeenCalledTimes(1);
    expect(s.audit.tail(1)[0]!.entry.items.find((i) => i.resource === MESSAGE_QUERY_ITEM)).toMatchObject({ outcome: "already_delivered", ignored_answer: secondAnswer });
  });

  it("rolls back the answer and claim when the audit fails", async () => {
    const s = await setup(); const first = await s.flow.search(s.ctx(), { query: "Dinner", ...P });
    const fail = vi.spyOn(s.audit, "append").mockImplementation(() => { throw new Error("disk full"); });
    expect((await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id)).chats).toEqual([]);
    fail.mockRestore(); expect(s.pending.get(first.pending!.request_id)!.items[0]!.state).toBe("pending");
    expect(ids(await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id))).toEqual(["email://personal/msg/p1"]);
  });
});

describe("EmailFlow reliable outcomes", () => {
  it.each([false, true])("preserves a new or saved approval when every body fails: %s", async (saved) => {
    const s = await setup(); const first = await s.flow.search(s.ctx(), { query: "Dinner", ...P });
    if (saved) s.pending.answer(first.pending!.request_id, { [MESSAGE_QUERY_ITEM]: "allow_once" });
    const body = vi.spyOn(s.source, "body").mockImplementation(async (a) => { throw new AccountFailure(a.id, "transient", "fictional failure"); });
    const result = await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id);
    expect(result).toMatchObject({ status: "not_available", chats: [] });
    expect(s.audit.tail(1)[0]!.entry.note).toBe("source_unavailable");
    expect(s.pending.get(first.pending!.request_id)!.items[0]!.state).toBe("approved_once");
    body.mockRestore(); const approver = s.allow();
    expect(ids(await s.flow.resume(s.ctx(approver), first.pending!.request_id))).toEqual(["email://personal/msg/p1"]);
    expect(approver.prompts).toEqual([]);
    expect((await s.flow.resume(s.ctx(approver), first.pending!.request_id)).chats).toEqual([]);
  });

  it("keeps a name approval unused when every lookup fails, then retries without a prompt", async () => {
    const s = await setup(); const first = await s.flow.read(s.ctx(), { chat: "Marta", ...P });
    const collect = vi.spyOn(s.source, "collect").mockImplementation(async (a) => { throw new AccountFailure(a.id, "transient", "fictional failure"); });
    const result = await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id);
    expect(result).toMatchObject({ status: "not_available", chats: [] }); expect(result.candidates).toBeUndefined();
    expect(s.audit.tail(1)[0]!.entry.note).toBe("source_unavailable");
    expect(s.pending.get(first.pending!.request_id)!.items[0]!.state).toBe("approved_once");
    collect.mockRestore(); const approver = s.allow();
    expect((await s.flow.resume(s.ctx(approver), first.pending!.request_id)).chats).toHaveLength(1);
    expect(approver.prompts).toEqual([]);
  });

  it("carries failed lookup accounts through the metadata stage", async () => {
    const s = await setup(); const original = s.source.collect.bind(s.source);
    vi.spyOn(s.source, "collect").mockImplementation(async (account, ...args) => {
      if (account.id === "personal") throw new AccountFailure(account.id, "transient", "fictional failure");
      return original(account, ...args);
    });
    const result = await s.flow.read(s.ctx(s.allow()), { chat: "Marta", ...P });
    expect(ids(result)).toEqual(["email://salvor/msg/d-dr-m6", "email://salvor/msg/m2", "email://salvor/msg/m1"]);
    expect(JSON.parse(String(s.audit.tail(1)[0]!.entry.args!.failed_accounts))).toEqual({ personal: ["transient"] });
  });

  it("returns successful bodies when another account fails", async () => {
    const s = await setup(); const original = s.source.body.bind(s.source);
    vi.spyOn(s.source, "body").mockImplementation(async (account, ...args) => {
      if (account.id === "salvor") throw new AccountFailure(account.id, "transient", "fictional failure");
      return original(account, ...args);
    });
    const result = await s.flow.digest(s.ctx(s.allow()), { window: "7d", ...P });
    expect(result.status).toBe("ok"); expect(messages(result).every((m) => m.account === "personal")).toBe(true);
    expect(result.chats.reduce((n, c) => n + c.count, 0)).toBe(2);
  });

  it.each(["empty", "missing", "missing-name"] as const)("uses approval once for a valid %s result", async (kind) => {
    const s = await setup();
    if (kind === "missing") vi.spyOn(s.source, "body").mockResolvedValue(null);
    const result = kind === "missing-name" ? await s.flow.read(s.ctx(s.allow()), { chat: "Zorg absent", ...P }) :
      await s.flow.search(s.ctx(s.allow()), { query: kind === "empty" ? "nonexistent-phrase" : "Dinner", ...P });
    expect(result).toMatchObject({ status: "ok", chats: [], pending: null });
    expect(s.pending.get(requestId(s))!.items[0]!.state).toBe("delivered");
  });
});

describe("EmailFlow final evidence and restrictions", () => {
  it.each(["direct", "inline", "resume"] as const)("filters name evidence inside the final transaction: %s", async (mode) => {
    let active = false;
    const s = await setup({ beforeTransaction: (rules) => {
      if (active) rules.setOwnerRule("claude-code", "email://addr/marta@lawfirm.example", "deny");
    } });
    if (mode === "direct") s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const first = mode === "resume" ? await s.flow.read(s.ctx(), { chat: "example", ...P }) : null;
    active = true;
    const result = first ? await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id) :
      await s.flow.read(s.ctx(mode === "direct" ? undefined : s.allow()), { chat: "example", ...P });
    expect(result.status).toBe("clarify");
    expect(result.candidates!.map((c) => c.chat)).not.toContain("email://addr/marta@lawfirm.example");
    expect(result.candidates!.length).toBeGreaterThan(0);
  });

  it.each(["direct", "inline", "resume"] as const)("filters message counts inside the final transaction: %s", async (mode) => {
    let active = false;
    const s = await setup({ beforeTransaction: (rules) => {
      if (active) rules.setOwnerRule("claude-code", "email://addr/lawyer@denied.example", "deny");
    } });
    if (mode === "direct") s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const first = mode === "resume" ? await s.flow.digest(s.ctx(), { window: "7d", ...P }) : null;
    active = true;
    const result = first ? await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id) :
      await s.flow.digest(s.ctx(mode === "direct" ? undefined : s.allow()), { window: "7d", ...P });
    expect(ids(result)).not.toContain("email://salvor/msg/m3");
    expect(result.chats.map((c) => c.chat)).not.toContain("email://addr/sam@school.example");
    expect(result.chats.every((c) => c.delivered_count === c.messages.length)).toBe(true);
  });

  it("does not claim approval when every account becomes denied", async () => {
    const s = await setup(); const original = s.source.body.bind(s.source);
    vi.spyOn(s.source, "body").mockImplementation(async (...args) => { const value = await original(...args);
      s.rules.setOwnerRule("claude-code", "email:*", "deny"); return value; });
    const result = await s.flow.digest(s.ctx(s.allow()), { window: "7d", ...P });
    expect(result).toMatchObject({ status: "not_available", chats: [] });
    expect(s.pending.get(requestId(s))!.items[0]!.state).toBe("approved_once");
    expect(s.audit.tail(1)[0]!.entry.note).not.toBe("source_unavailable");
  });

  it("preserves a deny at an owner domain without excluding all mail to the owner", async () => {
    const mailbox = [MAILBOX[0]!, { ...MAILBOX[0]!, id: "denied-peer", threadId: "peer", cc: ["peer@salvor.example"] }];
    const s = await setup({ mailbox, config: "email:\n  max_query_excludes: 100\n" });
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    s.rules.setOwnerRule("claude-code", "email://domain/salvor.example", "deny");
    const result = await s.flow.digest(s.ctx(), { window: "7d", ...P });
    expect(ids(result)).toEqual(["email://salvor/msg/m1"]);
    expect(fake.queries.every((q) => !q.includes("-to:salvor.example"))).toBe(true);
    expect(fake.bodyReads.some((b) => b.endsWith(":denied-peer"))).toBe(false);
  });

  it.each(["lawyer@denied.example (Legal)", "Legal group: lawyer@denied.example;"])("checks complete Cc fields without query exclusions: %s", async (cc) => {
    const s = await setup({ mailbox: [{ ...MAILBOX[0]!, cc: [cc] }], config: "email:\n  max_query_excludes: 0\n" });
    s.rules.setOwnerRule("claude-code", "email:*", "allow"); s.rules.setOwnerRule("claude-code", "email://domain/denied.example", "deny");
    expect((await s.flow.digest(s.ctx(), { window: "7d", ...P })).chats).toEqual([]);
    expect(fake.bodyReads).toEqual([]); expect(fake.snippetReads).toEqual([]);
  });

  it("excludes malformed participant fields from bodies and names", async () => {
    const s = await setup({ mailbox: [{ ...MAILBOX[0]!, cc: ["ok@other.example, invalid address"] }] });
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    expect((await s.flow.digest(s.ctx(), { window: "7d", ...P })).chats).toEqual([]);
    expect((await s.flow.read(s.ctx(), { chat: "Marta", ...P })).chats).toEqual([]);
    expect(fake.bodyReads).toEqual([]); expect(fake.snippetReads).toEqual([]);
  });

  it.each(["salvor", "personal"] as const)("returns older context but filters explicit restrictions: %s", async (account) => {
    const base = { ...MAILBOX[0]!, account, to: [account === "salvor" ? "alex@salvor.example" : "alex@gmail.example"] };
    const mailbox: FixtureMessage[] = [base, { ...base, id: "older", date: "2020-01-01T00:00:00Z", subject: "Old context", text: "Earlier context." },
      { ...base, id: "category", labels: ["INBOX", "CATEGORY_PROMOTIONS"] },
      { ...base, id: "other-person", from: "other@unrelated.example" },
      { ...base, id: "denied", cc: ["lawyer@denied.example"] },
      { ...base, id: "archived", labels: ["CATEGORY_PERSONAL"] }];
    const s = await setup({ mailbox, config: "email:\n  max_query_excludes: 0\n" });
    s.rules.setOwnerRule("claude-code", "email:*", "allow"); s.rules.setOwnerRule("claude-code", "email://domain/denied.example", "deny");
    const result = await s.flow.search(s.ctx(), { account, query: "SPA", chat: "marta@lawfirm.example", categories: ["primary"], since: "2026-10-10T00:00:00Z", ...P });
    expect(ids(result)).toEqual([`email://${account}/msg/m1`, `email://${account}/msg/archived`, `email://${account}/msg/older`]);
    for (const id of ["category", "other-person", "denied"]) expect(fake.bodyReads.some((r) => r.endsWith(`:${id}`))).toBe(false);
    fake.bodyReads.length = 0;
    const inbox = await s.flow.digest(s.ctx(), { window: "7d", account, include_archived: false, ...P });
    expect(ids(inbox)).not.toContain(`email://${account}/msg/archived`);
    const around = await s.flow.read(s.ctx(), { around: `email://${account}/msg/m1`, since: "2026-10-10T00:00:00Z", ...P });
    expect(ids(around)).not.toContain(`email://${account}/msg/older`);
    expect(fake.snippetReads).toEqual([]);
  });

  it("checks an explicit sender on every context message", async () => {
    const base = MAILBOX[0]!;
    const s = await setup({ mailbox: [base, { ...base, id: "other-sender", from: "Other Person <other@other.example>" }] });
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    expect(ids(await s.flow.search(s.ctx(), { query: "SPA", from: "Marta", ...P }))).toEqual(["email://salvor/msg/m1"]);
    expect(fake.bodyReads.some((r) => r.endsWith(":other-sender"))).toBe(false);
  });
});

describe("EmailFlow scope identity and boundaries", () => {
  const replace = (s: Awaited<ReturnType<typeof setup>>) => {
    s.accounts.remove("salvor"); s.accounts.add("salvor", "replacement@fictional.example", "mcp");
  };
  it("does not read a replacement account after the prompt", async () => {
    const s = await setup();
    const approver = new FakeApprover("elicitation", () => {
      replace(s); return { kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } };
    });
    const result = await s.flow.digest(s.ctx(approver), { window: "7d", account: "salvor", ...P });
    expect(result.chats).toEqual([]); expect(fake.queries).toEqual([]);
    expect(s.pending.get(requestId(s))!.items[0]!.state).toBe("approved_once");
  });
  it("does not read a replacement account on resume", async () => {
    const s = await setup(); const first = await s.flow.digest(s.ctx(), { window: "7d", account: "salvor", ...P });
    replace(s);
    const result = await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id);
    expect(result.chats).toEqual([]); expect(fake.queries).toEqual([]);
    expect(s.pending.get(first.pending!.request_id)!.items[0]!.state).toBe("approved_once");
  });
  it("removes data when its account changes during a body read", async () => {
    const s = await setup(); const original = s.source.body.bind(s.source); let replaced = false;
    vi.spyOn(s.source, "body").mockImplementation(async (...args) => {
      const value = await original(...args); if (!replaced) { replace(s); replaced = true; } return value;
    });
    const result = await s.flow.digest(s.ctx(s.allow()), { window: "7d", account: "salvor", ...P });
    expect(result.chats).toEqual([]); expect(s.pending.get(requestId(s))!.items[0]!.state).toBe("approved_once");
  });
  it("refuses a stored email approval without identity evidence", async () => {
    const s = await setup(); const first = await s.flow.digest(s.ctx(), { window: "7d", ...P });
    const id = first.pending!.request_id; const op = s.pending.get(id)!.payload!.payload as EmailOperation;
    delete (op as { accountIdentities?: unknown }).accountIdentities;
    s.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(op), id);
    s.pending.answer(id, { [MESSAGE_QUERY_ITEM]: "allow_once" });
    const approver = s.allow(); const result = await s.flow.resume(s.ctx(approver), id);
    expect(result).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(result.message).toContain("Submit a new request"); expect(approver.prompts).toEqual([]); expect(fake.queries).toEqual([]);
    expect(s.pending.get(id)!.items[0]!.state).toBe("approved_once");
  });
  type Stored = { query: Record<string, unknown>; publicArgs: Record<string, unknown> } & Record<string, unknown>;
  const MARTA = "marta@lawfirm.example"; const RITA = "rita@agency.example";
  const calls = {
    search: (s: Awaited<ReturnType<typeof setup>>) => s.flow.search(s.ctx(), { query: "SPA draft", since: "7d", ...P }),
    address: (s: Awaited<ReturnType<typeof setup>>) => s.flow.read(s.ctx(), { chat: MARTA, ...P }),
    around: (s: Awaited<ReturnType<typeof setup>>) => s.flow.read(s.ctx(), { around: "email://salvor/msg/m1", ...P }),
    digest: (s: Awaited<ReturnType<typeof setup>>) => s.flow.digest(s.ctx(), { window: "7d", account: "salvor", categories: ["primary"], ...P }),
  };
  it.each<[string, keyof typeof calls, (op: Stored) => void]>([
    ["guard: nothing", "search", () => {}], ["guard: nothing", "address", () => {}], ["guard: nothing", "around", () => {}], ["guard: nothing", "digest", () => {}],
    ["the selector", "address", (op) => { op.selector = `email://addr/${RITA}`; }],
    ["the correspondent of the query", "address", (op) => { op.query.chat = RITA; op.selector = `email://addr/${RITA}`; }],
    ["the scope", "digest", (op) => { op.scope = ["personal"]; }],
    ["the account", "digest", (op) => { op.scope = ["personal"]; op.query.accounts = ["personal"]; }],
    ["the categories", "digest", (op) => { op.query.categories = null; }],
    ["the window", "digest", (op) => { op.query.since = "2020-01-01T00:00:00.000Z"; }],
    ["the message ID", "around", (op) => { op.query.around = "email://salvor/msg/m2"; }],
    ["the account of the message ID", "around", (op) => { op.query.accounts = null; }],
    ["the search text", "search", (op) => { op.query.query = "invoice"; }],
    ["the start", "search", (op) => { op.query.since = null; }],
    ["the limit", "search", (op) => { op.query.limit = 50; }],
    ["the operation", "search", (op) => { op.op = "digest"; }],
    ["an unknown field", "search", (op) => { op.query.names = ["Marta"]; }],
  ])("a stored approval with a change of %s (%s) reads nothing", async (change, kind, edit) => {
    const s = await setup(); const id = (await calls[kind](s)).pending!.request_id;
    const row = JSON.parse((s.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation) as { payload: Stored };
    edit(row.payload);
    s.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(row), id);
    s.pending.answer(id, { [MESSAGE_QUERY_ITEM]: "allow_once" });
    const result = await s.flow.resume(s.ctx(), id);
    if (change.startsWith("guard")) { expect(result.status).toBe("ok"); expect(s.pending.get(id)!.items[0]!.state).toBe("delivered"); return; }
    expect(result).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(fake.queries).toEqual([]); expect(fake.bodyReads).toEqual([]);
    expect(s.pending.get(id)!.items[0]!.state).toBe("approved_once");
  });
  it("does not add a newly connected account to a pending scope", async () => {
    const s = await setup(); s.accounts.remove("personal");
    const first = await s.flow.digest(s.ctx(), { window: "7d", ...P });
    s.accounts.add("personal", "alex@gmail.example", "api");
    const result = await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id);
    expect(messages(result).every((m) => m.account === "salvor")).toBe(true);
  });
  it("rejects an excess query term count, invalid URI, and excess message limit before Jev or Google", async () => {
    const s = await setup();
    await s.flow.search(s.ctx(), { query: Array.from({ length: 21 }, (_, i) => `term${i}`).join(" "), ...P });
    await s.flow.read(s.ctx(), { around: "whatsapp://chat/1@s.whatsapp.net/msg/1", ...P });
    await s.flow.read(s.ctx(), { chat: "marta@lawfirm.example", limit: 101, ...P });
    expect(s.resolver.purposeCalls).toEqual([]); expect(fake.queries).toEqual([]);
  });
  it("keeps digest counts, limits, dates, and new-since-request after approval", async () => {
    const s = await setup({ now: () => new Date("2026-10-12T16:30:00Z") });
    const result = await s.flow.digest(s.ctx(s.allow()), { window: "7d", per_chat: 2, ...P });
    const marta = result.chats.find((c) => c.chat === "email://addr/marta@lawfirm.example")!;
    expect(marta).toMatchObject({ count: 4, delivered_count: 2, more: true, approved_count: null, new_since_request: 2 });
    expect(marta.messages.map((m) => m.uri)).toEqual(["email://personal/msg/p1", "email://salvor/msg/d-dr-m6"]);
    expect(marta.first_at).toBe("2026-10-12T16:02:11.000Z");
    expect(result.chats.map((c) => c.last_at)).toEqual(result.chats.map((c) => c.last_at).sort().reverse());
  });
  it("keeps permission independent of empty source results", async () => {
    const s = await setup({ mailbox: [] });
    const first = await s.flow.digest(s.ctx(), { window: "7d", ...P });
    expect(first).toMatchObject({ status: "ok", chats: [] }); expect(first.pending?.items).toEqual(["Email query"]);
    expect(fake.queries).toEqual([]); expect(fake.bodyReads).toEqual([]);
    const approved = await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id);
    expect(approved).toMatchObject({ status: "ok", chats: [], pending: null });
  });
  it("a purpose failure requires approval and sends no mail to Jev", async () => {
    const s = await setup(); s.rules.setOwnerRule("claude-code", "email:*", "allow"); s.resolver.fail = true;
    const result = await s.flow.digest(s.ctx(), { window: "7d", ...P });
    expect(result.pending?.items).toEqual(["Email query"]); expect(fake.queries).toEqual([]);
    expect(JSON.stringify(s.resolver.purposeCalls)).not.toContain("marta");
  });
});

describe("EmailFlow persistent source status failures", () => {
  it.each(["needs_reconnect", "unavailable"] as const)("keeps a new approval after every body fails with %s", async (status) => {
    const s = await setup();
    const body = vi.spyOn(s.source, "body").mockImplementation(async (account) => {
      s.accounts.setStatus(account.id, status); throw new AccountFailure(account.id, status, "fictional failure");
    });
    const result = await s.flow.search(s.ctx(s.allow()), { query: "Dinner", ...P });
    const id = requestId(s);
    expect(result).toMatchObject({ status: "not_available", chats: [] });
    expect(s.audit.tail(1)[0]!.entry.note).toBe("source_unavailable");
    expect(s.pending.get(id)!.items[0]!.state).toBe("approved_once");
    expect(body).toHaveBeenCalledTimes(1);
    const beforeRecovery = await s.flow.resume(s.ctx(s.allow()), id);
    expect(beforeRecovery).toMatchObject({ status: "not_available", chats: [] });
    expect(s.pending.get(id)!.items[0]!.state).toBe("approved_once");
    expect(s.audit.tail(1)[0]!.entry.note).toBe("source_unavailable");
    body.mockRestore(); s.accounts.setStatus("personal", "ok"); const approver = s.allow();
    expect(ids(await s.flow.resume(s.ctx(approver), id))).toEqual(["email://personal/msg/p1"]);
    expect(approver.prompts).toEqual([]);
    expect(s.pending.get(id)!.items[0]!.state).toBe("delivered");
    expect((await s.flow.resume(s.ctx(approver), id)).chats).toEqual([]);
  });

  it.each(["needs_reconnect", "unavailable"] as const)("keeps a saved approval after every body fails with %s", async (status) => {
    const s = await setup(); const first = await s.flow.search(s.ctx(), { query: "Dinner", ...P }); const id = first.pending!.request_id;
    s.pending.answer(id, { [MESSAGE_QUERY_ITEM]: "allow_once" });
    const body = vi.spyOn(s.source, "body").mockImplementation(async (account) => {
      s.accounts.setStatus(account.id, status); throw new AccountFailure(account.id, status, "fictional failure");
    });
    const result = await s.flow.resume(s.ctx(s.allow()), id);
    expect(result).toMatchObject({ status: "not_available", chats: [] });
    expect(s.audit.tail(1)[0]!.entry.note).toBe("source_unavailable");
    expect(s.pending.get(id)!.items[0]!.state).toBe("approved_once");
    body.mockRestore(); s.accounts.setStatus("personal", "ok"); const approver = s.allow();
    expect(ids(await s.flow.resume(s.ctx(approver), id))).toEqual(["email://personal/msg/p1"]);
    expect(approver.prompts).toEqual([]);
  });

  it.each(["account", "participant"] as const)("still removes failed evidence under a current %s deny", async (target) => {
    const s = await setup();
    vi.spyOn(s.source, "body").mockImplementation(async (account) => {
      s.accounts.setStatus(account.id, "needs_reconnect");
      s.rules.setOwnerRule("claude-code", target === "account" ? "email:personal:*" : "email://addr/marta@lawfirm.example", "deny");
      throw new AccountFailure(account.id, "needs_reconnect", "fictional failure");
    });
    const result = await s.flow.search(s.ctx(s.allow()), { query: "Dinner", ...P });
    expect(result).toMatchObject({ status: "ok", chats: [], pending: null });
    expect(s.pending.get(requestId(s))!.items[0]!.state).toBe("delivered");
    expect(s.audit.tail(1)[0]!.entry.note).not.toBe("source_unavailable");
  });
});

it.each(["needs_reconnect", "unavailable"] as const)("removes earlier body success when its account later becomes %s", async (status) => {
  const base = MAILBOX.find((m) => m.id === "p1")!;
  const s = await setup({ mailbox: [base, { ...base, id: "p3", date: "2026-10-13T11:00:00Z" }] });
  const original = s.source.body.bind(s.source); const returned = deferred<void>();
  const body = vi.spyOn(s.source, "body").mockImplementation(async (account, id) => {
    if (id === "p1") { const value = await original(account, id); returned.resolve(); return value; }
    await returned.promise; s.accounts.setStatus(account.id, status);
    throw new AccountFailure(account.id, status, "fictional failure");
  });
  const result = await s.flow.search(s.ctx(s.allow()), { query: "Dinner", ...P });
  expect(body).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({ status: "not_available", chats: [] });
  expect(s.audit.tail(1)[0]!.entry.note).toBe("source_unavailable");
  expect(s.pending.get(requestId(s))!.items[0]!.state).toBe("approved_once");
});

it("retains a selected failure after a schema block", async () => {
  const s = await setup({ mailbox: [MAILBOX[0]!] });
  vi.spyOn(s.source, "body").mockImplementation(async (account) => {
    s.accounts.setToolBlocked(account.id, true);
    throw new AccountFailure(account.id, "unavailable", "fictional schema change");
  });
  const result = await s.flow.search(s.ctx(s.allow()), { query: "SPA", ...P });
  expect(result).toMatchObject({ status: "not_available", chats: [] });
  expect(s.audit.tail(1)[0]!.entry.note).toBe("source_unavailable");
  expect(s.pending.get(requestId(s))!.items[0]!.state).toBe("approved_once");
});

describe("EmailFlow around target permission (I1)", () => {
  const cases = (["salvor", "personal"] as const).flatMap((account) =>
    (["direct", "inline", "resume"] as const).flatMap((mode) =>
      (["sender", "cc"] as const).flatMap((deny) => [false, true].map((bounded) => ({ account, mode, deny, bounded })))));
  it.each(cases)("withholds all context for $account/$mode/$deny, bounded=$bounded", async ({ account, mode, deny, bounded }) => {
    const target = { ...MAILBOX[0]!, account, id: "target", threadId: "around-thread", date: "2020-01-01T00:00:00Z",
      from: deny === "sender" ? "Bob Private <bob@denied.example>" : "Sam Context <sam@allowed.example>",
      cc: deny === "cc" ? ["bob@denied.example"] : [], to: [account === "salvor" ? "alex@salvor.example" : "alex@gmail.example"] };
    const context = { ...target, id: "context", from: "Sam Context <sam@allowed.example>", cc: [], date: "2026-10-13T00:00:00Z" };
    const s = await setup({ mailbox: [target, context] });
    if (mode === "direct") s.rules.setOwnerRule("claude-code", "email:*", "allow");
    s.rules.setOwnerRule("claude-code", "email://addr/bob@denied.example", "deny");
    const input = { around: `email://${account}/msg/target`, ...(bounded ? { since: "2026-10-10T00:00:00Z" } : {}), ...P };
    const first = mode === "resume" ? await s.flow.read(s.ctx(), input) : null;
    const result = first ? await s.flow.resume(s.ctx(s.allow()), first.pending!.request_id) :
      await s.flow.read(s.ctx(mode === "direct" ? undefined : s.allow()), input);
    expect(result).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(result.candidates).toBeUndefined();
    expect(fake.bodyReads).toEqual([]); expect(fake.snippetReads).toEqual([]);
    expect(s.audit.tail(1)[0]!.entry.args!.around).toBe("withheld");
    expect(JSON.stringify(s.audit.tail(20))).not.toContain(input.around);
    expect(JSON.stringify(result)).not.toContain("Sam Context");
    if (mode !== "direct") expect(s.pending.get(requestId(s))!.items[0]!.state).toBe("delivered");
  });

  it.each(["salvor", "personal"] as const)("rechecks a filtered target before each body batch: %s", async (account) => {
    const target = { ...MAILBOX[0]!, account, id: "target", threadId: "around-thread", date: "2020-01-01T00:00:00Z",
      from: "bob@denied.example", to: [account === "salvor" ? "alex@salvor.example" : "alex@gmail.example"] };
    const context = Array.from({ length: 8 }, (_, i) => ({ ...target, id: `context${i}`, from: "sam@allowed.example",
      date: `2026-10-13T00:00:0${i}Z` }));
    const s = await setup({ mailbox: [target, ...context] });
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const entered = deferred<void>(); const release = deferred<void>(); const original = s.source.body.bind(s.source);
    const body = vi.spyOn(s.source, "body").mockImplementation(async (...args) => {
      const value = await original(...args); entered.resolve(); await release.promise; return value;
    });
    const work = s.flow.read(s.ctx(), { around: `email://${account}/msg/target`, since: "2026-10-10T00:00:00Z", ...P });
    await entered.promise;
    s.rules.setOwnerRule("claude-code", "email://addr/bob@denied.example", "deny"); release.resolve();
    expect(await work).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(body).toHaveBeenCalledTimes(5);
    expect(s.audit.tail(1)[0]!.entry.args!.around).toBe("withheld");
  });

  it("rechecks target permission inside the final transaction", async () => {
    const target = { ...MAILBOX[0]!, id: "target", threadId: "around-thread", date: "2020-01-01T00:00:00Z", from: "bob@denied.example" };
    const s = await setup({ mailbox: [target, { ...target, id: "context", date: "2026-10-13T00:00:00Z", from: "sam@allowed.example" }],
      beforeTransaction: (rules) => { rules.setOwnerRule("claude-code", "email://addr/bob@denied.example", "deny"); } });
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    expect(await s.flow.read(s.ctx(), { around: "email://salvor/msg/target", since: "2026-10-10T00:00:00Z", ...P }))
      .toMatchObject({ status: "not_available", chats: [] });
    expect(fake.bodyReads).toEqual(["mcp:context"]);
    expect(s.audit.tail(1)[0]!.entry.args!.around).toBe("withheld");
  });
});

describe("EmailFlow account concurrency (M2)", () => {
  it.each(["name", "metadata"] as const)("starts a healthy account while the first account waits: %s", async (phase) => {
    const s = await setup(); s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const entered = deferred<void>(); const release = deferred<void>(); const second = deferred<void>();
    const original = s.source.collect.bind(s.source); const calls: string[] = [];
    vi.spyOn(s.source, "collect").mockImplementation(async (a, ...rest) => {
      calls.push(a.id);
      if (a.id === "personal") { entered.resolve(); await release.promise; }
      else second.resolve();
      return original(a, ...rest);
    });
    const work = phase === "name" ? s.flow.read(s.ctx(), { chat: "Marta", ...P }) : s.flow.search(s.ctx(), { query: "SPA draft", ...P });
    await entered.promise;
    try {
      await vi.waitFor(() => expect(calls).toContain("salvor"), { timeout: 300 });
      await second.promise;
    } finally { release.resolve(); }
    expect((await work).chats.length).toBeGreaterThan(0);
  });

  it.each(["name", "metadata"] as const)("rechecks a queued account's permission before its %s stage", async (phase) => {
    const s = await setup(); s.accounts.remove("personal"); s.accounts.remove("salvor");
    for (const id of ["a", "b", "c", "d", "e"]) s.accounts.add(id, `alex@${id}.example`, "api");
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const release = deferred<void>(); const calls: string[] = [];
    vi.spyOn(s.source, "collect").mockImplementation(async (a) => {
      calls.push(a.id); await release.promise; return { account: a.id, messages: [], spam: new Set(), threads: [] };
    });
    const work = phase === "name" ? s.flow.read(s.ctx(), { chat: "Fictional", ...P }) : s.flow.search(s.ctx(), { query: "Fictional", ...P });
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    s.rules.setOwnerRule("claude-code", "email:e:*", "deny"); release.resolve();
    expect((await work).chats).toEqual([]);
    expect(calls).toEqual(["a", "b", "c", "d"]);
  });
});


it.each(["salvor", "personal"] as const)("keeps failed around metadata separate from confirmed deletion: %s", async (account) => {
  const s = await setup();
  const initial = await s.flow.read(s.ctx(), { around: `email://${account}/msg/absent`, ...P });
  const id = initial.pending!.request_id;
  const lookup = vi.spyOn(s.source, "threadOf").mockImplementation(async (a) => { throw new AccountFailure(a.id, "transient", "Fictional source failure"); });
  expect(await s.flow.resume(s.ctx(s.allow()), id)).toMatchObject({ status: "not_available", chats: [] });
  expect(s.pending.get(id)!.items[0]!.state).toBe("approved_once");
  expect(s.audit.tail(1)[0]!.entry.note).toBe("source_unavailable");
  lookup.mockRestore();
  const retry = s.allow();
  expect(await s.flow.resume(s.ctx(retry), id)).toMatchObject({ status: "ok", chats: [], pending: null });
  expect(retry.prompts).toEqual([]);
  expect(s.pending.get(id)!.items[0]!.state).toBe("delivered");
  expect(fake.bodyReads).toEqual([]);
});

it("keeps account output order independent of metadata completion order", async () => {
  const mailbox = [MAILBOX[0]!, { ...MAILBOX[6]!, date: MAILBOX[0]!.date, subject: MAILBOX[0]!.subject, text: MAILBOX[0]!.text }];
  const s = await setup({ mailbox }); s.rules.setOwnerRule("claude-code", "email:*", "allow");
  const original = s.source.collect.bind(s.source); const release = deferred<void>(); const entered = deferred<void>();
  vi.spyOn(s.source, "collect").mockImplementation(async (a, ...rest) => {
    if (a.id === "personal") await release.promise;
    const result = await original(a, ...rest);
    if (a.id === "salvor") { entered.resolve(); release.resolve(); }
    return result;
  });
  const work = s.flow.search(s.ctx(), { query: "SPA draft", ...P });
  await entered.promise;
  expect(ids(await work)).toEqual(["email://personal/msg/p1", "email://salvor/msg/m1"]);
});
