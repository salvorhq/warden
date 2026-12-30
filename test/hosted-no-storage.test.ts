/**
 * Hosted Warden keeps no upstream data (review B1, B2, M11). These tests run the real Calendar, Drive and Gmail flows of
 * a hosted context against a fake Google (AppOptions.googleFetch), with a canary in every upstream field. Each scenario
 * goes to a pending request, to the owner's approval and to the delivery. Then every table of the database is read
 * (sqlite_master, all rows, all columns) together with the answers to the agent.
 *
 * Each scenario has a guard: it proves that the flow reached the pending request and the delivery, so an empty
 * finding cannot come from a flow that stopped early. The same scenarios in the self-hosted profile still store what
 * they stored before (a compatibility pin).
 *
 * Mirrors the marker cases of the hosted repo (packages/edge/test/core-markers.test.ts): a Calendar events call, a
 * Drive file call, and a Gmail search with an attachment that the owner approves and the agent fetches.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachmentStore, createTenantContext, HOSTED_EMAIL_LOCATOR_KEYS, HOSTED_OPERATION_FORMAT, hostedCalendarApi, hostedDriveApi, hostedGmailAdapter,
  NO_CONNECTION_ID_MESSAGE, UNAVAILABLE_ATTACHMENT_TEXT, type AttachmentHandleStore, type AttachmentText, type HandleInput } from "../src/hosted-entry.js";
import { GMAIL_READONLY } from "../src/google/oauth.js";
import { HOSTED_PARTICIPANT } from "../src/messages/email/flow.js";
import { CALENDAR_REQUEST_ITEM } from "../src/messages/types.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { fakeGoogle, GOOGLE_HOSTS, IDS, isTool, type FakeGoogle } from "./helpers/fake-google-fetch.js";
import { ALL_SCOPES as ALL, hostedApp as hosted, hostedPorts, NOW, refuseGlobalFetch, upstream, type HostedOptions } from "./helpers/hosted-app.js";
import { HOSTED } from "../src/ports/profile.js";
import { dumpAll, hits } from "./helpers/sqlite-dump.js";
import { CHAT, FakeBridge, MARKERS, PDF } from "./helpers/whatsapp-bridge.js";

afterEach(() => vi.unstubAllGlobals());

const RANGE = { time_min: "2026-12-15T00:00:00Z", time_max: "2026-12-20T00:00:00Z" };
const FILE = `gdrive:file:${IDS.file}`;

/** The same scenario in the self-hosted profile, through buildApp. The global fetch is the Google transport there. */
function local() {
  const google = fakeGoogle();
  vi.stubGlobal("fetch", google.fetch);
  const app = makeApp({}, () => NOW);
  app.emailAccounts.add("work", google.c.owner, "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-fictional-local", refresh_token: "rt-fictional", expires_at: Date.now() + 3_600_000 * 24 * 365, scope: ALL });
  const agent = app.agents.add("agent-one", { approvalMode: "owner" }).agent;
  const ctx = () => ({ agent: app.agents.get(agent.id)!, approver: new FakeApprover("elicitation") });
  const pendingRow = (id: string) => app.db.prepare("SELECT question, operation FROM pending_requests WHERE id = ?").get(id) as { question: string; operation: string };
  return { app, google, ctx, pendingRow };
}

const requestIdOf = (r: { pending: { request_id: string } | null }) => {
  expect(r.pending?.request_id, JSON.stringify(r).slice(0, 300)).toMatch(/^req_/);
  return r.pending!.request_id;
};

