/**
 * Warden Cloud: a draft keeps its ID when it changes. So Warden delivers a draft without a question only when its content is still the content of
 * the check. All data is synthetic.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { MESSAGE_QUERY_ITEM, type MessageResponse } from "../src/messages/types.js";
import { createTenantContext } from "../src/tenant-context.js";
import type { FixtureMessage } from "./fixtures/mailbox.js";
import { FakeApprover } from "./helpers.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";
import { ALL_SCOPES, hostedPorts, MemoryTokens } from "./helpers/hosted-app.js";

const KIM = "kim@partner.example";
const LAWYER = "lawyer@secret.example";
const NOTE = "Some drafts were not checked. Narrow the search.";
const P = { purpose: "Review the fictional budget" };
const FILE = [{ name: "secret-budget.pdf", type: "application/pdf", size: 20 }];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); vi.unstubAllGlobals(); });

const mail = (id: string, over: Partial<FixtureMessage> = {}): FixtureMessage => ({ account: "salvor", id, threadId: `t-${id}`, from: "teller@bank.example", to: ["alex@salvor.example"], cc: [],
  date: "2026-12-14T08:00:00Z", subject: `Email ${id}`, text: "Words", labels: ["INBOX"], headers: { "Message-ID": `<${id}@bank.example>` }, ...over });
const fresh = (over: Partial<FixtureMessage> = {}) => mail("m1", { draftId: "dr1", threadId: "t-draft", from: "alex@salvor.example", to: [KIM], subject: "Draft", text: "Words first",
  date: "2026-12-14T09:00:00Z", labels: ["DRAFT"], headers: {}, ...over });
/** A new email, and a reply with an original that the check reads. */
const KINDS: Array<[string, FixtureMessage[]]> = [["a new draft", [fresh()]], ["a reply", [fresh({ threadId: "t-bank", headers: { "In-Reply-To": "<bank@bank.example>" } }), mail("bank")]]];
type Step = "METADATA_ONLY" | "RAW" | "FULL_CONTENT";

/** The answers of Google for a draft. The documented ones have no message ID and no list of attachments. */
const LISTED = {}, DOCUMENTED = { documentedDrafts: true };
type FakeOptions = Omit<NonNullable<Parameters<typeof startFakeGmail>[0]>, "mailbox">;

async function world(messages: FixtureMessage[], opts: FakeOptions = LISTED) {
  const mailbox = messages.map((m) => ({ ...m }));
  const fake = await startFakeGmail({ mailbox, ...opts });
  closers.push(fake.close);
  const real = globalThis.fetch;
  class Tokens extends MemoryTokens { override async fresh() { return fake.tokenFor("salvor"); } }
  const ports = hostedPorts(new Tokens(new Map([["work", ALL_SCOPES]]), new Map([["work", "g1"]])));
  ports.config.email.google.gmail_mcp = fake.mcpUrl; ports.config.email.google.gmail_api = fake.restBase;
  const formats: Step[] = [];
  /** Runs right before this request for the draft reaches Google. */
  const before: { step: Step; nth: number; change: (() => void) | null } = { step: "FULL_CONTENT", nth: 2, change: null };
  const googleFetch: typeof fetch = async (input, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (body?.method === "tools/call" && body.params.name === "get_draft") {
      const format: Step = body.params.arguments.messageFormat;
      formats.push(format);
      if (format === before.step && formats.filter((each) => each === format).length === before.nth) { before.change?.(); before.change = null; }
    }
    return real(input, init);
  };
  const app = createTenantContext(ports, { googleFetch, watch: false });
  app.emailAccounts.add("work", "alex@salvor.example", "mcp"); app.emailAccounts.setStatus("work", "ok");
  app.agents.add("agent-one", { approvalMode: "client" });
  const rule = (resource: string, decision: "allow" | "ask" | "deny") => app.rules.setOwnerRule("agent-one", resource, decision);
  rule("email:work:*", "allow");
  const ctx = (approve = false) => ({ agent: app.agents.get("agent-one")!,
    approver: approve ? new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } })) : new FakeApprover("elicitation") });
  const read = (approve = false) => app.emailMessages.search(ctx(approve), { query: "words", ...P });
  /** The draft changes right before request number `nth` with this format. */
  const changeAt = (step: Step, nth: number, over: Partial<FixtureMessage>) => Object.assign(before, { step, nth, change: () => { mailbox[0] = { ...mailbox[0]!, ...over }; } });
  return { app, ctx, rule, read, changeAt, formats, before };
}
const drafts = (r: MessageResponse) => r.chats.flatMap((c) => c.messages).filter((m) => !m.subject?.startsWith("Email "));
const nothingOf = (r: MessageResponse) => { expect(drafts(r)).toEqual([]); for (const word of ["Changed", "secret-budget.pdf", LAWYER]) expect(JSON.stringify(r)).not.toContain(word); };

