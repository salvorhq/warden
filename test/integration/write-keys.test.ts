import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpstreamError, UpstreamMcp } from "../../src/upstream/mcp.js";
import { NOTION_ALLOWLIST } from "../../src/notion/mapping.js";
import { AttachmentStore } from "../../src/attachments.js";
import { NotionWorkspaceError } from "../../src/notion/source.js";
import { REPEAT_WINDOW_MS, WriteKeyStore } from "../../src/write-keys.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE, DRIVE_READONLY, GMAIL_MODIFY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { NotionVault, type NotionCredentials } from "../../src/notion/credentials.js";
import type { NotionCall } from "../../src/notion/types.js";
import { initSchema, SCHEMA_VERSION } from "../../src/store/sqlite/migrations/index.js";
import { FakeApprover, makeApp, tempDb } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";
import { FakeDriveApi } from "../helpers/fake-drive.js";
import { FakeMailbox, mail } from "../helpers/fake-gmail-write.js";
import { MemoryNotionSource, ROADMAP, startFakeNotion, WIKI } from "../helpers/fake-notion.js";
import { IDS } from "../helpers/fake-google-fetch.js";
import { hostedApp } from "../helpers/hosted-app.js";

/** HAR-125, third review: which earlier change a repeated call finds. All data is synthetic. */
const EVENT = { title: "Fictional call", start: "2026-10-20T12:00:00Z", end: "2026-10-20T12:30:00Z", purpose: "A fictional change" };
const DRAFT = { to: ["kim@partner.example"], body: "Text", purpose: "A fictional change" };
const DONE = { pending: null, message: expect.stringContaining("already done") };
const UNKNOWN = { pending: null, message: expect.stringContaining("does not know") };
const cleanup: Array<() => unknown> = [];
afterEach(() => { for (const end of cleanup.splice(0).reverse()) end(); vi.unstubAllGlobals(); });

