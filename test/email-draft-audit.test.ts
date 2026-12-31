/**
 * HAR-130 in Warden Cloud: Google gives no RAW for a draft with an attachment. Warden then releases the draft without a question only when its
 * own audit log says that Warden created this draft as a new email. Each draft here comes from the real write path. All data is synthetic.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createdAlone, recordedOriginals } from "../src/gmail/origins.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { GMAIL_MODIFY } from "../src/google/oauth.js";
import type { EmailInput, GmailResponse } from "../src/gmail/flow.js";
import { MESSAGE_QUERY_ITEM } from "../src/messages/types.js";
import { createTenantContext } from "../src/tenant-context.js";
import type { FixtureMessage } from "./fixtures/mailbox.js";
import { FakeApprover, tempDb } from "./helpers.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";
import { FakeMailbox } from "./helpers/fake-gmail-write.js";
import { ALL_SCOPES, hostedPorts, MemoryTokens, NOW } from "./helpers/hosted-app.js";

const KIM = "kim@partner.example";
const NOTE = "Some drafts were not checked. Narrow the search.";
const P = { purpose: "Review the fictional budget" };
const FILE = [{ name: "budget.pdf", type: "application/pdf", size: 20 }];
const NEW_EMAIL: EmailInput = { account: "work", to: [KIM], subject: "Draft", body: "Words", ...P };
type FakeOptions = Omit<NonNullable<Parameters<typeof startFakeGmail>[0]>, "mailbox">;
type Fault = (tool: string, args: Record<string, string>) => Record<string, unknown> | undefined;

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); vi.unstubAllGlobals(); });

/** The Gmail of two accounts, as Google's MCP tools give it. More than one tenant can use it. */
async function google(opts: FakeOptions = {}) {
  const mailbox: FixtureMessage[] = [];
  const fake = await startFakeGmail({ documentedDrafts: true, mailbox, ...opts });
  closers.push(fake.close);
  return { fake, mailbox };
}
/** One tenant of Warden Cloud with its own database, made by the function that production uses. */
function tenant({ fake, mailbox }: Awaited<ReturnType<typeof google>>) {
  const real = globalThis.fetch;
  const box = new FakeMailbox();
  const scope = `${ALL_SCOPES} ${GMAIL_MODIFY}`;
  class Tokens extends MemoryTokens { override async fresh(id: string) { return fake.tokenFor(id === "work" ? "salvor" : "personal"); } }
  const tokens = new Tokens(new Map([["work", scope], ["other", scope]]), new Map([["work", "g1"], ["other", "g2"]]));
  const ports = hostedPorts(tokens);
  ports.config.email.google.gmail_mcp = fake.mcpUrl; ports.config.email.google.gmail_api = fake.restBase;
  const network: { fault: Fault | null; urls: Set<string>; formats: string[] } = { fault: null, urls: new Set(), formats: [] };
  const googleFetch: typeof fetch = async (input, init) => {
    network.urls.add(String(input instanceof Request ? input.url : input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (body?.method === "tools/call") {
      const { name, arguments: args } = body.params;
      if (name === "get_draft") network.formats.push(args.messageFormat);
      const result = network.fault?.(name, args);
      if (result) return Response.json({ jsonrpc: "2.0", id: body.id, result });
    }
    return real(input, init);
  };
  const app = createTenantContext({ ...ports, gmailWriteFetch: box.fetch }, { googleFetch, watch: false });
  // The write tools need the Gmail API path.
  app.emailAccounts.add("work", "alex@salvor.example", "api"); app.emailAccounts.setStatus("work", "ok");
  app.emailAccounts.add("other", "alex@gmail.example", "api"); app.emailAccounts.setStatus("other", "ok");
  app.agents.add("agent-one", { approvalMode: "client" });
  const rule = (resource: string, decision: "allow" | "ask" | "deny", op: "*" | "create" = "*") => app.rules.setOwnerRule("agent-one", resource, decision, op);
  rule("email:work:*", "allow"); rule("email:other:*", "allow");
  const ctx = (approve = false) => ({ agent: app.agents.get("agent-one")!,
    approver: approve ? new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } })) : new FakeApprover("elicitation") });
  const create = async (input: Partial<EmailInput> = {}): Promise<GmailResponse> => {
    const { to, subject, ...rest } = { ...NEW_EMAIL, ...input };
    const reply = input.replyToMessageId ?? input.threadId;
    const made = await app.gmail!.createDraft(ctx(), { ...rest, ...(reply ? {} : { to, subject }) });
    if (!made.pending) expect(made).toMatchObject({ written: true });
    return made;
  };
  const approved = async (r: GmailResponse) => {
    expect(r).toMatchObject({ written: false, pending: { request_id: expect.any(String) } });
    app.owner.decide(r.pending!.request_id, "allow_once");
    const done = await app.warden.checkRequest(ctx(), r.pending!.request_id) as unknown as GmailResponse;
    expect(done).toMatchObject({ written: true });
    return done;
  };
  /** The draft in Gmail, as Google's MCP tools give it now. The owner added a file to it in Gmail. */
  const show = (r: Pick<GmailResponse, "draft_id">, over: Partial<FixtureMessage> = {}) => {
    const m = box.drafts.get(r.draft_id!)!;
    const { From, To, Subject, Cc: _cc, ...headers } = Object.fromEntries(m.payload.headers.map((h) => [h.name, h.value]));
    const links = Object.fromEntries(Object.entries(headers).filter(([name]) => ["In-Reply-To", "References"].includes(name)));
    mailbox.push({ account: "salvor", draftId: r.draft_id!, id: m.id, threadId: m.threadId, from: From ?? "alex@salvor.example", to: [To ?? KIM], cc: [], date: "2026-12-15T09:00:00Z",
      subject: Subject ?? "Draft", text: "Words", labels: ["DRAFT"], headers: links, attachments: FILE, ...over });
  };
  /** From now on, Warden Cloud reads with MCP. */
  const mcp = () => { for (const id of ["work", "other"]) { app.emailAccounts.setPath(id, "mcp"); app.emailAccounts.setStatus(id, "ok"); } };
  const read = (approve = false) => app.emailMessages.search(ctx(approve), { query: "words", ...P });
  return { app, box, db: ports.db, network, rule, ctx, create, approved, show, mcp, read };
}
type Tenant = ReturnType<typeof tenant>;
const mail = (id: string, over: Partial<FixtureMessage> = {}): FixtureMessage => ({ account: "salvor", id, threadId: `t-${id}`, from: "teller@bank.example", to: ["alex@salvor.example"], cc: [],
  date: "2026-12-14T08:00:00Z", subject: `Email ${id}`, text: "Words", labels: ["INBOX"], headers: { "Message-ID": `<${id}@bank.example>` }, ...over });