describe("hosted: a Calendar request stores no upstream name (review B1)", () => {
  it("list events: the pending row, the pending answer and every table hold no calendar name, event text, guest or zone", async () => {
    const h = hosted();
    const pending = await h.app.calendar.listEvents(h.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan the week" });
    // Guard: a real pending request, after the flow read the calendar list from Google.
    const id = requestIdOf(pending);
    expect(h.google.calls.some((u) => isTool(u, "list_calendars"))).toBe(true);
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM pending_requests").get() as { n: number }).n).toBe(1);
    expect(hits([{ table: "answer", column: "pending", value: JSON.stringify(pending) }], upstream(h.google.c))).toEqual([]);
    expect(h.store()).toEqual([]);
    expect(pending.pending!.message).toContain(`List the events in the calendar gcal:calendar:${IDS.calendar}, from Tue 15 Dec 2026, 00:00 to Sun 20 Dec 2026, 00:00 (UTC time).`);
    const row = h.db.prepare("SELECT question, operation FROM pending_requests WHERE id = ?").get(id) as { question: string; operation: string };
    const op = JSON.parse(row.operation).payload;
    expect(op).toMatchObject({ calendar: IDS.calendar, calendarName: null, account: { id: "work", address: "" }, call: { kind: "events", timeMin: "2026-12-15T00:00:00.000Z", timeMax: "2026-12-20T00:00:00.000Z" } });

    // The owner page reads the names again, at render time. Nothing is written.
    const before = dumpAll(h.db);
    const display = await h.app.owner.display(id);
    expect(display).toContain(h.google.c.calendarName);
    expect(dumpAll(h.db)).toEqual(before);

    h.app.owner.decide(id, "allow_once");
    const delivered = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; events: Array<{ title: string; attendees: Array<{ email: string }> } & Record<string, unknown>> };
    // Guard: the delivery happened, with the event data for the agent.
    expect(delivered.status).toBe("ok");
    expect(delivered.events.map((e) => e.title)).toEqual([h.google.c.eventTitle]);
    // The delivered event holds every upstream field, the attendees too, so the empty store below is not an empty read.
    const c = h.google.c;
    expect(delivered.events[0]).toMatchObject({ location: c.eventPlace, description: c.eventText, organizer: c.owner, start: "2026-12-16T10:00:00Z",
      attendees: [{ email: c.attendeeEmail, name: c.attendeeName, response: "accepted" }, { email: c.owner, organizer: true }] });
    expect(h.store()).toEqual([]);
    // The owner's own address stays only in the account registry that the hosted layer writes.
    expect(h.owner()).toEqual(["email_accounts.address: owner"]);
    expect(h.global).not.toHaveBeenCalled();
  });

  // Warden Cloud adds no events (HAR-136), so these two tests inject the REST client. They pin the hosted storage format of a create request.
  const restCalendar = (google: FakeGoogle) => (account: { id: string }) => hostedCalendarApi({ base: "https://www.googleapis.com/calendar/v3", account: account.id,
    bearer: async () => "at-fictional", refresh: async () => {}, fetchImpl: google.fetch });

  it("get event and create event: no calendar name in the pending row or the answer", async () => {
    const google = fakeGoogle();
    const h = hosted({ google, calendarApiFor: restCalendar(google) });
    const get = await h.app.calendar.getEvent(h.ctx(), { event: `gcal:event:${IDS.calendar}:${IDS.event}`, purpose: "read the meeting" });
    requestIdOf(get);
    const create = await h.app.calendar.createEvent(h.ctx(), { calendar: IDS.calendar, title: "Review", start: "2026-12-17T10:00:00Z", end: "2026-12-17T11:00:00Z",
      attendees: ["guest@agent-args.example"], purpose: "book the review" });
    requestIdOf(create);
    expect(create.pending!.message).toContain(`Add an event to the calendar gcal:calendar:${IDS.calendar}.`);
    expect(hits([{ table: "answer", column: "pending", value: JSON.stringify([get, create]) }], upstream(h.google.c))).toEqual([]);
    expect(h.store()).toEqual([]);
    expect(h.owner()).toEqual(["email_accounts.address: owner"]);
  });

  it("a new event from before the change of the quotation marks stays readable, and another title does not", async () => {
    const google = fakeGoogle();
    const h = hosted({ google, calendarApiFor: restCalendar(google) });
    const create = await h.app.calendar.createEvent(h.ctx(), { calendar: IDS.calendar, title: "Sam’s “big” review", start: "2026-12-17T10:00:00Z", end: "2026-12-17T11:00:00Z", purpose: "book the review" });
    const id = requestIdOf(create);
    const row = JSON.parse((h.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation) as { payload: { summary: string } };
    const save = (summary: string) => { row.payload.summary = summary; h.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(row), id); };
    const older = row.payload.summary.replace("“Sam's 'big' review”", "“Sam’s “big” review”");
    expect(older).not.toBe(row.payload.summary);
    save(older.replace("review”", "lunch”"));
    expect(() => h.app.owner.decide(id, "allow_once")).toThrow("No connector can read this request");
    save(older);
    expect(h.app.owner.show(id).question).toBe(older);
    h.app.owner.decide(id, "allow_once");
    expect(h.app.pending.get(id)!.items[0]!.state).toBe("approved_once");
  });

  it("a client approval prompt shows the stored summary only", async () => {
    const h = hosted({ approvalMode: "client" });
    const approver = new FakeApprover("elicitation");
    const r = await h.app.calendar.listEvents(h.ctx(approver), { calendar: IDS.calendar, ...RANGE, purpose: "plan the week" });
    requestIdOf(r);
    expect(approver.prompts).toHaveLength(1);
    expect(approver.prompts[0]!.items[0]!.uri).toBe(CALENDAR_REQUEST_ITEM);
    expect(hits([{ table: "prompt", column: "question", value: JSON.stringify(approver.prompts) }], upstream(h.google.c))).toEqual([]);
    expect(h.store()).toEqual([]);
  });
});

describe("hosted: a Drive request stores no upstream name (review B1)", () => {
  it("get file: the pending row, the pending answer and every table hold no file, folder or owner name", async () => {
    const h = hosted();
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const pending = await h.app.drive.getFile(h.ctx(), { file: FILE, purpose: "read the plan" });
    // Guard: a real pending request, after the flow read the file and its folders from Google.
    const id = requestIdOf(pending);
    expect(h.google.calls.some((u) => u.endsWith(`/get_file_metadata?fileId=${IDS.file}&excludeContentSnippets=true&includeRichMetadata=true`))).toBe(true);
    expect(hits([{ table: "answer", column: "pending", value: JSON.stringify(pending) }], upstream(h.google.c))).toEqual([]);
    expect(h.store()).toEqual([]);
    const row = h.db.prepare("SELECT question FROM pending_requests WHERE id = ?").get(id) as { question: string };
    expect(row.question).toBe(`See the details of the file ${FILE} in the folder gdrive:folder:${IDS.folder}. No file content.`);

    const before = dumpAll(h.db);
    const display = await h.app.owner.display(id);
    expect(display).toContain(h.google.c.fileName);
    expect(display).toContain(h.google.c.folderName);
    expect(dumpAll(h.db)).toEqual(before);

    h.app.owner.decide(id, "allow_once");
    const delivered = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; files: Array<{ name: string }> };
    // Guard: the delivery read the file again and returned it.
    expect(delivered.status).toBe("ok");
    expect(delivered.files.map((f) => f.name)).toEqual([h.google.c.fileName]);
    expect(h.store()).toEqual([]);
    expect(h.owner()).toEqual(["email_accounts.address: owner"]);
    expect(h.global).not.toHaveBeenCalled();
  });

  it("read file and list folder: no name in the pending rows, and the delivered content is not stored", async () => {
    const h = hosted();
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const read = await h.app.drive.readFile(h.ctx(), { file: FILE, purpose: "read the plan" });
    const readId = requestIdOf(read);
    const list = await h.app.drive.listFolder(h.ctx(), { folder: `gdrive:folder:${IDS.folder}`, purpose: "see the folder" });
    requestIdOf(list);
    expect(list.pending!.message).not.toContain(h.google.c.folderName);
    expect(h.store()).toEqual([]);
    h.app.owner.decide(readId, "allow_once");
    const delivered = await h.app.lifecycle.resume(h.ctx(), readId) as { status: string; content: { text: string } | null };
    expect(delivered.status).toBe("ok");
    expect(delivered.content?.text).toBe(h.google.c.fileText);
    expect(h.store()).toEqual([]);
  });

  it("list folder: the delivery lists the file, and no file, folder or upper folder name is stored", async () => {
    const h = hosted();
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const id = requestIdOf(await h.app.drive.listFolder(h.ctx(), { folder: `gdrive:folder:${IDS.folder}`, purpose: "see the folder" }));
    h.google.calls.length = 0;
    h.app.owner.decide(id, "allow_once");
    const delivered = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; files: Array<{ name: string }> };
    // Guard: the delivery listed the folder, and the policy walked the folders above it (the upper folder too).
    expect(delivered.status).toBe("ok");
    expect(delivered.files.map((f) => f.name)).toEqual([h.google.c.fileName]);
    expect(h.google.calls.some((u) => isTool(u, "get_file_metadata") && new URL(u).searchParams.get("fileId") === IDS.upper)).toBe(true);
    expect(h.store()).toEqual([]);
    expect(h.owner()).toEqual(["email_accounts.address: owner"]);
  });

  it("a chat approval relays the stored summary only", async () => {
    const h = hosted({ approvalMode: "client", chat: true });
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const r = await h.app.drive.getFile(h.ctx(new FakeApprover("chat")), { file: FILE, purpose: "read the plan" });
    requestIdOf(r);
    // The chat path relays the summary to the agent (the self-hosted text names the file there).
    expect(r.pending!.message).toContain(`See the details of the file ${FILE}`);
    expect(hits([{ table: "answer", column: "pending", value: JSON.stringify(r) }], upstream(h.google.c))).toEqual([]);
    expect(h.store()).toEqual([]);
  });
});

