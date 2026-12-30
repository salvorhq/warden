import { afterEach, describe, expect, it } from "vitest";
import { AgentStore } from "../src/agents.js";
import { AttachmentService, AttachmentStore, documentType, mediaType, safeName, safeWhatsAppName } from "../src/attachments.js";
import { SqliteAuditLog } from "../src/audit.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { EmailFlow } from "../src/messages/email/flow.js";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "../src/messages/email/gmail-mcp.js";
import { EmailPolicy } from "../src/messages/email/policy.js";
import { EmailSource } from "../src/messages/email/source.js";
import { LabelStore } from "../src/messages/labels.js";
import { MESSAGE_QUERY_ITEM, type MessageResponse } from "../src/messages/types.js";
import { PendingStore } from "../src/pending.js";
import { RuleStore } from "../src/rules.js";
import { UpstreamMcp } from "../src/upstream/mcp.js";
import { MAILBOX, OWNER, type FixtureMessage } from "./fixtures/mailbox.js";
import { FakeApprover, StubResolver, tempDb, testConfig, lifecycleFor } from "./helpers.js";
import { fixtureBytes, startFakeGmail } from "./helpers/fake-gmail.js";

/** Fictional mail with files. */
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MAIL: FixtureMessage[] = [
  ...MAILBOX,
  { account: "personal", id: "p9", threadId: "pt9", from: '"Rita Example" <rita@agency.example>', to: [OWNER.personal], cc: [],
    date: "2026-10-13T14:00:00Z", subject: "Lease papers", text: "Here are the lease papers.", labels: ["INBOX", "CATEGORY_PERSONAL"],
    attachments: [
      { name: "Lease terms.docx", type: DOCX, size: 2048 },
      { name: "Floor plan.pdf", type: "application/octet-stream", size: 1500 },
      { name: "photos.zip", type: "application/zip", size: 900 },
      { name: "Big scan.pdf", type: "application/pdf", size: 5000 },
    ] },
];

let fake: Awaited<ReturnType<typeof startFakeGmail>>;
afterEach(async () => { await fake?.close(); });

async function setup(opts: { maxBytes?: number; mailbox?: FixtureMessage[] } = {}) {
  fake = await startFakeGmail({ mailbox: opts.mailbox ?? MAIL });
  const db = tempDb();
  const config = testConfig(`attachments: { max_bytes: ${opts.maxBytes ?? 4096} }`);
  const rules = new RuleStore(db);
  const accounts = new EmailAccountStore(db);
  accounts.add("salvor", "alex@salvor.example", "mcp");
  accounts.add("personal", "alex@gmail.example", "api");
  const api = (a: { id: string }) => new GmailApiAdapter({ base: fake.restBase, bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} });
  const source = new EmailSource({
    accounts, ensureReady: async () => {}, ownerAliases: () => [], config: config.email,
    adapterFor: (a) => a.path === "api" ? api(a)
      : new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} }), async () => {}),
    attachmentAdapterFor: api,
  });
  let clock = new Date("2026-10-14T00:00:00Z");
  const now = () => clock;
  const transaction = <T>(w: () => T): T => db.transaction(w).immediate();
  const audit = new SqliteAuditLog(db);
  const store = new AttachmentStore(db, now, config.attachments.handle_ttl_minutes);
  const lifecycle = lifecycleFor(db, { pending: new PendingStore(db, now), audit, resolver: new StubResolver({}), now, transaction, approvalTtlHours: config.approval_ttl_hours });
  const flow = new EmailFlow({ source, policy: new EmailPolicy(rules, new LabelStore(db), 0.7), config, now, lifecycle, attachments: store });
  const service = new AttachmentService({ store, audit, maxBytes: config.attachments.max_bytes, now, transaction,
    backends: { email: flow.attachmentBackend, whatsapp: undefined } });
  const agents = new AgentStore(db);
  agents.add("claude-code"); agents.add("other-agent");
  const ctx = (agent = "claude-code", approver = new FakeApprover("elicitation")) => ({ agent: agents.get(agent)!, approver });
  const allow = () => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
  const deny = () => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "deny" } }));
  return { db, rules, accounts, flow, service, ctx, allow, deny, audit, advance: (minutes: number) => { clock = new Date(clock.getTime() + minutes * 60_000); } };
}
const P = { purpose: "Review the lease" };
const files = (r: MessageResponse) => r.chats.flatMap((c) => c.messages.flatMap((m) => m.attachments ?? []));
const handle = (r: MessageResponse, name: string) => files(r).find((a) => a.name === name)!.id!;