const drafts = (r: Awaited<ReturnType<Tenant["read"]>>) => r.chats.flatMap((c) => c.messages).filter((m) => !m.subject?.startsWith("Email ")).length;
const released = async (t: Tenant, approve = false) => expect(drafts(await t.read(approve))).toBe(1);
/** Warden asks nobody, and an approval of the read does not release the draft either. */
async function heldBack(t: Tenant) {
  for (const approve of [false, true]) {
    // With Ask, the approver answers the question of the whole read.
    t.rule("email:work:*", approve ? "ask" : "allow");
    const r = await t.read(approve);
    expect(drafts(r)).toBe(0);
    expect(r).toMatchObject({ message: NOTE, pending: null });
  }
}
/** The audit log does not release the draft: Warden asks the owner about it, and an approval that did not name it releases nothing. */
async function asksOwner(t: Tenant) {
  for (const approve of [false, true]) {
    t.rule("email:work:*", approve ? "ask" : "allow");
    const r = await t.read(approve);
    expect(drafts(r)).toBe(0);
    expect(r).toMatchObject({ message: null, pending: { message: expect.stringContaining("Warden couldn't verify whether this draft is a reply or a forward.") } });
  }
}
async function world(opts: FakeOptions = {}) { const g = await google(opts); return { ...g, t: tenant(g) }; }