const CASES = KINDS.flatMap(([name, messages]) => [
  [`${name}, with its message ID and its attachments in the answers,`, messages, LISTED, ["FULL_CONTENT", "METADATA_ONLY", "RAW", "FULL_CONTENT"]],
  [`${name}, without its message ID and its attachments in the answers,`, messages, DOCUMENTED, ["FULL_CONTENT", "METADATA_ONLY", "RAW", "FULL_CONTENT", "RAW"]],
] as Array<[string, FixtureMessage[], FakeOptions, Step[]]>);
describe.each(CASES)("%s that passed its check", (_name, messages, opts, formats) => {
  it("goes out when it did not change", async () => {
    const w = await world(messages, opts);
    const r = await w.read();
    expect(drafts(r)).toMatchObject([{ subject: "Draft", text: "Words first" }]);
    expect(r).toMatchObject({ message: null, pending: null });
    expect(w.formats).toEqual(formats);
  });

  it("stays back when it gets an attachment before the delivery, and the next read asks the owner", async () => {
    const w = await world([...messages, mail("other")], opts);
    w.changeAt("FULL_CONTENT", 2, { attachments: FILE });
    const r = await w.read();
    expect(w.before.change).toBeNull();
    nothingOf(r);
    // The other email still goes out.
    expect(r.chats.flatMap((c) => c.messages).map((m) => m.subject)).toContain("Email other");
    expect(r).toMatchObject({ status: "ok", message: NOTE, pending: null });
    const next = await w.read();
    nothingOf(next);
    expect(next.pending).toMatchObject({ message: expect.stringContaining("Warden couldn't verify whether this draft is a reply or a forward.") });
  });

  it.each<[string, Partial<FixtureMessage>]>([["text", { text: "Words Changed" }], ["subject", { subject: "Changed" }], ["HTML", { html: "<p>Changed</p>" }], ["Cc", { cc: [LAWYER] }],
    ["Bcc", { headers: { ...messages[0]!.headers, Bcc: LAWYER } }], ["date", { date: "2026-12-14T09:30:00Z" }]])("stays back when its %s changes before the delivery", async (_part, over) => {
    const w = await world(messages, opts);
    w.changeAt("FULL_CONTENT", 2, over);
    const r = await w.read();
    expect(w.before.change).toBeNull();
    nothingOf(r);
    expect(r.message).toBe(NOTE);
    // The next read checks the new version.
    expect(drafts(await w.read())).toHaveLength(1);
  });

  it.each<Step>(["METADATA_ONLY", "RAW"])("stays back when its text changes during the check, before %s", async (step) => {
    const w = await world(messages, opts);
    w.changeAt(step, 1, { text: "Words Changed" });
    const r = await w.read();
    expect(w.before.change).toBeNull();
    nothingOf(r);
    expect(r.message).toBe(NOTE);
  });

  it("an approved read keeps its approval, and the retry delivers the new version", async () => {
    const w = await world(messages, opts);
    w.rule("email:work:*", "ask");
    w.changeAt("FULL_CONTENT", 2, { text: "Words Changed" });
    const r = await w.read(true);
    nothingOf(r);
    expect(r).toMatchObject({ status: "not_available", pending: { request_id: expect.any(String) } });
    const next = await w.app.emailMessages.resume(w.ctx(), r.pending!.request_id);
    expect(drafts(next)).toMatchObject([{ text: "Words Changed" }]);
  });

  it("a Deny rule blocks a person of the new version", async () => {
    const w = await world(messages, opts);
    w.rule(`email://addr/${LAWYER}`, "deny");
    w.changeAt("FULL_CONTENT", 2, { cc: [LAWYER], text: "Words Changed" });
    nothingOf(await w.read());
    const next = await w.read();
    nothingOf(next);
    expect(next.pending).toBeNull();
  });
});