describe("attachment types and names", () => {
  it("accepts the document types by extension, then by label", () => {
    for (const name of ["a.pdf", "a.doc", "a.docx", "a.xls", "a.xlsx", "a.ppt", "a.pptx", "a.odt", "a.txt", "a.csv", "a.rtf"]) expect(documentType(name, "")).not.toBeNull();
    expect(documentType("a.PDF", "application/octet-stream")).toBe("application/pdf");
    expect(documentType("scan", "application/pdf; name=scan")).toBe("application/pdf");
    expect(documentType("a.zip", "application/zip")).toBeNull();
    expect(documentType("a.exe", "application/x-msdownload")).toBeNull();
    expect(documentType("a.jpg", "image/jpeg")).toBeNull();
  });

  it("accepts images, videos and audio for WhatsApp only", () => {
    expect(mediaType("photo-1.jpg", "")).toBe("image/jpeg");
    expect(mediaType("clip-1.mp4", "")).toBe("video/mp4");
    expect(mediaType("Lease draft.pdf", "")).toBe("application/pdf");
    expect(mediaType("voice.opus", "")).toBe("audio/ogg");
    expect(documentType("voice.opus", "audio/ogg")).toBeNull();
    expect(mediaType("sticker.was", "")).toBeNull();
  });

  it("strips folders and control characters from names", () => {
    expect(safeName("../../etc/passwd")).toBe("passwd");
    expect(safeName("C:\\Users\\x\\report.pdf")).toBe("report.pdf");
    expect(safeName("bad\nname\u0000.pdf")).toBe("bad name .pdf");
    expect(safeName("")).toBe("attachment");
  });

  it("cuts a long name at 200 characters, and keeps the extension for WhatsApp only", () => {
    const long = `${"n".repeat(200)}.pdf`;
    expect(safeName(long)).toBe("n".repeat(200));
    expect(safeWhatsAppName(long)).toBe(`${"n".repeat(196)}.pdf`);
  });
});

