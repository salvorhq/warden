import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE, DRIVE_READONLY, GMAIL_MODIFY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { startHttp } from "../../src/http.js";
import { makeApp, testConfig } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";
import { FakeGoogle, uri } from "../helpers/fake-calendar-edit.js";
import { FakeDriveApi } from "../helpers/fake-drive.js";
import { FakeGoogleDrive, file$, folder$, KIM } from "../helpers/fake-drive-edit.js";
import { FakeMailbox } from "../helpers/fake-gmail-write.js";
import { MemoryNotionSource, WIKI } from "../helpers/fake-notion.js";

/**
 * HAR-116. Chat approval is on by default, and it covers reads only. Each write tool of each connected service must stay off that
 * path, for an agent that had the native mode and for a new agent, over the real MCP transport.
 */
type Reply = { status: string; message: string | null; pending: { message: string } | null };
const CONFIG = "sync_wait_seconds: 20\nprompt_wait_seconds: 20";
const DECLINE: ElicitResult = { action: "decline" };

/** `ownerOnly`: Warden never sends a form for it. */
const WRITES: Array<[tool: string, args: Record<string, unknown>, ownerOnly?: true]> = [
  ["gcal_create_event", { title: "Fictional call", start: "2026-10-20T12:00:00Z", end: "2026-10-20T12:30:00Z" }],
  ["gcal_update_event", { event: uri("team"), title: "New title" }],
  ["gcal_delete_event", { event: uri("team") }],
  ["gcal_respond_event", { event: uri("invite"), response: "accepted" }],
  ["gdrive_create_file", { name: "Plan", type: "document", content: "# Plan" }],
  ["gdrive_upload_file", { name: "a.pdf", mime_type: "application/pdf", data_base64: Buffer.from("%PDF").toString("base64") }],
  ["gdrive_update_file", { file: "gdrive:file:txtNotes", name: "renamed.txt" }],
  ["gdrive_move_file", { file: "gdrive:file:pdfScan", folder: "gdrive:folder:fldFinance" }],
  ["gdrive_trash_file", { file: file$("budget") }],
  ["gdrive_trash_file", { file: folder$("finance") }, true],
  ["gdrive_restore_file", { file: file$("old") }],
  ["gdrive_copy_file", { file: file$("budget"), folder: folder$("private"), name: "Budget copy" }],
  ["gdrive_share_file", { file: file$("budget"), email: KIM, role: "reader" }],
  ["gmail_create_draft", { to: [KIM], subject: "New", body: "Body" }],
  ["gmail_send_message", { to: [KIM], subject: "Hello", body: "Body" }],
  ["gmail_trash_message", { messageId: "msg1" }],
  ["notion_create_comment", { id: WIKI, text: "Fictional comment" }],
];

let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
/** The number of changes that reached a service. */
let written: () => number;
const clients: Client[] = [];

beforeEach(async () => {
  const [newEvents, events, files, driveEdits, mail, notion] = [new FakeCalendarApi(), new FakeGoogle(), new FakeDriveApi(), new FakeGoogleDrive(), new FakeMailbox(), new MemoryNotionSource()];
  const googleFetch: typeof fetch = (input, init) => {
    const { pathname } = new URL(String(input instanceof Request ? input.url : input));
    return (pathname.includes("/users/me") ? mail : pathname.includes("/drive/") ? driveEdits : events).fetch(input, init);
  };
  written = () => newEvents.inserted.length + events.writes.length + files.created.length + files.updated.length + driveEdits.writes.length +
    mail.calls.filter((c) => c.method !== "GET").length + notion.writes.length;
  app = makeApp({}, undefined, { calendarApiFor: () => newEvents, driveApiFor: () => files, notionSource: notion, googleFetch }, CONFIG);
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-x", refresh_token: "rt-x", expires_at: Date.now() + 86_400_000,
    scope: [GMAIL_READONLY, GMAIL_MODIFY, CALENDAR_READONLY, CALENDAR_EVENTS, DRIVE_READONLY, DRIVE].join(" ") });
  app.rules.setOwnerRule("*", "gdrive:*", "ask", "*");
  // A new draft asks only with a rule.
  app.rules.setOwnerRule("*", "email:*", "ask", "create");
  http = await startHttp(app, testConfig(CONFIG), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
});

/** `answer: null`: a client with no forms. */
async function connect(token: string, answer: (() => Promise<ElicitResult>) | null) {
  const client = new Client({ name: "fictional-client", version: "1" }, { capabilities: answer ? { elicitation: { form: {} } } : {} });
  let forms = 0;
  if (answer) client.setRequestHandler(ElicitRequestSchema, async () => { forms++; return answer(); });
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
    return r.structuredContent as unknown as Reply;
  };
  return { call, forms: () => forms, approve: (id: string) => call("approve_request", { request_id: id, decision: "allow_once" }) };
}
/** The row that an older version wrote for an agent with native approval. */
function former(): string {
  const { token } = app.agents.add("bot");
  app.db.prepare("UPDATE agents SET native_approval = 1, chat_approval = 1 WHERE id = ?").run("bot");
  return token;
}
const fresh = () => app.agents.add("bot").token;
const state = (id: string) => app.pending.get(id)!.items[0]!.state;
const requestId = () => vi.waitFor(() => {
  const row = app.db.prepare("SELECT id FROM pending_requests").get() as { id: string } | undefined;
  expect(row).toBeDefined();
  return row!.id;
}, { timeout: 5_000 });

describe.each(WRITES)("%s %o", (tool, input, ownerOnly) => {
  const args = { ...input, purpose: "A fictional change" };

  it.each([
    ["a former native agent, whose client declines forms", former, async () => DECLINE],
    ["a new agent, whose client has no forms", fresh, null],
  ] as const)("%s: approve_request does not approve it, and the call waits for the owner", async (_name, make, answer) => {
    const c = await connect(make(), answer);
    let ended = false;
    const open = c.call(tool, args).finally(() => { ended = true; });
    const id = await requestId();
    expect((await c.approve(id)).message).toContain("needs the owner's own answer");
    // The call did not end early with a question for the chat.
    expect([state(id), written(), c.forms(), ended]).toEqual(["pending", 0, 0, false]);
    app.owner.decide(id, "allow_once");
    expect(await open).toMatchObject({ status: "ok", pending: null });
    expect([state(id), written()]).toEqual(["delivered", 1]);
    await c.approve(id);
    expect(written()).toBe(1);
  });

  it("a new agent, whose client shows forms: approve_request does not approve it, and a declined form denies it", async () => {
    let close!: (answer: ElicitResult) => void;
    const held = new Promise<ElicitResult>((resolve) => { close = resolve; });
    const c = await connect(fresh(), () => held);
    const open = c.call(tool, args);
    const id = await requestId();
    if (!ownerOnly) await vi.waitFor(() => expect(c.forms()).toBe(1), { timeout: 5_000 });
    expect((await c.approve(id)).message).toContain("needs the owner's own answer");
    expect([state(id), written()]).toEqual(["pending", 0]);
    if (ownerOnly) app.owner.decide(id, "deny"); else close(DECLINE);
    expect((await open).pending).toBeNull();
    await c.approve(id);
    expect([state(id), written(), c.forms()]).toEqual(["denied", 0, ownerOnly ? 0 : 1]);
  });
});