describe("a draft with an attachment that Warden created as a new email", () => {
  it("is released, and only Google MCP gets a request", async () => {
    const { t, fake } = await world();
    const made = await t.create();
    t.show(made); t.mcp();
    await released(t);
    expect(t.network.formats).toContain("RAW");
    expect([...t.network.urls]).toEqual([fake.mcpUrl]);
    expect(fake.api.calls).toEqual([]);
    // The release uses the entries that exist already. The audit log has no address, no subject and no file name.
    const log = JSON.stringify(t.app.audit.tail(50));
    for (const word of [KIM, "budget.pdf", '"Draft"']) expect(log).not.toContain(word);
  });

  it("is released when the owner approved its creation, also after an approved change", async () => {
    const { t } = await world();
    t.rule("email:work:*", "ask", "create");
    const made = await t.approved(await t.create());
    await t.approved(await t.app.gmail!.updateDraft(t.ctx(), { account: "work", draftId: made.draft_id!, to: [KIM], subject: "Draft", body: "Words", ...P }));
    t.show(made); t.mcp();
    await released(t);
  });

  it.each([["lists the file in the metadata", true], ["gives no raw field", false]])("is released when Google %s", async (_name, listed) => {
    const { t } = await world(listed ? { documentedDrafts: false, mcpDraft: { attachments: [{ filename: "budget.pdf" }] } } : { raw: "missing" });
    t.show(await t.create(), listed ? {} : { attachments: [] }); t.mcp();
    await released(t);
  });

  it.each([["gets a file", [], FILE], ["loses its file", FILE, []]])("stays back when it %s before its delivery, and the next read releases it", async (_name, before, after) => {
    const { t, mailbox } = await world();
    t.show(await t.create(), { attachments: before }); t.mcp();
    let raws = 0;
    t.network.fault = (tool, args) => {
      if (tool === "get_draft" && args.messageFormat === "RAW" && ++raws === 2) mailbox[0]!.attachments = after;
      return undefined;
    };
    const r = await t.read();
    expect(raws).toBe(2);
    expect(drafts(r)).toBe(0);
    expect(r).toMatchObject({ message: NOTE, pending: null });
    await released(t);
  });

  it("gets no question of its own, but the owner still decides an Ask rule for its people", async () => {
    const { t } = await world();
    t.show(await t.create()); t.mcp();
    t.rule(`email://addr/${KIM}`, "ask");
    expect(drafts(await t.read())).toBe(0);
    await released(t, true);
  });

  it("stays back for a denied recipient of the draft", async () => {
    const { t } = await world();
    t.show(await t.create()); t.mcp();
    await released(t);
    t.rule("email://domain/partner.example", "deny");
    for (const approve of [false, true]) expect(drafts(await t.read(approve))).toBe(0);
  });

  it("stays back for a denied person of another message in its thread, and an Ask rule for that person asks", async () => {
    const { t, mailbox } = await world();
    const made = await t.create();
    t.show(made); t.mcp();
    mailbox.push(mail("legal", { threadId: made.thread_id! }));
    await released(t);
    t.rule("email://domain/bank.example", "ask");
    expect(drafts(await t.read())).toBe(0);
    await released(t, true);
    t.rule("email://domain/bank.example", "deny");
    for (const approve of [false, true]) expect(drafts(await t.read(approve))).toBe(0);
  });
});

