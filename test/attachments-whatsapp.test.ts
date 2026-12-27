import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { startHttp } from "../src/http.js";
import { MESSAGE_QUERY_ITEM, type MessageResponse } from "../src/messages/types.js";
import type { ApprovalPrompt } from "../src/types.js";
import { buildWhatsAppFixture, CHATS, MEDIA_BYTES, MEDIA_MESSAGES, type FixtureMessage } from "./fixtures/whatsapp.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";
import { startTestReader } from "./helpers/reader.js";

const purpose = "Plan a fictional house visit";
const BIG: FixtureMessage = { chat: "marta", id: "MD4", minutesAgo: 7, text: null, type: 8,
  media: { path: "Media/447700900001@s.whatsapp.net/g/h/big.pdf", title: "Survey.pdf", size: 2048, bytes: Buffer.alloc(2048, "fictional ") } };

async function serve() {
  const fixture = buildWhatsAppFixture();
  for (const m of [...MEDIA_MESSAGES, BIG]) fixture.addMessage(m);
  return { fixture, ...await startTestReader(fixture.path) };
}

async function setup(extraConfig = "") {
  const { fixture, source, socketPath } = await serve();
  let clock: Date | undefined;
  const now = () => clock ?? new Date();
  const config = testConfig(extraConfig);
  const app = buildApp(config, tempDb(), new StubResolver({}), now, { messageSource: source, whatsappEnabled: () => true });
  app.agents.add("codex"); app.agents.add("other-agent");
  const ctx = (agent = "codex", approver = new FakeApprover("none")) => ({ agent: app.agents.get(agent)!, approver });
  const answer = (value: "allow_once" | "deny") => new FakeApprover("elicitation", (prompt: ApprovalPrompt) =>
    ({ kind: "answered", answers: Object.fromEntries(prompt.items.map((item) => [item.uri, value])) }));
  return { app, fixture, config, socketPath, ctx, allow: () => answer("allow_once"), deny: () => answer("deny"),
    advance: (minutes: number) => { clock = new Date((clock ?? new Date()).getTime() + minutes * 60_000); } };
}
const files = (r: MessageResponse) => r.chats.flatMap((c) => c.messages.flatMap((m) => m.attachments ?? []));
const handle = (r: MessageResponse, name: string) => files(r).find((a) => a.name === name)!.id!;
const handles = (app: { db: { prepare(sql: string): { get(): unknown } } }) => app.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles").get();

describe("Rust reader media", () => {
  it("returns media messages with their attachments, and keeps the text count", async () => {
    const { source } = await serve();
    expect(await source.check()).toMatchObject({ ok: true, textMessages: 21 });
    const messages = await source.read(CHATS.marta, { limit: 30 });
    const media = messages.filter((m) => m.attachments);
    expect(media.map((m) => [m.uri.split("/msg/")[1], m.text, m.attachments!.map(({ name, size }) => ({ name, size }))])).toEqual([
      ["MD4", "", [{ name: "Survey.pdf", size: 2048 }]],
      ["MD3", "", [{ name: "clip-1.mp4", size: MEDIA_BYTES.mp4.length }]],
      ["MD2", "The garden", [{ name: "photo-1.jpg", size: MEDIA_BYTES.jpg.length }]],
      ["MD1", "", [{ name: "Lease draft.pdf", size: MEDIA_BYTES.pdf.length }]],
    ]);
    // M5 is an image row with no media item. It stays out.
    expect(messages.map((m) => m.uri)).not.toContain(`${CHATS.marta}/msg/M5`);
  });

  it("reads one file only for the matching chat, message and item", async () => {
    const { source } = await serve();
    const [md1] = (await source.read(CHATS.marta, { limit: 30 })).filter((m) => m.uri.endsWith("/MD1"));
    const item = md1!.attachments![0]!.item;
    const got = await source.attachment(md1!.uri, item, 1024);
    expect(got).toMatchObject({ name: "Lease draft.pdf", size: MEDIA_BYTES.pdf.length });
    expect(got && "data" in got && got.data.equals(MEDIA_BYTES.pdf)).toBe(true);
    expect(await source.attachment(`${CHATS.marta}/msg/MD2`, item, 1024)).toBeNull();
    expect(await source.attachment(`${CHATS.martaSilva}/msg/MD1`, item, 1024)).toBeNull();
    expect(await source.attachment(md1!.uri, 4, 1024)).toBeNull();
    expect(await source.attachment(md1!.uri, item, 4)).toEqual({ tooLarge: MEDIA_BYTES.pdf.length });
  });

  it("never reads a hidden chat or a path outside the WhatsApp folder", async () => {
    const { fixture, source } = await serve();
    expect(await source.attachment(`${CHATS.hidden}/msg/HD1`, 5, 1024)).toBeNull();
    writeFileSync(join(fixture.dir, "outside.pdf"), "fictional outside file");
    mkdirSync(join(fixture.dir, "Message", "Media", "x"), { recursive: true });
    symlinkSync("/etc/hosts", join(fixture.dir, "Message", "Media", "x", "link.pdf"));
    fixture.addMessage({ chat: "marta", id: "TR1", minutesAgo: 5, text: null, type: 8, media: { path: "../outside.pdf", title: "a.pdf", bytes: null } });
    fixture.addMessage({ chat: "marta", id: "TR2", minutesAgo: 4, text: null, type: 8, media: { path: "/etc/hosts", title: "b.pdf", bytes: null } });
    fixture.addMessage({ chat: "marta", id: "TR3", minutesAgo: 3, text: null, type: 8, media: { path: "Media/x/link.pdf", title: "c.pdf", bytes: null } });
    const messages = await source.read(CHATS.marta, { limit: 30 });
    for (const id of ["TR1", "TR2", "TR3"]) {
      const m = messages.find((x) => x.uri.endsWith(`/msg/${id}`))!;
      expect(await source.attachment(m.uri, m.attachments![0]!.item, 1024 * 1024)).toBeNull();
    }
  });
});

