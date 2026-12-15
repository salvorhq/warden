import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { startFunnelProxy } from "../../src/funnel-proxy.js";
import { startHttp } from "../../src/http.js";
import { GmailApiAdapter } from "../../src/messages/email/gmail-api.js";
import { ALL_BYTES, DOCX_BYTES, PDF_BYTES, sha256 } from "../fixtures/binary.js";
import { MAILBOX, OWNER, type FixtureMessage as MailMessage } from "../fixtures/mailbox.js";
import { buildWhatsAppFixture, CHATS, type FixtureMessage as ChatMessage } from "../fixtures/whatsapp.js";
import { makeApp, testConfig } from "../helpers.js";
import { startFakeGmail } from "../helpers/fake-gmail.js";
import { startTestReader } from "../helpers/reader.js";

/** Fictional binary files. Each test fetches them byte for byte through the MCP tool. */
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const FILES = [
  { name: "Byte table.pdf", type: "application/pdf", bytes: ALL_BYTES },
  { name: "Lease terms.docx", type: DOCX, bytes: DOCX_BYTES },
  { name: "Survey.pdf", type: "application/pdf", bytes: PDF_BYTES },
];
const purpose = "Review the fictional lease papers";

const MEDIA: ChatMessage[] = FILES.map((f, i) => ({ chat: "marta", id: `BIN${i}`, minutesAgo: 6 - i, text: null, type: 8,
  media: { path: `Media/447700900001@s.whatsapp.net/bin/${i}/${f.name}`, title: f.name, size: f.bytes.length, bytes: f.bytes } }));
const MAIL: MailMessage[] = [...MAILBOX, { account: "personal", id: "b1", threadId: "bt1", from: '"Rita Example" <rita@agency.example>',
  to: [OWNER.personal], cc: [], date: "2026-10-13T14:00:00Z", subject: "Lease papers", text: "Here are the papers.", labels: ["INBOX"],
  attachments: FILES.map((f) => ({ name: f.name, type: f.type, size: f.bytes.length, bytes: f.bytes })) }];

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

async function serve() {
  const fake = await startFakeGmail({ mailbox: MAIL });
  closers.push(() => fake.close());
  const fixture = buildWhatsAppFixture();
  for (const m of MEDIA) fixture.addMessage(m);
  const reader = await startTestReader(fixture.path);
  const app = makeApp({}, undefined, {
    messageSource: reader.source,
    emailCheckDependencies: {
      tokens: { load: () => ({ access_token: "fixture", refresh_token: "r", expires_at: Date.now() + 3_600_000, scope: "https://www.googleapis.com/auth/gmail.readonly" }),
        fresh: async (id) => fake.tokenFor(id as "personal") },
      upstreamFor: () => { throw new Error("The api path needs no Gmail MCP."); },
      labelsCount: async () => 0,
    },
    emailAdapterFor: (a) => new GmailApiAdapter({ base: fake.restBase, bearer: async () => fake.tokenFor(a.id as "personal"), refresh: async () => {} }),
  });
  closers.push(() => app.close());
  app.emailAccounts.add("personal", OWNER.personal, "api");
  const agent = app.agents.add("claude-code");
  const owner = app.agents.add("owner-agent", { approvalMode: "owner" });
  const native = app.agents.add("native-agent", { approvalMode: "native", chatApproval: true });
  const http = await startHttp(app, testConfig(), { port: 0 });
  closers.push(() => http.close());
  return { app, http, token: agent.token, ownerToken: owner.token, nativeToken: native.token };
}

async function connect(url: string, token: string, opts: { elicit?: boolean; origin?: string } = {}) {
  const client = new Client({ name: "binary-test", version: "1" }, { capabilities: opts.elicit ? { elicitation: { form: {} } } : {} });
  if (opts.elicit) client.setRequestHandler(ElicitRequestSchema, async (req) => {
    const key = Object.keys((req.params as { requestedSchema: { properties: Record<string, unknown> } }).requestedSchema.properties)[0]!;
    return { action: "accept", content: { [key]: "allow_once" } } as never;
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: {
    Authorization: `Bearer ${token}`, ...(opts.origin ? { Origin: opts.origin } : {}) } } }));
  closers.push(() => client.close().catch(() => {}));
  return client;
}

type Attachment = { id?: string; name: string };
const handles = (r: { chats: Array<{ messages: Array<{ attachments?: Attachment[] }> }> }) =>
  new Map(r.chats.flatMap((c) => c.messages.flatMap((m) => m.attachments ?? [])).map((a) => [a.name, a.id!]));

