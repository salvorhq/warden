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
import { AttachmentStore, createTenantContext, HOSTED_EMAIL_LOCATOR_KEYS, type AttachmentHandleStore, type HandleInput } from "../src/hosted-entry.js";
import { CALENDAR_REQUEST_ITEM } from "../src/messages/types.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { fakeGoogle, GOOGLE_HOSTS, IDS } from "./helpers/fake-google-fetch.js";
import { ALL_SCOPES as ALL, hostedApp as hosted, hostedPorts, NOW, upstream, type HostedOptions } from "./helpers/hosted-app.js";
import { dumpAll, hits } from "./helpers/sqlite-dump.js";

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
    expect(h.google.calls.some((u) => u.includes("/calendarList"))).toBe(true);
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
    const delivered = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; events: Array<{ title: string; attendees: Array<{ email: string }> }> };
    // Guard: the delivery happened, with the event data for the agent.
    expect(delivered.status).toBe("ok");
    expect(delivered.events.map((e) => e.title)).toEqual([h.google.c.eventTitle]);
    expect(h.store()).toEqual([]);
    // The owner's own address stays only in the account registry that the hosted layer writes.
    expect(h.owner()).toEqual(["email_accounts.address: owner"]);
    expect(h.global).not.toHaveBeenCalled();
  });

  it("get event and create event: no calendar name in the pending row or the answer", async () => {
    const h = hosted();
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
    expect(h.google.calls.some((u) => u.includes(`/files/${IDS.file}`))).toBe(true);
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

  it("a native approval relays the stored summary only", async () => {
    const h = hosted({ approvalMode: "native", chat: true });
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const r = await h.app.drive.getFile(h.ctx(new FakeApprover("chat")), { file: FILE, purpose: "read the plan" });
    requestIdOf(r);
    // The native path relays the summary to the agent (the self-hosted text names the file there).
    expect(r.pending!.message).toContain(`See the details of the file ${FILE}`);
    expect(hits([{ table: "answer", column: "pending", value: JSON.stringify(r) }], upstream(h.google.c))).toEqual([]);
    expect(h.store()).toEqual([]);
  });
});