/** The type column of a hosted email handle: fixed, with the grant, the salted proof and (rule handles) the fit (review round 2). */
const handleType = (fit?: string) => new RegExp(`^application/x-warden-email-part; grant=g1; proof=[A-Za-z0-9_-]{22}\\.[0-9a-f]{64}${fit === undefined ? "" : `; fit=${fit.replace(".", "\\.")}`}$`);

type Delivered = { status: string; chats: Array<{ chat: string; messages: Array<{ attachments?: Array<{ id?: string; name: string; type: string; size: number | null }> }> }> };
const handlesOf = (a: Delivered) => a.chats.flatMap((c) => c.messages.flatMap((m) => (m.attachments ?? []).map((x) => x.id).filter((id): id is string => !!id)));
const attachmentCalls = (h: { google: FakeGoogle }, from: number) => h.google.calls.slice(from).filter((u) => u.includes("/attachments/"));

/** A Gmail search that the owner approves, delivered with one handle for each attachment. */
async function delivered(o: HostedOptions = {}) {
  const h = hosted(o);
  const first = await h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never);
  const requestId = requestIdOf(first);
  h.app.owner.decide(requestId, "allow_once");
  const answer = await h.app.lifecycle.resume(h.ctx(), requestId) as Delivered;
  expect(answer.status).toBe("ok");
  // Guard: the message was delivered with a handle for its attachment.
  const handle = handlesOf(answer)[0];
  expect(handle).toMatch(/^att_/);
  return { ...h, first, answer, handle: handle!, requestId, mark: h.google.calls.length };
}

