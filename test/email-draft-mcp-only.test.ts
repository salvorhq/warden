import { afterEach, describe, expect, it, vi } from "vitest";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { DraftOrigins } from "../src/messages/email/draft-origins.js";
import { EmailFlow } from "../src/messages/email/flow.js";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "../src/messages/email/gmail-mcp.js";
import { rawReplyHeaders } from "../src/messages/email/raw-draft.js";
import { EmailPolicy } from "../src/messages/email/policy.js";
import { EmailSource } from "../src/messages/email/source.js";
import { LabelStore } from "../src/messages/labels.js";
import { MESSAGE_QUERY_ITEM } from "../src/messages/types.js";
import { AgentStore } from "../src/agents.js";
import { SqliteAuditLog } from "../src/audit.js";
import { PendingStore } from "../src/pending.js";
import { RuleStore } from "../src/rules.js";
import { UpstreamError, UpstreamMcp } from "../src/upstream/mcp.js";
import { FakeApprover, lifecycleFor, StubResolver, tempDb, testConfig } from "./helpers.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";
import { hostedApp, MemoryTokens, ALL_SCOPES } from "./helpers/hosted-app.js";
import { canaries } from "./helpers/fake-google-fetch.js";
import type { FixtureMessage } from "./fixtures/mailbox.js";

/** HAR-130 in Warden Cloud: the check of the original email of a draft uses Google's MCP tools only. */
const NEW = "new@third.example";
const BANK = "teller@bank.example";
const NOTE = "Some drafts were not checked. Narrow the search.";
const P = { purpose: "Review the fictional budget" };
const FILE = [{ name: "budget.pdf", type: "application/pdf", size: 20 }];
let fake: Awaited<ReturnType<typeof startFakeGmail>>;
afterEach(async () => { await fake?.close(); vi.unstubAllGlobals(); });

const message = (id: string, over: Partial<FixtureMessage> = {}): FixtureMessage => ({ account: "salvor", id, threadId: "t-b", from: BANK, to: ["alex@salvor.example"], cc: [],
  date: "2026-10-13T08:00:00Z", subject: `Email ${id}`, text: "Words", labels: ["INBOX"], headers: { "Message-ID": `<${id}@bank.example>` }, ...over });
/** By default a reply in the thread of the bank. */
const draft = (over: Partial<FixtureMessage> = {}) => message("fwd", { from: "alex@salvor.example", to: [NEW], subject: "Draft", labels: ["DRAFT"], date: "2026-10-13T09:00:00Z",
  headers: { "Message-ID": "<fwd@drafts.example>", "In-Reply-To": "<bank@bank.example>" }, ...over });
/** A draft that is alone in its thread. */
const alone = (over: Partial<FixtureMessage> = {}) => draft({ threadId: "t-own", headers: { "Message-ID": "<fwd@drafts.example>" }, ...over });
const plain = message("plain", { from: NEW, subject: "Plain", threadId: "t-plain" });

const rpc = (result: Record<string, unknown>) => (id: number) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { headers: { "content-type": "application/json" } });
const toolError = (code: number, status: string) => rpc({ isError: true, content: [{ type: "text", text: "Failed." }], structuredContent: { error: { code, status } } });
/** One tools/call request that reached the network. `format`: the messageFormat. `query`: of a search for a Message-ID only. `thread`: of get_thread. `draft`: of get_draft. */
interface Sent { tool: string; format?: string; query?: string; thread?: string; draft?: string }
type Answer = Response | Error | ((id: number) => Response);
/** The answer of the network in place of the one of the fake. `nth` counts the requests with the same tool and format, from 1. */
type Fault = (request: Sent, nth: number) => Answer | undefined;
const COST: Record<string, number> = { get_draft: 45, get_thread: 110, search_threads: 700 };
/** The query cost of each request of the check that reached the network, also of a retry. It leaves out each read of
 * the content: the first one costs 45 units of the check, and the one of the delivery is not a part of it. The RAW of the delivery is not a part of
 * it either: it comes right after a read of the content of its draft. */
const ofDelivery = (sent: Sent[], at: number) => sent[at]!.format === "RAW" && sent.slice(0, at).findLast((r) => r.draft === sent[at]!.draft)?.format === "FULL_CONTENT";
const costOf = (sent: Sent[]) => sent.filter((r, at) => r.format === "METADATA_ONLY" || r.format === "RAW" && !ofDelivery(sent, at) || r.query).reduce((sum, r) => sum + (COST[r.tool] ?? 0), 0);

async function setup(mailbox: FixtureMessage[], opts: Omit<NonNullable<Parameters<typeof startFakeGmail>[0]>, "mailbox"> = {}) {
  fake = await startFakeGmail({ documentedDrafts: true, mailbox: [plain, ...mailbox], ...opts });
  const db = tempDb(); const config = testConfig(); const rules = new RuleStore(db);
  const accounts = new EmailAccountStore(db); accounts.add("salvor", "alex@salvor.example", "mcp"); accounts.setStatus("salvor", "ok");
  const auth = { bearer: async () => fake.tokenFor("salvor"), refresh: async () => {} };
  const sent: Sent[] = []; const network: { fault: Fault | null; sessions: number; open: Error | null } = { fault: null, sessions: 0, open: null };
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (body?.method === "initialize") { network.sessions++; if (network.open) throw network.open; }
    if (body?.method === "tools/call") {
      const { messageFormat, query, threadId, draftId } = body.params.arguments;
      const request: Sent = { tool: body.params.name, format: messageFormat, ...(query?.includes("rfc822msgid:") ? { query } : {}), ...(threadId ? { thread: threadId } : {}), ...(draftId ? { draft: draftId } : {}) };
      sent.push(request);
      const answer = network.fault?.(request, sent.filter((r) => r.tool === request.tool && r.format === request.format && !r.query === !request.query).length);
      if (answer instanceof Error) throw answer;
      if (answer) return typeof answer === "function" ? answer(body.id) : answer;
    }
    return fetch(input, init);
  };
  const api = (account: "salvor" | "personal") => new GmailApiAdapter({ base: fake.restBase, bearer: async () => fake.tokenFor(account), refresh: async () => {} });
  // The Gmail API is there, as in Warden Cloud, so a request to it shows in fake.api.calls.
  const source = new EmailSource({ accounts, ensureReady: async () => {}, ownerAliases: () => [], config: config.email, mcpOnly: true,
    adapterFor: (account) => account.path === "api" ? api("personal") : new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, fetchImpl, ...auth }), async () => {}),
    attachmentAdapterFor: () => api("salvor") });
  const now = () => new Date("2026-10-14T00:00:00Z");
  const flow = new EmailFlow({ source, policy: new EmailPolicy(rules, new LabelStore(db), 0.7), config, now,
    lifecycle: lifecycleFor(db, { pending: new PendingStore(db, now), audit: new SqliteAuditLog(db), resolver: new StubResolver({}), now }) });
  const agent = new AgentStore(db).add("claude-code").agent;
  const ctx = (approve = false) => ({ agent, approver: approve ? new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } })) : new FakeApprover("elicitation") });
  const rule = (resource: string, decision: "allow" | "ask" | "deny") => rules.setOwnerRule("claude-code", resource, decision);
  rule(`email://addr/${NEW}`, "allow");
  const read = (approve = false) => { if (approve) rule(`email://addr/${NEW}`, "ask"); return flow.read(ctx(approve), { chat: NEW, ...P }); };
  /** The formats of the get_draft calls of the check, and the number of get_thread calls. */
  const checks = () => ({ drafts: fake.draftFormats.filter((f) => f === "METADATA_ONLY" || f === "RAW"), threads: fake.calls.filter((c) => c === "get_thread").length });
  /** The searches for a Message-ID. */
  const lookups = () => sent.filter((r) => r.query).map((r) => r.query);
  return { accounts, source, flow, ctx, rule, read, checks, sent, network, lookups };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const subjects = (r: { chats: Array<{ messages: Array<{ subject?: string }> }> }) => r.chats.flatMap((c) => c.messages).map((m) => m.subject).sort();