const credentials = (o: { workspace?: NotionCredentials["workspace"]; connection?: string; client?: string } = {}): NotionCredentials => ({
  resource: "https://mcp.example/mcp",
  server: { issuer: "https://a.example", authorization_endpoint: "https://a.example/auth", token_endpoint: "https://a.example/token", registration_endpoint: "https://a.example/reg", scopes_supported: [] },
  client: { client_id: o.client ?? "cid", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
  tokens: { access_token: "FICTIONAL-ACCESS", refresh_token: "FICTIONAL-REFRESH", expires_at: Date.now() + 3_600_000 },
  fingerprint: null, workspace: o.workspace ?? null, review: null, ...(o.connection ? { connection_id: o.connection } : {}),
});

/** What versions 8 and 9 added goes away, and the table of version 7 too. `sql`: the rest of the way back. */
const before8 = (db: { exec(sql: string): unknown }, sql: string) =>
  db.exec(`DROP TABLE write_keys; DROP INDEX agents_uid; ALTER TABLE agents DROP COLUMN uid; ALTER TABLE pending_requests DROP COLUMN agent_uid; ALTER TABLE pending_requests DROP COLUMN satisfied_by; ALTER TABLE attachment_handles DROP COLUMN agent_uid; ${sql}`);

function world(db = tempDb(), over: { config?: string; notionFetch?: typeof fetch } = {}) {
  const home = mkdtempSync(join(tmpdir(), "warden-keys-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const vault = new NotionVault(home);
  vault.save(credentials({ workspace: { id: "ws-1", name: "Team" } }));
  const clock = { now: new Date("2026-10-15T12:00:00Z") };
  const fakes = { mail: new FakeMailbox(), drive: new FakeDriveApi(), calendar: new FakeCalendarApi(), notion: new MemoryNotionSource() };
  /** A new process of Warden on the same database. */
  const start = () => makeApp({}, () => clock.now, { calendarApiFor: () => fakes.calendar, driveApiFor: () => fakes.drive, ...(over.notionFetch ? { notionFetch: over.notionFetch } : { notionSource: fakes.notion }), notionHome: home,
    googleFetch: (input, init) => fakes.mail.fetch(input, init) }, over.config ?? "", db);
  const w = { ...fakes, db, vault, clock, app: start(), wait: (ms: number) => { clock.now = new Date(clock.now.getTime() + ms); },
    restart: () => { w.app = start(); },
    /** The database as the Warden before version 7 left it, and then the upgrade. */
    upgrade: () => {
      // That Warden stored no workspace and no target of a reply.
      before8(db, "UPDATE schema_version SET version = 6; UPDATE pending_requests SET operation = json_remove(operation, '$.payload.identity', '$.payload.reply')");
      initSchema(db);
      expect(db.prepare("SELECT version FROM schema_version").get()).toEqual({ version: SCHEMA_VERSION });
      w.app = start();
    },
    ctx: (agent = "bot") => ({ agent: w.app.agents.get(agent)!, approver: new FakeApprover("none"), changesWait: false }),
    page: (call: NotionCall, agent = "bot") => w.app.notion.run(w.ctx(agent), { purpose: "A fictional change" }, call),
    draft: (over: object = {}) => w.app.gmail!.createDraft(w.ctx(), { ...DRAFT, ...over }),
    event: (over: object = {}) => w.app.calendar.createEvent(w.ctx(), { ...EVENT, ...over }),
    file: (over: object = {}) => w.app.drive.createFile(w.ctx(), { name: "Plan", type: "document", content: "<b>Plan</b>", folder: "gdrive:folder:fldFinance", purpose: "A fictional change", ...over }),
    check: (id: string) => w.app.warden.checkRequest(w.ctx(), id),
    states: (id: string) => w.app.pending.peek(id)!.items.map((item) => item.state) };
  w.app.emailAccounts.add("work", "alex@salvor.example", "api");
  w.app.emailAccounts.setStatus("work", "ok");
  w.app.googleTokens.save("work", { access_token: "at-x", refresh_token: "rt-x", expires_at: Date.now() + 86_400_000 * 3650,
    scope: [GMAIL_READONLY, GMAIL_MODIFY, CALENDAR_READONLY, CALENDAR_EVENTS, DRIVE_READONLY, DRIVE].join(" ") });
  w.app.agents.add("bot"); w.app.agents.add("other");
  // Each request is newer than its agent.
  w.wait(1000);
  w.app.rules.setOwnerRule("*", "gdrive:*", "ask", "*");
  return w;
}
const idOf = (r: { pending: { request_id: string } | null }) => r.pending!.request_id;
const allowNotion = (w: ReturnType<typeof world>) => { for (const op of ["update", "comment"] as const) w.app.rules.setOwnerRule("*", `notion:page:${ROADMAP}`, "allow", op); };
const allowDrafts = (w: ReturnType<typeof world>) => w.app.rules.setOwnerRule("*", "email:work:*", "allow", "create");
const edit = (over: Partial<Extract<NotionCall, { tool: "notion_update_page" }>>): NotionCall =>
  ({ tool: "notion_update_page", id: ROADMAP, command: "update_properties", properties: null, new_str: null, selection: null, ...over });

describe("a later edit of the same target (B1)", () => {
  const insert = edit({ command: "insert_content_after", selection: "Ship...", new_str: "More text" });
  const range = edit({ command: "replace_content_range", selection: "Ship", new_str: "Ship it, Ship" });
  const status = (value: string) => edit({ properties: { Status: value } });

  it.each([["an insert", insert], ["a replaced range", range], ["a comment", { tool: "notion_create_comment", id: ROADMAP, text: "Hi" } as NotionCall]])("never permits %s again", async (_name, call) => {
    const w = world(); allowNotion(w);
    expect(await w.page(call)).toMatchObject({ write: { done: true } });
    expect(await w.page(status("Done"))).toMatchObject({ write: { done: true } });
    expect(await w.page(status("Open"), "other")).toMatchObject({ write: { done: true } });
    expect(await w.page(call)).toMatchObject({ write: null, ...DONE });
    expect(w.notion.writes).toHaveLength(3);
  });

  it("permits a value again after another value of the same agent only, and only when Notion took that value", async () => {
    const w = world(); allowNotion(w);
    await w.page(status("Done"));
    await w.page(status("Open"), "other");
    expect(await w.page(status("Done"))).toMatchObject(DONE);
    w.notion.failWriteWith = new Error("lost");
    await w.page(status("Open"));
    expect(await w.page(status("Done"))).toMatchObject(DONE);
    w.notion.failWriteWith = null;
    await w.page(status("Later"));
    expect(await w.page(status("Done"))).toMatchObject({ write: { done: true } });
  });

  it("does not count an edit that is still in progress", async () => {
    const w = world(); allowNotion(w);
    await w.page(status("Done"));
    let go = () => {};
    const write = w.notion.write.bind(w.notion);
    const reached = new Promise<void>((resolve) => { w.notion.write = async (call) => { resolve(); await new Promise<void>((r) => { go = r; }); return write(call); }; });
    const second = w.page(status("Open"));
    await reached;
    expect(await w.page(status("Done"))).toMatchObject(DONE);
    go(); await second;
  });
});

describe("the Notion workspace (B2)", () => {
  const top: NotionCall = { tool: "notion_create_pages", parent: null, pages: [{ title: "Plan", properties: null, content: null }] };
  it("a new name of the workspace keeps the key, and another workspace with the same name has another one", async () => {
    const w = world();
    const first = idOf(await w.page(top));
    w.vault.save(credentials({ workspace: { id: "ws-1", name: "New name" }, connection: "c-2" }));
    expect(idOf(await w.page(top))).toBe(first);
    w.vault.save(credentials({ workspace: { id: "ws-2", name: "New name" }, connection: "c-3" }));
    expect(idOf(await w.page(top))).not.toBe(first);
  });

  it("without a workspace ID, the sign-in counts: a token refresh keeps it, and another account does not", async () => {
    const w = world();
    const ids: string[] = [];
    // The second file is from before connection_id.
    for (const saved of [credentials({ connection: "c-1" }), credentials({ client: "old-1" }), credentials({ client: "old-2" }), credentials({ workspace: { id: null, name: "Team" }, connection: "c-2" })]) {
      w.vault.save(saved);
      ids.push(idOf(await w.page(top)));
      w.vault.update({ tokens: { ...saved.tokens, access_token: "FICTIONAL-NEXT" } });
      expect(idOf(await w.page(top))).toBe(ids.at(-1));
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("a change of a page is the same change after a new sign-in, because its ID is unique", async () => {
    const w = world(); allowNotion(w);
    const comment: NotionCall = { tool: "notion_create_comment", id: ROADMAP, text: "Hi" };
    w.vault.save(credentials({ connection: "c-1" }));
    await w.page(comment);
    w.vault.save(credentials({ connection: "c-2" }));
    expect(await w.page(comment)).toMatchObject(DONE);
  });
});

describe("requests from before version 7 (M1)", () => {
  it("a retry finds each of them, and a write under a rule leaves no approval that can run again", async () => {
    const w = world();
    const id = idOf(await w.draft());
    w.app.owner.decide(id, "allow_once");
    const others = { event: idOf(await w.event()), file: idOf(await w.file()), page: idOf(await w.page({ tool: "notion_create_comment", id: ROADMAP, text: "Hi" })) };
    w.upgrade();
    expect({ event: idOf(await w.event()), file: idOf(await w.file()), page: idOf(await w.page({ tool: "notion_create_comment", id: ROADMAP, text: "Hi" })) }).toEqual(others);
    allowDrafts(w);
    expect(await w.draft()).toMatchObject({ written: true });
    // Also long after the repeat window, but before the request expires.
    w.wait(REPEAT_WINDOW_MS + 1);
    expect(await w.check(id)).toMatchObject({ written: false, ...DONE });
    expect(w.mail.writes).toHaveLength(1);
  });

  it("two old requests for one event make one event", async () => {
    const w = world();
    const first = idOf(await w.event());
    w.db.exec("DELETE FROM write_keys");
    const second = idOf(await w.event());
    expect(second).not.toBe(first);
    w.upgrade();
    for (const id of [first, second]) w.app.owner.decide(id, "allow_once");
    expect(await w.check(second)).toMatchObject({ created: true });
    w.wait(REPEAT_WINDOW_MS + 1);
    expect(await w.check(first)).toMatchObject(DONE);
    expect(w.calendar.inserted).toHaveLength(1);
  });

  it("a retry finds a change that ran before the upgrade, also when its content is cleared", async () => {
    const w = world();
    for (const id of [idOf(await w.event()), idOf(await w.draft())]) { w.app.owner.decide(id, "allow_once"); await w.check(id); }
    w.upgrade();
    expect(await w.event()).toMatchObject(DONE);
    expect(await w.draft()).toMatchObject(DONE);
  });
});

it("an unknown result counts until the owner reconciles it (M2)", async () => {
  const w = world(); allowDrafts(w);
  w.mail.nextWrite = ["lost"];
  await w.draft();
  w.wait(30 * 86_400_000);
  expect(await w.draft()).toMatchObject(UNKNOWN);
  const [open] = w.app.executions.unreconciled();
  expect(w.app.executions.reconcile(open!.command_id, "not_applied")).toBe(true);
  expect(await w.draft()).toMatchObject({ written: true });
  expect(w.mail.writes).toHaveLength(2);
});

it("an omitted subject and an empty subject are the same draft (M3)", async () => {
  const w = world(); allowDrafts(w);
  expect(await w.draft()).toMatchObject({ written: true });
  expect(await w.draft({ subject: "" })).toMatchObject(DONE);
  expect(await w.draft({ cc: [] })).toMatchObject(DONE);
  expect(w.mail.writes).toHaveLength(1);
});

describe("the media type of a Drive file (M4)", () => {
  it("the same bytes as text and as HTML are two requests, and two files under a rule", async () => {
    const w = world();
    const [text, html] = [{ content_type: "text/plain" }, { content_type: "text/html" }];
    const id = idOf(await w.file(text));
    expect(idOf(await w.file(html))).not.toBe(id);
    expect(idOf(await w.file(text))).toBe(id);
    w.app.rules.setOwnerRule("*", "gdrive:folder:fldFinance", "allow", "create");
    for (const type of [text, html]) expect(await w.file(type)).toMatchObject({ written: true });
    expect(await w.file(html)).toMatchObject(DONE);
    expect(w.drive.created).toHaveLength(2);
  });
});

describe("a write under a rule that Gmail refuses (M5)", () => {
  it.each(["approved_once", "pending"])("gives the request its state %s again", async (state) => {
    const w = world();
    const id = idOf(await w.draft());
    if (state === "approved_once") w.app.owner.decide(id, "allow_once");
    allowDrafts(w);
    w.mail.nextWrite = [429];
    expect(await w.draft()).toMatchObject({ written: false });
    expect(w.states(id)).toEqual([state]);
    expect(await w.draft()).toMatchObject({ written: true });
    expect(w.states(id)).toEqual(["delivered"]);
    expect(await w.check(id)).toMatchObject(DONE);
    expect(w.mail.writes).toHaveLength(2);
  });

  it("does not give it back after an unknown result", async () => {
    const w = world();
    const id = idOf(await w.draft());
    w.app.owner.decide(id, "allow_once");
    allowDrafts(w);
    w.mail.nextWrite = ["lost"];
    await w.draft();
    expect(w.states(id)).toEqual(["delivered"]);
    expect(await w.check(id)).toMatchObject(UNKNOWN);
  });
});

it("Notion refuses a write under a rule: the approval stays (M5)", async () => {
  const w = world();
  const comment: NotionCall = { tool: "notion_create_comment", id: ROADMAP, text: "Hi" };
  const id = idOf(await w.page(comment));
  w.app.owner.decide(id, "allow_once");
  allowNotion(w);
  w.notion.failWriteWith = new UpstreamError("busy", 429);
  await w.page(comment);
  expect(w.states(id)).toEqual(["approved_once"]);
});

it("the hosted profile works on a database from before version 7", async () => {
  const h = hostedApp();
  before8(h.db, "UPDATE schema_version SET version = 6");
  const create = () => h.app.calendar.createEvent({ ...h.ctx(new FakeApprover("none")), changesWait: false }, { calendar: IDS.calendar, title: "Review", start: "2026-12-17T10:00:00Z", end: "2026-12-17T11:00:00Z", purpose: "Book it" });
  const id = idOf(await create());
  // No duplicate check, as before.
  expect(idOf(await create())).not.toBe(id);
  h.app.agents.rename("agent-one", "agent-two");
  h.app.owner.decide(id, "allow_once");
  const agent = h.app.agents.get("agent-two")!;
  await h.app.calendar.resume({ agent, approver: new FakeApprover("none") }, id);
  // The write went out one time. The fake has no answer for an insert, so its result is not known.
  expect(h.google.calls.filter((url) => url.includes("/events?sendUpdates"))).toHaveLength(1);
  expect(h.app.audit.tail(1)[0]!.entry).toMatchObject({ request_id: id, write: { phase: "result", outcome: "outcome_unknown" } });
});

/* ---------- The fourth review ---------- */

const comment: NotionCall = { tool: "notion_create_comment", id: ROADMAP, text: "Hi" };
const topPage: NotionCall = { tool: "notion_create_pages", parent: null, pages: [{ title: "Plan", properties: null, content: null }] };
const lastNote = (w: ReturnType<typeof world>, id: string) => w.app.audit.page({ limit: 1, filter: { requestId: id, tool: "request_expired" } })[0]?.entry.note;
/** A second request for the same change, as the Warden before version 7 made it. */
const twice = async (w: ReturnType<typeof world>, call: () => Promise<{ pending: { request_id: string } | null }>) => {
  const first = idOf(await call());
  w.db.exec("DELETE FROM write_keys");
  const second = idOf(await call());
  expect(second).not.toBe(first);
  for (const id of [first, second]) w.app.owner.decide(id, "allow_once");
  return [first, second] as const;
};

describe("an upgrade with an approval of a change that ran (4-B1)", () => {
  it("finds the write that ran long before the upgrade", async () => {
    const w = world();
    const [first, second] = await twice(w, () => w.page(comment));
    await w.check(first);
    w.wait(REPEAT_WINDOW_MS + 1);
    w.upgrade();
    expect(await w.check(second)).toMatchObject(DONE);
    expect(w.notion.writes).toHaveLength(1);
  });

  it("ends an approval when a write under a rule can be the same change, and keeps the other ones", async () => {
    const w = world();
    const [draft, event] = [idOf(await w.draft()), idOf(await w.event())];
    for (const id of [draft, event]) w.app.owner.decide(id, "allow_once");
    allowDrafts(w);
    w.db.exec("DELETE FROM write_keys");
    expect(await w.draft()).toMatchObject({ written: true });
    w.wait(REPEAT_WINDOW_MS + 1);
    w.upgrade();
    expect(await w.check(draft)).toMatchObject({ written: false });
    expect(w.states(draft)).toEqual(["expired"]);
    expect(lastNote(w, draft)).toBe("change_may_be_done");
    expect(w.mail.writes).toHaveLength(1);
    expect(await w.check(event)).toMatchObject({ created: true });
  });

  it("a write of another event, or before the request, does not count", () => {
    const w = world();
    const store = new WriteKeyStore(w.db);
    const at = "2026-10-15T12:00:01.000Z";
    w.app.executions.begin({ commandId: "cmd_x", requestId: null, agent: "old-name", source: "gcal", tool: "gcal_update_event", resource: "gcal:event:cal:one", intentSeq: 1 });
    const mayHaveRun = (target: string, created_at = at) => store.mayHaveRun({ agent_uid: "agt_bot", created_at }, { tool: "gcal_update_event", target });
    expect(mayHaveRun("gcal:event:cal:one")).toBe(true);
    expect(mayHaveRun("gcal:event:other:two")).toBe(false);
    expect(mayHaveRun("gcal:event:cal:one", "2026-10-15T12:00:02.000Z")).toBe(false);
  });
});

describe("an agent that takes the name of a removed one (4-B2)", () => {
  const replace = (w: ReturnType<typeof world>, how: string) => {
    w.wait(1000);
    // A Warden before version 8 removed the agent only.
    if (how === "with an upgrade") w.db.exec("DELETE FROM agents WHERE id = 'bot'"); else w.app.agents.remove("bot");
    w.app.agents.add("bot");
  };
  it.each(["with an upgrade", "without an upgrade"])("gets neither its request nor its approval, %s", async (how) => {
    const w = world();
    const id = idOf(await w.page(comment));
    w.app.owner.decide(id, "allow_once");
    replace(w, how);
    if (how === "with an upgrade") w.upgrade();
    expect(await w.check(id)).toMatchObject({ status: "not_available", pending: null });
    expect(idOf(await w.page(comment))).not.toBe(id);
    expect(w.notion.writes).toEqual([]);
    expect(lastNote(w, id)).toBe(how === "with an upgrade" ? "unknown_agent" : "agent_removed");
  });

  it("an agent with a new name keeps its approval", async () => {
    const w = world();
    const id = idOf(await w.page(comment));
    w.app.owner.decide(id, "allow_once");
    w.wait(1000);
    w.app.agents.rename("bot", "renamed");
    w.upgrade();
    expect(await w.page(comment, "renamed")).toMatchObject({ write: { done: true } });
    expect(w.states(id)).toEqual(["delivered"]);
    expect(w.notion.writes).toHaveLength(1);
  });
});

describe("an approval of another Notion workspace (4-B3)", () => {
  const other = (w: ReturnType<typeof world>) => w.vault.save(credentials({ workspace: { id: "ws-2", name: "Other" }, connection: "c-9" }));
  it.each([["a new page at the top level", topPage], ["a comment", comment]])("never runs %s, and the request ends", async (_name, call) => {
    const w = world();
    const id = idOf(await w.page(call));
    w.app.owner.decide(id, "allow_once");
    other(w);
    expect(await w.check(id)).toMatchObject({ write: null, pending: null, message: expect.stringContaining("workspace") });
    expect(w.states(id)).toEqual(["denied"]);
    expect(w.notion.writes).toEqual([]);
    expect(idOf(await w.page(call))).not.toBe(id);
  });

  it("a sign-in to another workspace during the last check stops the write", async () => {
    const w = world();
    const id = idOf(await w.page(topPage));
    w.app.owner.decide(id, "allow_once");
    const prepare = w.notion.prepare.bind(w.notion);
    w.notion.prepare = async (tool) => { await prepare(tool); other(w); };
    expect(await w.check(id)).toMatchObject({ write: null, message: expect.stringContaining("workspace") });
    expect(w.notion.writes).toEqual([]);
  });

  it("an old approval at the top level ends at the upgrade, and one that names a page stays", async () => {
    const w = world();
    const [top, page] = [idOf(await w.page(topPage)), idOf(await w.page(comment))];
    for (const id of [top, page]) w.app.owner.decide(id, "allow_once");
    w.upgrade();
    expect(await w.check(top)).toMatchObject({ write: null, pending: null });
    expect(lastNote(w, top)).toBe("unknown_change");
    expect(await w.check(page)).toMatchObject({ write: { done: true } });
    expect(w.notion.writes).toHaveLength(1);
  });
});

it("a table of a test build goes away, and the keys come back from the requests (4-M1)", async () => {
  const w = world();
  const id = idOf(await w.draft());
  before8(w.db, `UPDATE schema_version SET version = 7; CREATE TABLE write_keys (id INTEGER PRIMARY KEY, agent TEXT NOT NULL, key TEXT NOT NULL, target TEXT, state TEXT NOT NULL, request_id TEXT UNIQUE, command_id TEXT UNIQUE);
    INSERT INTO write_keys (agent, key, state, request_id) VALUES ('bot', 'old-key', 'old-state', '${id}')`);
  initSchema(w.db);
  w.restart();
  expect(idOf(await w.draft())).toBe(id);
  // A current table stays as it is.
  const rows = () => w.db.prepare("SELECT * FROM write_keys").all();
  const before = rows();
  initSchema(w.db);
  expect(rows()).toEqual(before);
});

describe("a Gmail reply (4-M2, 4-M3)", () => {
  const reply = (w: ReturnType<typeof world>, over: object = {}) => w.app.gmail!.sendMessage(w.ctx(), { threadId: "thr1", body: "Fictional reply", purpose: "Reply", ...over });
  const send = async (w: ReturnType<typeof world>, over: object = {}) => { const id = idOf(await reply(w, over)); w.app.owner.decide(id, "allow_once"); return w.check(id); };
  const answer = (w: ReturnType<typeof world>, from: string) => w.mail.messages.set("msg2", mail("msg2", { From: from, To: "alex@salvor.example", Subject: "Re: Fictional budget",
    "Message-ID": "<next@partner.example>", "In-Reply-To": "<orig-1@partner.example>", References: "<root-1@partner.example> <orig-1@partner.example>" }, "More", { threadId: "thr1" }));

  it("given and automatic recipients are one change, before and after the send", async () => {
    const w = world();
    const id = idOf(await reply(w));
    expect(idOf(await reply(w, { to: ["kim@partner.example"] }))).toBe(id);
    expect(idOf(await reply(w, { replyToMessageId: "msg1" }))).toBe(id);
    w.app.owner.decide(id, "allow_once");
    expect(await w.check(id)).toMatchObject({ written: true });
    for (const over of [{}, { to: ["kim@partner.example"] }, { replyToMessageId: "msg1" }]) expect(await reply(w, over)).toMatchObject(DONE);
    expect(w.mail.sends).toHaveLength(1);
  });

  it("an answer to a newer message is another change, also to the same person", async () => {
    for (const from of ["lee@third.example", "kim@partner.example"]) {
      const w = world();
      expect(await send(w)).toMatchObject({ written: true });
      answer(w, from);
      expect(await send(w)).toMatchObject({ written: true });
      expect(await reply(w)).toMatchObject(DONE);
      expect(w.mail.sends).toHaveLength(2);
    }
  });

  it("a second reply does not hide the first one", async () => {
    const w = world();
    await send(w);
    await send(w, { body: "One more thing" });
    expect(await reply(w)).toMatchObject(DONE);
    expect(w.mail.sends).toHaveLength(2);
  });

  it("a send with an unknown result is not sent again", async () => {
    const w = world();
    w.mail.nextWrite = ["lost"];
    await send(w);
    expect(await reply(w)).toMatchObject(UNKNOWN);
    expect(w.mail.sends).toHaveLength(1);
  });

  it.each(["pending", "approved_once"])("an old one that is %s ends at the upgrade, and nothing goes out", async (state) => {
    const w = world();
    const id = idOf(await reply(w));
    if (state === "approved_once") w.app.owner.decide(id, "allow_once");
    w.upgrade();
    expect(await w.check(id)).toMatchObject({ written: false, pending: null });
    expect(w.states(id)).toEqual(["expired"]);
    expect(w.mail.sends).toEqual([]);
    expect(idOf(await reply(w))).not.toBe(id);
  });
});

describe("a Drive file of an older Warden (4-M4)", () => {
  const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
  const old = (w: ReturnType<typeof world>, mimeType: string, text: string, createdTime: string) => {
    const content = sha({ name: "Plan", mimeType, media: sha(text) });
    w.drive.store.set("oldfile", { id: "oldfile", name: "Plan", mimeType, parents: ["fldFinance"], owners: [{ me: true }], createdTime, version: "1",
      appProperties: { warden_key: sha({ agent: "bot", account: "work", folder: "fldFinance", content }).slice(0, 40) } });
  };
  const LATER = "2026-10-15T12:00:01Z";
  it.each([
    ["a document can come from other bytes, so it is not the same file", { type: "document" }, "application/vnd.google-apps.document", "<b>Plan</b>", LATER, 1],
    ["a spreadsheet comes from CSV only", { type: "spreadsheet", content: "a,b" }, "application/vnd.google-apps.spreadsheet", "a,b", LATER, 0],
    ["a file from before this agent is not its file", { type: "spreadsheet", content: "a,b" }, "application/vnd.google-apps.spreadsheet", "a,b", "2026-10-15T11:59:59Z", 1],
  ])("%s", async (_name, over, mime, text, at, created) => {
    const w = world();
    old(w, mime, text, at);
    w.app.rules.setOwnerRule("*", "gdrive:folder:fldFinance", "allow", "create");
    expect(await w.file(over)).toMatchObject({ written: true });
    expect(w.drive.created).toHaveLength(created);
  });
});

describe("a later change of other fields (4-M5)", () => {
  const set = (properties: Record<string, unknown>) => edit({ properties });
  it("a title does not end a status, and a new status does", async () => {
    const w = world(); allowNotion(w);
    await w.page(set({ Status: "Done" }));
    await w.page(set({ Name: "New title" }));
    await w.page(edit({ command: "replace_content", new_str: "Text" }));
    await w.page(set({ Status: "Done", Owner: "Kim" }));
    expect(await w.page(set({ Status: "Done" }))).toMatchObject(DONE);
    expect(w.notion.writes).toHaveLength(4);
    await w.page(set({ Status: "Open", Owner: "Kim" }));
    expect(await w.page(set({ Status: "Done" }))).toMatchObject({ write: { done: true } });
  });

  it("a label does not end another label", async () => {
    const w = world();
    const label = (addLabels: string[], removeLabels: string[] = []) => w.app.gmail!.modifyLabels(w.ctx(), { messageId: "msg1", addLabels, removeLabels, purpose: "Sort" });
    const run = async (...args: Parameters<typeof label>) => { const id = idOf(await label(...args)); w.app.owner.decide(id, "allow_once"); return w.check(id); };
    await run(["STARRED"]);
    await run(["IMPORTANT"]);
    expect(await label(["STARRED"])).toMatchObject(DONE);
    await run([], ["STARRED"]);
    expect(await run(["STARRED"])).toMatchObject({ written: true });
  });
});

/* ---------- The fifth review ---------- */

describe("a command of an agent that lost its ID before the upgrade (5-B1)", () => {
  it.each([["a new agent", (w: ReturnType<typeof world>) => { w.app.agents.add("bot"); }], ["an older agent", (w: ReturnType<typeof world>) => { w.app.agents.rename("other", "bot"); }]])("ends the approval when %s has the ID now", async (_name, take) => {
    const w = world();
    const id = idOf(await w.page(comment));
    w.app.owner.decide(id, "allow_once");
    allowNotion(w);
    w.db.exec("DELETE FROM write_keys");
    expect(await w.page(comment)).toMatchObject({ write: { done: true } });
    w.wait(1000);
    w.app.agents.rename("bot", "renamed");
    take(w);
    w.wait(REPEAT_WINDOW_MS + 1);
    w.upgrade();
    expect(await w.app.warden.checkRequest(w.ctx("renamed"), id)).toMatchObject({ write: null, pending: null });
    expect(lastNote(w, id)).toBe("change_may_be_done");
    expect(w.notion.writes).toHaveLength(1);
  });

  it("the approved command of another agent ends nothing", async () => {
    const w = world();
    const mine = idOf(await w.page(comment));
    const theirs = idOf(await w.page(comment, "other"));
    for (const id of [mine, theirs]) w.app.owner.decide(id, "allow_once");
    await w.app.warden.checkRequest(w.ctx("other"), theirs);
    w.upgrade();
    expect(await w.check(mine)).toMatchObject({ write: { done: true } });
  });
});

describe("the identity of an agent (5-B2)", () => {
  const read: NotionCall = { tool: "notion_fetch", id: ROADMAP };
  const kinds: Array<[string, NotionCall]> = [["a change", comment], ["a read", read]];
  it.each(kinds)("a removed agent leaves no open request of %s, and the next one with its ID gets nothing in the same millisecond", async (_name, call) => {
    const w = world();
    const [open, approved] = [idOf(await w.page(call)), idOf(await w.page({ tool: "notion_fetch", id: WIKI }))];
    w.app.owner.decide(approved, "allow_once");
    w.app.agents.remove("bot");
    for (const id of [open, approved]) { expect(w.states(id)).toEqual(["expired"]); expect(lastNote(w, id)).toBe("agent_removed"); }
    w.app.agents.add("bot");
    for (const id of [open, approved]) expect(await w.check(id)).toMatchObject({ status: "not_available", page: null, write: null, pending: null });
    expect(w.app.owner.list()).toEqual([]);
  });

  it.each(kinds)("a request of %s from before the upgrade ends when the agent is not older than it", async (_name, call) => {
    for (const wait of [0, 5000]) {
      const w = world();
      const id = idOf(await w.page(call));
      w.app.owner.decide(id, "allow_once");
      w.wait(wait);
      w.db.exec("DELETE FROM agents WHERE id = 'bot'");
      w.app.agents.add("bot");
      w.upgrade();
      // Before the first call too, the owner cannot answer it for the wrong agent.
      expect(w.app.lifecycle.ownerApproved()).toEqual([]);
      expect(await w.check(id)).toMatchObject({ page: null, write: null, pending: null });
      expect(lastNote(w, id)).toBe("unknown_agent");
      expect(w.notion.writes).toEqual([]);
    }
  });

  it.each(kinds)("a rename keeps the approval of %s, also after the upgrade", async (_name, call) => {
    const w = world();
    const id = idOf(await w.page(call));
    w.app.owner.decide(id, "allow_once");
    const { uid } = w.app.agents.get("bot")!;
    w.app.agents.rename("bot", "renamed");
    expect(w.app.agents.get("renamed")!.uid).toBe(uid);
    w.app.agents.add("bot");
    expect(await w.check(id)).toMatchObject({ page: null, write: null });
    w.upgrade();
    const got = await w.app.warden.checkRequest(w.ctx("renamed"), id) as unknown as { page: unknown; write: unknown };
    expect(got.page ?? got.write).toBeTruthy();
  });

  it("an attachment handle does not stay for the next agent with the ID", () => {
    const w = world();
    for (const leave of [() => w.app.agents.remove("bot"), () => w.app.agents.rename("bot", "renamed")]) {
      w.db.prepare("INSERT INTO attachment_handles (id, agent, request_id, source, operation, via, type, size, locator, created_at, expires_at) VALUES ('att_x', 'bot', NULL, 'email', 'read', 'rule', 'text/plain', 1, '{}', '2026-10-15', '2099-01-01')").run();
      leave();
      expect(w.db.prepare("SELECT * FROM attachment_handles").all()).toEqual([]);
      w.app.agents.add("bot");
    }
  });
});

describe("a Notion retry after a change of the workspace (5-B3)", () => {
  /** The real source and the real retry code, against a server that takes the tokens of two workspaces with the same tools. */
  async function live() {
    const fake = await startFakeNotion();
    cleanup.push(() => fake.close());
    for (const token of ["at-one", "at-two"]) fake.accessTokens.add(token);
    const sent: Array<string | null> = [];
    const hook = { status: 0, onWrite: () => {} };
    const notionFetch: typeof fetch = async (input, init) => {
      const { method, params } = (init?.body ? JSON.parse(String(init.body)) : {}) as { method?: string; params?: { name?: string } };
      if (method === "tools/call" && params?.name !== "notion-fetch") {
        sent.push(new Headers(init?.headers).get("authorization"));
        const status = hook.status;
        hook.status = 0;
        hook.onWrite();
        if (status) return new Response(null, { status, headers: { "retry-after": "0" } });
      }
      return fetch(input, init);
    };
    const w = world(tempDb(), { config: `notion: { mcp_url: "${fake.mcpUrl}" }\n`, notionFetch });
    const fingerprint = await new UpstreamMcp({ url: fake.mcpUrl, allowlist: NOTION_ALLOWLIST, textResult: true, bearer: async () => "at-one", refresh: async () => undefined }).fingerprint();
    const signIn = (n: "one" | "two") => { const c = credentials({ workspace: { id: `ws-${n}`, name: "Team" }, connection: `c-${n}` }); w.vault.save({ ...c, resource: fake.mcpUrl, tokens: { ...c.tokens, access_token: `at-${n}` }, fingerprint }); };
    signIn("one");
    return { w, fake, sent, hook, signIn };
  }

  it.each([429, 401])("stops the second try after HTTP %i, and the approval ends", async (status) => {
    const { w, fake, sent, hook, signIn } = await live();
    const id = idOf(await w.page(topPage));
    w.app.owner.decide(id, "allow_once");
    hook.status = status;
    hook.onWrite = () => signIn("two");
    expect(await w.check(id)).toMatchObject({ write: null, pending: null, message: expect.stringContaining("workspace") });
    expect(sent).toEqual(["Bearer at-one"]);
    expect(fake.mcpCalls.filter((c) => c.tool === "notion-create-pages")).toEqual([]);
    expect(w.states(id)).toEqual(["denied"]);
    expect(w.app.executions.forRequest(id)).toMatchObject([{ state: "failed_before_send" }]);
    // Also when the owner goes back to the first workspace.
    signIn("one");
    expect(await w.check(id)).toMatchObject({ write: null });
    expect(sent).toHaveLength(1);
  });

  it("the second try goes out in the same workspace", async () => {
    const { w, sent, hook } = await live();
    const id = idOf(await w.page(topPage));
    w.app.owner.decide(id, "allow_once");
    hook.status = 429;
    expect(await w.check(id)).toMatchObject({ write: { done: true } });
    expect(sent).toEqual(["Bearer at-one", "Bearer at-one"]);
  });
});

it("a second approval of a finished change clears its content and gives the same receipt each time (5-M1)", async () => {
  const w = world();
  const [first, second] = await twice(w, () => w.draft());
  await w.check(first);
  w.upgrade();
  for (let n = 0; n < 2; n++) {
    expect(await w.check(second)).toMatchObject({ written: false, ...DONE });
    w.app.pending.sweepFinished();
    const row = w.app.pending.peek(second)!;
    expect(row).toMatchObject({ purpose: "", payload: { payload: { cleared: true } }, items: [{ state: "delivered" }] });
    expect(JSON.stringify(row)).not.toContain("kim@partner.example");
    w.wait(REPEAT_WINDOW_MS + 1);
  }
  expect(w.mail.writes).toHaveLength(1);
});

describe("a reply to an email that the owner sent (5-M2)", () => {
  const reply = (w: ReturnType<typeof world>, over: object = {}) => w.app.gmail!.sendMessage(w.ctx(), { threadId: "thr1", to: ["kim@partner.example"], body: "Fictional reply", purpose: "Reply", ...over });
  const approve = async (w: ReturnType<typeof world>, r: { pending: { request_id: string } | null }) => { w.app.owner.decide(idOf(r), "allow_once"); return w.check(idOf(r)); };
  const owner = (w: ReturnType<typeof world>, id: string) => w.mail.messages.set(id, mail(id, { From: "alex@salvor.example", To: "kim@partner.example", Subject: "Re: Fictional budget",
    "Message-ID": `<${id}@mail.example>`, "In-Reply-To": "<orig-1@partner.example>", References: "<root-1@partner.example> <orig-1@partner.example>" }, "From the owner", { threadId: "thr1", labelIds: ["SENT"] }));

  it("two named messages are two replies, and each one is sent one time", async () => {
    const w = world();
    owner(w, "own1"); owner(w, "own2");
    for (const replyToMessageId of ["own1", "own2"]) {
      expect(await approve(w, await reply(w, { replyToMessageId }))).toMatchObject({ written: true });
      expect(await reply(w, { replyToMessageId })).toMatchObject(DONE);
    }
    expect(w.mail.sends).toHaveLength(2);
  });

  it("the newest message counts when the owner sent it, and a retry finds the reply", async () => {
    const w = world();
    expect(await approve(w, await reply(w))).toMatchObject({ written: true });
    owner(w, "own1");
    expect(await approve(w, await reply(w))).toMatchObject({ written: true });
    expect(await reply(w)).toMatchObject(DONE);
    expect(w.mail.sends).toHaveLength(2);
  });

  it("finds two sends with a lost answer, also after a change of their labels", async () => {
    const w = world();
    for (const over of [{}, { body: "One more thing" }]) { w.mail.nextWrite = ["lost"]; await approve(w, await reply(w, over)); }
    const sent = [...w.mail.messages.values()].at(-1)!;
    expect(sent.labelIds).toContain("SENT");
    await approve(w, await w.app.gmail!.modifyLabels(w.ctx(), { messageId: sent.id, addLabels: ["STARRED"], purpose: "Sort" }));
    for (const over of [{}, { body: "One more thing" }]) expect(await reply(w, over)).toMatchObject(UNKNOWN);
    expect(w.mail.sends).toHaveLength(2);
  });

  it("a draft that went out still answers the first message", async () => {
    const w = world();
    const create = () => w.app.gmail!.createDraft(w.ctx(), { threadId: "thr1", body: "Fictional reply", purpose: "Reply" });
    const { draft_id: draftId } = await approve(w, await create()) as { draft_id: string };
    expect(await approve(w, await w.app.gmail!.sendDraft(w.ctx(), { draftId, purpose: "Send" }))).toMatchObject({ written: true });
    // Gmail gives each sent message a Message-ID.
    [...w.mail.messages.values()].at(-1)!.payload.headers.push({ name: "Message-ID", value: "<sent@mail.example>" });
    expect(await create()).toMatchObject(DONE);
  });
});

describe("one new Drive file through two tools (5-M3)", () => {
  const input = { name: "note.txt", folder: "gdrive:folder:fldFinance", purpose: "A fictional change" };
  const create = (w: ReturnType<typeof world>, content_type = "text/plain") => w.app.drive.createFile(w.ctx(), { ...input, type: "file", content: "Text", content_type });
  const upload = (w: ReturnType<typeof world>) => w.app.drive.uploadFile(w.ctx(), { ...input, mime_type: "text/plain", data_base64: Buffer.from("Text").toString("base64") });
  it("is one request and one file, and another media type is another file", async () => {
    const w = world();
    const id = idOf(await create(w));
    expect(idOf(await upload(w))).toBe(id);
    expect(idOf(await create(w, "text/markdown"))).not.toBe(id);
    w.app.owner.decide(id, "allow_once");
    expect(await w.check(id)).toMatchObject({ written: true });
    for (const again of [create, upload]) expect(await again(w)).toMatchObject(DONE);
    expect(w.drive.created).toHaveLength(1);
  });

  it("an old write of the other tool ends the approval at the upgrade", async () => {
    const w = world();
    const id = idOf(await create(w));
    w.app.owner.decide(id, "allow_once");
    w.db.exec("DELETE FROM write_keys");
    w.app.rules.setOwnerRule("*", "gdrive:folder:fldFinance", "allow", "create");
    expect(await upload(w)).toMatchObject({ written: true });
    w.upgrade();
    expect(await w.check(id)).toMatchObject({ written: false });
    expect(lastNote(w, id)).toBe("change_may_be_done");
    expect(w.drive.created).toHaveLength(1);
  });
});

describe("the old key of a Drive file (5-M4)", () => {
  const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
  const mimeType = "application/vnd.google-apps.spreadsheet";
  const sheet = (w: ReturnType<typeof world>) => w.file({ type: "spreadsheet", content: "a,b" });
  const old = (w: ReturnType<typeof world>) => {
    const content = sha({ name: "Plan", mimeType, media: sha("a,b") });
    w.drive.store.set("oldfile", { id: "oldfile", name: "Plan", mimeType, parents: ["fldFinance"], owners: [{ me: true }], createdTime: w.clock.now.toISOString(), version: "1",
      appProperties: { warden_key: sha({ agent: "bot", account: "work", folder: "fldFinance", content }).slice(0, 40) } });
    w.app.rules.setOwnerRule("*", "gdrive:folder:fldFinance", "allow", "create");
  };

  it("does not find a file of an account that the owner replaced", async () => {
    const w = world();
    old(w);
    // The account row can be as old as the file. Warden cannot tell then.
    for (const at of [w.clock.now, new Date(w.clock.now.getTime() + 5000)]) {
      w.db.prepare("UPDATE email_accounts SET created_at = ?").run(at.toISOString());
      const before = w.drive.created.length;
      expect(await sheet(w)).toMatchObject({ written: true });
      expect(w.drive.created).toHaveLength(before + 1);
      w.drive.store.get(w.drive.created.at(-1)!.meta.id!)!.trashed = true;
    }
  });

  it("the command, the audit and the receipt name the file that existed", async () => {
    const w = world();
    w.db.prepare("UPDATE email_accounts SET created_at = '2026-01-01T00:00:00.000Z'").run();
    old(w);
    expect(await sheet(w)).toMatchObject({ written: true, files: [{ id: "oldfile" }] });
    expect(w.drive.created).toEqual([]);
    const { entry } = w.app.audit.tail(1)[0]!;
    expect(entry).toMatchObject({ args: { file: "gdrive:file:oldfile" }, items: [{ resource: "gdrive:file:oldfile", outcome: "written" }] });
    expect(w.app.executions.get(entry.write!.command_id)).toMatchObject({ state: "succeeded", resource: "gdrive:file:oldfile" });
    expect(await sheet(w)).toMatchObject(DONE);
    expect(w.app.audit.tail(1)[0]!.entry.args).toMatchObject({ file: "gdrive:file:oldfile" });
  });
});

/* ---------- The review of f3c9dfe ---------- */

const signInOther = (w: ReturnType<typeof world>) => w.vault.save(credentials({ workspace: { id: "ws-2", name: "Team" }, connection: "c-2" }));
const people: NotionCall = { tool: "notion_get_users", query: null };
const teams: NotionCall = { tool: "notion_get_teams", query: null };
const search: NotionCall = { tool: "notion_search", query: "*", limit: 5 };

describe("a Notion read belongs to its workspace (6-B1)", () => {
  it.each([["people", people], ["teams", teams], ["a search", search]])("an approval of %s gives nothing from another workspace", async (_name, call) => {
    const w = world();
    const id = idOf(await w.page(call));
    w.app.owner.decide(id, "allow_once");
    signInOther(w);
    const before = w.notion.calls.length;
    expect(await w.check(id)).toMatchObject({ status: "not_available", people: [], results: [], pending: null, message: expect.stringContaining("workspace") });
    expect(w.notion.calls).toHaveLength(before);
    expect(w.states(id)).toEqual(["denied"]);
  });

  it("the same workspace still gets its approved read, also after a new sign-in", async () => {
    const w = world();
    const id = idOf(await w.page(people));
    w.app.owner.decide(id, "allow_once");
    w.vault.save(credentials({ workspace: { id: "ws-1", name: "New name" }, connection: "c-2" }));
    expect((await w.check(id) as unknown as { people: unknown[] }).people.length).toBeGreaterThan(0);
  });

  it("an old approval with no workspace ends at the upgrade, and one that names a page stays", async () => {
    const w = world();
    const page = idOf(await w.page({ tool: "notion_fetch", id: ROADMAP }));
    const old = [idOf(await w.page(people)), idOf(await w.page(teams)), idOf(await w.page(search))];
    for (const id of [page, ...old]) w.app.owner.decide(id, "allow_once");
    w.upgrade();
    for (const id of old) {
      expect(await w.check(id)).toMatchObject({ people: [], results: [], pending: null });
      expect([w.states(id), lastNote(w, id)]).toEqual([["expired"], "unknown_change"]);
    }
    expect(await w.check(page)).toMatchObject({ page: { id: ROADMAP } });
  });

  it("the real source binds the token of each request, and the cache keeps the workspaces apart", async () => {
    const fake = await startFakeNotion();
    cleanup.push(() => fake.close());
    for (const token of ["at-one", "at-two"]) fake.accessTokens.add(token);
    const sent: Array<string | null> = [];
    let onCall: (() => Response | undefined) | undefined;
    const notionFetch: typeof fetch = async (input, init) => {
      if (init?.body && (JSON.parse(String(init.body)) as { method?: string }).method === "tools/call") {
        sent.push(new Headers(init.headers).get("authorization"));
        const answer = onCall?.();
        if (answer) return answer;
      }
      return fetch(input, init);
    };
    const w = world(tempDb(), { config: `notion: { mcp_url: "${fake.mcpUrl}" }\n`, notionFetch });
    const fingerprint = await new UpstreamMcp({ url: fake.mcpUrl, allowlist: NOTION_ALLOWLIST, textResult: true, bearer: async () => "at-one", refresh: async () => undefined }).fingerprint();
    const signIn = (n: "one" | "two") => { const c = credentials({ workspace: { id: `ws-${n}`, name: "Team" }, connection: `c-${n}` }); w.vault.save({ ...c, resource: fake.mcpUrl, tokens: { ...c.tokens, access_token: `at-${n}` }, fingerprint }); };
    signIn("one");
    const read = async () => { const id = idOf(await w.page(people)); w.app.owner.decide(id, "allow_once"); return { id, got: await w.check(id) as unknown as { people: unknown[]; message: string | null } }; };
    expect((await read()).got.people.length).toBeGreaterThan(0);
    await read();
    expect(sent).toEqual(["Bearer at-one"]);
    signIn("two");
    expect((await read()).got.people.length).toBeGreaterThan(0);
    expect(sent).toEqual(["Bearer at-one", "Bearer at-two"]);
    // The owner signs in to another workspace while Notion refuses the first try. The second try does not go out.
    w.wait(3_600_000);
    onCall = () => { onCall = undefined; signIn("one"); return new Response(null, { status: 401 }); };
    const stopped = await read();
    expect(stopped.got).toMatchObject({ people: [], message: expect.stringContaining("workspace") });
    expect(w.states(stopped.id)).toEqual(["denied"]);
    expect(sent).toEqual(["Bearer at-one", "Bearer at-two", "Bearer at-two"]);
  });
});

describe("an attachment handle of an agent that is gone (6-B2)", () => {
  const input = { requestId: null, source: "whatsapp", operation: "read", via: "approval", type: "text/plain", size: 1, locator: {} } as const;
  const store = (w: ReturnType<typeof world>) => new AttachmentStore(w.db, () => w.clock.now, 60, { byUid: true });

  it("an old handle works for nobody after the upgrade", () => {
    const w = world();
    const id = store(w).mint({ agent: "bot", agentUid: w.app.agents.get("bot")!.uid, ...input });
    expect(store(w).get(id, "bot")).toBeDefined();
    w.db.exec("DELETE FROM agents WHERE id = 'bot'");
    w.wait(11 * 60_000);
    w.upgrade();
    w.app.agents.add("bot");
    expect([store(w).get(id, "bot"), store(w).sourceOf(id, "bot")]).toEqual([undefined, undefined]);
  });

  it("a new handle works only for the identity that got it", () => {
    const w = world();
    const uid = w.app.agents.get("bot")!.uid!;
    const id = store(w).mint({ agent: "bot", agentUid: uid, ...input });
    expect(store(w).sourceOf(id, "bot")).toBe("whatsapp");
    w.db.exec("DELETE FROM agents WHERE id = 'bot'");
    w.app.agents.add("bot");
    expect(store(w).get(id, "bot")).toBeUndefined();
    // A call of the first agent that ends late gives the new one nothing.
    const late = store(w).mint({ agent: "bot", agentUid: uid, ...input });
    expect(store(w).get(late, "bot")).toBeUndefined();
    expect(store(w).get(store(w).mint({ agent: "bot", ...input }), "bot")).toBeUndefined();
  });

  it("the hosted profile keeps the handles by the agent ID", () => {
    const w = world();
    const hosted = new AttachmentStore(w.db, () => w.clock.now, 60);
    expect(hosted.get(hosted.mint({ agent: "bot", ...input }), "bot")).toBeDefined();
  });
});

describe("a final refusal of a write under a rule ends the request that it used up (6-M1, 6-M7)", () => {
  const both = [["approved_once"], ["pending"]] as const;
  it.each(both)("another Notion workspace, with a request that is %s", async (state) => {
    const w = world();
    const id = idOf(await w.page(comment));
    if (state === "approved_once") w.app.owner.decide(id, "allow_once");
    allowNotion(w);
    w.notion.failWriteWith = new NotionWorkspaceError();
    expect(await w.page(comment)).toMatchObject({ write: null, message: expect.stringContaining("workspace") });
    expect(w.states(id)).toEqual(["denied"]);
    w.notion.failWriteWith = null;
    w.app.rules.setOwnerRule("*", `notion:page:${ROADMAP}`, "ask", "comment");
    expect(await w.check(id)).toMatchObject({ write: null });
    expect(w.notion.writes).toEqual([]);
  });

  it.each(both)("Gmail refuses with HTTP 400, with a request that is %s", async (state) => {
    const w = world();
    const id = idOf(await w.draft());
    if (state === "approved_once") w.app.owner.decide(id, "allow_once");
    allowDrafts(w);
    w.mail.nextWrite = [400];
    expect(await w.draft()).toMatchObject({ written: false });
    expect(w.states(id)).toEqual(["denied"]);
    expect(w.app.pending.peek(id)).toMatchObject({ purpose: "", payload: { payload: { cleared: true } } });
    w.app.rules.setOwnerRule("*", "email:work:*", "ask", "create");
    expect(await w.check(id)).toMatchObject({ written: false });
    expect(w.mail.writes).toHaveLength(1);
  });

  it("a Google Calendar event whose ID is taken", async () => {
    const w = world();
    const id = idOf(await w.event());
    w.app.owner.decide(id, "allow_once");
    w.app.rules.setOwnerRule("*", "gcal:*", "allow", "create");
    w.app.rules.setOwnerRule("*", `gcal:calendar:${(w.app.pending.peek(id)!.payload!.payload as { calendar: string }).calendar}`, "allow", "create");
    w.calendar.insert = async () => "exists";
    w.calendar.event = async (_calendar, event) => ({ id: event, status: "cancelled" });
    expect(await w.event()).toMatchObject({ created: false, pending: null });
    expect(w.states(id)).toEqual(["denied"]);
  });
});

it.each([["the approval", false], ["a rule", true]])("a refusal for now gives nothing back to an agent that the owner removed, with %s (6-M3)", async (_name, rule) => {
  const w = world();
  const id = idOf(await w.draft());
  w.app.owner.decide(id, "allow_once");
  if (rule) allowDrafts(w);
  w.mail.nextWrite = [429];
  const ctx = w.ctx();
  w.mail.before = (call) => { if (call.method === "POST") w.app.agents.remove("bot"); };
  await (rule ? w.app.gmail!.createDraft(ctx, DRAFT) : w.app.warden.checkRequest(ctx, id));
  expect(w.mail.writes).toHaveLength(1);
  expect([w.states(id), lastNote(w, id)]).toEqual([["expired"], "agent_removed"]);
  expect(w.app.pending.peek(id)).toMatchObject({ purpose: "", payload: { payload: { cleared: true } } });
});

describe("a stored request with broken JSON (6-M6)", () => {
  it.each(["{broken", '{"warden_payload":1,"done":{"a":1},"connector":"superlist"'])("stops no other call and no removal of its agent: %s", async (operation) => {
    const w = world();
    const id = idOf(await w.page(comment, "other"));
    w.app.owner.decide(id, "allow_once");
    w.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(operation, id);
    before8(w.db, "UPDATE schema_version SET version = 6");
    initSchema(w.db);
    w.restart();
    allowNotion(w);
    expect(await w.page(comment)).toMatchObject({ write: { done: true } });
    // Nothing delivers it.
    expect(await w.app.warden.checkRequest(w.ctx("other"), id)).toMatchObject({ status: "not_available", pending: null });
    expect(w.notion.writes).toHaveLength(1);
    expect(w.app.lifecycle.ownerApproved()).toMatchObject([{ unreadable: true }]);
    expect(w.app.agents.remove("other")).toBe(true);
    expect([w.states(id), lastNote(w, id)]).toEqual([["expired"], "agent_removed"]);
    expect(w.app.pending.peek(id)).toMatchObject({ purpose: "" });
    w.app.pending.sweep();
    w.app.pending.sweepFinished();
  });

  it("expires at its time", async () => {
    const w = world();
    const id = idOf(await w.page(comment));
    w.db.prepare("UPDATE pending_requests SET operation = '{broken' WHERE id = ?").run(id);
    w.wait(1000 * 3_600_000);
    expect(w.app.owner.list()).toEqual([]);
    expect(w.states(id)).toEqual(["expired"]);
  });
});

describe("a reply after a send with a lost answer (6-M2)", () => {
  const reply = (w: ReturnType<typeof world>, over: object = {}) => w.app.gmail!.sendMessage(w.ctx(), { threadId: "thr1", to: ["kim@partner.example"], body: "Fictional reply", purpose: "Reply", ...over });
  const lose = async (w: ReturnType<typeof world>) => {
    w.mail.nextWrite = ["lost"];
    const id = idOf(await reply(w));
    w.app.owner.decide(id, "allow_once");
    await w.check(id);
    w.mail.messages.set("own1", mail("own1", { From: "alex@salvor.example", To: "kim@partner.example", Subject: "Re: Fictional budget", "Message-ID": "<own1@mail.example>",
      "In-Reply-To": "<orig-1@partner.example>", References: "<root-1@partner.example> <orig-1@partner.example>" }, "From the owner", { threadId: "thr1", labelIds: ["SENT"] }));
  };

  it("needs the name of the message when the owner reconciled the send, and a named one is a new reply", async () => {
    const w = world();
    await lose(w);
    w.app.executions.reconcile(w.app.executions.unreconciled()[0]!.command_id, "applied");
    expect(await reply(w)).toMatchObject({ written: false, pending: null, message: expect.stringContaining("replyToMessageId") });
    expect(idOf(await reply(w, { replyToMessageId: "own1" }))).toBeTruthy();
    expect(await reply(w, { replyToMessageId: "msg1" })).toMatchObject(DONE);
    // Another text is no repeat, so it needs no name.
    expect(idOf(await reply(w, { body: "Another reply" }))).toBeTruthy();
    expect(w.mail.sends).toHaveLength(1);
  });

  it("without the owner's word, the result stays unknown, and the answer says how to go on", async () => {
    const w = world();
    await lose(w);
    const r = await reply(w);
    expect(r).toMatchObject(UNKNOWN);
    expect(r.message).toContain("replyToMessageId");
    expect(idOf(await reply(w, { replyToMessageId: "own1" }))).toBeTruthy();
  });
});