describe("hosted: a Gmail attachment handle stores identifiers only (review B2, round 1 M2)", () => {
  it("the complete handle row holds IDs and fixed values only, and the agent gets the file after the approval", async () => {
    const h = await delivered();
    const rows = h.db.prepare("SELECT * FROM attachment_handles").all();
    expect(rows).toEqual([{ id: h.handle, agent: h.ctx().agent.id, request_id: h.requestId, source: "email", operation: "search", via: "approval",
      type: expect.stringMatching(handleType()), size: null, locator: JSON.stringify({ account: "work", message: IDS.message, part: IDS.part, nth: 0 }),
      created_at: NOW.toISOString(), expires_at: new Date(NOW.getTime() + h.app.attachments.limits.ttlMinutes * 60_000).toISOString() }]);
    expect(Object.keys(JSON.parse((rows[0] as { locator: string }).locator))).toEqual([...HOSTED_EMAIL_LOCATOR_KEYS]);

    const fetched = await h.app.attachments.get(h.ctx(), h.handle);
    expect(fetched.status).toBe("ok");
    if (fetched.status !== "ok") return;
    // The file name, type and size go to the agent after the approval, from the current read. They are not stored.
    expect(fetched.attachment).toEqual({ name: h.google.c.attachmentName, type: "application/pdf", size: h.google.c.attachmentText.length });
    expect(fetched.data.toString("utf8")).toBe(h.google.c.attachmentText);
    // ONE current read of the message (format full) gives the participants and the parts, then the bytes of that part.
    const after = h.google.calls.slice(h.mark).map((u) => new URL(u));
    expect(after.map((u) => [u.pathname, u.searchParams.get("format")])).toEqual([
      [`/gmail/v1/users/me/messages/${IDS.message}`, "full"], [`/gmail/v1/users/me/messages/${IDS.message}/attachments/${IDS.attachment}`, null]]);
    // The audit entry of the fetch holds no upstream type or size: exactly no argument (review round 2, section 3).
    const entry = h.app.audit.tail(1)[0]!.entry;
    expect(entry).toMatchObject({ tool: "get_attachment", note: "returned" });
    expect(entry.args).toEqual({});
    expect(h.global).not.toHaveBeenCalled();
  });

  it("every table, after the delivery and a successful fetch: no participant, file name, subject or text, and the audit chain verifies", async () => {
    const h = await delivered();
    // Guard: the agent got real upstream data, with external From, To and Cc participants.
    for (const who of [h.google.c.peer, h.google.c.toPeer, h.google.c.ccPeer]) expect(JSON.stringify(h.answer)).toContain(who);
    const fetched = await h.app.attachments.get(h.ctx(), h.handle);
    expect(fetched.status).toBe("ok");
    expect(h.store()).toEqual([]);
    // The owner's own address stays only in the account registry that the hosted layer writes (minor 11).
    expect(h.owner()).toEqual(["email_accounts.address: owner"]);
    expect(h.app.audit.verify().ok).toBe(true);
    const search = h.app.audit.tail(5).map((r) => r.entry).find((e) => e.tool === "approve_request" || e.tool === "check_request" || e.items.some((i) => i.outcome === "returned"))!;
    expect(search.items.map((i) => i.resource)).toContain(HOSTED_PARTICIPANT);
    expect(JSON.stringify(search)).not.toMatch(/email:\/\/addr\//);
    expect(search.args).toMatchObject({ query: "plan", query_counts: JSON.stringify({ work: 1 }) });
    expect(search.args).not.toHaveProperty("queries");
  });

  it("denied messages: a deny on the participants' domain stores no participant", async () => {
    const h = hosted();
    h.app.rules.setOwnerRule("*", "email://domain/example.org", "deny");
    const id = requestIdOf(await h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never));
    h.app.owner.decide(id, "allow_once");
    const answer = await h.app.lifecycle.resume(h.ctx(), id) as Delivered;
    // Guard: Gmail answered with the message, and the rules denied it.
    expect(h.google.calls.some((u) => isTool(u, "search_threads"))).toBe(true);
    expect(answer.chats).toEqual([]);
    const entry = h.app.audit.tail(1)[0]!.entry;
    expect(entry.items.find((i) => i.outcome === "denied")).toMatchObject({ resource: HOSTED_PARTICIPANT, decision: "deny", count: 3, account: "work" });
    expect(h.store()).toEqual([]);
    expect(h.app.audit.verify().ok).toBe(true);
  });

  it("candidate lists: a name that fits three participants gives candidates, and none is stored", async () => {
    const h = hosted();
    const id = requestIdOf(await h.app.messages.read(h.ctx(), { chat: "CANARY", purpose: "find the thread", source: "email" } as never));
    h.app.owner.decide(id, "allow_once");
    const answer = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; candidates?: Array<{ chat: string }> };
    // Guard: the agent got the three candidate URIs.
    expect(answer.status).toBe("clarify");
    expect(answer.candidates!.map((c) => c.chat).sort()).toEqual([h.google.c.ccPeer, h.google.c.peer, h.google.c.toPeer].map((a) => `email://addr/${a}`).sort());
    expect(h.app.audit.tail(1)[0]!.entry.items.find((i) => i.outcome === "candidate")).toMatchObject({ resource: HOSTED_PARTICIPANT, count: 3 });
    expect(h.store()).toEqual([]);
  });

  it("a resolved name: the Gmail query that holds the resolved address is not stored", async () => {
    const h = hosted();
    const name = h.google.c.ccPeerName;
    const id = requestIdOf(await h.app.messages.read(h.ctx(), { chat: name, purpose: "find the thread", source: "email" } as never));
    h.app.owner.decide(id, "allow_once");
    const answer = await h.app.lifecycle.resume(h.ctx(), id) as Delivered;
    // Guard: the name resolved to one address, and the second Gmail query used it.
    expect(answer.status).toBe("ok");
    const queries = h.google.calls.map((u) => new URL(u).searchParams.get("query") ?? "");
    expect(queries.some((q) => q.includes(h.google.c.ccPeer))).toBe(true);
    // The name is the agent's own argument, which the request and the audit keep (as the purpose). The address is not.
    const { ccPeerName: _agentArgument, ...rest } = upstream(h.google.c);
    expect(hits(dumpAll(h.db), rest)).toEqual([]);
  });

  it("the duplicate fixture: two files with the same name in two parts get two handles, and each fetch gives its own bytes", async () => {
    const h = await delivered({ google: fakeGoogle(undefined, { duplicate: true }) });
    const handles = handlesOf(h.answer);
    expect(handles).toHaveLength(2);
    const locators = (h.db.prepare("SELECT locator FROM attachment_handles ORDER BY rowid").all() as Array<{ locator: string }>).map((r) => JSON.parse(r.locator));
    expect(locators).toEqual([{ account: "work", message: IDS.message, part: IDS.part, nth: 0 }, { account: "work", message: IDS.message, part: "2", nth: 0 }]);
    const texts = await Promise.all(handles.map(async (id) => { const r = await h.app.attachments.get(h.ctx(), id); return r.status === "ok" ? r.data.toString("utf8") : r.status; }));
    expect(texts).toEqual([h.google.c.attachmentText, h.google.c.secondText]);
    expect(h.store()).toEqual([]);
  });
});