/** Held back without and with an approval of the owner. The other email arrives, the account stays usable, and the Gmail API got nothing. */
async function heldBack(s: Setup) {
  for (const approve of [false, true]) {
    const r = await s.read(approve);
    expect(r).toMatchObject({ status: "ok", message: NOTE, pending: null });
    expect(subjects(r)).toEqual(["Plain"]);
  }
  expect(s.accounts.get("salvor")!.status).toBe("ok");
  expect(fake.api.calls).toEqual([]);
}

/** Warden asks the owner about the draft, and an approval that did not name it releases nothing. The Gmail API got nothing. */
async function asksOwner(s: Setup) {
  for (const approve of [false, true]) {
    const r = await s.read(approve);
    expect(r).toMatchObject({ status: "ok", message: null, pending: { message: expect.stringContaining("Warden couldn't verify whether this draft is a reply or a forward.") } });
    expect(subjects(r)).toEqual(["Plain"]);
  }
  expect(s.accounts.get("salvor")!.status).toBe("ok");
  expect(fake.api.calls).toEqual([]);
}

describe("a reply or forward draft: get_thread gives the original", () => {
  it("the rules for the original count, and only MCP gets requests", async () => {
    const s = await setup([message("bank"), draft()]);
    expect(subjects(await s.read())).toEqual(["Plain"]);
    s.rule("email://domain/bank.example", "allow");
    const before = s.checks().threads;
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    expect(s.checks().threads).toBe(before + 1);
    s.rule("email://domain/bank.example", "ask");
    expect(subjects(await s.read())).toEqual(["Plain"]);
    expect(subjects(await s.read(true))).toEqual(["Draft", "Plain"]);
    s.rule("email://domain/bank.example", "deny");
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
    // The search found the thread of the draft again, so nothing read it two times.
    expect(s.lookups()[0]).toBe("in:anywhere rfc822msgid:bank@bank.example");
    expect(fake.api.calls).toEqual([]);
  });

  it("each other email of the thread counts, also without its labels", async () => {
    const s = await setup([message("bank", { labels: [] }), message("legal", { from: "x@denied.example", labels: [] }), draft()]);
    s.rule("email://domain/bank.example", "allow");
    s.rule("email://domain/denied.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    s.rule("email://domain/denied.example", "deny");
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
    expect(fake.api.calls).toEqual([]);
  });

  it("a draft with an attachment needs the owner, also when its thread has an email that the rules allow", async () => {
    const s = await setup([message("bank"), draft({ attachments: FILE })]);
    s.rule("email://domain/bank.example", "allow");
    await asksOwner(s);
    // Google gives no RAW for it, so nothing can look for its Message-ID.
    expect(s.lookups()).toEqual([]);
  });

  it("a named original with a sender that MCP does not give is not checked, so the draft stays back", async () => {
    const s = await setup([message("bank", { from: "" }), draft()]);
    s.rule("email:salvor:*", "allow");
    await heldBack(s);
    expect(s.lookups()).not.toEqual([]);
  });

  it("another email of the thread with a sender that MCP does not give: only an approval gives a draft that is no reply", async () => {
    const s = await setup([message("bank", { from: "" }), draft({ headers: { "Message-ID": "<fwd@drafts.example>" } })]);
    s.rule("email:salvor:*", "allow");
    expect(subjects(await s.read())).toEqual(["Plain"]);
    expect(subjects(await s.read(true))).toEqual(["Draft", "Plain"]);
  });

  it("the draft itself in the answer of get_thread is not an original", async () => {
    for (const threadDrafts of ["marked", "unmarked"] as const) {
      await heldBack(await setup([draft({ threadId: "t-own", headers: { "In-Reply-To": "<gone@bank.example>" } })], { threadDrafts }));
      await fake.close();
    }
  });

  it("the draft itself with the ID of its message is not an original, and it does not hold the draft back", async () => {
    const s = await setup([message("bank"), draft()], { documentedDrafts: false, threadDrafts: "unmarked" });
    s.rule("email://domain/bank.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
  });

  it.each([["without the message ID of the draft", true], ["with the message ID of the draft", false]] as const)(
    "another sender at the same time to the same people is another email (%s)", async (_name, documentedDrafts) => {
      const same = { to: [NEW], date: "2026-10-13T09:00:00Z" };
      const s = await setup([message("bank", same), message("legal", { ...same, from: "x@denied.example" }), draft()], { documentedDrafts });
      s.rule("email://domain/bank.example", "allow");
      s.rule("email://domain/denied.example", "allow");
      expect(subjects(await s.read())).toContain("Draft");
      s.rule("email://domain/denied.example", "deny");
      expect(subjects(await s.read())).not.toContain("Draft");
      expect(subjects(await s.read(true))).not.toContain("Draft");
    });

  it("an email that can be the draft or another email holds the draft back", async () => {
    const s = await setup([message("bank"), message("twin", { from: "alex@salvor.example", to: [NEW], date: "2026-10-13T09:00:00Z", subject: "Plain", threadId: "t-b" }), draft()]);
    s.rule("email:salvor:*", "allow");
    const r = await s.read();
    expect(subjects(r)).not.toContain("Draft");
    expect(r.message).toBe(NOTE);
    expect(subjects(await s.read(true))).not.toContain("Draft");
  });

  it("an absent thread holds the draft back, and an answer without messages does not", async () => {
    const s = await setup([alone()]);
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    s.network.fault = ({ tool }) => tool === "get_thread" ? toolError(404, "NOT_FOUND") : undefined;
    await heldBack(s);
  });

  it("a thread with more messages than get_thread gives holds the draft back", async () => {
    const s = await setup([message("bank"), draft()], { mcpThread: { messageCount: 4 } });
    s.rule("email://domain/bank.example", "allow");
    await heldBack(s);
  });
});

/** The thread of the bank, and an email in another thread that the header of the draft names. */
const elsewhere = (headers: Record<string, string> = { "In-Reply-To": "<other@bank.example>" }, over: Partial<FixtureMessage> = {}) =>
  [message("bank"), message("other", { threadId: "t-else", from: "x@denied.example" }), draft({ headers, ...over })];
const allowBoth = (s: Setup) => { s.rule("email://domain/bank.example", "allow"); s.rule("email://domain/denied.example", "allow"); };

describe("an original outside the thread of the draft: a search for its Message-ID", () => {
  it.each([["In-Reply-To", { "In-Reply-To": "<other@bank.example>" }], ["References", { References: "<old@bank.example> <other@bank.example>" }]] as Array<[string, Record<string, string>]>)(
    "%s: the rules for the original and for the thread count", async (_name, headers) => {
      const s = await setup(elsewhere(headers));
      allowBoth(s);
      expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
      expect(s.lookups()).toEqual(["in:anywhere rfc822msgid:other@bank.example"]);
      expect(costOf(s.sent)).toBe(45 + 110 + 45 + 700 + 110);
      s.rule("email://domain/denied.example", "ask");
      expect(subjects(await s.read())).toEqual(["Plain"]);
      expect(subjects(await s.read(true))).toEqual(["Draft", "Plain"]);
      s.rule("email://domain/denied.example", "deny");
      expect(subjects(await s.read(true))).toEqual(["Plain"]);
      s.rule("email://domain/denied.example", "allow");
      s.rule("email://domain/bank.example", "deny");
      expect(subjects(await s.read(true))).toEqual(["Plain"]);
      expect(fake.api.calls).toEqual([]);
    });

  it("an original for a draft that is alone in its thread, also in Trash", async () => {
    for (const labels of [["INBOX"], ["TRASH"]]) {
      const s = await setup([message("other", { threadId: "t-else", labels }), alone({ headers: { "In-Reply-To": "<other@bank.example>" } })]);
      expect(subjects(await s.read())).toEqual(["Plain"]);
      s.rule("email://domain/bank.example", "allow");
      expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
      s.rule("email://domain/bank.example", "deny");
      expect(subjects(await s.read(true))).toEqual(["Plain"]);
      await fake.close();
    }
  });

  it("nobody knows which email of the found thread has the ID, so each one must pass, also one that only the full thread has", async () => {
    const s = await setup([...elsewhere(), message("deep", { threadId: "t-else", from: "y@deep.example" })]);
    allowBoth(s);
    s.network.fault = ({ query }) => query ? rpc({ content: [], structuredContent: { threads: [{ id: "t-else", messages: [{ id: "other", sender: "x@denied.example", toRecipients: ["alex@salvor.example"], date: "2026-10-13T08:00:00Z" }] }] } }) : undefined;
    expect(subjects(await s.read())).toEqual(["Plain"]);
    s.rule("email://domain/deep.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
  });

  it("an email that only the search gives counts too", async () => {
    const s = await setup(elsewhere());
    allowBoth(s);
    s.rule("email://domain/hidden.example", "deny");
    s.network.fault = ({ query }) => query ? rpc({ content: [], structuredContent: { threads: [{ id: "t-else", messages: [{ id: "more", sender: "x@hidden.example", toRecipients: [], date: "2026-10-13T08:00:00Z" }] }] } }) : undefined;
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
  });

  it("a search that finds nothing holds the draft back, also when its thread has an email that the rules allow", async () => {
    const s = await setup([message("bank"), draft({ headers: { "In-Reply-To": "<gone@bank.example>" } })]);
    s.rule("email://domain/bank.example", "allow");
    await heldBack(s);
    expect(s.lookups()).toEqual(["in:anywhere rfc822msgid:gone@bank.example", "in:anywhere rfc822msgid:gone@bank.example"]);
  });

  it("each named ID gets its own search", async () => {
    const s = await setup(elsewhere({ "In-Reply-To": "<bank@bank.example>", References: "<other@bank.example>" }));
    allowBoth(s);
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    expect(s.lookups()).toEqual(["in:anywhere rfc822msgid:bank@bank.example", "in:anywhere rfc822msgid:other@bank.example"]);
    expect(costOf(s.sent)).toBe(45 + 110 + 45 + 700 + 700 + 110);
    s.rule("email://domain/denied.example", "deny");
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
  });

  it.each([
    ["In-Reply-To", { "In-Reply-To": "<gone@bank.example>", References: "<bank@bank.example>" }],
    ["References", { "In-Reply-To": "<bank@bank.example>", References: "<gone@bank.example>" }],
    ["one of two IDs in In-Reply-To", { "In-Reply-To": "<bank@bank.example> <gone@bank.example>" }],
  ] as Array<[string, Record<string, string>]>)("one original that the search finds does not release the draft when %s names another one", async (_name, headers) => {
    const s = await setup([message("bank"), message("more"), draft({ headers })]);
    s.rule("email://domain/bank.example", "allow");
    await heldBack(s);
  });

  it.each([
    ["an empty In-Reply-To", { "In-Reply-To": " " }], ["an empty References", { References: " " }],
    ["an empty In-Reply-To next to a References that Gmail can find", { "In-Reply-To": " ", References: "<bank@bank.example>" }],
    ["a header with text that is no ID", { "In-Reply-To": "<bank@bank.example> and more" }],
    ["a header that names the draft itself", { "In-Reply-To": "<fwd@drafts.example>" }],
  ] as Array<[string, Record<string, string>]>)("%s holds the draft back without a search, also when its thread has an email", async (_name, headers) => {
    const s = await setup([message("bank"), draft({ headers: { "Message-ID": "<fwd@drafts.example>", ...headers } })]);
    s.rule("email://domain/bank.example", "allow");
    await heldBack(s);
    expect(s.lookups()).toEqual([]);
  });

  /** One email of get_thread or search_threads. */
  const wire = (over: Record<string, unknown> = {}) => ({ id: "other", sender: "x@denied.example", toRecipients: ["alex@salvor.example"], date: "2026-10-13T08:00:00Z", ...over });
  const answers = (search: Record<string, unknown>, thread: Record<string, unknown>, id = "t-else"): Fault => ({ tool, query }) =>
    query ? rpc({ content: [], structuredContent: { threads: [{ id, messages: [search] }] } })
      : tool === "get_thread" ? rpc({ content: [], structuredContent: { id, messages: [thread] } }) : undefined;
  const HIDDEN = { ccRecipients: ["z@hidden.example"] };
  it.each([
    ["only the search", wire(HIDDEN), wire()], ["only get_thread", wire(), wire(HIDDEN)],
    ["only the search, as the sender", wire({ sender: "z@hidden.example" }), wire()],
  ])("the same message ID in both answers: a person that %s names counts", async (_name, search, thread) => {
    for (const own of [false, true]) {
      // The found thread is another one, or the thread of the draft.
      const s = await setup([message("other", { threadId: "t-own" }), draft({ threadId: own ? "t-own" : "t-else", headers: { "In-Reply-To": "<other@bank.example>" } })]);
      s.network.fault = answers(search, thread, own ? "t-own" : "t-else");
      s.rule("email://domain/denied.example", "allow");
      expect(subjects(await s.read())).toEqual(["Plain"]);
      s.rule("email://domain/hidden.example", "allow");
      expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
      s.rule("email://domain/hidden.example", "deny");
      expect(subjects(await s.read(true))).toEqual(["Plain"]);
      await fake.close();
    }
  });

  it.each([
    ["has no sender", wire({ sender: undefined }), wire()], ["has a sender that Warden cannot read", wire(), wire({ sender: "nobody" })],
    ["says that it is a draft", wire({ labelIds: ["DRAFT"], ...HIDDEN }), wire()],
  ])("the same message ID in both answers, and one %s: the draft stays back", async (_name, search, thread) => {
    const s = await setup([draft({ threadId: "t-else", headers: { "In-Reply-To": "<other@bank.example>" } })]);
    s.rule("email:salvor:*", "allow");
    s.network.fault = answers(search, thread);
    await heldBack(s);
  });

  /** The search gives t-else with the first emails, and get_thread gives it with the second ones. The thread of the draft is another one. */
  const elseAnswers = (search: unknown[], thread: unknown[]): Fault => (request) => request.query ? rpc({ content: [], structuredContent: { threads: [{ id: "t-else", messages: search }] } })
    : request.thread === "t-else" ? rpc({ content: [], structuredContent: { id: "t-else", messages: thread } }) : undefined;
  const TWO_IDS = { "In-Reply-To": "<other@bank.example>", References: "<second@bank.example>" };
  it("two IDs and one found email that has only the first ID: the second original is absent, so the draft stays back", async () => {
    const s = await setup([draft({ headers: TWO_IDS })]);
    s.rule("email:salvor:*", "allow");
    const known = wire({ messageId: "<other@bank.example>" });
    s.network.fault = elseAnswers([known], [known]);
    await heldBack(s);
    expect(s.lookups()).toContain("in:anywhere rfc822msgid:second@bank.example");
  });

  const [NAMED, ABSENT] = [{ messageId: "<other@bank.example>" }, { messageId: "<absent@bank.example>" }];
  it.each([
    ["both answers give another ID", ABSENT, ABSENT, false],
    ["only the search gives an ID, and it is another one", ABSENT, {}, false],
    ["only get_thread gives an ID, and it is another one", {}, ABSENT, false],
    ["the answers give different IDs for one email", NAMED, ABSENT, false],
    ["both answers give the ID", NAMED, NAMED, true],
    ["only one answer gives the ID", {}, NAMED, true],
    ["no answer gives an ID", {}, {}, true],
    ["the field has no Message-ID", { messageId: "18c2f0" }, { messageId: "18c2f0" }, true],
  ])("the Message-ID of the found email: %s", async (_name, search, thread, delivered) => {
    const s = await setup([draft({ headers: { "In-Reply-To": "<other@bank.example>" } })]);
    s.rule("email:salvor:*", "allow");
    s.network.fault = elseAnswers([wire(search)], [wire(thread)]);
    if (delivered) expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    else await heldBack(s);
  });

  it.each([["an email without a Message-ID can be the original", {}, true], ["each email has another Message-ID", { messageId: "<more@bank.example>" }, false]])(
    "a found thread with two emails: %s", async (_name, second, delivered) => {
      const s = await setup([draft({ headers: { "In-Reply-To": "<other@bank.example>" } })]);
      s.rule("email:salvor:*", "allow");
      const messages = [wire(ABSENT), wire({ id: "more", ...second })];
      s.network.fault = elseAnswers(messages, messages);
      if (delivered) expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
      else await heldBack(s);
    });

  it("two drafts with the same original share the search and the threads", async () => {
    const s = await setup([...elsewhere(), draft({ id: "f2", subject: "Draft 2", date: "2026-10-13T09:01:00Z", headers: { "In-Reply-To": "<other@bank.example>" } })]);
    allowBoth(s);
    expect(subjects(await s.read())).toEqual(["Draft", "Draft 2", "Plain"]);
    expect(s.lookups()).toHaveLength(1);
    expect(costOf(s.sent)).toBe(1010 + 90);
  });

  const found = (extra: Record<string, unknown>) => () => rpc({ content: [], structuredContent: { ...extra } });
  const threads = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `x${i}`, messages: [] }));
  it.each([
    ["omitted threads", found({ omittedContent: { omittedReasonCounts: [{ reason: "SPAM", omittedCount: 1 }] } })],
    ["omitted threads without a reason", found({ omittedContent: {} })],
    ["a count of matches without a thread", found({ resultCountEstimate: "1" })],
    ["one more page", found({ nextPageToken: "more" })],
    ["too many threads", found({ threads: threads(6) })],
    ["a thread that get_thread does not find", found({ threads: threads(1) })],
    ["a refusal of Google", () => toolError(400, "INVALID_ARGUMENT")],
  ] as Array<[string, () => Answer]>)("%s is not an empty result: the draft stays back", async (_name, answer) => {
    const s = await setup([message("bank"), draft()]);
    s.rule("email://domain/bank.example", "allow");
    s.network.fault = ({ query }) => query ? answer() : undefined;
    await heldBack(s);
  });

  it.each([["RAW", 45 + 110 + 45], ["the search", 45 + 110 + 45 + 700]] as const)("a failure of %s holds the draft back, and an approved read keeps its approval", async (which, cost) => {
    const s = await setup([message("bank"), draft()]);
    s.rule("email://domain/bank.example", "allow");
    s.network.fault = ({ query, format }) => (which === "RAW" ? format === "RAW" : query) ? toolError(503, "UNAVAILABLE") : undefined;
    expect(subjects(await s.read())).toEqual(["Plain"]);
    expect(costOf(s.sent)).toBe(cost);
    const failed = await s.read(true);
    expect(failed).toMatchObject({ status: "not_available", chats: [], pending: { request_id: expect.any(String) } });
    s.network.fault = null;
    expect(subjects(await s.flow.resume(s.ctx(), failed.pending!.request_id))).toEqual(["Draft", "Plain"]);
  });

  it("an ID with a character of the search language gets no search, and the draft stays back", async () => {
    const s = await setup([message("bank"), draft({ headers: { "In-Reply-To": '<"a{b"@bank.example>' } })]);
    s.rule("email://domain/bank.example", "allow");
    await heldBack(s);
    expect(s.lookups()).toEqual([]);
  });

  it("a multipart/alternative draft gets the search too", async () => {
    const s = await setup(elsewhere(undefined, { html: "<p>Words</p>" }));
    allowBoth(s);
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    s.rule("email://domain/denied.example", "deny");
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
  });

  it.each([
    ["an attachment", { attachments: FILE }, {}],
    ["a refusal of Google", {}, { raw: "refused" }],
    ["no raw field", {}, { raw: "missing" }],
  ] as Array<[string, Partial<FixtureMessage>, { raw?: "refused" | "missing" }]>)(
    "%s: no RAW, so Warden asks the owner, also when the rules allow each email", async (_name, over, opts) => {
      const s = await setup(elsewhere(undefined, over), opts);
      allowBoth(s);
      await asksOwner(s);
      expect(s.lookups()).toEqual([]);
    });

  it.each([
    ["an unsupported part", {}, { rawContent: "multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nWords\r\n--b--\r\n" }],
    ["a broken structure", {}, { rawContent: "multipart/alternative; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nWords\r\n" }],
    ["a type without a subtype", {}, { rawContent: "text\r\n\r\nWords\r\n" }],
    ["a part with a type without a subtype", {}, { rawContent: "multipart/alternative; boundary=b\r\n\r\n--b\r\nContent-Type: text\r\n\r\nWords\r\n--b\r\nContent-Type: text/html\r\n\r\nWords\r\n--b--\r\n" }],
  ] as Array<[string, Partial<FixtureMessage>, { raw?: "refused" | "missing"; rawContent?: string }]>)(
    "%s: no readable RAW, so the draft stays back, also when the rules allow each email", async (_name, over, opts) => {
      const s = await setup(elsewhere(undefined, over), opts);
      allowBoth(s);
      await heldBack(s);
      expect(s.lookups()).toEqual([]);
    });
});