describe("WhatsApp attachments in the message flow", () => {
  it("one approval covers the messages and their files", async () => {
    const s = await setup();
    const approver = s.allow();
    const r = await s.app.messages.read(s.ctx("codex", approver), { chat: CHATS.marta, purpose });
    expect(approver.prompts).toHaveLength(1);
    expect(approver.prompts[0]!.question).toContain("Includes the attachments of returned messages");
    expect(files(r).map(({ name, type, size }) => ({ name, type, size }))).toEqual([
      { name: "Survey.pdf", type: "application/pdf", size: 2048 },
      { name: "clip-1.mp4", type: "video/mp4", size: MEDIA_BYTES.mp4.length },
      { name: "photo-1.jpg", type: "image/jpeg", size: MEDIA_BYTES.jpg.length },
      { name: "Lease draft.pdf", type: "application/pdf", size: MEDIA_BYTES.pdf.length },
    ]);
    // The reader's item ID stays inside Warden.
    expect(JSON.stringify(r)).not.toContain('"item"');
    for (const [name, bytes] of [["Lease draft.pdf", MEDIA_BYTES.pdf], ["photo-1.jpg", MEDIA_BYTES.jpg], ["clip-1.mp4", MEDIA_BYTES.mp4]] as const) {
      const got = await s.app.attachments.get(s.ctx(), handle(r, name));
      expect(got.status).toBe("ok");
      if (got.status === "ok") expect(got.data.equals(bytes)).toBe(true);
    }
    expect(approver.prompts).toHaveLength(1);
  });

  it("refuses a file over the size cap", async () => {
    const s = await setup("attachments: { max_bytes: 1024 }");
    const r = await s.app.messages.read(s.ctx("codex", s.allow()), { chat: CHATS.marta, purpose });
    expect(await s.app.attachments.get(s.ctx(), handle(r, "Survey.pdf"))).toEqual({ status: "too_large", size: 2048 });
    expect(s.app.audit.tail(1)[0]!.entry).toMatchObject({ tool: "get_attachment", status: "too_large", note: "too_large" });
  });

  it("the self-hosted profile keeps the handle shape and one limit for each source", async () => {
    const s = await setup();
    const r = await s.app.messages.read(s.ctx("codex", s.allow()), { chat: CHATS.marta, purpose });
    const row = s.app.db.prepare("SELECT type, size, locator FROM attachment_handles WHERE id = ?").get(handle(r, "Lease draft.pdf")) as { type: string; size: number; locator: string };
    expect(row).toMatchObject({ type: "application/pdf", size: MEDIA_BYTES.pdf.length });
    expect(Object.keys(JSON.parse(row.locator) as object).sort()).toEqual(["chat", "item", "message", "purposeFit"]);
    const { maxBytes } = s.app.attachments.limits;
    expect([s.app.attachments.maxBytesOf("whatsapp"), s.app.attachments.maxBytesOf("email")]).toEqual([maxBytes, maxBytes]);
    expect(await s.app.attachments.get(s.ctx(), handle(r, "Lease draft.pdf"))).not.toHaveProperty("maxBytes");
  });

  it("denied and unapproved requests expose no attachments", async () => {
    const s = await setup();
    const denied = await s.app.messages.read(s.ctx("codex", s.deny()), { chat: CHATS.marta, purpose });
    const pending = await s.app.messages.read(s.ctx("codex", new FakeApprover("elicitation")), { chat: CHATS.marta, purpose });
    expect(pending.pending).not.toBeNull();
    for (const r of [denied, pending]) {
      expect(r.chats).toEqual([]);
      expect(JSON.stringify(r)).not.toContain("Lease draft");
    }
    expect(handles(s.app)).toEqual({ n: 0 });
  });

  it("the approval reached later through check_request covers the files too", async () => {
    const s = await setup();
    const first = await s.app.messages.read(s.ctx("codex", new FakeApprover("elicitation")), { chat: CHATS.marta, purpose });
    const approver = s.allow();
    // A WhatsApp request resumes in the WhatsApp flow, so the result has the message shape.
    const r = (await s.app.lifecycle.resume(s.ctx("codex", approver), first.pending!.request_id)) as MessageResponse;
    expect(approver.prompts).toHaveLength(1);
    expect(await s.app.attachments.get(s.ctx(), handle(r, "Lease draft.pdf"))).toMatchObject({ status: "ok" });
    expect(approver.prompts).toHaveLength(1);
  });

  it("another agent, a guessed id and an expired id get nothing", async () => {
    const s = await setup();
    const r = await s.app.messages.read(s.ctx("codex", s.allow()), { chat: CHATS.marta, purpose });
    const id = handle(r, "Lease draft.pdf");
    expect(await s.app.attachments.get(s.ctx("other-agent"), id)).toEqual({ status: "not_available" });
    expect(await s.app.attachments.get(s.ctx(), `${id.slice(0, -1)}${id.endsWith("A") ? "B" : "A"}`)).toEqual({ status: "not_available" });
    s.advance(61);
    expect(await s.app.attachments.get(s.ctx(), id)).toEqual({ status: "not_available" });
  });

  it("a deny rule hides the chat and its files, also after delivery", async () => {
    const s = await setup();
    s.app.rules.setOwnerRule("codex", "whatsapp:*", "allow");
    s.app.rules.setOwnerRule("codex", CHATS.lawyer, "deny");
    const digest = await s.app.messages.digest(s.ctx(), { window: "7d", purpose });
    expect(digest.chats.map((c) => c.chat)).not.toContain(CHATS.lawyer);
    expect(JSON.stringify(digest)).not.toContain("Contract.pdf");
    expect(JSON.stringify(digest)).not.toContain("Hidden.pdf");
    const id = handle(digest, "Lease draft.pdf");
    expect(await s.app.attachments.get(s.ctx(), id)).toMatchObject({ status: "ok" });
    s.app.rules.setOwnerRule("codex", CHATS.marta, "deny");
    expect(await s.app.attachments.get(s.ctx(), id)).toEqual({ status: "not_available" });
  });
});

