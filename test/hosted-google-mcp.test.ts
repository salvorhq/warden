/**
 * HAR-136: Warden Cloud (the hosted profile) reads Gmail, Calendar and Drive through Google's Workspace MCP servers. The
 * real hosted context runs against the fake Google. Its account row has the path "api", as the rows of Cloud today.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTenantContext, hostedCalendarMcpApi, hostedDriveMcpApi } from "../src/hosted-entry.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";
import { checkAccount } from "../src/messages/email/check.js";
import { makeApp } from "./helpers.js";
import { fakeGoogle, IDS, isTool } from "./helpers/fake-google-fetch.js";
import { ALL_SCOPES, hostedApp, hostedPorts, NOW } from "./helpers/hosted-app.js";

afterEach(() => vi.unstubAllGlobals());
const RANGE = { time_min: "2026-12-15T00:00:00Z", time_max: "2026-12-20T00:00:00Z" };
const FILE = `gdrive:file:${IDS.file}`;
type App = ReturnType<typeof hostedApp>;
const toolsOf = (h: App) => h.google.calls.map((u) => new URL(u)).filter((u) => u.pathname.startsWith("/mcp/")).map((u) => u.pathname.slice("/mcp/v1/".length));
const restOf = (h: App) => h.google.calls.map((u) => new URL(u)).filter((u) => !u.pathname.startsWith("/mcp/")).map((u) => u.pathname);
const search = (h: App) => h.app.messages.search(h.ctx(), { query: "plan", purpose: "find", source: "email" } as never) as Promise<{ status: string; chats: Array<{ messages: Array<{ text: string; from: string; attachments?: Array<{ id?: string; name: string }> }> }> }>;
const check = (h: App, accept = false) => checkAccount({ ...h.app.emailCheckDependencies, account: h.app.emailAccounts.get("work")!, accept });

describe("hosted Gmail", () => {
  it("a search of an account with the path api: MCP gives the threads, the names and the text; REST gives only the attachment (Gap #1)", async () => {
    const h = hostedApp();
    h.app.rules.setOwnerRule("*", "email:*", "allow");
    const r = await search(h);
    expect(r.status).toBe("ok");
    const message = r.chats[0]!.messages[0]!;
    expect(message.text).toContain(h.google.c.mailText);
    expect(message.from).toBe(`${h.google.c.peerName} <${h.google.c.peer}>`);
    expect(message.attachments).toEqual([expect.objectContaining({ id: expect.any(String), name: h.google.c.attachmentName })]);
    expect(new Set(toolsOf(h))).toEqual(new Set(["tools/list", "list_labels", "search_threads", "list_drafts", "get_message"]));
    expect(restOf(h)).toEqual([`/gmail/v1/users/me/messages/${IDS.message}`, `/gmail/v1/users/me/messages/${IDS.message}/attachments/${IDS.attachment}`]);
    expect(h.app.emailAccounts.get("work")!.path).toBe("api");
    expect((await h.app.attachments.get(h.ctx(), message.attachments![0]!.id!)).status).toBe("ok");
    expect(h.global).not.toHaveBeenCalled();
  });

  it("the message stays readable without a handle when the Gmail API fails", async () => {
    const google = fakeGoogle();
    const h = hostedApp({ google: { ...google, fetch: async (input, init) => String(input).startsWith("https://gmail.googleapis.com") ? new Response("{}", { status: 403 }) : google.fetch(input, init) } });
    h.app.rules.setOwnerRule("*", "email:*", "allow");
    const message = (await search(h)).chats[0]!.messages[0]!;
    expect(message.text).toContain(google.c.mailText);
    expect(message.attachments![0]).toMatchObject({ name: google.c.attachmentName });
    expect(message.attachments![0]!.id).toBeUndefined();
  });

  it("a thread, a message and a draft", async () => {
    const h = hostedApp();
    const row = h.app.emailAccounts.get("work")!;
    expect((await h.app.emailSource.thread(row, IDS.thread)).map((m) => m.id)).toEqual([IDS.message]);
    expect(await h.app.emailSource.threadOf(row, IDS.message)).toBe(IDS.thread);
    expect(await h.app.emailSource.body(row, "m99")).toBeNull();
    h.google.tool.answer = (tool) => {
      const draft = { id: "dr1", messageId: "m7", threadId: "t7", toRecipients: [h.google.c.peer], date: "2026-12-14T10:00:00Z", subject: "Draft", plaintextBody: "draft text" };
      const result = tool === "list_drafts" ? { drafts: [draft] } : tool === "get_draft" ? draft : undefined;
      return result && { content: [], structuredContent: result };
    };
    const found = await h.app.emailSource.collect(row, "plan", { withSpam: false });
    expect(found.messages.map((m) => [m.id, m.labelIds])).toContainEqual(["d-dr1", ["DRAFT"]]);
    expect(await h.app.emailSource.body(row, "d-dr1")).toMatchObject({ text: "draft text", attachments: [] });
    expect(restOf(h)).toEqual([]);
  });

  it("a draft that changes between the search and the read is not delivered", async () => {
    for (const edited of [false, true]) {
      const h = hostedApp();
      h.app.rules.setOwnerRule("*", "email:*", "allow");
      const draft = { id: "dr1", messageId: "m7", threadId: "t7", toRecipients: [h.google.c.peer], date: "2026-12-14T10:00:00Z" };
      h.google.tool.answer = (tool, args) => {
        const result = tool === "search_threads" ? {} : tool === "list_drafts" ? { drafts: [draft] }
          : tool === "get_draft" ? { ...draft, ...(edited && args.messageFormat === "FULL_CONTENT" ? { messageId: "m8", toRecipients: ["other@example.org"] } : {}), subject: "Draft", plaintextBody: "draft text" } : undefined;
        return result && { content: [], structuredContent: result };
      };
      const r = await search(h);
      expect([r.status, JSON.stringify(r).includes("draft text")]).toEqual(edited ? ["not_available", false] : ["ok", true]);
    }
  });

  it("the audit names the path that Warden used, not the path of the row", async () => {
    const h = hostedApp();
    h.app.rules.setOwnerRule("*", "email:*", "allow");
    await search(h);
    expect(h.app.emailAccounts.get("work")!.path).toBe("api");
    expect(h.app.audit.tail(1)[0]!.entry.args!.paths).toBe(JSON.stringify({ work: "mcp" }));
  });

  it("the account check reads the labels through MCP, accepts {} and makes no REST request", async () => {
    const h = hostedApp();
    expect((await check(h)).lines).toEqual(["work: ok: 1 labels."]);
    h.google.tool.answer = () => ({ content: [], structuredContent: {} });
    expect((await check(h)).lines).toEqual(["work: ok: 0 labels."]);
    expect([restOf(h), toolsOf(h)]).toEqual([[], ["tools/list", "list_labels", "tools/list", "list_labels"]]);
    expect(h.app.emailAccounts.get("work")!.tool_fingerprint).not.toBeNull();
  });

  it("a changed tool blocks Gmail also for a row with the path api, until the change is accepted", async () => {
    const h = hostedApp();
    await check(h);
    const pin = JSON.parse(h.app.emailAccounts.get("work")!.tool_fingerprint!) as { tools: Record<string, string> };
    pin.tools.search_threads = "changed";
    h.app.emailAccounts.setFingerprint("work", JSON.stringify(pin));
    expect((await check(h)).status).toBe("unavailable");
    expect([h.app.emailAccounts.get("work")!.tool_blocked, h.app.emailSource.available()]).toEqual([1, false]);
    // Calendar and Drive do not depend on the Gmail tools.
    expect([h.app.calendar.available(), h.app.drive.available()]).toEqual([true, true]);
    expect((await check(h, true)).status).toBe("ok");
    expect(h.app.emailSource.available()).toBe(true);
  });
});

describe("hosted Calendar", () => {
  it("lists calendars and events and reads one event, only through MCP", async () => {
    const h = hostedApp();
    h.app.rules.setOwnerRule("*", "gcal:*", "allow");
    const calendars = await h.app.calendar.listCalendars(h.ctx(), { purpose: "see" });
    expect(calendars.calendars).toEqual([expect.objectContaining({ id: IDS.calendar, name: h.google.c.calendarName, access: "unknown" })]);
    const events = await h.app.calendar.listEvents(h.ctx(), { calendar: IDS.calendar, ...RANGE, query: "plan", purpose: "see" });
    expect(events.events.map((e) => e.title)).toEqual([h.google.c.eventTitle]);
    const one = await h.app.calendar.getEvent(h.ctx(), { event: `gcal:event:${IDS.calendar}:${IDS.event}`, purpose: "see" });
    expect(one.events[0]).toMatchObject({ title: h.google.c.eventTitle, location: h.google.c.eventPlace });
    expect(restOf(h)).toEqual([]);
    expect(new Set(toolsOf(h))).toEqual(new Set(["list_calendars", "list_events", "get_event"]));
  });

  it("primary is the calendar with the address of the account", async () => {
    const h = hostedApp();
    h.app.rules.setOwnerRule("*", "gcal:*", "allow");
    h.google.tool.answer = (tool) => tool === "list_calendars" ? { content: [], structuredContent: { calendars: [{ id: h.google.c.owner, summary: "Me" }] } } : { content: [], structuredContent: {} };
    expect((await h.app.calendar.listEvents(h.ctx(), { ...RANGE, purpose: "see" })).status).toBe("ok");
    expect(new URL(h.google.calls.find((u) => isTool(u, "list_events"))!).searchParams.get("calendarId")).toBe(h.google.c.owner);
  });

  const WRITE = { scope: `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}` };
  const EVENT = { calendar: IDS.calendar, title: "New", start: "2026-12-17T10:00:00Z", end: "2026-12-17T11:00:00Z", purpose: "add" };

  it("a new event waits for the approval, and then goes to the REST API one time", async () => {
    const h = hostedApp(WRITE);
    const asked = await h.app.calendar.createEvent(h.ctx(), EVENT);
    expect([asked.created, h.google.writes]).toEqual([false, []]);
    h.app.owner.decide(asked.pending!.request_id, "allow_once");
    const done = await h.app.calendar.resume(h.ctx(), asked.pending!.request_id);
    expect([done.status, done.created, done.events[0]!.title]).toEqual(["ok", true, "New"]);
    expect(h.google.writes.map((w) => [w.method, w.url.pathname, w.body.summary])).toEqual([["POST", `/calendar/v3/calendars/${encodeURIComponent(IDS.calendar)}/events`, "New"]]);
    expect(h.global).not.toHaveBeenCalled();
  });

  it("a read-only calendar, a deny and a denied approval send no write", async () => {
    const reader = hostedApp(WRITE);
    reader.google.calendarRole.value = "reader";
    const r = await reader.app.calendar.createEvent(reader.ctx(), EVENT);
    expect([r.status, r.pending, reader.app.audit.tail(1)[0]!.entry.note]).toEqual(["not_available", null, "read_only_calendar"]);
    const denied = hostedApp(WRITE);
    denied.app.rules.setOwnerRule("*", `gcal:calendar:${IDS.calendar}`, "deny");
    expect((await denied.app.calendar.createEvent(denied.ctx(), EVENT)).status).toBe("not_available");
    const refused = hostedApp(WRITE);
    const asked = await refused.app.calendar.createEvent(refused.ctx(), EVENT);
    refused.app.owner.decide(asked.pending!.request_id, "deny");
    expect((await refused.app.calendar.resume(refused.ctx(), asked.pending!.request_id)).created).toBe(false);
    expect([reader, denied, refused].flatMap((h) => h.google.writes)).toEqual([]);
  });

  it("without the write scope a new event makes no Google call", async () => {
    const h = hostedApp({ scope: `${GMAIL_READONLY} ${CALENDAR_READONLY}` });
    expect((await h.app.calendar.createEvent(h.ctx(), EVENT)).status).toBe("not_available");
    expect(h.google.calls).toEqual([]);
  });
});

describe("hosted Drive", () => {
  it("searches, lists, reads and walks the folders, only through MCP", async () => {
    const h = hostedApp();
    // The rule is two folders above the file, so the parentId walk must find it (Gap #3b).
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.upper}`, "allow");
    const list = await h.app.drive.listFolder(h.ctx(), { folder: `gdrive:folder:${IDS.folder}`, purpose: "see" });
    expect(list.files).toEqual([expect.objectContaining({ id: IDS.file, name: h.google.c.fileName, owner: h.google.c.fileOwnerEmail })]);
    const read = await h.app.drive.readFile(h.ctx(), { file: FILE, purpose: "read" });
    expect(read.content!.text).toBe(h.google.c.fileText);
    await h.app.drive.search(h.ctx(), { query: "it's (new)", type: "pdf", purpose: "find" });
    const queries = h.google.calls.filter((u) => isTool(u, "search_files")).map((u) => new URL(u).searchParams.get("query"));
    expect(queries).toEqual([`parentId = '${IDS.folder}' and trashed = false`, "trashed = false and fullText contains 'it\\'s (new)' and mimeType = 'application/pdf'"]);
    expect(restOf(h)).toEqual([]);
    expect(h.global).not.toHaveBeenCalled();
  });

  it("a deny on a folder far above wins, and a chain that is too deep is denied", async () => {
    const h = hostedApp();
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "allow");
    expect((await h.app.drive.getFile(h.ctx(), { file: FILE, purpose: "read" })).status).toBe("ok");
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.root}`, "deny");
    expect((await h.app.drive.getFile(h.ctx(), { file: FILE, purpose: "read" })).status).toBe("not_available");

    const deep = hostedApp();
    deep.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "allow");
    for (let i = 0; i < 10; i++) deep.google.files[`up${i}`] = { id: `up${i}`, name: "Up", mimeType: "application/vnd.google-apps.folder", parents: [`up${i + 1}`], owners: [{ me: true }] };
    deep.google.files[IDS.folder]!.parents = ["up0"];
    expect((await deep.app.drive.getFile(deep.ctx(), { file: FILE, purpose: "read" })).status).toBe("not_available");
  });

  const FULL = { scope: `${GMAIL_READONLY} https://www.googleapis.com/auth/drive` };
  const states = (h: App) => (h.db.prepare("SELECT state FROM write_executions").all() as Array<{ state: string }>).map((x) => x.state);
  type Drive = App["app"]["drive"];
  const approve = async (h: App, work: ReturnType<Drive["updateFile"]>) => {
    const asked = await work;
    expect([asked.pending === null, h.google.writes]).toEqual([false, []]);
    h.app.owner.decide(asked.pending!.request_id, "allow_once");
    return h.app.drive.resume(h.ctx(), asked.pending!.request_id);
  };

  it.each([
    ["create", (d: Drive, h: App) => d.createFile(h.ctx(), { name: "Note", type: "file", content: "hello", folder: `gdrive:folder:${IDS.folder}`, purpose: "save" } as never), ["POST", "/upload/drive/v3/files"]],
    ["update", (d: Drive, h: App) => d.updateFile(h.ctx(), { file: FILE, name: "New name", purpose: "rename" }), ["PATCH", `/drive/v3/files/${IDS.file}`]],
    ["move", (d: Drive, h: App) => d.moveFile(h.ctx(), { file: FILE, folder: `gdrive:folder:${IDS.upper}`, purpose: "sort" }), ["PATCH", `/drive/v3/files/${IDS.file}`]],
  ] as const)("%s waits for the approval, and then goes to the REST API one time", async (_name, run, sent) => {
    const h = hostedApp(FULL);
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.upper}`, "ask");
    h.google.files[IDS.file]!.owners = [{ me: true }];
    const done = await approve(h, run(h.app.drive, h));
    expect(done.status).toBe("ok");
    expect(h.google.writes.map((w) => [w.method, w.url.pathname])).toEqual([[...sent]]);
    expect(states(h)).toEqual(["succeeded"]);
    // The reads around the write stay on MCP.
    expect(toolsOf(h)).toContain("get_file_metadata");
    expect(restOf(h).filter((p) => p === `/drive/v3/files/${IDS.file}`)).toHaveLength(sent[0] === "PATCH" ? 1 : 0);
  });

  it("a repeated create under an allow rule finds the first file and makes no second one", async () => {
    const h = hostedApp(FULL);
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "allow", "create");
    const create = () => h.app.drive.createFile(h.ctx(), { name: "Note", type: "file", content: "hello", folder: `gdrive:folder:${IDS.folder}`, purpose: "save" } as never);
    const first = await create();
    expect(first.status).toBe("ok");
    expect((await create()).files[0]!.id).toBe(first.files[0]!.id);
    expect(h.google.writes).toHaveLength(1);
  });

  it("the read-only scope, a deny and a file in the trash send no write (Gap #3a)", async () => {
    const rename = (h: App) => h.app.drive.updateFile(h.ctx(), { file: FILE, name: "New name", purpose: "rename" });
    const readOnly = hostedApp();
    const denied = hostedApp(FULL);
    denied.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "deny");
    const trashed = hostedApp(FULL);
    for (const h of [readOnly, trashed]) h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    for (const h of [readOnly, denied]) expect((await rename(h)).status).toBe("not_available");
    const asked = await rename(trashed);
    trashed.google.files[IDS.file]!.trashed = true;
    trashed.app.owner.decide(asked.pending!.request_id, "allow_once");
    expect((await trashed.app.drive.resume(trashed.ctx(), asked.pending!.request_id)).status).toBe("not_available");
    expect([readOnly, denied, trashed].flatMap((h) => h.google.writes)).toEqual([]);
  });
});

describe("hosted: an approval question of Google, and the one transport", () => {
  it("every read ends without data when Google asks for an approval (Gap #4)", async () => {
    const h = hostedApp();
    for (const uri of ["email:*", "gcal:*", `gdrive:folder:${IDS.folder}`]) h.app.rules.setOwnerRule("*", uri, "allow");
    expect((await check(h)).status).toBe("ok");
    h.google.tool.answer = () => ({ resultType: "input_required", inputRequests: { approval_choice: {} }, requestState: "s" });
    const answers = [await search(h), await h.app.calendar.listEvents(h.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "see" }), await h.app.drive.getFile(h.ctx(), { file: FILE, purpose: "see" })];
    expect(answers.map((a) => a.status)).toEqual(["not_available", "not_available", "not_available"]);
    expect(h.app.audit.tail(3).map((r) => r.entry.note)).toEqual(["source_unavailable", "source_unavailable", "source_unavailable"]);
    // The readiness check failed too, so Gmail is unavailable. It is not a sign-in problem: Calendar and Drive stay on.
    expect(h.app.emailAccounts.get("work")!.status).toBe("unavailable");
    expect([h.app.calendar.available(), h.app.drive.available()]).toEqual([true, true]);
  });

  it("the factories refuse to build without fetchImpl", () => {
    const o = { url: "https://calendarmcp.googleapis.com/mcp/v1", account: "work", address: "a@example.com", bearer: async () => "t", refresh: async () => {} };
    expect(() => hostedCalendarMcpApi(o as never)).toThrow("hostedCalendarMcpApi needs fetchImpl");
    expect(() => hostedDriveMcpApi(o as never)).toThrow("hostedDriveMcpApi needs fetchImpl");
  });

  it("every HTTP request goes to one of the three MCP servers through googleFetch, also the handshake", async () => {
    const google = fakeGoogle();
    const hosts = new Set<string>();
    const h = hostedApp({ google: { ...google, fetch: async (input, init) => { hosts.add(`${new URL(String(input)).host}${new URL(String(input)).pathname}`); return google.fetch(input, init); } } });
    google.mail.parts.length = 0;
    for (const uri of ["email:*", "gcal:*", `gdrive:folder:${IDS.folder}`]) h.app.rules.setOwnerRule("*", uri, "allow");
    expect((await search(h)).status).toBe("ok");
    expect((await h.app.calendar.listCalendars(h.ctx(), { purpose: "see" })).status).toBe("ok");
    expect((await h.app.drive.getFile(h.ctx(), { file: FILE, purpose: "see" })).status).toBe("ok");
    expect([...hosts].sort()).toEqual(["calendarmcp.googleapis.com/mcp/v1", "drivemcp.googleapis.com/mcp/v1", "gmailmcp.googleapis.com/mcp/v1"]);
    expect(h.global).not.toHaveBeenCalled();
  });

  it("options.calendarApiFor and options.driveApiFor still replace the clients", async () => {
    const google = fakeGoogle();
    const calendars = vi.fn(async () => []); const get = vi.fn(async () => null);
    const base = hostedApp();
    const app = createTenantContext({ ...hostedPorts(base.tokens), db: base.db }, { googleFetch: google.fetch, watch: false, calendarApiFor: () => ({ calendars }) as never, driveApiFor: () => ({ get }) as never });
    const ctx = base.ctx();
    await app.calendar.listEvents(ctx, { calendar: IDS.calendar, ...RANGE, purpose: "see" });
    await app.drive.getFile(ctx, { file: FILE, purpose: "see" });
    expect([calendars.mock.calls.length, get.mock.calls.length, google.calls.length]).toEqual([1, 1, 0]);
  });

  it("self-hosted keeps the REST APIs and the path of the row", async () => {
    const google = fakeGoogle();
    vi.stubGlobal("fetch", google.fetch);
    const app = makeApp({}, () => NOW);
    app.emailAccounts.add("work", google.c.owner, "api");
    app.googleTokens.save("work", { access_token: "at-fictional-local", refresh_token: "rt", expires_at: Date.now() + 3_600_000, scope: ALL_SCOPES });
    const row = app.emailAccounts.get("work")!;
    expect((await checkAccount({ ...app.emailCheckDependencies, account: row, accept: false })).status).toBe("ok");
    await app.emailSource.collect(app.emailAccounts.get("work")!, "plan", { withSpam: true });
    await app.calendar.ownerCalendars();
    await app.drive.ownerFolders();
    expect(google.calls.length).toBeGreaterThan(3);
    expect(google.calls.filter((u) => new URL(u).pathname.startsWith("/mcp/"))).toEqual([]);
  });
});