describe("the audit log does not release", () => {
  it("a draft that the owner created in Gmail, also after an approved change by Warden", async () => {
    const { t } = await world();
    const r = await t.app.gmail!.updateDraft(t.ctx(), { account: "work", draftId: "dr1", to: [KIM], subject: "Draft", body: "Words", ...P });
    t.show({ draft_id: "dr1" }); t.mcp();
    await asksOwner(t);
    t.app.emailAccounts.setPath("work", "api"); t.app.emailAccounts.setStatus("work", "ok");
    await t.approved(r);
    t.mcp();
    await asksOwner(t);
  });

  const RECORDED = [["a reply", { replyToMessageId: "msg1" }], ["a draft in a thread", { threadId: "thr1" }], ["a forward", { forwardMessageId: "msg1" }]] as Array<[string, Partial<EmailInput>]>;
  /** The original email of the write path, as Google's MCP tools give it now. */
  const original = (over: Partial<FixtureMessage> = {}) => mail("msg1", { threadId: "thr1", ...over });
  /** The owner approves the request of a read, and the agent checks it. */
  const approve = async (t: Tenant, r: Awaited<ReturnType<Tenant["read"]>>) => {
    expect(r.pending!.message).toContain("couldn't verify");
    t.app.owner.decide(r.pending!.request_id, "allow_once");
    return t.app.emailMessages.resume(t.ctx(), r.pending!.request_id);
  };
  it.each(RECORDED)("%s of Warden. An approval gives it when the rules allow its original", async (_name, input) => {
    const { t, mailbox, fake } = await world();
    t.show(await t.create(input)); t.mcp();
    mailbox.push(original());
    await asksOwner(t);
    t.rule("email:work:*", "allow");
    expect(drafts(await approve(t, await t.read()))).toBe(1);
    expect(fake.api.calls).toEqual([]);
    expect([...t.network.urls]).toEqual([fake.mcpUrl]);
  });

  it("a forward in another account with the same draft ID does not hold back a draft of this account", async () => {
    const { t, mailbox } = await world();
    t.show({ draft_id: "dr1" });
    const entry = { ts: NOW.toISOString(), source: "gmail", args: { account: "other", draft_id: "dr1", forward_message_id: "x1", written: true } };
    t.db.prepare("INSERT INTO audit (seq, ts, entry, prev_hash, hash) VALUES (9999, ?, ?, '', '')").run(NOW.toISOString(), JSON.stringify(entry));
    t.mcp();
    expect(mailbox.some((m) => m.id === "x1")).toBe(false);
    expect(drafts(await approve(t, await t.read()))).toBe(1);
  });

  it.each(RECORDED)("%s of Warden, and an approval does not go past a Deny rule on its original", async (_name, input) => {
    const { t, mailbox } = await world();
    t.show(await t.create(input)); t.mcp();
    mailbox.push(original());
    const r = await t.read();
    // The rule comes after the question.
    t.rule("email://domain/bank.example", "deny");
    const after = await approve(t, r);
    expect(drafts(after)).toBe(0);
    expect(after.pending).toBeNull();
    // With the rule, Warden does not ask.
    expect(await t.read()).toMatchObject({ pending: null, message: null });
    expect(drafts(await t.read())).toBe(0);
  });

  it("a forward whose original is gone: Warden holds it back, before and after an approval", async () => {
    const { t, mailbox } = await world();
    t.show(await t.create({ forwardMessageId: "msg1" })); t.mcp();
    await heldBack(t);
    t.rule("email:work:*", "allow");
    mailbox.push(original());
    const r = await t.read();
    mailbox.pop();
    expect(await approve(t, r)).toMatchObject({ pending: null, message: NOTE });
  });

  it.each<[string, Record<string, unknown>]>([
    ["Warden cannot read its people", { content: [], structuredContent: { id: "msg1", threadId: "thr1", date: "2026-12-14T08:00:00Z", sender: "nobody" } }],
    ["it names no sender", { content: [], structuredContent: { id: "msg1", threadId: "thr1", date: "2026-12-14T08:00:00Z" } }],
    ["it is a draft", { content: [], structuredContent: { id: "msg1", threadId: "thr1", date: "2026-12-14T08:00:00Z", sender: "teller@bank.example", labelIds: ["DRAFT"] } }],
  ])("a forward of Warden stays back when Google gives its original, but %s", async (_name, answer) => {
    const { t, mailbox } = await world();
    t.show(await t.create({ forwardMessageId: "msg1" })); t.mcp();
    mailbox.push(original());
    t.network.fault = (tool, args) => tool === "get_message" && args.messageFormat === "METADATA_ONLY" ? answer : undefined;
    await heldBack(t);
  });

  it("a forward with another draft ID in the same thread: a Deny rule on its original still blocks it", async () => {
    const { t, mailbox } = await world();
    t.show(await t.create({ forwardMessageId: "msg1" }), { draftId: "another" }); t.mcp();
    mailbox.push(original());
    await asksOwner(t);
    t.rule("email:work:*", "allow");
    t.rule("email://domain/bank.example", "deny");
    expect(await t.read()).toMatchObject({ pending: null });
  });

  it("a forward when Warden cannot read an entry of the log that names it", async () => {
    const { t, mailbox } = await world();
    const made = await t.create({ forwardMessageId: "msg1" });
    t.show(made); t.mcp();
    mailbox.push(original());
    t.db.prepare("INSERT INTO audit (seq, ts, entry, prev_hash, hash) VALUES (9999, ?, ?, '', '')").run(NOW.toISOString(), `{"draft_id":"${made.draft_id}"`);
    await heldBack(t);
  });

  it("a draft with the same ID in another account", async () => {
    const { t } = await world();
    t.show(await t.create(), { account: "personal", from: "alex@gmail.example" }); t.mcp();
    await asksOwner(t);
  });

  it("a draft that another tenant created: each tenant reads only its own audit log", async () => {
    const g = await google();
    const [one, two] = [tenant(g), tenant(g)];
    one.show(await one.create()); one.mcp(); two.mcp();
    await released(one);
    await asksOwner(two);
  });

  it("another draft with the same message ID and thread ID", async () => {
    const { t } = await world();
    t.show(await t.create(), { draftId: "another" }); t.mcp();
    await asksOwner(t);
  });

  it("a draft that is in another thread now", async () => {
    const { t } = await world();
    t.show(await t.create(), { threadId: "t-else" }); t.mcp();
    await asksOwner(t);
  });

  it.each([
    ["names an original that nobody finds", {}, { headers: { "In-Reply-To": "<gone@bank.example>" } }],
    ["names an original in References that nobody finds", {}, { headers: { References: "<gone@bank.example>" } }],
    ["is malformed", { rawContent: "multipart/alternative; boundary=b\r\n\r\n--b\r\n" }, {}],
    ["has a part that Warden does not support", { rawContent: "multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nWords\r\n--b--\r\n" }, {}],
    ["is not the whole draft, because the metadata lists a file", { documentedDrafts: false, mcpDraft: { attachments: [{}] } }, {}],
  ] as Array<[string, FakeOptions, Partial<FixtureMessage>]>)("a draft of Warden with a readable RAW that %s", async (_name, opts, over) => {
    const { t } = await world(opts);
    t.show(await t.create(), { attachments: [], ...over }); t.mcp();
    await heldBack(t);
  });

  it.each([["gives an empty raw text", { id: "newdraft2", raw: "" }], ["gives no raw field and no draft ID", {}], ["gives another draft", { id: "another" }]])(
    "a draft of Warden when Google %s", async (_name, structuredContent) => {
      const { t } = await world();
      const made = await t.create();
      expect(made.draft_id).toBe("newdraft2");
      t.show(made); t.mcp();
      t.network.fault = (tool, args) => tool === "get_draft" && args.messageFormat === "RAW" ? { content: [], structuredContent } : undefined;
      await heldBack(t);
    });

  it("a draft of Warden while Google fails for a short time. An approved read keeps its approval", async () => {
    const { t } = await world();
    t.show(await t.create()); t.mcp();
    t.rule("email:work:*", "ask");
    // Another account that answers makes the whole answer usable, so this test has one account.
    t.app.emailAccounts.setStatus("other", "unavailable");
    t.network.fault = (tool, args) => tool === "get_draft" && args.messageFormat === "RAW" ? { isError: true, content: [], structuredContent: { error: { code: 503, status: "UNAVAILABLE" } } } : undefined;
    const failed = await t.read(true);
    expect(failed).toMatchObject({ status: "not_available", chats: [], pending: { request_id: expect.any(String) } });
    t.network.fault = null;
    expect(drafts(await t.app.emailMessages.resume(t.ctx(), failed.pending!.request_id))).toBe(1);
  });

  it("a draft of Warden over the limit of 3,000 units", async () => {
    const { t } = await world();
    // Each draft costs 245 units: three times get_draft and one time get_thread.
    for (let i = 0; i < 16; i++) t.show(await t.create({ subject: `Draft ${i}` }));
    t.mcp();
    const r = await t.app.emailMessages.search(t.ctx(), { query: "words", limit: 50, ...P });
    expect(drafts(r)).toBe(12);
    expect(r.message).toBe(NOTE);
  });
});