describe("hosted: the attachment fetch judges one current message snapshot (review round 1, M4)", () => {
  it("a changed part list, with no new rule, gives not_available, and no bytes are read", async () => {
    const h = await delivered();
    h.google.mail.parts = [{ ...h.google.mail.parts[0]!, partId: "7" }];
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(attachmentCalls(h, h.mark)).toEqual([]);
  });

  it("a message that is gone gives not_available", async () => {
    const h = await delivered();
    h.google.mail.gone = true;
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(attachmentCalls(h, h.mark)).toEqual([]);
  });

  it("inconsistent answers: another message in the read, or an attachment of another size, give not_available", async () => {
    const h = await delivered();
    h.google.mail.otherId = true;
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(attachmentCalls(h, h.mark)).toEqual([]);
    h.google.mail.otherId = false;
    h.google.mail.attachmentSize = h.google.c.attachmentText.length + 5;
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    h.google.mail.attachmentSize = undefined;
    h.google.mail.parts = [{ ...h.google.mail.parts[0]!, size: 3 }];
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    // Guard: the same handle works with consistent answers.
    h.google.mail.parts = [{ ...h.google.mail.parts[0]!, size: undefined }];
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
  });

  it("new participants that the rules deny give not_available, and no bytes are read", async () => {
    const h = await delivered();
    const other = "denied-peer@blocked.example";
    h.app.rules.setOwnerRule("*", `email://addr/${other}`, "deny");
    h.google.mail.from = `Someone <${other}>`;
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(attachmentCalls(h, h.mark)).toEqual([]);
    expect(h.app.audit.tail(1)[0]!.entry).toMatchObject({ tool: "get_attachment", note: "denied" });
  });

  it("a deny on the current, unchanged sender after the delivery gives not_available", async () => {
    const h = await delivered();
    h.app.rules.setOwnerRule("*", `email://addr/${h.google.c.peer}`, "deny");
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(attachmentCalls(h, h.mark)).toEqual([]);
  });

  it("a deny on a current To or Cc participant after the delivery gives not_available", async () => {
    for (const who of ["toPeer", "ccPeer"] as const) {
      const h = await delivered();
      h.app.rules.setOwnerRule("*", `email://addr/${h.google.c[who]}`, "deny");
      expect(await h.app.attachments.get(h.ctx(), h.handle), who).toEqual({ status: "not_available" });
    }
  });

  it("an account that was removed and connected again (a new created_at, the same connection ID) gives not_available", async () => {
    const h = await delivered();
    h.app.emailAccounts.remove("work");
    h.app.db.prepare("INSERT INTO email_accounts (id, address, path, created_at) VALUES ('work', ?, 'api', ?)").run(h.google.c.owner, new Date(NOW.getTime() + 60_000).toISOString());
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
  });

  it("ports.attachments: the flows use the given store, and a store that refuses other keys sees only the four keys", async () => {
    const minted: HandleInput[] = [];
    let inner: AttachmentStore | undefined;
    const strict: AttachmentHandleStore = {
      get ttlMinutes() { return inner!.ttlMinutes; },
      mint: (input) => {
        const extra = Object.keys(input.locator).filter((k) => !HOSTED_EMAIL_LOCATOR_KEYS.includes(k));
        if (extra.length) throw new Error(`The hosted store refuses the locator keys ${extra.join(", ")}.`);
        minted.push(input);
        return inner!.mint(input);
      },
      get: (id, agent) => inner!.get(id, agent),
      sourceOf: (id, agent) => inner!.sourceOf(id, agent),
    };
    const google = fakeGoogle();
    const h = await (async () => {
      const ctxHosted = hosted({ attachments: strict, google });
      inner = new AttachmentStore(ctxHosted.db, () => NOW, 15);
      const first = await ctxHosted.app.messages.search(ctxHosted.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never);
      const id = requestIdOf(first);
      ctxHosted.app.owner.decide(id, "allow_once");
      return { ...ctxHosted, answer: await ctxHosted.app.lifecycle.resume(ctxHosted.ctx(), id) as Delivered };
    })();
    expect(minted).toHaveLength(1);
    expect(minted[0]).toMatchObject({ type: expect.stringMatching(handleType()), size: null });
    expect((await h.app.attachments.get(h.ctx(), handlesOf(h.answer)[0]!)).status).toBe("ok");
  });
});

describe("hosted: a rule handle keeps its purpose decision outside the locator (review round 1, M7)", () => {
  async function byRule() {
    const h = hosted();
    h.app.rules.setOwnerRule("*", "email:*", "allow");
    const answer = await h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never) as Delivered & { pending: unknown };
    // Guard: the rules delivered the message without a request, with a handle.
    expect([answer.status, answer.pending]).toEqual(["ok", null]);
    const handle = handlesOf(answer)[0]!;
    expect(handle).toMatch(/^att_/);
    return { ...h, handle, mark: h.google.calls.length };
  }

  it("a rule delivery issues a rule handle, and its fetch succeeds", async () => {
    const h = await byRule();
    expect(h.db.prepare("SELECT via, request_id, type, size FROM attachment_handles").get()).toEqual({ via: "rule", request_id: null, type: expect.stringMatching(handleType("0.9")), size: null });
    const fetched = await h.app.attachments.get(h.ctx(), h.handle);
    expect(fetched.status).toBe("ok");
    expect(h.store()).toEqual([]);
  });

  it("a rule that now says ask stops a rule handle, and an approval handle survives it", async () => {
    const h = await byRule();
    h.app.rules.setOwnerRule("*", "email:*", "ask");
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    const a = await delivered();
    a.app.rules.setOwnerRule("*", "email:*", "ask");
    expect((await a.app.attachments.get(a.ctx(), a.handle)).status).toBe("ok");
  });

  it("a rule handle is not issued when the purpose check did not pass", async () => {
    const h = hosted();
    h.app.rules.setOwnerRule("*", "email:*", "allow");
    (h.app.lifecycle as unknown as { deps: { resolver: { purposeFit: number | null } } }).deps.resolver.purposeFit = null;
    const answer = await h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never) as Delivered;
    expect(handlesOf(answer)).toEqual([]);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles").get()).toEqual({ n: 0 });
  });
});

