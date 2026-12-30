/**
 * HAR-130 in Warden Cloud: Google gives no RAW for a draft with an attachment, and the audit log does not say that Warden created it as a new
 * email. Warden then asks the owner, and the question says why. All data is synthetic, and Google is a fake MCP server.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ElicitationApprover } from "../src/approvals/elicitation.js";
import { MESSAGE_QUERY_ITEM, type MessageResponse } from "../src/messages/types.js";
import { clockFrom } from "../src/hosted-entry.js";
import { createTenantContext } from "../src/tenant-context.js";
import type { FixtureMessage } from "./fixtures/mailbox.js";
import { FakeApprover } from "./helpers.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";
import { ALL_SCOPES, hostedPorts, MemoryTokens, NOW } from "./helpers/hosted-app.js";

const KIM = "kim@partner.example";
const HIDDEN = "secret@hidden.example";
const BANK = "teller@bank.example";
const NOTE = "Some drafts were not checked. Narrow the search.";
const WARNING = "Warden couldn't verify whether this draft is a reply or a forward. Approving lets the agent read the draft anyway.";
const P = { purpose: "Review the fictional budget" };
const FILE = [{ name: "budget.pdf", type: "application/pdf", size: 20 }];
type FakeOptions = Omit<NonNullable<Parameters<typeof startFakeGmail>[0]>, "mailbox">;
type Fault = (tool: string, args: Record<string, string>) => Record<string, unknown> | undefined;

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); vi.unstubAllGlobals(); });

const mail = (id: string, over: Partial<FixtureMessage> = {}): FixtureMessage => ({ account: "salvor", id, threadId: `t-${id}`, from: BANK, to: ["alex@salvor.example"], cc: [],
  date: "2026-12-14T08:00:00Z", subject: `Email ${id}`, text: "Words", labels: ["INBOX"], headers: { "Message-ID": `<${id}@bank.example>` }, ...over });
/** A draft that the owner wrote in Gmail, with a file. */
const draft = (over: Partial<FixtureMessage> = {}): FixtureMessage => mail("m1", { draftId: "dr1", threadId: "t-draft", from: "alex@salvor.example", to: [KIM], subject: "Draft secret title", text: "Words of the draft",
  date: "2026-12-14T09:00:00Z", labels: ["DRAFT"], headers: {}, attachments: FILE, ...over });

