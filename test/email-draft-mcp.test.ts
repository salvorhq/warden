import { afterEach, describe, expect, it } from "vitest";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { EmailFlow } from "../src/messages/email/flow.js";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import type { MessageMeta } from "../src/messages/email/adapter.js";
import type { DraftOriginSource } from "../src/messages/email/draft-origins.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter, mcpOrigins } from "../src/messages/email/gmail-mcp.js";
import { EmailPolicy } from "../src/messages/email/policy.js";
import { EmailSource } from "../src/messages/email/source.js";
import { LabelStore } from "../src/messages/labels.js";
import { MESSAGE_QUERY_ITEM } from "../src/messages/types.js";
import { AgentStore } from "../src/agents.js";
import { SqliteAuditLog } from "../src/audit.js";
import { PendingStore } from "../src/pending.js";
import { RuleStore } from "../src/rules.js";
import { UpstreamMcp } from "../src/upstream/mcp.js";
import { FakeApprover, lifecycleFor, StubResolver, tempDb, testConfig } from "./helpers.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";
import type { FixtureMessage } from "./fixtures/mailbox.js";

/** HAR-130 on the Gmail MCP path: MCP finds the drafts, and the Gmail API gives the headers and the original email. */
const NEW = "new@third.example";
const BANK = "teller@bank.example";
const NOTE = "Some drafts were not checked. Narrow the search.";
const P = { purpose: "Review the fictional budget" };
let fake: Awaited<ReturnType<typeof startFakeGmail>>;
afterEach(async () => { await fake?.close(); });

const message = (id: string, over: Partial<FixtureMessage>): FixtureMessage => ({ account: "salvor", id, threadId: `t-${id}`, from: BANK, to: ["alex@salvor.example"], cc: [],
  date: "2026-10-13T08:00:00Z", subject: `Email ${id}`, text: "Words", labels: ["INBOX"], headers: { "Message-ID": `<${id}@bank.example>` }, ...over });
const draft = (over: Partial<FixtureMessage> = {}) => message("fwd", { from: "alex@salvor.example", to: [NEW], subject: "Draft", labels: ["DRAFT"], date: "2026-10-13T09:00:00Z", headers: { References: "<bank@bank.example>" }, ...over });
const plain = message("plain", { from: NEW, subject: "Plain" });
const mailbox = (...drafts: FixtureMessage[]) => [message("bank", {}), plain, ...(drafts.length ? drafts : [draft()])];

async function setup(opts: Parameters<typeof startFakeGmail>[0] & { noApi?: boolean } = {}) {
  fake = await startFakeGmail({ mailbox: mailbox(), ...opts });
  const db = tempDb(); const config = testConfig(); const rules = new RuleStore(db);
  const accounts = new EmailAccountStore(db); accounts.add("salvor", "alex@salvor.example", "mcp"); accounts.setStatus("salvor", "ok");
  const auth = { bearer: async () => fake.tokenFor("salvor"), refresh: async () => {} };
  const source = new EmailSource({ accounts, ensureReady: async () => {}, ownerAliases: () => [], config: config.email,
    adapterFor: () => new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, ...auth }), async () => {}),
    ...(opts.noApi ? {} : { attachmentAdapterFor: () => new GmailApiAdapter({ base: fake.restBase, ...auth }) }) });
  const now = () => new Date("2026-10-14T00:00:00Z");
  const audit = new SqliteAuditLog(db);
  const flow = new EmailFlow({ source, policy: new EmailPolicy(rules, new LabelStore(db), 0.7), config, now, lifecycle: lifecycleFor(db, { pending: new PendingStore(db, now), audit, resolver: new StubResolver({}), now }) });
  const agent = new AgentStore(db).add("claude-code").agent;
  const ctx = (approve = false) => ({ agent, approver: approve ? new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } })) : new FakeApprover("elicitation") });
  const rule = (resource: string, decision: "allow" | "ask" | "deny") => rules.setOwnerRule("claude-code", resource, decision);
  rule(`email://addr/${NEW}`, "allow");
  const read = (approve = false, input: { chat?: string; around?: string } = {}) => {
    if (approve) rule(`email://addr/${NEW}`, "ask");
    return flow.read(ctx(approve), { chat: NEW, ...input, ...P });
  };
  return { accounts, flow, ctx, rule, read, audit };
}
const subjects = (r: { chats: Array<{ messages: Array<{ subject?: string }> }> }) => r.chats.flatMap((c) => c.messages).map((m) => m.subject).sort();
const usable = (s: Awaited<ReturnType<typeof setup>>) => expect(s.accounts.get("salvor")!.status).toBe("ok");