/** The tool must return a JSON header and an embedded resource that decodes to the exact bytes. */
async function expectExact(client: Client, ids: Map<string, string>) {
  for (const file of FILES) {
    const id = ids.get(file.name);
    expect(id, file.name).toMatch(/^att_/);
    const got = await client.callTool({ name: "get_attachment", arguments: { id } });
    expect(got.structuredContent).toMatchObject({ status: "ok", attachment: { name: file.name, type: file.type, size: file.bytes.length } });
    const content = got.content as Array<{ type: string; text?: string; resource?: { uri: string; mimeType: string; blob?: string; text?: string } }>;
    expect(content.map((c) => c.type)).toEqual(["text", "resource"]);
    expect(JSON.parse(content[0]!.text!)).toEqual(got.structuredContent);
    // The header is metadata only. No byte of the file is in it.
    expect(content[0]!.text!).not.toContain("�");
    const resource = content[1]!.resource!;
    expect(resource).toEqual({ uri: `warden://attachment/${id}`, mimeType: file.type, blob: expect.any(String) });
    expect(resource.blob).toMatch(/^[A-Za-z0-9+/]*={0,2}$/);
    const decoded = Buffer.from(resource.blob!, "base64");
    expect(decoded.length, file.name).toBe(file.bytes.length);
    expect(sha256(decoded), file.name).toBe(sha256(file.bytes));
  }
}