async function world(messages: FixtureMessage[], opts: FakeOptions = {}) {
  const mailbox = [...messages];
  const fake = await startFakeGmail({ documentedDrafts: true, mailbox, ...opts });
  closers.push(fake.close);
  const real = globalThis.fetch;
  class Tokens extends MemoryTokens { override async fresh() { return fake.tokenFor("salvor"); } }
  const clock = { now: NOW };
  const ports = { ...hostedPorts(new Tokens(new Map([["work", ALL_SCOPES]]), new Map([["work", "g1"]]))), clock: clockFrom(() => clock.now) };
  ports.config.email.google.gmail_mcp = fake.mcpUrl; ports.config.email.google.gmail_api = fake.restBase;
  const network: { fault: Fault | null; limited: ((tool: string, args: Record<string, string>) => boolean) | null; urls: Set<string>; sent: Array<{ tool: string; format: string | undefined; draft: string | undefined }> } =
    { fault: null, limited: null, urls: new Set(), sent: [] };
  const googleFetch: typeof fetch = async (input, init) => {
    network.urls.add(String(input instanceof Request ? input.url : input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (body?.method === "tools/call") {
      const { name, arguments: args } = body.params;
      network.sent.push({ tool: name, format: args.messageFormat, draft: args.draftId });
      if (network.limited?.(name, args)) return new Response("", { status: 429, headers: { "retry-after": "0" } });
    }
    const result = body?.method === "tools/call" ? network.fault?.(body.params.name, body.params.arguments) : undefined;
    return result ? Response.json({ jsonrpc: "2.0", id: body.id, result }) : real(input, init);
  };
  const app = createTenantContext(ports, { googleFetch, watch: false });
  app.emailAccounts.add("work", "alex@salvor.example", "mcp"); app.emailAccounts.setStatus("work", "ok");
  app.agents.add("agent-one", { approvalMode: "client" });
  const rule = (resource: string, decision: "allow" | "ask" | "deny") => app.rules.setOwnerRule("agent-one", resource, decision);
  rule("email:work:*", "allow");
  const ctx = (approver = new FakeApprover("elicitation")) => ({ agent: app.agents.get("agent-one")!, approver });
  const read = (over: { limit?: number; since?: string } = {}) => app.emailMessages.search(ctx(), { query: "words", ...P, ...over });
  const check = (id: string, approver?: FakeApprover) => app.warden.checkRequest(ctx(approver), id) as unknown as Promise<MessageResponse>;
  const decide = (id: string, answer: "allow_once" | "deny" = "allow_once") => app.owner.decide(id, answer);
  /** The owner answers the request, and the agent checks it. */
  const answered = async (r: MessageResponse, answer: "allow_once" | "deny" = "allow_once") => { decide(idOf(r), answer); return check(idOf(r)); };
  return { app, fake, mailbox, clock, network, rule, ctx, read, check, decide, answered, db: ports.db };
}
type World = Awaited<ReturnType<typeof world>>;
const idOf = (r: MessageResponse): string => { expect(r.pending).toMatchObject({ request_id: expect.any(String) }); return r.pending!.request_id; };
const subjects = (r: MessageResponse) => r.chats.flatMap((c) => c.messages).map((m) => m.subject).sort();
/** The draft does not go out, and Warden asks nobody about it. */
const heldBack = (r: MessageResponse, message: string | null = NOTE) => { expect(subjects(r)).not.toContain("Draft secret title"); expect(r).toMatchObject({ pending: null, message }); };
/** The answer has nothing of the draft, and its request says why Warden asks. */
const asks = (w: World, r: MessageResponse): string => {
  const id = idOf(r);
  expect(subjects(r)).not.toContain("Draft secret title");
  expect(r.pending!.message).toContain(WARNING);
  expect(w.app.owner.show(id).question).toContain(WARNING);
  return id;
};

describe("a draft that Warden cannot check", () => {
  it("makes a request with the reason, also when the rules allow the read, and an approval gives the draft one time", async () => {
    const w = await world([draft()]);
    const first = await w.read();
    const id = asks(w, first);
    expect(first).toMatchObject({ status: "ok", chats: [], message: null });
    // A check before the answer asks again with the same words.
    const form = new FakeApprover("elicitation");
    const waiting = await w.check(id, form);
    expect(asks(w, waiting)).toBe(id);
    expect(form.prompts).toHaveLength(1);
    expect(form.prompts[0]!.question).toContain(WARNING);
    const given = await w.answered(waiting);
    expect(subjects(given)).toEqual(["Draft secret title"]);
    expect(given).toMatchObject({ status: "ok", pending: null, message: null });
    expect(subjects(await w.check(id))).toEqual([]);
    // The next read asks again.
    expect(asks(w, await w.read())).not.toBe(id);
    expect([...w.network.urls]).toEqual([w.fake.mcpUrl]);
    expect(w.fake.api.calls).toEqual([]);
  });

  it.each([
    ["Google refuses the RAW", { raw: "refused" }, { attachments: [] }],
    ["the RAW answer has no raw text", { raw: "missing" }, { attachments: [] }],
    ["the metadata lists a file", { documentedDrafts: false, mcpDraft: { attachments: [{ filename: "budget.pdf" }] } }, { attachments: [] }],
  ] as Array<[string, FakeOptions, Partial<FixtureMessage>]>)("asks when %s", async (_name, opts, over) => {
    const w = await world([draft(over)], opts);
    const r = await w.read();
    asks(w, r);
    expect(subjects(await w.answered(r))).toEqual(["Draft secret title"]);
  });

  it("asks when the RAW answer lists a file", async () => {
    const w = await world([draft({ attachments: [] })]);
    w.network.fault = (tool, args) => tool === "get_draft" && args.messageFormat === "RAW"
      ? { content: [], structuredContent: { id: "dr1", raw: Buffer.from("From: a@b.example\r\n\r\nWords").toString("base64url"), attachments: [{ filename: "budget.pdf" }] } } : undefined;
    const r = await w.read();
    asks(w, r);
    expect(subjects(await w.answered(r))).toEqual(["Draft secret title"]);
  });

  it("does not hold back the other emails of the answer", async () => {
    const w = await world([draft(), mail("plain")]);
    const r = await w.read();
    asks(w, r);
    expect(subjects(r)).toEqual(["Email plain"]);
    expect(subjects(await w.answered(r))).toEqual(["Draft secret title", "Email plain"]);
  });

  it("gives nothing after a denial or an expiry", async () => {
    const w = await world([draft()]);
    const denied = await w.answered(await w.read(), "deny");
    expect(denied.chats).toEqual([]);
    expect(denied.pending).toBeNull();
    const late = await w.read();
    w.decide(idOf(late));
    w.clock.now = new Date(Date.parse(late.pending!.expires_at) + 1);
    expect(await w.check(idOf(late))).toMatchObject({ chats: [], pending: null });
  });

  it("one request covers more drafts, and it says how many", async () => {
    const w = await world([draft(), draft({ id: "m2", draftId: "dr2", threadId: "t-2", subject: "Second" })]);
    const r = await w.read();
    const words = "Warden couldn't verify whether these 2 drafts are replies or forwards. Approving lets the agent read these drafts anyway.";
    expect(w.app.owner.show(idOf(r)).question).toContain(words);
    expect(r.pending!.message).toContain(words);
    expect(subjects(await w.answered(r))).toEqual(["Draft secret title", "Second"]);
  });

  it("asks only for a draft that has a place in the answer", async () => {
    const w = await world([draft({ date: "2026-12-13T09:00:00Z" }), mail("plain")]);
    expect(await w.read({ limit: 1 })).toMatchObject({ pending: null, message: null });
  });

  it("a search for a name asks too", async () => {
    const w = await world([draft()]);
    const r = await w.app.emailMessages.read(w.ctx(), { chat: "kim", ...P });
    asks(w, r);
    expect(subjects(await w.answered(r))).toEqual(["Draft secret title"]);
  });

  it("a read of the draft itself asks too", async () => {
    const w = await world([draft()], { documentedDrafts: false });
    const r = await w.app.emailMessages.read(w.ctx(), { around: "email://work/msg/d-dr1", ...P });
    asks(w, r);
    expect(subjects(await w.answered(r))).toEqual(["Draft secret title"]);
  });
});

describe("the rules of now", () => {
  const people: Array<[string, Partial<FixtureMessage>]> = [["To", {}], ["Cc", { to: ["ok@fine.example"], cc: [KIM] }], ["Bcc", { to: ["ok@fine.example"], headers: { Bcc: KIM } }]];
  it.each(people)("a denied person in %s blocks the draft, before and after an approval", async (_name, over) => {
    const w = await world([draft(over)]);
    const r = await w.read();
    asks(w, r);
    w.rule(`email://addr/${KIM}`, "deny");
    expect(await w.answered(r)).toMatchObject({ chats: [], pending: null });
    heldBack(await w.read(), null);
  });

  it.each([["an email", ["INBOX"]], ["another draft", ["DRAFT"]]])("a denied person of %s in its thread blocks the draft, before and after an approval", async (_name, labels) => {
    const w = await world([draft(), mail("legal", { threadId: "t-draft", labels, text: "Other" })], { documentedDrafts: false, threadDrafts: "marked" });
    const r = await w.read();
    asks(w, r);
    w.rule("email://domain/bank.example", "deny");
    expect(subjects(await w.answered(r))).toEqual([]);
    heldBack(await w.read(), null);
  });

  it("a person of another email in its thread who needs an approval: nothing goes out without it", async () => {
    const w = await world([draft(), mail("legal", { threadId: "t-draft", text: "Other" })]);
    w.rule("email://domain/bank.example", "ask");
    const plain = await w.read();
    expect(w.app.owner.show(idOf(plain)).question).not.toContain("couldn't verify");
    // That approval had no warning, so Warden asks for the draft.
    const second = await w.answered(plain);
    expect(asks(w, second)).not.toBe(idOf(plain));
    expect(subjects(await w.answered(second))).toEqual(["Draft secret title"]);
  });

  const thread = (answer: Record<string, unknown>): Fault => (tool) => tool === "get_thread" ? answer : undefined;
  it.each<[string, Fault]>([
    ["Google does not find the thread", thread({ isError: true, content: [], structuredContent: { error: { code: 404, status: "NOT_FOUND" } } })],
    ["the thread has more emails than Google gives", thread({ content: [], structuredContent: { id: "t-draft", messages: [], messageCount: 3 } })],
    ["Warden cannot read the people of an email in the thread", thread({ content: [], structuredContent: { id: "t-draft", messages: [{ id: "x", date: "2026-12-14T08:00:00Z", labelIds: ["INBOX"] }] } })],
    ["Warden cannot read the people of another draft in the thread", thread({ content: [], structuredContent: { id: "t-draft", messages: [{ id: "x", date: "2026-12-14T08:00:00Z", labelIds: ["DRAFT"], sender: "nobody" }] } })],
    ["Google fails for the thread", thread({ isError: true, content: [], structuredContent: { error: { code: 503, status: "UNAVAILABLE" } } })],
  ])("stays back when %s, also after an approval with the reason", async (name, fault) => {
    const w = await world([draft()]);
    const r = await w.read();
    asks(w, r);
    w.network.fault = fault;
    const now = await w.read();
    expect(subjects(now)).toEqual([]);
    expect(now.pending).toBeNull();
    const after = await w.answered(r);
    expect(subjects(after)).toEqual([]);
    // Only a failure that can end keeps the approval for a retry.
    if (!name.includes("fails")) return expect(after.pending).toBeNull();
    expect(idOf(after)).toBe(idOf(r));
    w.network.fault = null;
    expect(subjects(await w.check(idOf(r)))).toEqual(["Draft secret title"]);
  });

  it.each([
    ["names an original that nobody finds", {}, { headers: { "In-Reply-To": "<gone@bank.example>" } }],
    ["is malformed", { rawContent: "multipart/alternative; boundary=b\r\n\r\n--b\r\n" }, {}],
  ] as Array<[string, FakeOptions, Partial<FixtureMessage>]>)("a draft whose RAW %s still stays back with no question", async (_name, opts, over) => {
    heldBack(await (await world([draft({ attachments: [], ...over })], opts)).read());
  });
});

describe("only an approval with the warning for this draft releases it", () => {
  it("an approval of the read without the warning gives the other emails, and Warden asks for the draft", async () => {
    const w = await world([draft(), mail("plain")]);
    w.rule("email:work:*", "ask");
    const plain = await w.read({ since: "7d" });
    const id = idOf(plain);
    expect(JSON.stringify([plain, w.app.owner.show(id)])).not.toContain("couldn't verify");
    // The owner can answer many hours later.
    w.clock.now = new Date(NOW.getTime() + 5 * 3_600_000);
    const given = await w.answered(plain);
    expect(subjects(given)).toEqual(["Email plain"]);
    const next = asks(w, given);
    expect(next).not.toBe(id);
    // The new request has the time range of the first one.
    expect(w.app.owner.show(next).question).toContain(new Date(NOW.getTime() - 7 * 86_400_000).toISOString());
    expect(subjects(await w.answered(given))).toEqual(["Draft secret title", "Email plain"]);
  });

  it("an answer in the form of the same call does not release it either", async () => {
    const w = await world([draft()]);
    w.rule("email:work:*", "ask");
    const approver = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
    const r = await w.app.emailMessages.search(w.ctx(approver), { query: "words", ...P });
    asks(w, r);
    expect(approver.prompts[0]!.question).not.toContain("couldn't verify");
    expect(subjects(await w.check(idOf(r), approver))).toEqual(["Draft secret title"]);
  });

  it("a digest that the owner approves late asks too", async () => {
    const w = await world([draft()]);
    w.rule("email:work:*", "ask");
    const plain = await w.app.emailMessages.digest(w.ctx(), { window: "7d", ...P });
    w.clock.now = new Date(NOW.getTime() + 5 * 3_600_000);
    const next = await w.answered(plain);
    asks(w, next);
    expect(subjects(await w.answered(next))).toEqual(["Draft secret title"]);
  });

  it.each<[string, Partial<FixtureMessage>]>([
    ["the text", { text: "Words that are new" }], ["the subject", { subject: "New title" }], ["a recipient", { to: ["new@partner.example"] }], ["a Bcc", { headers: { Bcc: HIDDEN } }],
    ["the date", { date: "2026-12-14T10:00:00Z" }], ["the draft ID", { draftId: "dr9" }],
  ])("a change of %s after the question needs a new approval", async (_name, over) => {
    const w = await world([draft()]);
    const r = await w.read();
    Object.assign(w.mailbox[0]!, over);
    const after = await w.answered(r);
    expect(subjects(after)).toEqual([]);
    expect(asks(w, after)).not.toBe(idOf(r));
    expect(subjects(await w.answered(after))).toHaveLength(1);
  });

  it("another draft that comes after the question is not released with it", async () => {
    const w = await world([draft()]);
    const r = await w.read();
    w.mailbox.push(draft({ id: "m2", draftId: "dr2", threadId: "t-2", subject: "Second" }));
    const after = await w.answered(r);
    expect(subjects(after)).toEqual(["Draft secret title"]);
    expect(after.pending!.message).toContain(WARNING);
  });

  it.each<[string, unknown, boolean]>([
    ["no list of drafts", undefined, true], ["another proof", [{ account: "work", draft: "d-dr1", proof: "x.y" }], true], ["an empty list", [], false],
    ["a draft of another account", [{ account: "other", draft: "d-dr1", proof: "x.y" }], false], ["a draft without a proof", [{ account: "work", draft: "d-dr1" }], false],
  ])("a stored request with %s releases nothing", async (_name, drafts, readable) => {
    const w = await world([draft()]);
    const r = await w.read();
    const { operation } = w.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(idOf(r)) as { operation: string };
    const stored = JSON.parse(operation);
    stored.payload.drafts = drafts;
    w.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(stored), idOf(r));
    if (!readable) return expect(() => w.decide(idOf(r))).toThrow("No connector can read this request.");
    const after = await w.answered(r);
    expect(asks(w, after)).not.toBe(idOf(r));
  });
});

describe("the question and the records", () => {
  const PRIVATE = [KIM, HIDDEN, BANK, "Draft secret title", "Words of the draft", "budget.pdf", "t-draft"];
  it("have no content of the email on any surface", async () => {
    const w = await world([draft({ headers: { Bcc: HIDDEN } }), mail("legal", { threadId: "t-draft", text: "Other" })]);
    const r = await w.read();
    const id = asks(w, r);
    let shown = "";
    const form = new ElicitationApprover(async ({ message }) => { shown = message; return { action: "cancel" }; }, 1000, () => "item", true);
    await w.app.warden.checkRequest({ agent: w.app.agents.get("agent-one")!, approver: form }, id);
    expect(shown).toBe('agent-one wants to search your emails for "words". This includes older emails you allow in matching threads and attachments from returned emails.\n'
      + `Reason: Review the fictional budget\n${WARNING}`);
    const summary = w.app.owner.show(id);
    expect(summary.question).toBe(`${WARNING}\nsearch Email messages; query="words"; Includes older permitted context from selected email threads; Includes the attachments of returned messages`);
    expect(summary.items).toMatchObject([{ resource: MESSAGE_QUERY_ITEM, description: "Email query" }]);
    expect(r.pending!.items).toEqual([`Email query. ${WARNING}`]);
    const stored = JSON.stringify([w.db.prepare("SELECT * FROM pending_requests").all(), w.db.prepare("SELECT * FROM pending_items").all()]);
    await w.answered(r);
    const log = JSON.stringify(w.app.audit.tail(50));
    for (const word of PRIVATE) for (const text of [JSON.stringify([r, summary]), shown, stored, log]) expect(text).not.toContain(word);
  });

  it("the audit log links the new request to the call", async () => {
    const w = await world([draft()]);
    const direct = await w.read();
    expect(w.app.audit.tail(1)[0]!.entry).toMatchObject({ request_id: idOf(direct), items: [{ resource: MESSAGE_QUERY_ITEM, outcome: "pending", delivered_count: 0 }] });
    w.rule("email:work:*", "ask");
    const plain = await w.read();
    const next = await w.answered(plain);
    expect(w.app.audit.tail(1)[0]!.entry).toMatchObject({ request_id: idOf(plain), args: { draft_request: idOf(next) } });
  });

  it("an answer that is too large leaves no request, and its audit entry names none", async () => {
    const w = await world([draft()]);
    const r = await w.app.emailMessages.search({ ...w.ctx(), replyBytes: (answer: object) => JSON.stringify(answer).length, replyLimit: 300 }, { query: "words", ...P });
    expect(r).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(w.db.prepare("SELECT count(*) AS n FROM pending_requests").get()).toEqual({ n: 0 });
    expect(w.app.audit.tail(1)[0]!.entry.request_id).toBeNull();
  });

  it("the measure of a combined answer makes no request, and it has the size of the real one", async () => {
    const w = await world([draft()]);
    const count = () => (w.db.prepare("SELECT count(*) AS n FROM pending_requests").get() as { n: number }).n;
    let size = 0;
    const together = async <R extends object>(held: { preview(): R; deliver(): R }): Promise<R> => {
      size = JSON.stringify(held.preview()).length;
      expect(count()).toBe(0);
      return held.deliver();
    };
    const r = await w.app.emailMessages.search({ ...w.ctx(), together }, { query: "words", ...P });
    asks(w, r);
    expect(count()).toBe(1);
    expect(JSON.stringify(r)).toHaveLength(size);
  });

  /** The units of the requests for the checks. */
  const cost = (w: World) => w.network.sent.reduce((sum, { tool }) => sum + ({ get_draft: 45, get_thread: 110, get_message: 110 }[tool] ?? 0), 0);
  const many = (n: number) => Array.from({ length: n }, (_, i) => draft({ id: `m${i}`, draftId: `dr${i}`, threadId: `t-${i}`, date: `2026-12-14T09:${String(i).padStart(2, "0")}:00Z` }));
  const isProof = (tool: string, args: Record<string, string>) => tool === "get_draft" && args.messageFormat === "FULL_CONTENT";

  it("the check and the read for the hash stay in the limit of 3,000 units", async () => {
    // Each draft costs 245 units: three times get_draft and one time get_thread.
    const w = await world(many(16));
    const r = await w.read({ limit: 50 });
    expect(w.app.owner.show(idOf(r)).question).toContain("these 12 drafts");
    expect(r.message).toBe(NOTE);
    // 12 drafts, and the first read of the next one.
    expect(cost(w)).toBe(12 * 245 + 45);
    expect(w.network.sent.filter((each) => each.format === "FULL_CONTENT")).toHaveLength(12);
  });

  it("a retry of the read for the hash counts too", async () => {
    const w = await world(many(16));
    let failed = 0;
    // The retry of draft number 11 fits. After the first try of draft number 12, 15 units are left, so its retry does not fit.
    w.network.limited = (tool, args) => isProof(tool, args) && ["dr4", "dr5"].includes(args.draftId!) && failed < 2 && w.network.sent.filter((each) => each.draft === args.draftId && each.format === "FULL_CONTENT").length === 1 && ++failed > 0;
    const r = await w.read({ limit: 50 });
    expect(failed).toBe(2);
    expect(w.app.owner.show(idOf(r)).question).toContain("these 11 drafts");
    expect(cost(w)).toBe(12 * 245 + 45);
    expect(r.message).toBe(NOTE);
  });

  it("a search for a name uses at most 1,500 units, with the read for the hash", async () => {
    const w = await world(many(9));
    // The name finds two people, so there is no read of the answer after this search.
    w.mailbox.push(mail("kim2", { from: "kim@other.example", threadId: "t-kim2" }));
    const r = await w.app.emailMessages.read(w.ctx(), { chat: "kim", ...P });
    expect(r.status).toBe("clarify");
    expect(cost(w)).toBe(6 * 245);
    expect(w.app.owner.show(idOf(r)).question).toContain("these 6 drafts");
  });
});

describe("other drafts of the same thread, when get_thread leaves drafts out as Google documents", () => {
  const LAWYER = "counsel@law.example";
  const other = (over: Partial<FixtureMessage> = {}) => draft({ id: "m2", draftId: "dr2", subject: "Second", date: "2026-12-14T08:30:00Z", to: ["ok@fine.example"], ...over });
  const people: Array<[string, Partial<FixtureMessage>]> = [["To", { to: [LAWYER] }], ["Cc", { cc: [LAWYER] }], ["Bcc", { headers: { Bcc: LAWYER } }]];

  it.each(people.flatMap(([name, over]) => [[name, "older", over], [name, "newer", { ...over, date: "2026-12-14T09:30:00Z" }]] as Array<[string, string, Partial<FixtureMessage>]>))(
    "a denied person in %s of the %s one blocks the draft, before and after an approval", async (_name, _age, over) => {
      const w = await world([draft(), other(over)]);
      const r = await w.read();
      expect(w.app.owner.show(idOf(r)).question).toContain("these 2 drafts");
      w.rule(`email://addr/${LAWYER}`, "deny");
      expect(await w.answered(r)).toMatchObject({ chats: [], pending: null });
      heldBack(await w.read(), null);
      expect(w.fake.api.calls).toEqual([]);
    });

  it("the list of drafts does not leave out a denied person, and the search for email does", async () => {
    const w = await world([draft(), other({ to: [LAWYER] })]);
    const queries: Record<string, string> = {};
    w.network.fault = (tool, args) => { if (args.query !== undefined) queries[tool] ??= args.query; return undefined; };
    w.rule(`email://addr/${LAWYER}`, "deny");
    await w.read();
    expect(queries.search_threads).toContain(`-to:${LAWYER}`);
    expect(queries.list_drafts).not.toContain(LAWYER);
  });

  it("the Bcc counts when only get_draft gives it", async () => {
    const w = await world([draft(), other({ headers: { Bcc: LAWYER } })]);
    w.network.fault = (tool) => tool === "list_drafts" ? { content: [], structuredContent: { drafts: [
      { id: "dr1", threadId: "t-draft", toRecipients: [KIM], date: "2026-12-14T09:00:00Z" }, { id: "dr2", threadId: "t-draft", toRecipients: ["ok@fine.example"], date: "2026-12-14T08:30:00Z" }] } } : undefined;
    w.rule(`email://addr/${LAWYER}`, "deny");
    heldBack(await w.read(), null);
  });

  it("a denied person in a draft of another thread blocks only that draft", async () => {
    const w = await world([draft(), other({ threadId: "t-2", to: [LAWYER] })]);
    w.rule(`email://addr/${LAWYER}`, "deny");
    const r = await w.read();
    asks(w, r);
    expect(subjects(await w.answered(r))).toEqual(["Draft secret title"]);
  });

  it("a draft that comes into the thread after the question counts too", async () => {
    const w = await world([draft()]);
    w.rule(`email://addr/${LAWYER}`, "deny");
    const r = await w.read();
    asks(w, r);
    w.mailbox.push(other({ to: [LAWYER] }));
    expect(await w.answered(r)).toMatchObject({ chats: [], pending: null });
  });

  it("two drafts of a thread that the rules allow go out together", async () => {
    const w = await world([draft(), other()]);
    const r = await w.read();
    expect(w.app.owner.show(idOf(r)).question).toContain("these 2 drafts");
    // Each lookup runs one time: get_thread, and for each draft its metadata, its RAW and its content.
    expect(w.network.sent.filter((each) => each.tool === "get_thread")).toHaveLength(1);
    expect(w.network.sent.filter((each) => each.tool === "get_draft")).toHaveLength(6);
    expect(subjects(await w.answered(r))).toEqual(["Draft secret title", "Second"]);
  });

  /** A read by name that the owner approved for both drafts. `change` runs between the search for the name and the search for the answer. */
  const changedBetween = async (over: Partial<FixtureMessage>, change: (w: World) => void, setup: (w: World) => void = () => {}) => {
    const w = await world([draft(), other({ to: [KIM], ...over })]);
    setup(w);
    const r = await w.app.emailMessages.read(w.ctx(), { chat: "kim", ...P });
    expect(w.app.owner.show(idOf(r)).question).toContain("these 2 drafts");
    const fault = w.network.fault;
    let lists = 0;
    w.network.fault = (tool, args) => { if (tool === "list_drafts" && ++lists === 2) change(w); return fault?.(tool, args); };
    const answer = await w.answered(r);
    expect(lists).toBe(2);
    return { w, answer };
  };
  /** Another version of the second draft in Gmail, with the same ID. */
  const edit = (w: World, over: Partial<FixtureMessage>) => { w.mailbox[1] = other({ to: [KIM], ...over }); };
  /** The list of drafts leaves the Bcc out, so only get_draft gives it. */
  const listWithoutBcc = (w: World) => { w.network.fault = (tool) => tool === "list_drafts" ? { content: [], structuredContent: { drafts: w.mailbox.map((m) =>
    ({ id: m.draftId, threadId: m.threadId, toRecipients: m.to, date: m.date })) } } : undefined; };

  it.each<[string, Partial<FixtureMessage>]>([["To", { to: [KIM, LAWYER] }], ["Cc", { cc: [LAWYER] }], ["Bcc", { headers: { Bcc: LAWYER } }]])(
    "a denied person who comes into %s of a known draft between two searches blocks the other draft", async (_name, over) => {
      const { answer } = await changedBetween({}, (w) => edit(w, over), (w) => w.rule(`email://addr/${LAWYER}`, "deny"));
      expect(answer).toMatchObject({ chats: [], pending: null });
    });

  it("a changed draft gets a new get_draft, because the list can leave its Bcc out", async () => {
    const { answer } = await changedBetween({}, (w) => edit(w, { headers: { Bcc: LAWYER }, date: "2026-12-14T08:45:00Z" }),
      (w) => { listWithoutBcc(w); w.rule(`email://addr/${LAWYER}`, "deny"); });
    expect(answer).toMatchObject({ chats: [], pending: null });
  });

  it("a person who leaves a known draft between two answers still counts", async () => {
    const w = await world([draft(), other()]);
    const listed = (id: string, toRecipients: string[], date: string) => ({ id, threadId: "t-draft", toRecipients, date });
    // The draft changes between two pages of the list, and get_draft gives only the new version.
    w.network.fault = (tool, args) => tool !== "list_drafts" ? undefined : { content: [], structuredContent: args.pageToken
      ? { drafts: [listed("dr2", ["ok@fine.example"], "2026-12-14T08:30:00Z")] }
      : { drafts: [listed("dr1", [KIM], "2026-12-14T09:00:00Z"), listed("dr2", [LAWYER], "2026-12-14T08:15:00Z")], nextPageToken: "2" } };
    w.rule(`email://addr/${LAWYER}`, "deny");
    const r = await w.read();
    asks(w, r);
    // Only the second draft can go out: its version of now has no denied person.
    expect(subjects(await w.answered(r))).toEqual(["Second"]);
  });

  it("an approved draft that changes between two searches needs a new approval", async () => {
    const { w, answer } = await changedBetween({}, (now) => edit(now, { text: "Other words", date: "2026-12-14T08:45:00Z" }));
    expect(subjects(answer)).toEqual(["Draft secret title"]);
    expect(subjects(await w.answered(answer))).toContain("Second");
  });

  it("a known draft that does not change between two searches gets no second check", async () => {
    const { w, answer } = await changedBetween({}, (now) => { now.network.sent.length = 0; });
    expect(subjects(answer)).toEqual(["Draft secret title", "Second"]);
    expect(w.network.sent.filter((each) => each.tool === "get_draft")).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["Google does not find it", { isError: true, content: [], structuredContent: { error: { code: 404, status: "NOT_FOUND" } } }],
    ["Warden cannot read its people", { content: [], structuredContent: { id: "dr2", date: "2026-12-14T08:30:00Z", toRecipients: ["nobody"] } }],
    ["Warden cannot read its Bcc", { content: [], structuredContent: { id: "dr2", date: "2026-12-14T08:30:00Z", bccRecipients: ["nobody"] } }],
    ["Google fails for it", { isError: true, content: [], structuredContent: { error: { code: 503, status: "UNAVAILABLE" } } }],
  ])("the draft stays back when %s", async (_name, answer) => {
    const w = await world([draft(), other()]);
    w.network.fault = (tool, args) => tool === "get_draft" && args.draftId === "dr2" ? answer : undefined;
    const r = await w.read();
    expect(r).toMatchObject({ chats: [], pending: null });
  });
});