describe("hosted: requests and handles bind the connection ID (review round 1, M5)", () => {
  it("Gmail: a reconnect that keeps the account ID and created_at but changes the generation stops the handle", async () => {
    const h = await delivered({ generation: "g1" });
    expect(h.db.prepare("SELECT type FROM attachment_handles").get()).toEqual({ type: expect.stringMatching(handleType()) });
    const op = JSON.parse((h.db.prepare("SELECT operation FROM pending_requests").get() as { operation: string }).operation).payload;
    expect(op.accountIdentities).toEqual({ work: { address: "", created_at: NOW.toISOString(), generation: "g1" } });
    const before = h.app.emailAccounts.get("work")!;
    h.tokens.generations.set("work", "g2");
    expect(h.app.emailAccounts.get("work")).toEqual(before);
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(attachmentCalls(h, h.mark)).toEqual([]);
    // Guard: the generation was the reason.
    h.tokens.generations.set("work", "g1");
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
  });

  it("Gmail: a pending request of the old generation does not deliver", async () => {
    const h = hosted({ generation: "g1" });
    const id = requestIdOf(await h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never));
    h.tokens.generations.set("work", "g2");
    h.app.owner.decide(id, "allow_once");
    const answer = await h.app.lifecycle.resume(h.ctx(), id) as Delivered;
    expect([answer.status, answer.chats]).toEqual(["not_available", []]);
  });

  it("Calendar and Drive: a pending request of the old generation does not deliver, and the old generation still does", async () => {
    const h = hosted({ generation: "g1" });
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const cal = requestIdOf(await h.app.calendar.listEvents(h.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan" }));
    const drive = requestIdOf(await h.app.drive.getFile(h.ctx(), { file: FILE, purpose: "read" }));
    for (const id of [cal, drive]) {
      expect(JSON.parse((h.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation).payload.account)
        .toEqual({ id: "work", address: "", created_at: NOW.toISOString(), generation: "g1" });
      h.app.owner.decide(id, "allow_once");
    }
    h.tokens.generations.set("work", "g2");
    const notes: string[] = [];
    for (const id of [cal, drive]) {
      expect((await h.app.lifecycle.resume(h.ctx(), id) as { status: string }).status).toBe("not_available");
      notes.push(h.app.audit.tail(1)[0]!.entry.note!);
    }
    expect(notes).toEqual(["stale_calendar_request", "stale_drive_request"]);
    // Guard: the approval was not used, and the old connection delivers.
    h.tokens.generations.set("work", "g1");
    for (const id of [cal, drive]) expect((await h.app.lifecycle.resume(h.ctx(), id) as { status: string }).status).toBe("ok");
  });
});

describe("hosted: the final read decision right before delivery (review round 1, M6)", () => {
  it("Calendar: a deny on the event during the events read removes it, and a reconnect during the read refuses the delivery", async () => {
    const h = hosted({ generation: "g1" });
    const id = requestIdOf(await h.app.calendar.listEvents(h.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan" }));
    h.app.owner.decide(id, "allow_once");
    h.google.during.hook = (url) => { if (isTool(url.href, "list_events")) h.app.rules.setOwnerRule("*", `gcal:event:${IDS.calendar}:${IDS.event}`, "deny"); };
    const r = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; events: unknown[] };
    expect([r.status, r.events]).toEqual(["ok", []]);

    const h2 = hosted({ generation: "g1" });
    const id2 = requestIdOf(await h2.app.calendar.listEvents(h2.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan" }));
    h2.app.owner.decide(id2, "allow_once");
    h2.google.during.hook = (url) => { if (isTool(url.href, "list_events")) h2.tokens.generations.set("work", "g2"); };
    const r2 = await h2.app.lifecycle.resume(h2.ctx(), id2) as { status: string; events: unknown[] };
    expect([r2.status, r2.events]).toEqual(["not_available", []]);
    expect(h2.app.audit.tail(1)[0]!.entry.note).toBe("stale_calendar_request");
  });

  it("Calendar: a deny on the event during the event read refuses it, and a lost scope during the read too", async () => {
    const h = hosted();
    const id = requestIdOf(await h.app.calendar.getEvent(h.ctx(), { event: `gcal:event:${IDS.calendar}:${IDS.event}`, purpose: "read" }));
    h.app.owner.decide(id, "allow_once");
    h.google.during.hook = (url) => { if (isTool(url.href, "get_event")) h.app.rules.setOwnerRule("*", `gcal:event:${IDS.calendar}:${IDS.event}`, "deny"); };
    expect((await h.app.lifecycle.resume(h.ctx(), id) as { status: string }).status).toBe("not_available");
    expect(h.app.audit.tail(1)[0]!.entry.note).toBe("denied");

    const h2 = hosted();
    const id2 = requestIdOf(await h2.app.calendar.getEvent(h2.ctx(), { event: `gcal:event:${IDS.calendar}:${IDS.event}`, purpose: "read" }));
    h2.app.owner.decide(id2, "allow_once");
    h2.google.during.hook = (url) => { if (isTool(url.href, "get_event")) h2.tokens.scopes.set("work", GMAIL_READONLY); };
    expect((await h2.app.lifecycle.resume(h2.ctx(), id2) as { status: string }).status).toBe("not_available");
  });

  it("Drive: a reconnect or a deny during the download refuses the delivery", async () => {
    for (const change of ["reconnect", "deny"] as const) {
      const h = hosted({ generation: "g1" });
      h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
      const id = requestIdOf(await h.app.drive.readFile(h.ctx(), { file: FILE, purpose: "read" }));
      h.app.owner.decide(id, "allow_once");
      h.google.during.hook = (url) => {
        if (!isTool(url.href, "download_file_content")) return;
        if (change === "reconnect") h.tokens.generations.set("work", "g2"); else h.app.rules.setOwnerRule("*", FILE, "deny");
      };
      const r = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; content: unknown };
      expect([r.status, r.content ?? null], change).toEqual(["not_available", null]);
      expect(h.app.audit.tail(1)[0]!.entry.note, change).toBe(change === "reconnect" ? "stale_drive_request" : "denied");
    }
  });

  it("Gmail: a reconnect or a deny during the attachment read refuses the delivery", async () => {
    for (const change of ["reconnect", "deny"] as const) {
      const h = await delivered({ generation: "g1" });
      h.google.during.hook = (url) => {
        if (!url.pathname.includes("/attachments/")) return;
        if (change === "reconnect") h.tokens.generations.set("work", "g2"); else h.app.rules.setOwnerRule("*", `email://addr/${h.google.c.ccPeer}`, "deny");
      };
      expect(await h.app.attachments.get(h.ctx(), h.handle), change).toEqual({ status: "not_available" });
      // Guard: the bytes were read, so the final decision stopped them.
      expect(attachmentCalls(h, h.mark), change).toHaveLength(1);
    }
  });

  it("Gmail: a reconnect or a deny during the text extraction refuses the delivery", async () => {
    for (const change of ["reconnect", "deny"] as const) {
      let during = () => {};
      const attachmentText: AttachmentText = { slots: undefined, transcribe: UNAVAILABLE_ATTACHMENT_TEXT.transcribe,
        extract: async (_type, bytes) => { during(); return { status: "ok", chars: bytes.length, truncated: false, text: bytes.toString("utf8") }; } };
      const h = await delivered({ generation: "g1", attachmentText });
      during = () => { if (change === "reconnect") h.tokens.generations.set("work", "g2"); else h.app.rules.setOwnerRule("*", `email://addr/${h.google.c.toPeer}`, "deny"); };
      expect(await h.app.attachments.get(h.ctx(), h.handle, { format: "text" }), change).toEqual({ status: "not_available" });
      // Guard: without a change, the same text request delivers.
      const g = await delivered({ attachmentText: { ...attachmentText, extract: async (_t, b) => ({ status: "ok", chars: b.length, truncated: false, text: b.toString("utf8") }) } });
      expect((await g.app.attachments.get(g.ctx(), g.handle, { format: "text" })).status).toBe("ok");
    }
  });
});

describe("hosted: one Google transport (review M11)", () => {
  it("refuses to build a hosted context without googleFetch", () => {
    const ports = hostedPorts();
    expect(() => createTenantContext(ports, { watch: false })).toThrow("needs options.googleFetch");
    expect(() => createTenantContext(ports, { watch: false, googleFetch: "fetch" as never })).toThrow("needs options.googleFetch");
  });

  it("buildApp: the hosted profile refuses to build without googleFetch, and supplies no global fetch itself (review round 1, M3)", () => {
    refuseGlobalFetch();
    expect(() => makeApp({}, () => NOW, { ports: { profile: HOSTED } })).toThrow("buildApp with the hosted profile needs options.googleFetch");
    expect(() => makeApp({}, () => NOW, { ports: { profile: HOSTED }, googleFetch: "fetch" as never })).toThrow("needs options.googleFetch");
    // Self-hosted: no transport needed, as before.
    expect(makeApp({}, () => NOW).profile.hosted).toBe(false);
  });

  it("buildApp, hosted: the local token store refreshes through googleFetch, never the global fetch", async () => {
    const global = refuseGlobalFetch();
    const seen: string[] = [];
    const googleFetch: typeof fetch = async (input) => {
      seen.push(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).href);
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } });
    };
    const secrets = { get: async (name: string) => name === "GOOGLE_CLIENT_ID" ? "cid-fictional" : "cs-fictional" };
    const app = makeApp({}, () => NOW, { ports: { profile: HOSTED, secrets }, googleFetch });
    app.googleTokens.save("work", { access_token: "at-fictional-old", refresh_token: "rt-fictional", expires_at: 0, scope: ALL });
    await expect(app.googleTokens.fresh("work")).rejects.toThrow();
    // The refresh went to Google through the one transport.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((u) => new URL(u).hostname.endsWith("google.com") || new URL(u).hostname.endsWith("googleapis.com"))).toBe(true);
    expect(global).not.toHaveBeenCalled();
  });

  it("buildApp, hosted: a refreshed token without the needed scope is revoked through googleFetch too (review round 2, section 3)", async () => {
    const global = refuseGlobalFetch();
    const seen: string[] = [];
    const googleFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      seen.push(`${url.origin}${url.pathname}`);
      // The refresh answers with a token that lacks the Gmail scope, so refreshAccess enters refuseToken and revokes it.
      if (url.pathname === "/token") return new Response(JSON.stringify({ access_token: "at-fictional-narrow", expires_in: 3600, scope: "openid" }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    const secrets = { get: async (name: string) => name === "GOOGLE_CLIENT_ID" ? "cid-fictional" : "cs-fictional" };
    const app = makeApp({}, () => NOW, { ports: { profile: HOSTED, secrets }, googleFetch });
    app.googleTokens.save("work", { access_token: "at-fictional-old", refresh_token: "rt-fictional", expires_at: 0, scope: ALL });
    await expect(app.googleTokens.fresh("work")).rejects.toThrow();
    expect(seen).toEqual(["https://oauth2.googleapis.com/token", "https://oauth2.googleapis.com/revoke"]);
    expect(global).not.toHaveBeenCalled();
  });

  it("the hosted entry exports no Google API class, and each hosted factory refuses to build without a transport (review round 2, finding 9)", async () => {
    const entry = await import("../src/hosted-entry.js") as Record<string, unknown>;
    for (const name of ["GoogleCalendarApi", "GoogleDriveApi", "GmailApiAdapter"]) expect(entry[name], name).toBeUndefined();
    const base = { base: "https://www.googleapis.com/x", upload: "https://www.googleapis.com/upload", account: "work", bearer: async () => "at-fictional", refresh: async () => {} };
    expect(() => hostedCalendarApi(base as never)).toThrow("hostedCalendarApi needs fetchImpl");
    expect(() => hostedDriveApi(base as never)).toThrow("hostedDriveApi needs fetchImpl");
    expect(() => hostedGmailAdapter(base as never)).toThrow("hostedGmailAdapter needs fetchImpl");
    expect(() => hostedDriveApi({ ...base, fetchImpl: "fetch" } as never)).toThrow("needs fetchImpl");
    // Guard: with the transport, the factory builds a class that uses it, never the global fetch.
    const global = refuseGlobalFetch();
    const google = fakeGoogle();
    const api = hostedCalendarApi({ ...base, base: "https://www.googleapis.com/calendar/v3", fetchImpl: google.fetch });
    expect((await api.calendars()).map((c) => c.id)).toEqual([IDS.calendar]);
    expect(global).not.toHaveBeenCalled();
  });

  it("every Google request of Calendar, Drive, Gmail and the account check goes through googleFetch, never the global fetch", async () => {
    const h = hosted();
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const cal = requestIdOf(await h.app.calendar.listEvents(h.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan" }));
    const drive = requestIdOf(await h.app.drive.getFile(h.ctx(), { file: FILE, purpose: "read" }));
    const mail = requestIdOf(await h.app.messages.search(h.ctx(), { query: "plan", purpose: "find", source: "email" } as never));
    for (const id of [cal, drive, mail]) h.app.owner.decide(id, "allow_once");
    for (const id of [cal, drive, mail]) expect((await h.app.lifecycle.resume(h.ctx(), id) as { status: string }).status).toBe("ok");
    expect(h.global).not.toHaveBeenCalled();
    const paths = h.google.calls.map((u) => new URL(u));
    expect(paths.every((u) => GOOGLE_HOSTS.has(u.hostname))).toBe(true);
    // The Gmail account check (labels), Gmail, Calendar and Drive all reached the fake.
    for (const tool of ["tools/list", "list_labels", "search_threads", "get_message", "list_calendars", "list_events", "get_file_metadata"]) {
      expect(h.google.calls.some((u) => isTool(u, tool)), tool).toBe(true);
    }
    // HAR-136: the only REST requests left read the attachment of the message (Gap #1).
    const rest = paths.filter((u) => !u.pathname.startsWith("/mcp/")).map((u) => u.pathname);
    expect(rest).toEqual([`/gmail/v1/users/me/messages/${IDS.message}`, `/gmail/v1/users/me/messages/${IDS.message}/attachments/${IDS.attachment}`]);
  });

  it("self-hosted: without googleFetch the connectors use the global fetch, as before", async () => {
    const l = local();
    requestIdOf(await l.app.calendar.listEvents(l.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan" }));
    expect(l.google.calls.some((u) => u.includes("/calendarList"))).toBe(true);
  });
});

describe("self-hosted: the same scenarios store what they stored before (compatibility pin)", () => {
  it("Calendar: the question and the stored call keep the calendar name and zone, and the pending answer names the calendar", async () => {
    const l = local();
    const c = l.google.c;
    const r = await l.app.calendar.listEvents(l.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan the week" });
    const id = requestIdOf(r);
    const text = `List the events in your calendar “${c.calendarName}”, from Mon 14 Dec 2026, 21:00 to Sat 19 Dec 2026, 21:00 (${c.calendarZone} time).`;
    const row = l.pendingRow(id);
    expect(row.question).toBe(text);
    expect(JSON.parse(row.operation).payload).toMatchObject({ calendarName: c.calendarName, summary: text, account: { id: "work", address: c.owner } });
    expect(r.pending!.message).toContain(text);
    // No display read in the self-hosted profile: the stored text is the owner's text.
    expect(await l.app.owner.display(id)).toContain(c.calendarName);
  });

  it("Drive: the question keeps the file, owner and folder names", async () => {
    const l = local();
    const c = l.google.c;
    l.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const id = requestIdOf(await l.app.drive.getFile(l.ctx(), { file: FILE, purpose: "read the plan" }));
    const row = l.pendingRow(id);
    expect(row.question).toBe(`See the details of the file “${c.fileName}” (text file, ${c.fileText.length} bytes, owned by ${c.fileOwnerName} (${c.fileOwnerEmail})) ` +
      `in the folder “${c.folderName}”. No file content.`);
    expect(JSON.parse(row.operation).payload.account).toEqual({ id: "work", address: c.owner, created_at: NOW.toISOString() });
  });

  it("Gmail: the handle keeps the name, the participants, the address and the purpose fit, and the fetch works", async () => {
    const l = local();
    const c = l.google.c;
    const id = requestIdOf(await l.app.messages.search(l.ctx(), { query: "plan", purpose: "find", source: "email" } as never) as never);
    l.app.owner.decide(id, "allow_once");
    const answer = await l.app.lifecycle.resume(l.ctx(), id) as { chats: Array<{ messages: Array<{ attachments?: Array<{ id?: string; name: string }> }> }> };
    const handle = answer.chats[0]!.messages[0]!.attachments![0]!;
    expect(handle.name).toBe(c.attachmentName);
    const locator = JSON.parse((l.app.db.prepare("SELECT locator FROM attachment_handles").get() as { locator: string }).locator);
    expect(locator).toEqual({ account: "work", address: c.owner, created_at: NOW.toISOString(), message: IDS.message, name: c.attachmentName, nth: 0,
      participants: [c.peer, c.toPeer, c.ccPeer], purposeFit: null });
    // The agent output has no stable part: the self-hosted answer shape is unchanged.
    expect(Object.keys(handle).sort()).toEqual(["id", "name", "size", "type"]);
    expect((await l.app.attachments.get(l.ctx(), handle.id!)).status).toBe("ok");
  });
});

describe("hosted: WhatsApp through the bridge stores nothing of the owner's Mac", () => {
  const markers = { ...MARKERS, base64: PDF.toString("base64") };
  const purpose = "Plan a fictional house visit";
  type Delivered = { status: string; chats: Array<{ messages: Array<{ text: string; attachments?: Array<{ id?: string }> }> }> };

  it.each<[string, (h: ReturnType<typeof hosted>) => Promise<{ pending: { request_id: string } | null }>]>([
    ["get_messages", (h) => h.app.messages.read(h.ctx(), { source: "whatsapp", chat: CHAT, purpose })],
    ["search_messages", (h) => h.app.messages.search(h.ctx(), { source: "whatsapp", query: "house", purpose })],
    ["message_digest", (h) => h.app.messages.digest(h.ctx(), { source: "whatsapp", window: "1d", purpose })],
  ])("%s: the request, the delivery, the file, its text and a failure leave no name, text or byte", async (_tool, call) => {
    const logged = (["log", "error", "warn", "info"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const bridge = new FakeBridge();
    const h = hosted({ whatsappBridge: bridge });
    const stored = () => hits(dumpAll(h.db), markers);
    const pending = await call(h);
    const id = requestIdOf(pending);
    expect(hits([{ table: "answer", column: "pending", value: JSON.stringify(pending) }], markers)).toEqual([]);
    expect(stored()).toEqual([]);
    h.app.owner.decide(id, "allow_once");
    const delivered = await h.app.lifecycle.resume(h.ctx(), id) as unknown as Delivered;
    // Guard: the agent received the marked data.
    expect(delivered.status).toBe("ok");
    expect(delivered.chats[0]!.messages[0]!.text).toBe(MARKERS.text);
    const file = delivered.chats[0]!.messages[0]!.attachments![0]!.id!;
    expect(await h.app.attachments.get(h.ctx(), file)).toMatchObject({ status: "ok", attachment: { name: MARKERS.file } });
    expect(await h.app.attachments.get(h.ctx(), file, { format: "text" })).toMatchObject({ status: "ok", text: { text: MARKERS.extracted } });
    expect(stored()).toEqual([]);
    bridge.failure = new Error(MARKERS.detail);
    expect(await h.app.attachments.get(h.ctx(), file)).toMatchObject({ status: "not_available" });
    h.app.rules.setOwnerRule("*", "whatsapp:*", "allow");
    expect(JSON.stringify(await call(h))).not.toContain(MARKERS.detail);
    expect(stored()).toEqual([]);
    // Guard: the audit log has an entry for each step.
    expect(h.app.audit.tail(20).map(({ entry }) => entry.tool)).toEqual(expect.arrayContaining(["get_attachment", _tool]));
    expect(hits([{ table: "console", column: "text", value: JSON.stringify(logged.map((spy) => spy.mock.calls.map((args) => args.map(String)))) }], markers)).toEqual([]);
    logged.forEach((spy) => spy.mockRestore());
    expect(h.global).not.toHaveBeenCalled();
  });
});