describe("createdAlone", () => {
  const ACCOUNT = { id: "work", created_at: "2026-12-01T00:00:00.000Z" };
  const args = { account: "work", draft_id: "d1", thread_id: "t1", written: true };
  const write = { phase: "result", outcome: "succeeded" };
  const made = { source: "gmail", tool: "gmail_create_draft", ts: NOW.toISOString(), request_id: null, args, write };
  const changed = { ...made, tool: "gmail_update_draft" };
  const later = { ...made, tool: "check_request", request_id: "req_1" };
  const asked = (tool: string) => ({ source: "gmail", tool, ts: NOW.toISOString(), request_id: "req_1", args: { account: "work" } });
  it.each<[string, unknown[], boolean]>([
    ["a creation", [made], true],
    ["a creation and a change", [made, changed], true],
    ["an approved creation", [asked("gmail_create_draft"), later], true],
    ["no entry", [], false],
    ["a change only", [changed], false],
    ["a change before the creation", [changed, made], false],
    ["two creations", [made, made], false],
    ["a send after the creation", [made, { ...made, tool: "gmail_send_draft" }], false],
    ["an approved change only", [asked("gmail_update_draft"), later], false],
    ["an approved write without its request", [later], false],
    ["an approved write with two tools for its request", [asked("gmail_create_draft"), asked("gmail_update_draft"), later], false],
    ["an approved write without a request ID", [{ ...later, request_id: null }], false],
    ["a creation with an unknown result", [{ ...made, write: { phase: "result", outcome: "outcome_unknown" } }], false],
    ["an intent only", [{ ...made, write: { phase: "intent" } }], false],
    ["a creation without the write facts", [{ ...made, write: undefined }], false],
    ["a creation that was not written", [{ ...made, args: { ...args, written: false } }], false],
    ["a creation without a thread ID", [{ ...made, args: { ...args, thread_id: undefined } }], false],
    ["a creation in another thread", [{ ...made, args: { ...args, thread_id: "t2" } }], false],
    ["a creation for another account", [{ ...made, args: { ...args, account: "other" } }], false],
    ["a creation of another draft in this thread", [{ ...made, args: { ...args, draft_id: "d2" } }], false],
    ["a creation of another draft whose message ID is the draft ID", [{ ...made, args: { ...args, draft_id: "d2", message_id: "d1" } }], false],
    ["a creation before the owner added this account", [{ ...made, ts: "2026-11-30T00:00:00.000Z" }], false],
    ["a creation without a time", [{ ...made, ts: undefined }], false],
    ["a creation from another source", [{ ...made, source: "notion" }], false],
    ["a creation with a reply", [{ ...made, args: { ...args, reply_to_message_id: "m1" } }], false],
    ["a creation with a forward", [{ ...made, args: { ...args, forward_message_id: "m1" } }], false],
    ["a creation with an original that is not readable", [{ ...made, args: { ...args, reply_to_message_id: null } }], false],
    ["a later entry with a forward", [made, { ...changed, args: { ...args, forward_message_id: "m1" } }], false],
    ["a later entry without a result but with a reply", [made, { ...changed, args: { account: "work", draft_id: "d1", reply_to_message_id: "m1" } }], false],
    ["an entry that is not readable", [made, '{"draft_id":"d1"'], false],
    ["a request with an entry that is not readable", [asked("gmail_create_draft"), later, '{"request_id":"req_1"'], false],
  ])("%s", (_name, entries, expected) => {
    const db = tempDb();
    entries.forEach((entry, i) => db.prepare("INSERT INTO audit (seq, ts, entry, prev_hash, hash) VALUES (?, ?, ?, '', '')").run(i + 1, NOW.toISOString(), typeof entry === "string" ? entry : JSON.stringify(entry)));
    expect(createdAlone(db, ACCOUNT, "d1", "t1")).toBe(expected);
  });
});

