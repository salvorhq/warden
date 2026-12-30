import { afterEach, describe, expect, it, vi } from "vitest";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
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
/** One tools/call request that reached the network. `format`: the messageFormat. */
interface Sent { tool: string; format?: string }
type Answer = Response | Error | ((id: number) => Response);
/** The answer of the network in place of the one of the fake. `nth` counts the requests with the same tool and format, from 1. */
type Fault = (request: Sent, nth: number) => Answer | undefined;
const COST: Record<string, number> = { get_draft: 45, get_thread: 110 };
/** The query cost of each request of the check that reached the network, also of a retry. The read of the body is not a part of the check. */
const costOf = (sent: Sent[]) => sent.filter((r) => r.format === "METADATA_ONLY" || r.format === "RAW").reduce((sum, r) => sum + (COST[r.tool] ?? 0), 0);

async function setup(mailbox: FixtureMessage[], opts: Omit<NonNullable<Parameters<typeof startFakeGmail>[0]>, "mailbox"> = {}) {
  fake = await startFakeGmail({ documentedDrafts: true, mailbox: [plain, ...mailbox], ...opts });
  const db = tempDb(); const config = testConfig(); const rules = new RuleStore(db);
  const accounts = new EmailAccountStore(db); accounts.add("salvor", "alex@salvor.example", "mcp"); accounts.setStatus("salvor", "ok");
  const auth = { bearer: async () => fake.tokenFor("salvor"), refresh: async () => {} };
  const sent: Sent[] = []; const network: { fault: Fault | null } = { fault: null };
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (body?.method === "tools/call") {
      const request: Sent = { tool: body.params.name, format: body.params.arguments.messageFormat };
      sent.push(request);
      const answer = network.fault?.(request, sent.filter((r) => r.tool === request.tool && r.format === request.format).length);
      if (answer instanceof Error) throw answer;
      if (answer) return typeof answer === "function" ? answer(body.id) : answer;
    }
    return fetch(input, init);
  };
  // The Gmail API is there, as in Warden Cloud, so a request to it shows in fake.api.calls.
  const source = new EmailSource({ accounts, ensureReady: async () => {}, ownerAliases: () => [], config: config.email, mcpOnly: true,
    adapterFor: () => new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, fetchImpl, ...auth }), async () => {}),
    attachmentAdapterFor: () => new GmailApiAdapter({ base: fake.restBase, ...auth }) });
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
  return { accounts, flow, ctx, rule, read, checks, sent, network };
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
    // The thread decides, so nothing read the content of the draft for the check.
    expect(s.checks().drafts).not.toContain("RAW");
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

  it("a draft with an attachment passes when its thread has the original", async () => {
    const s = await setup([message("bank"), draft({ attachments: FILE })]);
    s.rule("email://domain/bank.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    expect(s.checks().drafts).not.toContain("RAW");
    expect(fake.api.calls).toEqual([]);
  });

  it("an original with a sender that MCP does not give: only an approval gives the draft", async () => {
    const s = await setup([message("bank", { from: "" }), draft()]);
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

  // A limit of Google's documented answers (docs/reference.md). It gives no Message-ID, so Warden cannot see that the header names another email.
  it("a header that names an email outside the thread: the rules for the thread decide, without RAW", async () => {
    const s = await setup([message("bank"), message("other", { threadId: "t-else", from: "x@denied.example" }), draft({ headers: { "In-Reply-To": "<other@bank.example>" } })]);
    s.rule("email://domain/denied.example", "deny");
    s.rule("email://domain/bank.example", "allow");
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    expect(s.checks().drafts).not.toContain("RAW");
    s.rule("email://domain/bank.example", "deny");
    expect(subjects(await s.read(true))).toEqual(["Plain"]);
  });

  it("a thread with more messages than get_thread gives holds the draft back", async () => {
    const s = await setup([message("bank"), draft()], { mcpThread: { messageCount: 4 } });
    s.rule("email://domain/bank.example", "allow");
    await heldBack(s);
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

  it("an ID that no email of the thread has holds the draft back, and nothing searches the mailbox for it", async () => {
    const s = await setup([message("bank"), message("other", { threadId: "t-else" }), draft({ headers: { References: "<other@bank.example>" } })], ids);
    s.rule("email:salvor:*", "allow");
    await heldBack(s);
    expect(fake.queries.join()).not.toContain("rfc822msgid");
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

  it.each([["an attachment", { attachments: FILE }, {}], ["more than one part", { html: "<p>Words</p>" }, {}], ["a refusal of Google", {}, { raw: "refused" }], ["no raw field", {}, { raw: "missing" }]] as Array<[string, Partial<FixtureMessage>, { raw?: "refused" | "missing" }]>)(
    "%s: without an original in the thread, Warden holds the draft back", async (_name, over, opts) => { await heldBack(await setup([alone(over)], opts)); });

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
  it("counts each MCP call with the cost that Google gives, and holds the drafts over the limit back", async () => {
    // A reply costs 155: 45 for get_draft and 110 for get_thread. So 3 fit in 500.
    const drafts = Array.from({ length: 5 }, (_, i) => [message(`o${i}`, { threadId: `t${i}` }), draft({ id: `f${i}`, threadId: `t${i}`, date: `2026-10-13T09:0${i}:00Z`, subject: `Draft ${i}` })]).flat();
    const s = await setup(drafts);
    s.rule("email://domain/bank.example", "allow");
    const r = await s.read();
    expect(subjects(r)).toEqual(["Draft 2", "Draft 3", "Draft 4", "Plain"]);
    expect(r.message).toBe(NOTE);
    expect(s.checks().threads).toBe(3);
    expect(fake.calls.filter((c) => c === "list_drafts")).toHaveLength(1);
  });

  const limited = (status: number) => new Response("", { status, headers: { "retry-after": "0" } });
  it.each([401, 429])("a retry after HTTP %i counts in the limit of 500 units", async (status) => {
    const drafts = Array.from({ length: 3 }, (_, i) => [message(`o${i}`, { threadId: `t${i}` }), draft({ id: `f${i}`, threadId: `t${i}`, date: `2026-10-13T09:0${i}:00Z`, subject: `Draft ${i}` })]).flat();
    const s = await setup(drafts);
    s.rule("email://domain/bank.example", "allow");
    // The first requests cost 465. The retry of the third get_thread does not fit.
    s.network.fault = ({ tool }, nth) => tool === "get_thread" && nth === 3 ? limited(status) : undefined;
    const r = await s.read(true);
    expect(r).toMatchObject({ status: "ok", message: NOTE, pending: null });
    expect(subjects(r)).toEqual(["Draft 1", "Draft 2", "Plain"]);
    expect(costOf(s.sent)).toBe(465);
    expect(s.accounts.get("salvor")!.status).toBe("ok");
  });

  it.each([401, 429])("a retry after HTTP %i that fits counts one time", async (status) => {
    const s = await setup([message("bank"), draft()]);
    s.rule("email://domain/bank.example", "allow");
    s.network.fault = ({ tool }, nth) => tool === "get_thread" && nth === 1 ? limited(status) : undefined;
    expect(subjects(await s.read())).toEqual(["Draft", "Plain"]);
    expect(costOf(s.sent)).toBe(265);
  });

  it.each([401, 429])("a retry after HTTP %i counts in the limit of 250 units for a name", async (status) => {
    const s = await setup([message("bank"), draft({ headers: { "In-Reply-To": "<bank@bank.example>", Bcc: "Quiet Person <quiet@hidden.example>" } })]);
    s.rule("email:salvor:*", "allow");
    s.network.fault = ({ tool }, nth) => tool === "get_thread" && nth === 1 ? limited(status) : undefined;
    await s.flow.read(s.ctx(), { chat: "Quiet Person", ...P });
    expect(costOf(s.sent)).toBe(155);
    expect(s.accounts.get("salvor")!.status).toBe("ok");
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
    ["a multipart draft", mime("Content-Type: multipart/alternative; boundary=b"), null],
    ["one part that is a file", mime("Content-Type: application/pdf"), null],
    ["a text file", mime("Content-Type: text/plain", "Content-Disposition: attachment; filename=a.txt"), null],
    ["two content types", mime("Content-Type: text/plain", "Content-Type: multipart/mixed"), null],
    ["headers without an end", "From: alex@salvor.example\r\nSubject: Cut", null],
    ["a line that is no header", mime("broken"), null],
    ["no sender", "Subject: Words\r\n\r\nText", null],
    ["another encoding", "%%%", null],
    ["nothing", "", null],
  ])("%s", (_name, raw, expected) => { expect(rawReplyHeaders(raw)).toEqual(expected); });
});