describe("get_attachment returns binary files byte for byte", () => {
  it("covers all byte values and real .docx and .pdf structure in the fixtures", () => {
    expect(new Set(ALL_BYTES).size).toBe(256);
    expect(DOCX_BYTES.subarray(0, 4).equals(Buffer.from("PK\x03\x04", "latin1"))).toBe(true);
    expect(PDF_BYTES.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    for (const f of FILES) expect(f.bytes.some((b) => b > 0x7f), f.name).toBe(true);
  });

  it("WhatsApp files over MCP", async () => {
    const s = await serve();
    const client = await connect(s.http.urls[0]!, s.token, { elicit: true });
    const read = await client.callTool({ name: "get_messages", arguments: { source: "whatsapp", chat: CHATS.marta, purpose } });
    await expectExact(client, handles(read.structuredContent as never));
  });

  it("Gmail files over MCP", async () => {
    const s = await serve();
    const client = await connect(s.http.urls[0]!, s.token, { elicit: true });
    const read = await client.callTool({ name: "get_messages", arguments: { source: "email", chat: "rita@agency.example", purpose } });
    await expectExact(client, handles(read.structuredContent as never));
  });

  it("WhatsApp and Gmail files after an owner approval and check_request", async () => {
    const s = await serve();
    const client = await connect(s.http.urls[0]!, s.ownerToken);
    for (const args of [{ source: "whatsapp", chat: CHATS.marta }, { source: "email", chat: "rita@agency.example" }]) {
      const first = await client.callTool({ name: "get_messages", arguments: { ...args, purpose } });
      const pending = (first.structuredContent as { pending: { request_id: string } | null }).pending;
      expect(pending, args.source).not.toBeNull();
      s.app.owner.decide(pending!.request_id, "allow_once");
      const resumed = await client.callTool({ name: "check_request", arguments: { request_id: pending!.request_id } });
      await expectExact(client, handles(resumed.structuredContent as never));
    }
  });

  it("WhatsApp and Gmail files after a native approval through approve_request", async () => {
    const s = await serve();
    const client = await connect(s.http.urls[0]!, s.nativeToken);
    for (const args of [{ source: "whatsapp", chat: CHATS.marta }, { source: "email", chat: "rita@agency.example" }]) {
      const first = await client.callTool({ name: "get_messages", arguments: { ...args, purpose } });
      const pending = (first.structuredContent as { pending: { request_id: string } | null }).pending;
      expect(pending, args.source).not.toBeNull();
      const resumed = await client.callTool({ name: "approve_request", arguments: { request_id: pending!.request_id, decision: "allow_once" } });
      await expectExact(client, handles(resumed.structuredContent as never));
    }
  });

  it("WhatsApp and Gmail files through the funnel proxy", async () => {
    const s = await serve();
    const token = randomBytes(32).toString("hex");
    const origin = "https://warden.example:10000";
    const proxy = await startFunnelProxy({ port: 0, upstreamPort: s.http.ports[0]!, publicOrigin: origin, token, upstreamToken: s.token });
    closers.push(() => proxy.close());
    const client = await connect(`http://127.0.0.1:${proxy.port}/mcp`, token, { elicit: true, origin });
    for (const args of [{ source: "whatsapp", chat: CHATS.marta }, { source: "email", chat: "rita@agency.example" }]) {
      const read = await client.callTool({ name: "get_messages", arguments: { ...args, purpose } });
      await expectExact(client, handles(read.structuredContent as never));
    }
  });
});

type TextItem = { type: string; text?: string };

/** base64_text returns the header and the bytes as text items, with no resource item. */
async function expectExactText(client: Client, ids: Map<string, string>) {
  for (const file of FILES) {
    const id = ids.get(file.name);
    expect(id, file.name).toMatch(/^att_/);
    const got = await client.callTool({ name: "get_attachment", arguments: { id, encoding: "base64_text" } });
    expect(got.isError, file.name).toBeFalsy();
    expect(got.structuredContent).toEqual({ status: "ok", untrusted: true, attachment: { name: file.name, type: file.type, size: file.bytes.length },
      size: file.bytes.length, max_bytes: expect.any(Number) });
    const content = got.content as TextItem[];
    expect(content.map((c) => c.type)).toEqual(["text", "text"]);
    expect(JSON.parse(content[0]!.text!)).toEqual(got.structuredContent);
    const body = JSON.parse(content[1]!.text!) as { name: string; mimeType: string; size: number; encoding: string; data: string };
    expect(Object.keys(body).sort()).toEqual(["data", "encoding", "mimeType", "name", "size"]);
    expect(body).toMatchObject({ name: file.name, mimeType: file.type, size: file.bytes.length, encoding: "base64" });
    expect(body.data).toMatch(/^[A-Za-z0-9+/]*={0,2}$/);
    const decoded = Buffer.from(body.data, "base64");
    expect(decoded.length, file.name).toBe(file.bytes.length);
    expect(sha256(decoded), file.name).toBe(sha256(file.bytes));
  }
}

describe("get_attachment with encoding base64_text", () => {
  it("documents the argument and accepts only base64_text", async () => {
    const s = await serve();
    const client = await connect(s.http.urls[0]!, s.token);
    const tool = (await client.listTools()).tools.find((t) => t.name === "get_attachment")!;
    expect(tool.description).toContain("base64_text");
    expect(tool.inputSchema.properties).toHaveProperty("encoding");
    expect(tool.inputSchema.required ?? []).not.toContain("encoding");
  });

  it("WhatsApp and Gmail files byte for byte, and the default response is unchanged", async () => {
    const s = await serve();
    const client = await connect(s.http.urls[0]!, s.token, { elicit: true });
    for (const args of [{ source: "whatsapp", chat: CHATS.marta }, { source: "email", chat: "rita@agency.example" }]) {
      const read = await client.callTool({ name: "get_messages", arguments: { ...args, purpose } });
      const ids = handles(read.structuredContent as never);
      await expectExactText(client, ids);
      // The same id still gives the embedded resource without the argument.
      await expectExact(client, ids);
      // Both encodings write the same audit entries.
      const entries = s.app.audit.tail(6).map((t) => ({ ...t.entry, ts: null }));
      expect(entries.every((e) => e.tool === "get_attachment" && e.note === "returned")).toBe(true);
      expect(entries.slice(0, 3)).toEqual(entries.slice(3));
    }
  });

  it("WhatsApp and Gmail files after an owner approval and check_request", async () => {
    const s = await serve();
    const client = await connect(s.http.urls[0]!, s.ownerToken);
    for (const args of [{ source: "whatsapp", chat: CHATS.marta }, { source: "email", chat: "rita@agency.example" }]) {
      const first = await client.callTool({ name: "get_messages", arguments: { ...args, purpose } });
      const pending = (first.structuredContent as { pending: { request_id: string } | null }).pending;
      expect(pending, args.source).not.toBeNull();
      s.app.owner.decide(pending!.request_id, "allow_once");
      const resumed = await client.callTool({ name: "check_request", arguments: { request_id: pending!.request_id } });
      await expectExactText(client, handles(resumed.structuredContent as never));
    }
  });

  it("an unknown id gives not_available with no bytes, as without the argument", async () => {
    const s = await serve();
    const client = await connect(s.http.urls[0]!, s.token);
    const got = await client.callTool({ name: "get_attachment", arguments: { id: "att_unknown", encoding: "base64_text" } });
    expect(got.structuredContent).toMatchObject({ status: "not_available", attachment: null });
    expect((got.content as TextItem[]).map((c) => c.type)).toEqual(["text"]);
  });

  it("rejects any other encoding in input validation", async () => {
    const s = await serve();
    const client = await connect(s.http.urls[0]!, s.token, { elicit: true });
    const read = await client.callTool({ name: "get_messages", arguments: { source: "whatsapp", chat: CHATS.marta, purpose } });
    const id = handles(read.structuredContent as never).get(FILES[0]!.name);
    for (const encoding of ["base64", "BASE64_TEXT", "utf8", "", 1]) {
      const got = await client.callTool({ name: "get_attachment", arguments: { id, encoding } })
        .catch((error: Error) => ({ isError: true, content: [{ type: "text", text: error.message }] }));
      expect(got.isError, String(encoding)).toBe(true);
      const text = (got.content as TextItem[]).map((c) => c.text ?? "").join(" ");
      expect(text, String(encoding)).toMatch(/encoding/);
      expect(text, String(encoding)).toMatch(/base64_text/);
      expect(text).not.toMatch(/"data"/);
    }
  });
});