describe("the message ID of a draft", () => {
  it.each(KINDS)("%s stays back when only its message ID changes before the delivery", async (_name, messages) => {
    const w = await world(messages);
    w.changeAt("FULL_CONTENT", 2, { id: "m2" });
    const r = await w.read();
    expect(w.before.change).toBeNull();
    nothingOf(r);
    expect(r).toMatchObject({ message: NOTE, pending: null });
    expect(drafts(await w.read())).toHaveLength(1);
  });

  it.each([["the check", undefined, "m1"], ["the delivery", "m1", undefined]])("a draft stays back when only the read of %s has no message ID", async (_name, first, second) => {
    const mcpDraft: Record<string, unknown> = { messageId: first };
    const w = await world([fresh()], { mcpDraft });
    Object.assign(w.before, { step: "FULL_CONTENT", nth: 2, change: () => { mcpDraft.messageId = second; } });
    const r = await w.read();
    expect(w.before.change).toBeNull();
    nothingOf(r);
    expect(r).toMatchObject({ message: NOTE, pending: null });
  });
});

describe.each(KINDS)("%s without its message ID in the answers", (_name, messages) => {
  it.each<[string, Partial<FixtureMessage>]>([["an attachment", { attachments: FILE }], ["another reply header", { headers: { "In-Reply-To": "<other@bank.example>" } }]])(
    "stays back when it gets %s right before the last read of its RAW", async (_part, over) => {
      const w = await world(messages, DOCUMENTED);
      w.changeAt("RAW", 2, over);
      const r = await w.read();
      expect(w.before.change).toBeNull();
      nothingOf(r);
      expect(r).toMatchObject({ message: NOTE, pending: null });
    });

  it("stays back when only a reply header changes before the delivery", async () => {
    const w = await world(messages, DOCUMENTED);
    w.changeAt("FULL_CONTENT", 2, { headers: { "In-Reply-To": "<other@bank.example>" } });
    const r = await w.read();
    expect(w.before.change).toBeNull();
    nothingOf(r);
    expect(r).toMatchObject({ message: NOTE, pending: null });
  });
});

it("a read of the draft itself gives nothing when the draft changes after its check", async () => {
  const w = await world([fresh()]);
  w.changeAt("FULL_CONTENT", 2, { attachments: FILE });
  const read = (approve = false) => w.app.emailMessages.read(w.ctx(approve), { around: "email://work/msg/d-dr1", ...P });
  const r = await read();
  expect(w.before.change).toBeNull();
  nothingOf(r);
  expect(r).toMatchObject({ status: "not_available", pending: null });
  expect((await read()).pending).toMatchObject({ request_id: expect.any(String) });
});

it("a draft that gets a person between the reads of its check stays back, also when only the owner can release it", async () => {
  const w = await world([fresh({ attachments: FILE })]);
  w.rule(`email://addr/${LAWYER}`, "deny");
  w.changeAt("METADATA_ONLY", 1, { cc: [LAWYER] });
  const r = await w.read();
  nothingOf(r);
  expect(r.pending).toBeNull();
});