describe("get_attachment over MCP", () => {
  it("returns the approved file as an embedded resource", async () => {
    const s = await setup();
    const token = s.app.agents.add("claude-code").token;
    const http = await startHttp(s.app, s.config, { port: 0 });
    const client = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: { form: {} } } });
    let prompts = 0;
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      prompts++;
      const key = Object.keys((req.params as { requestedSchema: { properties: Record<string, unknown> } }).requestedSchema.properties)[0]!;
      return { action: "accept", content: { [key]: "allow_once" } } as never;
    });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const { tools } = await client.listTools();
      expect(tools.find((t) => t.name === "get_attachment")!.description).not.toContain("For WhatsApp");
      const read = await client.callTool({ name: "get_messages", arguments: { source: "whatsapp", chat: CHATS.marta, purpose } });
      expect(prompts).toBe(1);
      const r = read.structuredContent as unknown as MessageResponse;
      const id = handle(r, "Lease draft.pdf");
      const got = await client.callTool({ name: "get_attachment", arguments: { id } });
      expect(prompts).toBe(1);
      expect(got.structuredContent).toEqual({ status: "ok", untrusted: true, attachment: { name: "Lease draft.pdf", type: "application/pdf", size: MEDIA_BYTES.pdf.length },
        size: MEDIA_BYTES.pdf.length, max_bytes: 10 * 1024 * 1024 });
      const resource = (got.content as Array<{ type: string; resource?: { uri: string; mimeType: string; blob: string } }>).find((c) => c.type === "resource")!.resource!;
      expect(resource).toMatchObject({ uri: `warden://attachment/${id}`, mimeType: "application/pdf" });
      expect(Buffer.from(resource.blob, "base64").equals(MEDIA_BYTES.pdf)).toBe(true);
      const missing = await client.callTool({ name: "get_attachment", arguments: { id: "att_unknown" } });
      expect(missing.structuredContent).toMatchObject({ status: "not_available", attachment: null });
      expect(MESSAGE_QUERY_ITEM).toBeTruthy();
    } finally {
      await client.close().catch(() => {});
      await http.close();
    }
  });
});
