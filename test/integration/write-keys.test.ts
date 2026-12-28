import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpstreamError } from "../../src/upstream/mcp.js";
import { REPEAT_WINDOW_MS } from "../../src/write-keys.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE, DRIVE_READONLY, GMAIL_MODIFY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { NotionVault, type NotionCredentials } from "../../src/notion/credentials.js";
import type { NotionCall } from "../../src/notion/types.js";
import { initSchema, SCHEMA_VERSION } from "../../src/store/sqlite/migrations/index.js";
import { FakeApprover, makeApp, tempDb } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";
import { FakeDriveApi } from "../helpers/fake-drive.js";
import { FakeMailbox } from "../helpers/fake-gmail-write.js";
import { MemoryNotionSource, ROADMAP } from "../helpers/fake-notion.js";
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

function world(db = tempDb()) {
  const home = mkdtempSync(join(tmpdir(), "warden-keys-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const vault = new NotionVault(home);
  vault.save(credentials({ workspace: { id: "ws-1", name: "Team" } }));
  const clock = { now: new Date("2026-10-15T12:00:00Z") };
  const fakes = { mail: new FakeMailbox(), drive: new FakeDriveApi(), calendar: new FakeCalendarApi(), notion: new MemoryNotionSource() };
  /** A new process of Warden on the same database. */
  const start = () => makeApp({}, () => clock.now, { calendarApiFor: () => fakes.calendar, driveApiFor: () => fakes.drive, notionSource: fakes.notion, notionHome: home,
    googleFetch: (input, init) => fakes.mail.fetch(input, init) }, "", db);
  const w = { ...fakes, db, vault, clock, app: start(), wait: (ms: number) => { clock.now = new Date(clock.now.getTime() + ms); },
    /** The database as the Warden before version 7 left it, and then the upgrade. */
    upgrade: () => {
      db.exec("DROP TABLE write_keys; UPDATE schema_version SET version = 6");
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
  h.db.exec("DROP TABLE write_keys; UPDATE schema_version SET version = 6");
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