describe("RAW of a simple draft", () => {
  // Google documents no Message-ID in get_thread. The tests with `ids` are for an answer that has one.
  const ids = { threadMessageIds: true };

  it("an ID of the reply headers matches an email that get_thread gave: that email and each other one must pass", async () => {
    const s = await setup([message("bank"), message("legal", { from: "x@denied.example" }), draft()], ids);
    s.rule("email://domain/bank.example", "allow");
    s.rule("email://domain/denied.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    expect(s.checks().drafts).toContain("RAW");
    s.rule("email://domain/denied.example", "deny");
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
    s.rule("email://domain/denied.example", "allow");
    s.rule("email://domain/bank.example", "deny");
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
    expect(fake.api.calls).toEqual([]);
  });

  it("an email of the thread with the ID needs no search, and only the other ID gets one", async () => {
    const s = await setup([message("bank"), message("other", { threadId: "t-else", from: "x@denied.example" }), draft({ headers: { "In-Reply-To": "<bank@bank.example>", References: "<other@bank.example>" } })], ids);
    s.rule("email://domain/bank.example", "allow");
    s.rule("email://domain/denied.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    expect(s.lookups()).toEqual(["in:anywhere rfc822msgid:other@bank.example"]);
    s.rule("email://domain/denied.example", "deny");
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
  });

  it.each([[5, true], [6, false]] as const)("%i emails of the thread have the ID", async (count, delivered) => {
    const s = await setup([...Array.from({ length: count }, (_, i) => message(`bank${i}`, { headers: { "Message-ID": "<bank@bank.example>" } })), draft()], ids);
    s.rule("email://domain/bank.example", "allow");
    if (delivered) expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    else await heldBack(s);
    expect(s.lookups()).toEqual([]);
  });

  const LISTED = { attachments: [{ id: "a0", filename: "budget.pdf", mimeType: "application/pdf" }] };
  it.each([
    ["the metadata lists an attachment", "METADATA_ONLY", LISTED, false], ["the metadata lists an attachment without a name", "METADATA_ONLY", { attachments: [{}] }, false],
    ["the RAW answer lists an attachment", "RAW", LISTED, false],
    ["the metadata has an empty list", "METADATA_ONLY", { attachments: [] }, true], ["the RAW answer has an empty list", "RAW", { attachments: [] }, true],
  ] as const)("a readable RAW, and %s: a file needs the owner", async (_name, which, extra, delivered) => {
    const s = await setup([alone()]);
    const raw = Buffer.from("From: alex@salvor.example\r\n\r\nWords").toString("base64url");
    s.network.fault = ({ tool, format }) => tool !== "get_draft" || format !== which ? undefined
      : rpc({ content: [], structuredContent: { id: "dr-fwd", ...(which === "RAW" ? { raw } : { sender: "alex@salvor.example", toRecipients: [NEW], date: "2026-10-13T09:00:00Z", labelIds: ["DRAFT"] }), ...extra } });
    if (delivered) expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    else await asksOwner(s);
  });

  it("a multipart/alternative draft that is no reply is judged on its own", async () => {
    const s = await setup([alone({ html: "<p>Words</p>" })]);
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    expect(s.lookups()).toEqual([]);
  });

  it.each(["base64url", "mime"] as const)("a draft that is no reply is judged on its own (RAW as %s)", async (raw) => {
    const s = await setup([alone({ headers: { "Message-ID": "<fwd@drafts.example>", Bcc: "quiet@hidden.example" } })], { raw });
    expect(subjects(await s.read())).toEqual(["Plain"]);
    s.rule("email://addr/quiet@hidden.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    s.rule("email://addr/quiet@hidden.example", "deny");
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
    expect(fake.api.calls).toEqual([]);
  });

  it.each([["an ID", { "In-Reply-To": "<gone@bank.example>" }], ["an empty In-Reply-To", { "In-Reply-To": " " }], ["an empty References", { References: " " }]] as Array<[string, Record<string, string>]>)(
    "a link with %s and no original holds the draft back", async (_name, headers) => { await heldBack(await setup([alone({ headers })])); });

  it.each([["an attachment", { attachments: FILE }, {}], ["a refusal of Google", {}, { raw: "refused" }], ["no raw field", {}, { raw: "missing" }]] as Array<[string, Partial<FixtureMessage>, { raw?: "refused" | "missing" }]>)(
    "%s: without another email in the thread, Warden asks the owner too", async (_name, over, opts) => { await asksOwner(await setup([alone(over)], opts)); });
  it("an unsupported part: without an original in the thread, Warden holds the draft back", async () => {
    await heldBack(await setup([alone()], { rawContent: "multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nWords\r\n--b--\r\n" }));
  });

  it("an ID that matches the only email of the thread is a complete answer", async () => {
    const s = await setup([message("bank"), draft()], ids);
    s.rule("email://domain/bank.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
  });

  it.each([
    ["a timeout", () => new DOMException("The operation timed out.", "TimeoutError")],
    ["a timeout of the handshake", () => new UpstreamError("The upstream handshake timed out.")],
    ["invalid JSON", () => rpc({ content: [{ type: "text", text: "{" }] })],
    ["a temporary error of the tool", () => toolError(503, "UNAVAILABLE")],
    ["a tool error without a type", () => rpc({ isError: true, content: [{ type: "text", text: "Try again." }] })],
  ] as Array<[string, () => Answer]>)("%s: an approved read keeps its approval for a retry", async (_name, answer) => {
    const s = await setup([alone()]);
    s.network.fault = ({ format }) => format === "RAW" ? answer() : undefined;
    const failed = await s.read(true);
    expect(failed).toMatchObject({ status: "not_available", chats: [], pending: { request_id: expect.any(String) } });
    s.network.fault = null;
    expect(subjects(await s.flow.resume(s.ctx(), failed.pending!.request_id))).toEqual(["Draft", "Plain"]);
    expect(s.accounts.get("salvor")!.status).toBe("ok");
  });
});

describe("the limits of the check", () => {
  /** Drafts without a reply header, each one with an email in its thread. Each one costs 45 (the content) + 45 + 110 + 45 = 245. The last one is the newest. */
  const cheap = (n: number, over: Partial<FixtureMessage> = {}) => Array.from({ length: n }, (_, i) => [message(`o${i}`, { threadId: `t${i}` }),
    draft({ id: `f${i}`, threadId: `t${i}`, date: `2026-10-13T09:${String(i).padStart(2, "0")}:00Z`, subject: `Cheap ${i}`, headers: { "Message-ID": `<f${i}@drafts.example>` }, ...over })]).flat();
  /** Replies with the original in their thread. Each one costs 945. They are newer than the ones of cheap(). */
  const replies = (n: number) => Array.from({ length: n }, (_, i) => [message(`ro${i}`, { threadId: `rt${i}` }),
    draft({ id: `r${i}`, threadId: `rt${i}`, date: `2026-10-13T10:0${i}:00Z`, subject: `Reply ${i}`, headers: { "In-Reply-To": `<ro${i}@bank.example>` } })]).flat();
  /** The subjects of cheap(), from this one to the last one. */
  const newest = (from: number, n: number) => Array.from({ length: n - from }, (_, i) => `Cheap ${from + i}`);
  const allow = (s: Setup) => s.rule("email://domain/bank.example", "allow");
  const limited = (status: number) => new Response("", { status, headers: { "retry-after": "0" } });

  it("counts each MCP call with the cost that Google gives, up to 3,000 units, and holds the drafts over the limit back", async () => {
    const s = await setup(cheap(16));
    allow(s);
    const r = await s.flow.read(s.ctx(), { chat: NEW, limit: 100, ...P });
    // 12 drafts cost 2,940. The content of the next one fits, and its metadata does not.
    expect(subjects(r)).toEqual([...newest(4, 16), "Plain"].sort());
    expect(r.message).toBe(NOTE);
    expect(costOf(s.sent)).toBe(12 * 200);
    expect(fake.calls.filter((c) => c === "list_drafts")).toHaveLength(1);
  });

  it("one call has units for three searches. The next reply stays back, and nothing takes it for a draft without an original", async () => {
    const s = await setup(replies(4));
    allow(s);
    const r = await s.read();
    expect(subjects(r)).toEqual(["Plain", "Reply 1", "Reply 2", "Reply 3"]);
    expect(r.message).toBe(NOTE);
    expect(s.lookups()).toHaveLength(3);
    expect(costOf(s.sent)).toBe(2700 + 45);
  });

  it.each([401, 429])("a retry of the search after HTTP %i counts too, so it does not fit", async (status) => {
    const s = await setup(replies(3));
    allow(s);
    s.network.fault = ({ query }, nth) => query && nth === 3 ? limited(status) : undefined;
    const r = await s.read(true);
    expect(r).toMatchObject({ status: "ok", message: NOTE, pending: null });
    expect(subjects(r)).toEqual(["Plain", "Reply 1", "Reply 2"]);
    expect(costOf(s.sent)).toBe(2700);
  });

  it.each([401, 429])("a retry after HTTP %i counts in the limit of 3,000 units", async (status) => {
    const s = await setup(cheap(16));
    allow(s);
    // The requests before cost 2,650. The retry of get_thread number 11 fits, and then get_thread of the next draft does not.
    s.network.fault = ({ tool }, nth) => tool === "get_thread" && nth === 11 ? limited(status) : undefined;
    s.rule(`email://addr/${NEW}`, "ask");
    const r = await s.flow.read(s.ctx(true), { chat: NEW, limit: 100, ...P });
    expect(r).toMatchObject({ status: "ok", message: NOTE, pending: null });
    expect(subjects(r)).toEqual([...newest(5, 16), "Plain"].sort());
    expect(costOf(s.sent)).toBe(11 * 200 + 110 + 45);
    expect(s.accounts.get("salvor")!.status).toBe("ok");
  });

  it.each([401, 429])("a retry after HTTP %i that fits counts one time", async (status) => {
    const s = await setup(cheap(1));
    allow(s);
    s.network.fault = ({ tool }, nth) => tool === "get_thread" && nth === 1 ? limited(status) : undefined;
    expect(subjects(await s.read())).toEqual(["Cheap 0", "Plain"]);
    expect(costOf(s.sent)).toBe(310);
  });

  it.each([null, 401, 429])("a search for a name uses at most 1,500 units (a limit of Google: %s)", async (status) => {
    const s = await setup(cheap(9, { headers: { Bcc: "quiet@hidden.example" } }));
    s.rule("email:salvor:*", "allow");
    s.network.fault = ({ tool }, nth) => status && tool === "get_thread" && nth === 1 ? limited(status) : undefined;
    await s.flow.read(s.ctx(), { chat: "quiet", ...P });
    // Without a retry: 6 drafts. With one: draft number 6 has no units for its get_thread.
    expect(costOf(s.sent)).toBe(status ? 5 * 200 + 110 + 45 : 6 * 200);
  });

  it("without units for the next request, no session opens: the check says over the limit, also when a session would fail", async () => {
    // 2,000 for 2 replies, one with its original in another thread, and 980 for 4 other drafts: 20 units are left for the last draft.
    const s = await setup([...cheap(5), ...replies(2).map((m) => m.id === "ro0" ? { ...m, threadId: "t-far" } : m)]);
    const account = s.accounts.get("salvor")!;
    const drafts = (await s.source.collect(account, "", { withSpam: false })).messages.filter((m) => m.labelIds.includes("DRAFT"));
    expect(drafts).toHaveLength(7);
    s.sent.length = 0; s.network.sessions = 0;
    const origins = new DraftOrigins(() => s.source.origins(account), () => s.source.owners());
    for (const each of drafts.slice(0, 6)) expect((await origins.check(account, each, [])).stop).toBeNull();
    expect(costOf(s.sent)).toBe(2980 - 6 * 45);
    expect(origins.overBudget).toBe(false);
    expect(s.network.sessions).toBe(s.sent.length);
    s.network.open = new Error("No session.");
    expect((await origins.check(account, drafts[6]!, [])).stop).toBe("over_budget");
    expect(origins.overBudget).toBe(true);
    expect(s.network.sessions).toBe(s.sent.length);
  });

  it("an account on the Gmail API keeps its limit of 500 units next to an account on the MCP path", async () => {
    // Each forward costs 25 in the Gmail API: 5 for the search and 20 for the original.
    const personal = (over: Partial<FixtureMessage> & { id: string }) => message(over.id, { account: "personal", ...over });
    const forwards = Array.from({ length: 25 }, (_, i) => { const n = String(i).padStart(2, "0"); return [
      personal({ id: `p${n}`, threadId: `tp${n}` }),
      personal({ id: `q${n}`, threadId: `tq${n}`, from: "alex@gmail.example", to: [NEW], labels: ["DRAFT"], subject: `Api ${n}`, date: `2026-10-13T10:${n}:00Z`, headers: { "Message-ID": `<q${n}@drafts.example>`, References: `<p${n}@bank.example>` } })]; }).flat();
    const s = await setup([...cheap(16), ...forwards]);
    s.accounts.add("personal", "alex@gmail.example", "api"); s.accounts.setStatus("personal", "ok");
    allow(s);
    const r = await s.flow.read(s.ctx(), { chat: NEW, limit: 100, ...P });
    // 20 forwards of 25 units in the Gmail API, and 12 drafts of 245 units with MCP.
    expect(subjects(r).filter((each) => each!.startsWith("Api"))).toHaveLength(20);
    expect(subjects(r).filter((each) => each!.startsWith("Cheap"))).toHaveLength(12);
    expect(r.message).toBe(NOTE);
  });

  it("a draft of around has no thread ID in the documented answer, so Warden holds it back", async () => {
    const s = await setup([message("bank"), draft()]);
    s.rule("email:salvor:*", "allow");
    expect(await s.flow.read(s.ctx(), { around: "email://salvor/msg/d-dr-fwd", ...P })).toMatchObject({ status: "ok", chats: [], message: NOTE });
    expect(fake.api.calls).toEqual([]);
  });

  it("other email without labels stays visible, without a list of drafts", async () => {
    const s = await setup([message("nolabel", { from: NEW, subject: "No label", threadId: "t-n", labels: [] })]);
    expect(await s.read()).toMatchObject({ message: null });
    expect(subjects(await s.read())).toEqual(["No label", "Plain"]);
  });
});

describe("a search for a name: MCP gives no names for the people of a draft", () => {
  /** Gmail finds this draft with the name of a person. The answer has only the address. */
  const named = (over: Partial<FixtureMessage> = {}) => alone({ id: "named", threadId: "t-named", to: ["Morgan Example <m1@one.example>"], subject: "Named", ...over });
  /** The address of this person has the name. */
  const other = message("morgan", { from: "morgan@two.example", threadId: "t-two", subject: "Other" });
  const find = (s: Setup, chat = "Morgan") => s.flow.read(s.ctx(), { chat, ...P });
  const all = (s: Setup) => s.rule("email:salvor:*", "allow");

  it.each([["To", {}], ["Cc", { to: [NEW], cc: ["Morgan Example <m1@one.example>"] }], ["Bcc", { to: [], headers: { Bcc: "Morgan Example <m1@one.example>" } }]] as Array<[string, Partial<FixtureMessage>]>)(
    "a person with the name in %s of a draft can be the one, so Warden asks", async (_name, over) => {
      const s = await setup([other, named(over)]);
      all(s);
      const r = await find(s);
      expect(r).toMatchObject({ status: "clarify", chats: [], candidates: [{ chat: "email://addr/morgan@two.example" }] });
      // The answer does not say who else it can be.
      expect(JSON.stringify(r)).not.toContain("m1@one.example");
      expect(fake.api.calls).toEqual([]);
    });

  it("two people in one draft: one address has the name, and the other one can have it too", async () => {
    const s = await setup([named({ to: ["morgan@two.example", "Morgan Example <m1@one.example>"] })]);
    all(s);
    expect(await find(s)).toMatchObject({ status: "clarify", candidates: [{ chat: "email://addr/morgan@two.example" }] });
  });

  it("without another candidate, nobody is picked", async () => {
    const s = await setup([named()]);
    all(s);
    expect(await find(s)).toMatchObject({ status: "ok", chats: [] });
    expect(await find(s)).not.toHaveProperty("candidates");
  });

  it("the name is clear when the draft has no other person, or when a rule denies the draft", async () => {
    const s = await setup([other, named({ to: ["morgan@two.example"] })]);
    all(s);
    expect(subjects(await find(s))).toEqual(["Named", "Other"]);
    await fake.close();
    const t = await setup([other, named()]);
    all(t);
    t.rule("email://addr/m1@one.example", "deny");
    expect(subjects(await find(t))).toEqual(["Other"]);
  });

  it("a draft that has no units for its check still leaves the name open", async () => {
    const s = await setup([other, message("bank"), named({ threadId: "t-b", to: ["morgan@two.example", "Morgan Example <m1@one.example>"], headers: { "In-Reply-To": "<bank@bank.example>", References: "<morgan@bank.example>" } })]);
    all(s);
    // 1,600 units for a reply with two IDs do not fit in the 1,500 of the search for a name.
    const r = await find(s);
    expect(r).toMatchObject({ status: "clarify", chats: [], candidates: [{ chat: "email://addr/morgan@two.example" }] });
    expect(r.message).toContain(NOTE);
    expect(costOf(s.sent)).toBe(900);
  });

  it("the target of around is a draft: its people count too", async () => {
    const s = await setup([other, named()], { documentedDrafts: false, mcpDraft: { toRecipients: ["m1@one.example"] } });
    all(s);
    expect(await s.flow.read(s.ctx(), { chat: "Morgan", around: "email://salvor/msg/d-dr-named", ...P })).toMatchObject({ status: "clarify", chats: [] });
  });
});

describe("the hosted context", () => {
  it("uses MCP only for the check of an account on the MCP path", async () => {
    const real = globalThis.fetch;
    fake = await startFakeGmail({ documentedDrafts: true, mailbox: [plain, message("bank"), draft()] });
    class Tokens extends MemoryTokens { override async fresh() { return fake.tokenFor("salvor"); } }
    const sent: string[] = [];
    const h = hostedApp({ tokens: new Tokens(new Map([["mcp", ALL_SCOPES]]), new Map([["mcp", "g1"]])), config: (c) => { c.email.google.gmail_mcp = fake.mcpUrl; c.email.google.gmail_api = fake.restBase; },
      google: { c: canaries(), fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { sent.push(String(input instanceof Request ? input.url : input)); return real(input, init); }) } as never });
    h.app.emailAccounts.remove("work");
    h.app.emailAccounts.add("mcp", "alex@salvor.example", "mcp"); h.app.emailAccounts.setStatus("mcp", "ok");
    h.app.rules.setOwnerRule("agent-one", "email:mcp:*", "allow");
    expect(subjects(await h.app.emailMessages.search(h.ctx(), { query: "draft", ...P }))).toEqual(["Draft"]);
    expect(fake.calls).toContain("get_thread");
    expect(sent.filter((url) => !url.startsWith(fake.mcpUrl))).toEqual([]);
    expect(fake.api.calls).toEqual([]);
  });
});

describe("rawReplyHeaders", () => {
  const mime = (...lines: string[]) => ["From: alex@salvor.example", ...lines, "", "Text", ""].join("\r\n");
  const none = { messageId: [], inReplyTo: [], references: [] };
  it.each([
    ["no reply headers", mime(), none],
    ["folded and repeated headers, in any case", mime("in-reply-to:", " <a@b.example>", "References: <c@d.example>", "\t<e@f.example>", "REFERENCES: <g@h.example>"), { messageId: [], inReplyTo: ["<a@b.example>"], references: ["<c@d.example>\t<e@f.example>", "<g@h.example>"] }],
    ["an empty header", mime("In-Reply-To:"), { ...none, inReplyTo: [""] }],
    ["line feeds only", mime("Content-Type: text/html").replaceAll("\r\n", "\n"), none],
    ["a reply header in the text", `${mime()}In-Reply-To: <a@b.example>\r\n`, none],
    ["base64 with padding", Buffer.from(mime("Message-ID: <x@y.example>")).toString("base64"), { ...none, messageId: ["<x@y.example>"] }],
    ["one part that is a file", mime("Content-Type: application/pdf"), "unsupported"],
    ["a text file", mime("Content-Type: text/plain", "Content-Disposition: attachment; filename=a.txt"), "unsupported"],
    ["two content types", mime("Content-Type: text/plain", "Content-Type: multipart/mixed"), "malformed"],
    ["headers without an end", "From: alex@salvor.example\r\nSubject: Cut", "malformed"],
    ["a type without a subtype", mime("Content-Type: text"), "malformed"],
    ["a type with an empty subtype", mime("Content-Type: text/"), "malformed"],
    ["a type with a broken parameter", mime("Content-Type: text/plain; charset"), "malformed"],
    ["a file name in the type", mime("Content-Type: text/plain; name=a.eml"), "unsupported"],
    ["a file name in the disposition", mime("Content-Disposition: inline; filename=a.eml"), "unsupported"],
    ["an inline disposition", mime("Content-Type: text/plain; charset=UTF-8; format=flowed", "Content-Disposition: inline"), none],
    ["a disposition with a subtype", mime("Content-Disposition: inline/plain"), "malformed"],
    ["two dispositions", mime("Content-Disposition: inline", "Content-Disposition: inline"), "malformed"],
    ["an empty disposition", mime("Content-Disposition:"), "malformed"],
    ["a line that is no header", mime("broken"), "malformed"],
    ...["name=a.eml", "name*=UTF-8''a.eml", "name*0=a.eml", "name*0*=UTF-8''a.eml", "NAME=\"a.eml\"", "filename*=UTF-8''a.eml", "filename*0=a.eml", "filename*0*=UTF-8''a.eml"]
      .map((name): [string, string, string] => [`a disposition with ${name}`, mime(`Content-Disposition: inline; ${name}`), "unsupported"]),
    ["a bare carriage return before a reply header", mime("Subject: Words\rIn-Reply-To: <a@b.example>"), "malformed"],
    ["a bare carriage return before a line break", mime("Subject: Words\r"), "malformed"],
    ["a bare carriage return at the end of the headers", "From: alex@salvor.example\r\r\n\r\nText", "malformed"],
    ["a bare carriage return and line feeds only", mime("Subject: Words\rIn-Reply-To: <a@b.example>").replaceAll("\r\n", "\n"), "malformed"],
    ["a bare carriage return in the text", `${mime()}One\rTwo`, none],
    ...["7bit", "8BIT", "binary", "quoted-printable", "Base64", "\r\n base64"].map((value): [string, string, typeof none] => [`the encoding ${JSON.stringify(value)}`, mime(`Content-Transfer-Encoding: ${value}`), none]),
    ["two encodings", mime("Content-Transfer-Encoding: 7bit", "Content-Transfer-Encoding: base64"), "malformed"],
    ["the same encoding two times", mime("Content-Type: text/plain", "Content-Transfer-Encoding: 7bit", "Content-Transfer-Encoding: 7bit"), "malformed"],
    ["an unknown encoding", mime("Content-Type: text/html", "Content-Transfer-Encoding: x-other"), "malformed"],
    ["an empty encoding", mime("Content-Transfer-Encoding:"), "malformed"],
    ["no sender", "Subject: Words\r\n\r\nText", "malformed"],
    ["another encoding", "%%%", "malformed"],
    ["nothing", "", "malformed"],
  ])("%s", (_name, raw, expected) => { expect(rawReplyHeaders(raw)).toEqual(expected); });

  const LINK = { messageId: [], inReplyTo: ["<a@b.example>"], references: [] };
  const TEXT = ["Content-Type: text/plain; charset=\"UTF-8\"", "", "Words"];
  const HTML = ["Content-Type: text/html; charset=\"UTF-8\"", "Content-Transfer-Encoding: quoted-printable", "", "<p>Words</p>"];
  /** A draft with these parts. `type`: the value of its Content-Type. */
  const multi = (parts: string[][], { type = 'multipart/alternative; boundary="000b1"', headers = [] as string[], before = [] as string[], end = ["--000b1--", ""] } = {}) =>
    ["From: alex@salvor.example", "In-Reply-To: <a@b.example>", `Content-Type: ${type}`, ...headers, "", ...before, ...parts.flatMap((part) => ["--000b1", ...part]), ...end].join("\r\n");
  const file = (type: string, ...more: string[]) => [`Content-Type: ${type}`, ...more, "", "AAAA"];
  it.each([
    ["text and HTML", multi([TEXT, HTML]), LINK],
    ["HTML and text", multi([HTML, TEXT]), LINK],
    ["line feeds only", multi([TEXT, HTML]).replaceAll("\r\n", "\n"), LINK],
    ["base64url", Buffer.from(multi([TEXT, HTML])).toString("base64url"), LINK],
    ["an empty text", multi([[TEXT[0]!, ""], HTML]), LINK],
    ["a boundary without quotes, a folded type and a text before the parts", multi([TEXT, HTML], { type: "multipart/alternative;\r\n boundary=000b1", before: ["This is a message with several parts."] }), LINK],
    ["a reply header in a part", multi([["In-Reply-To: <x@y.example>", ...TEXT], HTML]), LINK],
    ["an attachment", multi([TEXT, HTML, file("application/pdf", "Content-Disposition: attachment; filename=a.pdf")]), "unsupported"],
    ["an inline image", multi([TEXT, file("image/png", "Content-Disposition: inline", "Content-ID: <i>")]), "unsupported"],
    ["a calendar invite", multi([TEXT, HTML, file("text/calendar")]), "unsupported"],
    ["a text part that is a file", multi([["Content-Disposition: attachment", ...TEXT], HTML]), "unsupported"],
    ["a text part with a file name", multi([["Content-Disposition: inline; filename=a.txt", ...TEXT], HTML]), "unsupported"],
    ["a text part with a name in its type", multi([["Content-Type: text/plain; name=a.txt", "", "Words"], HTML]), "unsupported"],
    ["a multipart in a multipart", multi([TEXT, ["Content-Type: multipart/related; boundary=c", "", "--c", ...HTML, "--c--"]]), "unsupported"],
    ["text only", multi([TEXT]), "unsupported"],
    ["two text parts", multi([TEXT, TEXT]), "unsupported"],
    ["two HTML parts", multi([TEXT, HTML, HTML]), "unsupported"],
    ["multipart/mixed", multi([TEXT, HTML], { type: "multipart/mixed; boundary=000b1" }), "unsupported"],
    ["an inline disposition for the whole", multi([TEXT, HTML], { headers: ["Content-Disposition: inline"] }), LINK],
    ["a file name in the type of the whole", multi([TEXT, HTML], { type: "multipart/alternative; boundary=000b1; name=draft.eml" }), "unsupported"],
    ["a split file name in the type of the whole", multi([TEXT, HTML], { type: "multipart/alternative; boundary=000b1; name*0=draft" }), "unsupported"],
    ["a file name in the disposition of the whole", multi([TEXT, HTML], { headers: ["Content-Disposition: inline; filename=draft.eml"] }), "unsupported"],
    ["a name in the disposition of the whole", multi([TEXT, HTML], { headers: ["Content-Disposition: inline; name=draft.eml"] }), "unsupported"],
    ["a split name in the disposition of the whole", multi([TEXT, HTML], { headers: ["Content-Disposition: inline; name*0=draft.eml"] }), "unsupported"],
    ["a text part with a name in its disposition", multi([["Content-Disposition: inline; name=a.txt", ...TEXT], HTML]), "unsupported"],
    ["a bare carriage return in the headers of a part", multi([["Content-ID: <i>\rContent-Disposition: attachment", ...TEXT], HTML]), "malformed"],
    ["the whole as an attachment", multi([TEXT, HTML], { headers: ["Content-Disposition: attachment"] }), "unsupported"],
    ["two dispositions for the whole", multi([TEXT, HTML], { headers: ["Content-Disposition: inline", "Content-Disposition: inline"] }), "malformed"],
    ["a broken disposition for the whole", multi([TEXT, HTML], { headers: ["Content-Disposition: inline; filename"] }), "malformed"],
    ["a whole without a subtype", multi([TEXT, HTML], { type: "multipart; boundary=000b1" }), "malformed"],
    ["a part without a subtype", multi([["Content-Type: text", "", "Words"], HTML]), "malformed"],
    ["a part with a subtype in its disposition", multi([["Content-Disposition: inline/plain", ...TEXT], HTML]), "malformed"],
    ["no boundary", multi([TEXT, HTML], { type: "multipart/alternative" }), "malformed"],
    ["two boundaries", multi([TEXT, HTML], { type: "multipart/alternative; boundary=000b1; boundary=x" }), "malformed"],
    ["an invalid boundary", multi([TEXT, HTML], { type: 'multipart/alternative; boundary="000b1 "' }), "malformed"],
    ["another boundary", multi([TEXT, HTML], { type: "multipart/alternative; boundary=other" }), "malformed"],
    ["no end", multi([TEXT, HTML], { end: [] }), "malformed"],
    ["no parts", multi([]), "malformed"],
    ["a delimiter with more text", multi([[...TEXT, "--000b1x"], HTML]), "malformed"],
    ["a part after the end", multi([TEXT, HTML], { end: ["--000b1--", "--000b1", ...file("application/pdf"), "--000b1--"] }), "malformed"],
    ["text after the end", multi([TEXT, HTML], { end: ["--000b1--", "more"] }), "malformed"],
    ["a part without a type", multi([["", "Words"], HTML]), "malformed"],
    ["a part with two types", multi([["Content-Type: text/plain", ...TEXT], HTML]), "malformed"],
    ["a part with a broken type", multi([["Content-Type: text/plain; charset", "", "Words"], HTML]), "malformed"],
    ["a part with a broken header", multi([["broken", ...TEXT], HTML]), "malformed"],
    ["a part without the end of its headers", multi([[TEXT[0]!], HTML]), "malformed"],
    ["a part with an unknown encoding", multi([["Content-Transfer-Encoding: x-other", ...TEXT], HTML]), "malformed"],
    ["parts in base64 as a whole", multi([TEXT, HTML], { headers: ["Content-Transfer-Encoding: base64"] }), "malformed"],
  ])("multipart: %s", (_name, raw, expected) => { expect(rawReplyHeaders(raw)).toEqual(expected); });
});
