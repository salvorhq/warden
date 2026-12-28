import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
 * HAR-125. A write does not hold the call: a client with a short timeout would lose the request ID and try again.
 */
type Reply = { status: string; message: string | null; pending: { request_id: string; message: string } | null };
const CONFIG = "sync_wait_seconds: 20\nprompt_wait_seconds: 20";
const DECLINE: ElicitResult = { action: "decline" };

const WRITES: Array<[tool: string, args: Record<string, unknown>]> = [
  ["gcal_create_event", { title: "Fictional call", start: "2026-10-20T12:00:00Z", end: "2026-10-20T12:30:00Z" }],
  ["gcal_update_event", { event: uri("team"), title: "New title" }],
  ["gcal_delete_event", { event: uri("team") }],
  ["gcal_respond_event", { event: uri("invite"), response: "accepted" }],
  ["gdrive_create_file", { name: "Plan", type: "document", content: "# Plan" }],
  ["gdrive_upload_file", { name: "a.pdf", mime_type: "application/pdf", data_base64: Buffer.from("%PDF").toString("base64") }],
  ["gdrive_update_file", { file: "gdrive:file:txtNotes", name: "renamed.txt" }],
  ["gdrive_move_file", { file: "gdrive:file:pdfScan", folder: "gdrive:folder:fldFinance" }],
  ["gdrive_trash_file", { file: file$("budget") }],
  ["gdrive_trash_file", { file: folder$("finance") }],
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

describe.each(WRITES)("%s %o", (tool, input) => {
  const args = { ...input, purpose: "A fictional change" };

  /** The call must come back long before the timeout of a client. sync_wait_seconds is 20 here. */
  const quick = async <T>(work: Promise<T>): Promise<T> => {
    const started = Date.now();
    const r = await work;
    expect(Date.now() - started).toBeLessThan(5_000);
    return r;
  };

  it.each([
    ["a former native agent, whose client declines forms", former, async () => DECLINE],
    ["a new agent, whose client has no forms", fresh, null],
    ["a new agent, whose client shows forms", fresh, () => new Promise<ElicitResult>(() => undefined)],
  ] as const)("%s: the call returns the pending request at once, and only the owner approves it, one time", async (_name, make, answer) => {
    const c = await connect(make(), answer);
    const first = await quick(c.call(tool, args));
    expect(first).toMatchObject({ status: "ok", pending: { request_id: expect.stringMatching(/^req_/), message: expect.stringContaining("check_request") } });
    const id = first.pending!.request_id;
    expect(first.pending!.message).toContain(`warden approval show ${id}`);
    expect(await quick(c.call("check_request", { request_id: id }))).toMatchObject({ status: "ok", pending: { request_id: id } });
    // The same call again asks the owner nothing new, also with other words for the purpose.
    expect((await quick(c.call(tool, args))).pending!.request_id).toBe(id);
    expect((await quick(c.call(tool, { ...args, purpose: "The same change, in other words" }))).pending!.request_id).toBe(id);
    expect(app.owner.list().map((r) => r.id)).toEqual([id]);
    expect((await c.approve(id)).message).toContain("needs the owner's own answer");
    expect([state(id), written(), c.forms()]).toEqual(["pending", 0, 0]);
    expect(app.audit.tail(20).map((row) => row.entry.note)).not.toContain("operation_failed");
    app.owner.decide(id, "allow_once");
    expect(await c.call("check_request", { request_id: id })).toMatchObject({ status: "ok", pending: null });
    expect([state(id), written()]).toEqual(["delivered", 1]);
    await c.call("check_request", { request_id: id });
    await c.approve(id);
    expect([written(), c.forms()]).toEqual([1, 0]);
    // A retry of the call itself, after the change. A target that is gone, such as a deleted event, gives a refusal.
    expect((await quick(c.call(tool, args))).pending).toBeNull();
    expect([written(), app.owner.list()]).toEqual([1, []]);
  });

  it("a retry in another session after the approval makes the change one time", async () => {
    const token = fresh();
    const [one, two] = [await connect(token, null), await connect(token, null)];
    const id = (await one.call(tool, args)).pending!.request_id;
    app.owner.decide(id, "allow_once");
    await Promise.all([one.call(tool, args), two.call(tool, args), two.call("check_request", { request_id: id })]);
    expect([state(id), written(), app.owner.list()]).toEqual(["delivered", 1, []]);
  });
});