describe("recordedOriginals", () => {
  const forward = { source: "gmail", args: { account: "work", draft_id: "d1", thread_id: "t1", forward_message_id: "m1", written: true } };
  const entry = (args: Record<string, unknown>) => ({ source: "gmail", args });
  it.each<[string, unknown[], string[] | null]>([
    ["no entry", [], []],
    ["a new email", [entry({ draft_id: "d1", thread_id: "t1" })], []],
    ["a forward", [forward], ["m1"]],
    ["a reply without a known result", [entry({ draft_id: "d1", reply_to_message_id: "m1" })], ["m1"]],
    ["a forward of another draft in the thread", [entry({ draft_id: "d2", thread_id: "t1", forward_message_id: "m1" })], ["m1"]],
    ["another draft in another thread", [entry({ draft_id: "d2", thread_id: "t2", forward_message_id: "m1" })], []],
    ["an original that Warden sent as a forward", [forward, entry({ draft_id: "d0", thread_id: "t0", forward_message_id: "m0" }), entry({ draft_id: "d0", message_id: "m1" })], ["m1", "m0"]],
    ["an original that is not readable", [entry({ draft_id: "d1", forward_message_id: null })], null],
    ["an earlier original that is not readable", [forward, entry({ draft_id: "d0", forward_message_id: "" }), entry({ draft_id: "d0", message_id: "m1" })], null],
    ["an entry of the draft that is not readable", ['{"draft_id":"d1"'], null],
    ["an entry of the thread that is not readable", ['{"thread_id":"t1"'], null],
    ["an entry of an original that is not readable", [forward, '{"message_id":"m1","draft_id":"d0"'], null],
    ["an entry of another draft that is not readable", [forward, '{"draft_id":"d7"'], ["m1"]],
  ])("%s", (_name, entries, expected) => {
    const db = tempDb();
    entries.forEach((each, i) => db.prepare("INSERT INTO audit (seq, ts, entry, prev_hash, hash) VALUES (?, ?, ?, '', '')").run(i + 1, NOW.toISOString(), typeof each === "string" ? each : JSON.stringify(each)));
    expect(recordedOriginals(db, "work", "d1", "t1")).toEqual(expected);
  });

  const SINCE = "2026-12-10T00:00:00.000Z";
  /** The accounts "work" and "other" are connected since then. */
  const originals = (entries: unknown[]) => {
    const db = tempDb();
    const accounts = new EmailAccountStore(db, () => Date.parse(SINCE));
    for (const id of ["work", "other"]) accounts.add(id, `${id}@salvor.example`, "mcp");
    entries.forEach((each, i) => db.prepare("INSERT INTO audit (seq, ts, entry, prev_hash, hash) VALUES (?, ?, ?, '', '')").run(i + 1, NOW.toISOString(), JSON.stringify(each)));
    return recordedOriginals(db, "work", "d1", "t1");
  };
  const of = (account: string | undefined, args: Record<string, unknown>, ts = NOW.toISOString()) => ({ ts, source: "gmail", args: { ...(account ? { account } : {}), ...args } });
  it.each<[string, unknown[], string[]]>([
    ["a forward with the same draft ID", [of("other", { draft_id: "d1", thread_id: "t9", forward_message_id: "x1" })], []],
    ["a forward with the same thread ID", [of("other", { draft_id: "d9", thread_id: "t1", forward_message_id: "x1" })], []],
    ["an original that is not readable", [of("other", { draft_id: "d1", forward_message_id: null })], []],
    ["an earlier original in the chain", [of("work", { draft_id: "d1", forward_message_id: "m1" }), of("other", { message_id: "m1", forward_message_id: "x1" })], ["m1"]],
    ["a draft of the chain with the same ID", [of("work", { draft_id: "d1", forward_message_id: "m1" }), of("work", { draft_id: "d0", message_id: "m1" }),
      of("work", { draft_id: "d0", forward_message_id: "m0" }), of("other", { draft_id: "d0", forward_message_id: "x1" })], ["m1", "m0"]],
  ])("another account does not count: %s", (_name, entries, expected) => { expect(originals(entries)).toEqual(expected); });

  it.each<[string, unknown[]]>([
    ["an entry of this account", [of("work", { draft_id: "d1", forward_message_id: "m1" })]],
    ["an entry of this account from before it was connected again", [of("work", { draft_id: "d1", forward_message_id: "m1" }, "2026-12-01T00:00:00.000Z")]],
    ["an entry without an account", [of(undefined, { draft_id: "d1", forward_message_id: "m1" })]],
    // The same mailbox can have had another account ID before.
    ["an entry of an account that is not connected now", [of("old", { draft_id: "d1", forward_message_id: "m1" })]],
    ["an entry from before the other account was connected", [of("other", { draft_id: "d1", forward_message_id: "m1" }, "2026-12-01T00:00:00.000Z")]],
  ])("no original gets lost: %s", (_name, entries) => { expect(originals(entries)).toEqual(["m1"]); });
});