describe("a draft on the Gmail MCP path", () => {
  it("the rules for the original count: the draft IDs of both paths are the same", async () => {
    const s = await setup();
    expect(subjects(await s.read())).toEqual(["Plain"]);
    s.rule("email://domain/bank.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    s.rule("email://domain/bank.example", "ask");
    expect(subjects(await s.read())).toEqual(["Plain"]);
    expect(subjects(await s.read(true))).toEqual(["Draft", "Plain"]);
    s.rule("email://domain/bank.example", "deny");
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
  });

  it("without a message ID in the MCP answer, the same people prove that it is the same draft", async () => {
    const s = await setup({ omitDraftMessageId: true });
    s.rule("email://domain/bank.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
  });

  it.each([["missing", false], ["other", false], ["other", true]] as const)("another draft ID in the Gmail API (%s, no message ID: %s) holds the draft back, and the account stays usable", async (apiDrafts, omitDraftMessageId) => {
    const s = await setup({ apiDrafts, omitDraftMessageId });
    s.rule("email://domain/bank.example", "allow");
    for (const approve of [false, true]) {
      const r = await s.read(approve);
      expect(r).toMatchObject({ status: "ok", message: NOTE, pending: null });
      expect(subjects(r)).toEqual(["Plain"]);
      usable(s);
    }
  });

  it.each([["another thread", { threadId: "t-else" }], ["another sender", { sender: "x@y.example" }], ["another recipient", { toRecipients: [NEW, "x@y.example"] }], ["a Bcc that Warden cannot read", { bccRecipients: ["broken <"] }]])("the same message ID with %s holds the draft back, also after an approval", async (_name, mcpDraft) => {
    const s = await setup({ mcpDraft });
    s.rule("email://domain/bank.example", "allow");
    s.rule("email://domain/y.example", "allow");
    for (const approve of [false, true]) {
      const r = await s.read(approve);
      expect(r).toMatchObject({ status: "ok", message: NOTE, pending: null });
      expect(subjects(r)).toEqual(["Plain"]);
      usable(s);
    }
  });

  it.each([/^\/drafts\/dr-fwd$/, /^\/messages$/, /^\/messages\/bank$/])("a refusal of the Gmail API for %s holds only the draft back, and the account stays usable", async (path) => {
    const s = await setup();
    s.rule("email://domain/bank.example", "allow");
    fake.api.refuse = { path, status: 403, reason: "forbidden" };
    for (const approve of [false, true]) {
      const r = await s.read(approve);
      expect(r).toMatchObject({ status: "ok", message: NOTE, pending: null });
      expect(subjects(r)).toEqual(["Plain"]);
      usable(s);
    }
  });

  it.each(["rateLimitExceeded", "userRateLimitExceeded"])("a 403 with %s keeps the approval, and the account stays usable", async (reason) => {
    const s = await setup();
    fake.api.refuse = { path: /^\/drafts\/dr-fwd$/, status: 403, reason };
    const failed = await s.read(true);
    expect(failed).toMatchObject({ status: "not_available", chats: [], pending: { request_id: expect.any(String) } });
    usable(s);
    fake.api.refuse = null;
    expect(subjects(await s.flow.resume(s.ctx(), failed.pending!.request_id))).toEqual(["Draft", "Plain"]);
  });

  it("without the lookups of the Gmail API, each draft stays back, and other email arrives", async () => {
    const s = await setup({ noApi: true });
    s.rule("email:salvor:*", "allow");
    expect(await s.read()).toMatchObject({ status: "ok", message: NOTE });
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
  });

  it("a reply draft without reply headers: the Gmail API gives its thread", async () => {
    const s = await setup({ mailbox: [message("bank", { threadId: "t-b" }), plain, draft({ threadId: "t-b", headers: {} })] });
    expect(subjects(await s.read())).toEqual(["Plain"]);
    s.rule("email://domain/bank.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    expect(fake.api.calls).toContain("/threads/t-b");
  });

  it.each([false, true])("Bcc counts for a rule, an address and a name (MCP leaves Bcc out: %s)", async (omitDraftBcc) => {
    const s = await setup({ omitDraftBcc, mailbox: mailbox(draft({ to: [], headers: { Bcc: "Quiet Person <quiet@hidden.example>" } })) });
    s.rule("email:salvor:*", "allow");
    for (const chat of ["quiet@hidden.example", "@hidden.example", "Quiet Person"]) {
      const r = await s.read(false, { chat });
      expect(subjects(r), chat).toEqual(["Draft"]);
      expect(r.chats[0]!.name).toBe("me");
      expect(JSON.stringify(r)).not.toMatch(/quiet|bcc/i);
    }
    s.rule("email://addr/quiet@hidden.example", "deny");
    expect(subjects(await s.read(false, { chat: "@hidden.example" }))).toEqual([]);
    expect(subjects(await s.read(false, { chat: "alex@salvor.example" }))).not.toContain("Draft");
  });

  it("a name that only the Gmail API gives finds the person: Google's MCP tools give addresses without names", async () => {
    for (const over of [{ to: [], headers: { Bcc: "Quiet Person <quiet@hidden.example>" } }, { to: ["Quiet Person <quiet@hidden.example>"], headers: {} }, { to: [NEW], cc: ["Quiet Person <quiet@hidden.example>"], headers: {} }] as Array<Partial<FixtureMessage>>) {
      const s = await setup({ documentedDrafts: true, mailbox: mailbox(draft(over)) });
      s.rule("email:salvor:*", "allow");
      expect(subjects(await s.read(false, { chat: "Quiet Person" }))).toEqual(["Draft"]);
      expect(fake.api.calls).toContain("/drafts/dr-fwd");
      s.rule("email://addr/quiet@hidden.example", "deny");
      const r = await s.read(false, { chat: "Quiet Person" });
      expect(r).toMatchObject({ chats: [] });
      expect(r).not.toHaveProperty("candidates");
      await fake.close();
    }
  });

  it("the reads for the names stay in the limit of the name search, and an unread draft says so", async () => {
    // Each draft costs 45 units: the draft, the search and the original. The name search has 250 units.
    const drafts = Array.from({ length: 8 }, (_, i) => draft({ id: `f${i}`, threadId: `t-f${i}`, to: [], date: `2026-10-13T09:0${i}:00Z`, headers: { "Message-ID": `<f${i}@drafts.example>`, References: `<o${i}@bank.example>`, Bcc: "Quiet Person <quiet@hidden.example>" } }));
    const s = await setup({ documentedDrafts: true, mailbox: [...drafts, ...drafts.map((_, i) => message(`o${i}`, {}))] });
    s.rule("email:salvor:*", "allow");
    const r = await s.flow.read(s.ctx(), { chat: "Quiet Person", ...P });
    expect(r).toMatchObject({ status: "clarify", chats: [], candidates: [{ chat: "email://addr/quiet@hidden.example" }] });
    expect(r.message).toContain(NOTE);
    expect(fake.api.calls.filter((path) => path.startsWith("/drafts/"))).toHaveLength(6);
  });

  it("a draft that get_thread gives without labels is a draft when the Gmail API lists it", async () => {
    const s = await setup({ threadDrafts: "unmarked", mailbox: [message("bank", { threadId: "t-b" }), message("mine", { from: NEW, subject: "Mine", threadId: "t-b" }), draft({ threadId: "t-b" })] });
    const around = "email://salvor/msg/mine";
    expect(subjects(await s.read(false, { around }))).toEqual(["Mine"]);
    // The draft got the check of a draft: Warden read its headers in the Gmail API.
    expect(fake.api.calls).toContain("/messages/fwd");
  });

  it("other email without labels stays visible when the Gmail API refuses the list of drafts", async () => {
    const s = await setup({ mailbox: [message("bank", {}), { ...plain, labels: [] }] });
    fake.api.refuse = { path: /^\/drafts$/, status: 403, reason: "forbidden" };
    expect(subjects(await s.read())).toEqual(["Plain"]);
    usable(s);
  });
});

describe("the documented fields of Google's MCP tools", () => {
  /** The email of the bank and the reply draft of the owner. The accountant gets the reply, and a copy goes to the bank. */
  const wire = (over: Partial<FixtureMessage> = {}) => [message("wire", { threadId: "t-wire", subject: "Wire instructions" }),
    draft({ id: "reply", threadId: "t-wire", to: [NEW], subject: "Re: Wire instructions", headers: { "Message-ID": "<reply@drafts.example>", "In-Reply-To": "<wire@bank.example>", References: "<wire@bank.example>" }, ...over })];
  const BOTH = ["Re: Wire instructions", "Wire instructions"];
  const search = (s: Awaited<ReturnType<typeof setup>>, approve: boolean) => s.flow.search(s.ctx(approve), { query: "wire instructions", ...P });

  it("the fixture has exactly the documented fields", async () => {
    fake = await startFakeGmail({ documentedDrafts: true, mailbox: wire({ cc: ["Sam <sam@partner.example>"], headers: { Bcc: "Quiet Person <quiet@hidden.example>" } }) });
    const mcp = new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor("salvor"), refresh: async () => {} });
    const { drafts } = await mcp.call("list_drafts", { view: "DRAFT_VIEW_METADATA_ONLY" }) as { drafts: object[] };
    expect(drafts).toEqual([{ id: "dr-reply", threadId: "t-wire", toRecipients: [NEW], ccRecipients: ["sam@partner.example"], bccRecipients: ["quiet@hidden.example"], date: "2026-10-13T09:00:00Z" }]);
    const one = await mcp.call("get_draft", { draftId: "dr-reply", messageFormat: "METADATA_ONLY" });
    expect(Object.keys(one).sort()).toEqual(["bccRecipients", "ccRecipients", "date", "id", "labelIds", "sender", "toRecipients", "viewUrl"]);
  });

  it("the wire instructions: the result follows the rules for the bank and for the people of the draft", async () => {
    const approved = await setup({ documentedDrafts: true, mailbox: wire() });
    const r = await search(approved, true);
    expect(subjects(r)).toEqual(BOTH);
    expect(r.message).toBeNull();
    approved.rule("email://domain/bank.example", "deny");
    expect(subjects(await search(approved, true))).toEqual([]);
    await fake.close();
    const open = await setup({ documentedDrafts: true, mailbox: wire() });
    open.rule("email:salvor:*", "allow");
    expect(subjects(await search(open, false))).toEqual(BOTH);
    open.rule("email://domain/bank.example", "ask");
    expect(subjects(await open.read())).toEqual([]);
    await fake.close();
    const bcc = await setup({ documentedDrafts: true, mailbox: wire({ headers: { "In-Reply-To": "<wire@bank.example>", Bcc: "quiet@hidden.example" } }) });
    bcc.rule("email://addr/quiet@hidden.example", "deny");
    expect(subjects(await search(bcc, true))).toEqual(["Wire instructions"]);
  });

  it("an ordinary draft, a reply and a forward pass, also as the target of around, which has no thread ID", async () => {
    const plainDraft = draft({ id: "own", threadId: "t-own", subject: "Own", headers: { "Message-ID": "<own@drafts.example>" } });
    const s = await setup({ documentedDrafts: true, mailbox: [message("bank", {}), draft(), plainDraft, ...wire()] });
    s.rule("email://domain/bank.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Own", "Re: Wire instructions"]);
    for (const [id, subject] of [["fwd", "Draft"], ["own", "Own"], ["reply", "Re: Wire instructions"]]) expect(subjects(await s.read(false, { around: `email://salvor/msg/d-dr-${id}` }))).toEqual([subject]);
  });

  it("without a recipient and without a thread ID there is no proof: around holds the draft back without one more MCP request, and a search gives it", async () => {
    const s = await setup({ documentedDrafts: true, mailbox: mailbox(draft({ to: [], headers: { "Message-ID": "<fwd@drafts.example>", References: "<bank@bank.example>" } })) });
    s.rule("email:salvor:*", "allow");
    const r = await s.flow.read(s.ctx(), { around: "email://salvor/msg/d-dr-fwd", ...P });
    expect(r).toMatchObject({ status: "ok", chats: [], message: NOTE });
    // Google counts 600 units for list_drafts, more than the whole budget of a call.
    expect(fake.calls).not.toContain("list_drafts");
    usable(s);
    expect(subjects(await s.flow.search(s.ctx(), { query: "draft", ...P }))).toEqual(["Draft"]);
  });

  it.each([401, 429])("the identity check takes units for each try, also after HTTP %i, and it asks MCP for nothing", async (status) => {
    fake = await startFakeGmail({ documentedDrafts: true, mailbox: mailbox(draft({ to: [], headers: { "Message-ID": "<fwd@drafts.example>" } })) });
    const auth = { bearer: async () => fake.tokenFor("salvor"), refresh: async () => {} };
    const target = (await new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, ...auth }), async () => {}).thread("d-dr-fwd"))!.messages[0]!;
    const before = [...fake.calls];
    let tries = 0;
    const api = new GmailApiAdapter({ base: fake.restBase, ...auth, fetchImpl: async (input, init) => ++tries === 1 ? new Response("{}", { status, headers: { "retry-after": "0" } }) : fetch(input, init) });
    const units: number[] = [];
    expect(await mcpOrigins(api.origins()).headers(target, (cost) => { units.push(cost); })).toBeNull();
    expect(units).toEqual([20, 20]);
    expect(tries).toBe(2);
    expect(fake.calls).toEqual(before);
  });

  it.each(["list", "around"] as const)("another draft with the same ID in the Gmail API stays back: %s", async (kind) => {
    const s = await setup({ documentedDrafts: true, apiDrafts: "other" });
    s.rule("email:salvor:*", "allow");
    for (const approve of [false, true]) {
      const r = await s.read(approve, kind === "around" ? { around: "email://salvor/msg/d-dr-fwd" } : {});
      expect(r.message).toBe(NOTE);
      expect(subjects(r)).toEqual(kind === "around" ? [] : ["Plain"]);
    }
  });
});