describe("email attachments", () => {
  it("the Bcc of an ordinary email without labels does not block its attachment (HAR-130)", async () => {
    const s = await setup({ mailbox: MAIL.map((m) => m.id === "p9" ? { ...m, labels: [], headers: { Bcc: "quiet@hidden.example" } } : m) });
    s.rules.setOwnerRule("claude-code", "email://addr/quiet@hidden.example", "deny");
    const r = await s.flow.read(s.ctx("claude-code", s.allow()), { chat: "rita@agency.example", ...P });
    expect((await s.service.get(s.ctx(), handle(r, "Lease terms.docx"))).status).toBe("ok");
  });

  it("lists attachments in the approved result and fetches one with no second prompt", async () => {
    const s = await setup();
    const approver = s.allow();
    const r = await s.flow.read(s.ctx("claude-code", approver), { chat: "rita@agency.example", ...P });
    expect(approver.prompts).toHaveLength(1);
    expect(approver.prompts[0]!.question).toContain("Includes the attachments of returned messages");
    // The prompt is public to the agent. It holds no file name.
    expect(JSON.stringify(approver.prompts)).not.toContain("Lease terms");
    const list = files(r);
    expect(list.map(({ name, type, size }) => ({ name, type, size }))).toEqual([
      { name: "Lease terms.docx", type: DOCX, size: 2048 },
      { name: "Floor plan.pdf", type: "application/pdf", size: 1500 },
      { name: "photos.zip", type: "application/zip", size: 900 },
      { name: "Big scan.pdf", type: "application/pdf", size: 5000 },
    ]);
    // An unsupported type is listed, but it has no handle.
    expect(list.find((a) => a.name === "photos.zip")!.id).toBeUndefined();
    for (const a of list.filter((a) => a.name !== "photos.zip")) expect(a.id).toMatch(/^att_[A-Za-z0-9_-]{24}$/);

    const got = await s.service.get(s.ctx(), handle(r, "Lease terms.docx"));
    expect(got).toMatchObject({ status: "ok", attachment: { name: "Lease terms.docx", type: DOCX, size: 2048 } });
    if (got.status !== "ok") throw new Error("Expected a file.");
    expect(got.data.equals(fixtureBytes({ name: "Lease terms.docx", size: 2048 }))).toBe(true);
    expect(approver.prompts).toHaveLength(1);
    expect(fake.attachmentReads).toEqual(["api:p9:Lease terms.docx"]);
  });

  it("reads attachment bytes through the Gmail API for an MCP-path account", async () => {
    const s = await setup({ maxBytes: 300_000 });
    const r = await s.flow.search(s.ctx("claude-code", s.allow()), { query: "SPA draft", ...P });
    const id = handle(r, "SPA_draft_v4.pdf");
    expect(await s.service.get(s.ctx(), id)).toMatchObject({ status: "ok", attachment: { name: "SPA_draft_v4.pdf", size: 284113 } });
    expect(fake.attachmentReads).toEqual(["api:m1:SPA_draft_v4.pdf"]);
  });

  it("refuses a file over the size cap before the download", async () => {
    const s = await setup({ maxBytes: 4096 });
    const r = await s.flow.read(s.ctx("claude-code", s.allow()), { chat: "rita@agency.example", ...P });
    expect(await s.service.get(s.ctx(), handle(r, "Big scan.pdf"))).toEqual({ status: "too_large", size: 5000 });
    expect(fake.attachmentReads).toEqual([]);
  });

  it("a denied request exposes no attachment metadata", async () => {
    const s = await setup();
    const r = await s.flow.read(s.ctx("claude-code", s.deny()), { chat: "rita@agency.example", ...P });
    expect(r.chats).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("Lease terms");
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles").get()).toEqual({ n: 0 });
  });

  it("an unapproved request exposes no attachment metadata", async () => {
    const s = await setup();
    const r = await s.flow.read(s.ctx(), { chat: "rita@agency.example", ...P });
    expect(r.pending).not.toBeNull();
    expect(JSON.stringify(r)).not.toContain("Lease terms");
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles").get()).toEqual({ n: 0 });
  });

  it("another agent, a guessed id and an expired id get nothing", async () => {
    const s = await setup();
    const r = await s.flow.read(s.ctx("claude-code", s.allow()), { chat: "rita@agency.example", ...P });
    const id = handle(r, "Lease terms.docx");
    expect(await s.service.get(s.ctx("other-agent"), id)).toEqual({ status: "not_available" });
    expect(await s.service.get(s.ctx(), "att_000000000000000000000000")).toEqual({ status: "not_available" });
    expect(await s.service.get(s.ctx(), "x".repeat(500))).toEqual({ status: "not_available" });
    s.advance(61);
    expect(await s.service.get(s.ctx(), id)).toEqual({ status: "not_available" });
    expect(fake.attachmentReads).toEqual([]);
  });

  it("a deny rule hides the message and its attachments", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    s.rules.setOwnerRule("claude-code", "email://domain/agency.example", "deny");
    const r = await s.flow.digest(s.ctx(), { window: "7d", ...P });
    expect(r.chats.length).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toContain("Lease terms");
    expect(JSON.stringify(r)).not.toContain("rita@agency.example");
  });

  it("a deny rule added after delivery blocks the fetch", async () => {
    const s = await setup();
    const r = await s.flow.read(s.ctx("claude-code", s.allow()), { chat: "rita@agency.example", ...P });
    const id = handle(r, "Lease terms.docx");
    s.rules.setOwnerRule("*", "email://addr/rita@agency.example", "deny");
    expect(await s.service.get(s.ctx(), id)).toEqual({ status: "not_available" });
    expect(fake.attachmentReads).toEqual([]);
  });

  it("a rule handle needs the allow rule at fetch time", async () => {
    const s = await setup();
    s.rules.setOwnerRule("claude-code", "email:*", "allow");
    const approver = new FakeApprover("elicitation");
    const r = await s.flow.read(s.ctx("claude-code", approver), { chat: "rita@agency.example", ...P });
    expect(approver.prompts).toHaveLength(0);
    const id = handle(r, "Lease terms.docx");
    expect(await s.service.get(s.ctx(), id)).toMatchObject({ status: "ok" });
    s.rules.setOwnerRule("claude-code", "email:*", "ask");
    expect(await s.service.get(s.ctx(), id)).toEqual({ status: "not_available" });
  });

  it("a replaced account cannot use an old handle", async () => {
    const s = await setup();
    const r = await s.flow.read(s.ctx("claude-code", s.allow()), { chat: "rita@agency.example", ...P });
    const id = handle(r, "Lease terms.docx");
    s.db.prepare("UPDATE email_accounts SET address = ? WHERE id = ?").run("someone@gmail.example", "personal");
    expect(await s.service.get(s.ctx(), id)).toEqual({ status: "not_available" });
  });

  it("the audit holds no file name, no message URI and no bytes", async () => {
    const s = await setup();
    const r = await s.flow.read(s.ctx("claude-code", s.allow()), { chat: "rita@agency.example", ...P });
    await s.service.get(s.ctx(), handle(r, "Lease terms.docx"));
    const entry = s.audit.tail(1)[0]!.entry;
    expect(entry).toMatchObject({ tool: "get_attachment", status: "ok", source: "email" });
    const text = JSON.stringify(entry);
    for (const t of ["Lease terms", "p9", "fictional"]) expect(text).not.toContain(t);
  });
});