describe("hosted: a Gmail attachment handle stores identifiers only (review B2)", () => {
  async function delivered(o: HostedOptions = {}) {
    const h = hosted(o);
    const first = await h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never);
    const id = requestIdOf(first);
    h.app.owner.decide(id, "allow_once");
    const answer = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; chats: Array<{ messages: Array<{ attachments?: Array<{ id?: string; name: string }> }> }> };
    expect(answer.status).toBe("ok");
    const attachment = answer.chats[0]?.messages[0]?.attachments?.[0];
    // Guard: the message was delivered with a handle for its attachment.
    expect(attachment?.id).toMatch(/^att_/);
    return { ...h, first, answer, handle: attachment!.id! };
  }

  it("the handle row holds { account, message, part, nth }, and the agent gets the file after the approval", async () => {
    const h = await delivered();
    const rows = h.db.prepare("SELECT * FROM attachment_handles").all() as Array<{ locator: string }>;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.locator)).toEqual({ account: "work", message: IDS.message, part: IDS.part, nth: 0 });
    expect(Object.keys(JSON.parse(rows[0]!.locator))).toEqual([...HOSTED_EMAIL_LOCATOR_KEYS]);
    expect(hits(rows.map((r) => ({ table: "attachment_handles", column: "*", value: JSON.stringify(r) })), h.google.c as never)).toEqual([]);

    const fetched = await h.app.attachments.get(h.ctx(), h.handle);
    expect(fetched.status).toBe("ok");
    if (fetched.status !== "ok") return;
    // The file name goes to the agent after the approval. It is not stored.
    expect(fetched.attachment.name).toBe(h.google.c.attachmentName);
    expect(fetched.data.toString("utf8")).toBe(h.google.c.attachmentText);
    // The fetch read the participants again (format metadata) before it read the bytes.
    const meta = h.google.calls.findIndex((u) => u.includes(`/messages/${IDS.message}?`) && u.includes("format=metadata"));
    const bytes = h.google.calls.findIndex((u) => u.includes(`/attachments/${IDS.attachment}`));
    expect(meta).toBeGreaterThanOrEqual(0);
    expect(bytes).toBeGreaterThan(meta);
    expect(h.global).not.toHaveBeenCalled();
  });

  it("every table holds no file name, subject, text or participant beyond two known residuals outside CP-2", async () => {
    const h = await delivered();
    await h.app.attachments.get(h.ctx(), h.handle);
    // Known and reported (outside review B2): the audit entry of a delivered email names the correspondent URI
    // (email://addr/<peer>), and the email request binds the account address (accountIdentities). The owner address also
    // sits in email_accounts, which the hosted layer writes. Nothing else.
    expect(h.store()).toEqual(["audit.entry: peer"]);
    expect(h.owner()).toEqual(["email_accounts.address: owner", "pending_requests.operation: owner"]);
    expect(hits(dumpAll(h.db).filter((c) => c.table === "attachment_handles"), h.google.c as never)).toEqual([]);
  });

  it("a changed message whose new participants are denied gives not_available, and no bytes are read", async () => {
    const h = await delivered();
    const other = "denied-peer@blocked.example";
    h.app.rules.setOwnerRule("*", `email://addr/${other}`, "deny");
    h.google.mail.from = `Someone <${other}>`;
    const calls = h.google.calls.length;
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(h.google.calls.slice(calls).some((u) => u.includes("/attachments/"))).toBe(false);
    expect(h.app.audit.tail(1)[0]!.entry).toMatchObject({ tool: "get_attachment", note: "denied" });
  });

  it("a deny on the current participant after the delivery gives not_available", async () => {
    const h = await delivered();
    h.app.rules.setOwnerRule("*", `email://addr/${h.google.c.peer}`, "deny");
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
  });

  it("an account that was removed and connected again gives not_available", async () => {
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
    };
    const google = fakeGoogle();
    const h = await (async () => {
      const ctxHosted = hosted({ attachments: strict, google });
      inner = new AttachmentStore(ctxHosted.db, () => NOW, 15);
      const first = await ctxHosted.app.messages.search(ctxHosted.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never);
      const id = requestIdOf(first);
      ctxHosted.app.owner.decide(id, "allow_once");
      return { ...ctxHosted, answer: await ctxHosted.app.lifecycle.resume(ctxHosted.ctx(), id) as { chats: Array<{ messages: Array<{ attachments?: Array<{ id?: string }> }> }> } };
    })();
    expect(minted).toHaveLength(1);
    const handle = h.answer.chats[0]!.messages[0]!.attachments![0]!.id!;
    expect((await h.app.attachments.get(h.ctx(), handle)).status).toBe("ok");
  });
});

describe("hosted: one Google transport (review M11)", () => {
  it("refuses to build a hosted context without googleFetch", () => {
    const ports = hostedPorts();
    expect(() => createTenantContext(ports, { watch: false })).toThrow("needs options.googleFetch");
    expect(() => createTenantContext(ports, { watch: false, googleFetch: "fetch" as never })).toThrow("needs options.googleFetch");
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
    for (const part of ["/gmail/v1/users/me/labels", "/gmail/v1/users/me/threads", "/calendar/v3/users/me/calendarList", "/calendar/v3/calendars/", "/drive/v3/files/"]) {
      expect(paths.some((u) => u.pathname.startsWith(part)), part).toBe(true);
    }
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
      participants: [c.peer], purposeFit: null });
    // The agent output has no stable part: the self-hosted answer shape is unchanged.
    expect(Object.keys(handle).sort()).toEqual(["id", "name", "size", "type"]);
    expect((await l.app.attachments.get(l.ctx(), handle.id!)).status).toBe("ok");
  });
});