describe("the proof that both paths have the same draft", () => {
  const meta = (over: Partial<MessageMeta> = {}): MessageMeta => ({ id: "d-1", threadId: "t1", from: null, to: [{ address: NEW, name: null }], cc: [], participantsValid: true, at: "2026-10-13T09:00:00.000Z", labelIds: ["DRAFT"], ...over });
  const found = meta({ id: "m1", from: { address: "alex@salvor.example", name: "Alex" }, to: [{ address: NEW, name: "New" }], bcc: [{ address: "quiet@hidden.example", name: "Quiet" }],
    origin: { messageId: ["<m1@drafts.example>"], inReplyTo: [], references: [], complete: true, people: null, draftPeople: null } });
  const person = (address: string) => ({ address, name: null });
  const noThread = { threadId: "d-1" };
  const sender = { ...noThread, to: [], from: person("alex@salvor.example") };
  it.each([
    ["the message ID", { draftMessageId: "m1", ...noThread, to: [] }, true], ["another message ID", { draftMessageId: "m2" }, false],
    ["the message ID with another thread ID", { draftMessageId: "m1", threadId: "t2" }, false], ["the message ID with another sender", { draftMessageId: "m1", from: person("x@y.example") }, false],
    ["the message ID with another recipient", { draftMessageId: "m1", to: [person("x@y.example")] }, false], ["the message ID with another Cc", { draftMessageId: "m1", cc: [person("x@y.example")] }, false],
    ["the message ID with another Bcc", { draftMessageId: "m1", bcc: [person("x@y.example")] }, false], ["the message ID with a Bcc that is not readable", { draftMessageId: "m1", bcc: null }, false],
    ["the message ID with people that are not readable", { draftMessageId: "m1", to: [], participantsValid: false }, false],
    ["the message ID with the same people", { draftMessageId: "m1", from: person("alex@salvor.example"), bcc: [person("quiet@hidden.example")] }, true],
    ["the thread ID with a Bcc that is not readable", { bcc: null }, false],
    ["the thread ID, without a sender, a message ID and a Bcc", {}, true], ["another thread ID", { threadId: "t2" }, false],
    ["a recipient, without a thread ID", noThread, true], ["another recipient", { to: [person("x@y.example")] }, false], ["another Cc", { cc: [person("x@y.example")] }, false],
    ["another Bcc", { bcc: [person("x@y.example")] }, false], ["another sender", { from: person("x@y.example") }, false],
    ["only the sender", sender, false],
  ] as Array<[string, Partial<MessageMeta>, boolean]>)("%s", async (_name, over, same) => {
    const api = { headers: async () => found } as unknown as DraftOriginSource;
    const answer = await mcpOrigins(api).headers(meta(over), () => {});
    expect(answer).toBe(same ? found : null);
  });
});
