import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditEntry } from "../src/audit.js";
import { calendarAccess } from "../src/calendar/accounts.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";
import { headline } from "../src/web/activity.js";
import { ensureWebToken } from "../src/web/auth.js";
import { connectionsPage } from "../src/web/pages.js";
import { listWithin, targetCache } from "../src/web/pickers.js";
import { startWeb } from "../src/web/server.js";
import { resolveTarget, TargetError } from "../src/web/targets.js";
import { ruleSentence, targetPhrase, verbTable, type ChatNames } from "../src/web/words.js";
import { makeApp } from "./helpers.js";
import { CALENDARS, FakeCalendarApi } from "./helpers/fake-calendar.js";
import { RuleChanges, RuleInputError } from "../src/web/rule-changes.js";

const ALL = `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}`;
const FAMILY = "family123@group.calendar.google.com";
const NAMES: ChatNames = new Map([[`gcal:calendar:${FAMILY}`, { name: "Family", kind: "calendar" as const }]]);

function appWith(scopes: Record<string, string>) {
  const api = new FakeCalendarApi();
  const app = makeApp({}, undefined, { calendarApiFor: () => api });
  for (const [id, scope] of Object.entries(scopes)) {
    app.emailAccounts.add(id, `alex@${id}.example`, "api");
    app.emailAccounts.setStatus(id, "ok");
    app.googleTokens.save(id, { access_token: "at-secret-fictional", refresh_token: "rt-secret-fictional", expires_at: Date.now() + 86_400_000, scope });
  }
  return { app, api };
}

describe("rule words for calendars", () => {
  it("reads naturally, with the calendar name and the create verb", () => {
    expect(ruleSentence({ agent: "claude-code", resource: `gcal:calendar:${FAMILY}`, operation: "create", decision: "allow" }, NAMES))
      .toBe("Always allow Claude Code to add events to your calendar “Family”");
    expect(ruleSentence({ agent: "*", resource: "gcal:*", operation: "*", decision: "deny" })).toBe("Never let any agent read all your Google calendars");
    expect(ruleSentence({ agent: "*", resource: "gcal:*", operation: "search", decision: "ask" })).toBe("Always ask before any agent searches all your Google calendars");
    expect(targetPhrase(`gcal:event:${FAMILY}:fam001`, NAMES)).toBe("an event in your calendar “Family”");
    expect(targetPhrase(`gcal:calendar:${FAMILY}`)).toBe(`the Google calendar “${FAMILY}”`);
    expect(targetPhrase("warden://request/calendar")).toBe("your calendar");
  });

  it("keeps the Notion create verb for Notion and gives the form script a calendar verb", () => {
    expect(ruleSentence({ agent: "*", resource: "notion:page:0123456789abcdef0123456789abcdef", operation: "create", decision: "ask" }))
      .toMatch(/^Always ask before any agent adds pages to /);
    expect(verbTable()["allow|create|0"]).toBe("to add pages to");
    expect(verbTable()["allow|create|0|gcal"]).toBe("to add events to");
  });

  it("writes activity lines for each calendar tool", () => {
    const e = (over: Partial<AuditEntry>): AuditEntry => ({ ts: new Date().toISOString(), agent: "claude-code", tool: "gcal_list_events", question: null,
      purpose: null, task_id: null, jev: null, items: [], approval_path: "none", weak: false, status: "ok", request_id: null, source: "gcal", ...over });
    const returned = [{ resource: `gcal:calendar:${FAMILY}`, rule: "r", decision: "allow" as const, outcome: "returned", delivered_count: 2 }];
    expect(headline(e({ items: returned, args: { calendar: FAMILY } }), NAMES)).toBe("Claude Code read 2 events in your calendar “Family”");
    expect(headline(e({ tool: "gcal_list_calendars" }))).toBe("Claude Code listed your calendars");
    expect(headline(e({ tool: "gcal_create_event", args: { calendar: FAMILY, created: true },
      items: [{ resource: `gcal:event:${FAMILY}:x`, rule: "r", decision: "ask", approval: "allow_once", outcome: "created", delivered_count: 1 }] }), NAMES))
      .toBe("Claude Code added an event to your calendar “Family”");
    expect(headline(e({ tool: "gcal_create_event", items: [{ resource: "warden://request/calendar", rule: "r", decision: "ask", outcome: "pending" }] })))
      .toBe("Claude Code wants to add an event to your calendar");
    expect(headline(e({ tool: "gcal_get_event", status: "not_available", items: [{ resource: "gcal:*", rule: "r", decision: "deny", outcome: "denied" }] })))
      .toBe("Claude Code tried to open an event in your calendar and was blocked");
    expect(headline(e({ tool: "owner_decision", items: [{ resource: "warden://request/calendar", rule: "r", decision: "ask", approval: "allow_once", outcome: "approved" }] })))
      .toBe("You approved a request from Claude Code about your calendar");
  });
});

describe("rule targets: the generic lister", () => {
  it("resolves a calendar by name, ID, URI or 'primary'-free ID with @, and refuses unknown names", async () => {
    const { app } = appWith({ work: ALL });
    const calendars = () => app.calendar.ownerCalendars();
    expect(await resolveTarget(app, "gcal-calendar", "family", { calendars })).toBe(`gcal:calendar:${FAMILY}`);
    expect(await resolveTarget(app, "gcal-calendar", FAMILY, { calendars })).toBe(`gcal:calendar:${FAMILY}`);
    expect(await resolveTarget(app, "gcal-calendar", `gcal:calendar:${FAMILY}`, { calendars })).toBe(`gcal:calendar:${FAMILY}`);
    expect(await resolveTarget(app, "gcal-all", "", { calendars })).toBe("gcal:*");
    await expect(resolveTarget(app, "gcal-calendar", "Nothing", { calendars })).rejects.toBeInstanceOf(TargetError);
    // Offline: an ID with @ still works, a bare name does not.
    const offline = async () => { throw new Error("down"); };
    expect(await resolveTarget(app, "gcal-calendar", "other@group.calendar.google.com", { calendars: offline })).toBe("gcal:calendar:other@group.calendar.google.com");
    await expect(resolveTarget(app, "gcal-calendar", "Family", { calendars: offline })).rejects.toThrow(/cannot list/);
  });

  it("maps 'primary' to the real primary calendar ID, and refuses when it cannot", async () => {
    const { app } = appWith({ work: ALL });
    const calendars = () => app.calendar.ownerCalendars();
    // The fake Google account has alex@salvor.example as its primary calendar.
    expect(await resolveTarget(app, "gcal-calendar", "primary", { calendars })).toBe("gcal:calendar:alex@salvor.example");
    expect(await resolveTarget(app, "gcal-calendar", "gcal:calendar:Primary", { calendars })).toBe("gcal:calendar:alex@salvor.example");
    // Google is down: Warden refuses. It never returns gcal:calendar:primary.
    const offline = async () => { throw new Error("down"); };
    await expect(resolveTarget(app, "gcal-calendar", "primary", { calendars: offline })).rejects.toThrow(/cannot find your primary Google calendar/);
    await expect(resolveTarget(app, "gcal-calendar", "primary")).rejects.toBeInstanceOf(TargetError);
    // No calendar in the list is primary.
    const none = async () => ({ calendars: [{ resource: `gcal:calendar:${FAMILY}`, name: "Family", detail: null, primary: false }], accounts: ["alex@work.example"], failed: [] });
    await expect(resolveTarget(app, "gcal-calendar", "primary", { calendars: none })).rejects.toThrow(/cannot find your primary/);
  });

  it("refuses 'primary' when several Google accounts each have a primary calendar", async () => {
    const lists: Record<string, FakeCalendarApi> = {
      "alex@work.example": new FakeCalendarApi(CALENDARS),
      "alex@home.example": new FakeCalendarApi([{ id: "alex@home.example", summary: "Home", primary: true, accessRole: "owner", timeZone: "UTC" }]),
    };
    const app = makeApp({}, undefined, { calendarApiFor: (row) => lists[row.address]! });
    for (const id of ["work", "home"]) {
      app.emailAccounts.add(id, `alex@${id}.example`, "api");
      app.emailAccounts.setStatus(id, "ok");
      app.googleTokens.save(id, { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope: ALL });
    }
    await expect(resolveTarget(app, "gcal-calendar", "primary", { calendars: () => app.calendar.ownerCalendars() }))
      .rejects.toThrow(/Several Google accounts have calendar access: (alex@home\.example, alex@work\.example|alex@work\.example, alex@home\.example)\./);
  });

  /** several Google accounts. `lists` maps an address to its fake API; `scopes` overrides the token scope of one account. */
  function accountsApp(lists: Record<string, FakeCalendarApi>, scopes: Record<string, string> = {}) {
    const app = makeApp({}, undefined, { calendarApiFor: (row) => lists[row.address]! });
    for (const address of Object.keys(lists)) {
      const id = address.replace(/^alex@|\.example$/g, "");
      app.emailAccounts.add(id, address, "api");
      app.emailAccounts.setStatus(id, "ok");
      app.googleTokens.save(id, { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope: scopes[address] ?? ALL });
    }
    return app;
  }
  const HOME_NO_PRIMARY = [{ id: "shared-home@group.calendar.google.com", summary: "Home shared", primary: false, accessRole: "owner", timeZone: "UTC" }];

  it("refuses 'primary' when one account's calendar list fails among several", async () => {
    const home = new FakeCalendarApi(HOME_NO_PRIMARY);
    home.calendars = async () => { throw new Error("fictional outage"); };
    const app = accountsApp({ "alex@work.example": new FakeCalendarApi(CALENDARS), "alex@home.example": home });
    const calendars = () => app.calendar.ownerCalendars();
    // Before this fix, the failed account was skipped and 'primary' became the work account's primary calendar.
    await expect(resolveTarget(app, "gcal-calendar", "primary", { calendars })).rejects.toThrow(/did not save the rule.*alex@home\.example/);
    // A calendar ID still resolves from the accounts that answered.
    expect(await resolveTarget(app, "gcal-calendar", FAMILY, { calendars })).toBe(`gcal:calendar:${FAMILY}`);
  });

  it("refuses a calendar name when one account's calendar list fails, but a calendar ID still works", async () => {
    const home = new FakeCalendarApi([{ id: "family-home@group.calendar.google.com", summary: "Family", primary: false, accessRole: "owner", timeZone: "UTC" }]);
    home.calendars = async () => { throw new Error("fictional outage"); };
    const app = accountsApp({ "alex@work.example": new FakeCalendarApi(CALENDARS), "alex@home.example": home });
    const calendars = () => app.calendar.ownerCalendars();
    await expect(resolveTarget(app, "gcal-calendar", "Family", { calendars })).rejects.toThrow(/alex@home\.example.*did not save the rule.*calendar ID/);
    expect(await resolveTarget(app, "gcal-calendar", FAMILY, { calendars })).toBe(`gcal:calendar:${FAMILY}`);
    expect(await resolveTarget(app, "gcal-calendar", "family-home@group.calendar.google.com", { calendars })).toBe("gcal:calendar:family-home@group.calendar.google.com");
  });

  it("refuses 'primary' when more than one account has calendar access, also with only one primary calendar", async () => {
    const app = accountsApp({ "alex@work.example": new FakeCalendarApi(CALENDARS), "alex@home.example": new FakeCalendarApi(HOME_NO_PRIMARY) });
    await expect(resolveTarget(app, "gcal-calendar", "primary", { calendars: () => app.calendar.ownerCalendars() }))
      .rejects.toThrow(/Several Google accounts have calendar access: (alex@home\.example, alex@work\.example|alex@work\.example, alex@home\.example)\..*did not save the rule.*name or ID/);
  });

  it("maps 'primary' for the one healthy account with calendar access, also next to a Gmail-only account", async () => {
    const single = accountsApp({ "alex@work.example": new FakeCalendarApi(CALENDARS) });
    expect(await resolveTarget(single, "gcal-calendar", "primary", { calendars: () => single.calendar.ownerCalendars() })).toBe("gcal:calendar:alex@salvor.example");
    const mixed = accountsApp({ "alex@work.example": new FakeCalendarApi(CALENDARS), "alex@home.example": new FakeCalendarApi(HOME_NO_PRIMARY) },
      { "alex@home.example": GMAIL_READONLY });
    expect(await resolveTarget(mixed, "gcal-calendar", "primary", { calendars: () => mixed.calendar.ownerCalendars() })).toBe("gcal:calendar:alex@salvor.example");
  });

  it("the rule store path never saves 'primary' as a calendar ID", () => {
    const { app } = appWith({ work: ALL });
    const changes = new RuleChanges(app.db, app.rules, app.audit);
    const input = { agent: "claude-code", decision: "allow", operation: "create", note: "" };
    expect(() => changes.create("gcal:calendar:primary", input)).toThrow(RuleInputError);
    expect(() => changes.create("gcal:event:primary:evt1", { ...input, decision: "deny", operation: "*" })).toThrow(RuleInputError);
    expect(app.rules.list()).toEqual([]);
  });

  it("the cache waits a bounded time and shares one lookup", async () => {
    let calls = 0;
    const slow = () => new Promise<never>(() => { calls++; });
    expect(await listWithin(slow, 10)).toEqual([]);
    let now = 0;
    const cached = targetCache(async () => { calls++; return [{ resource: "gcal:calendar:a@b.example", name: "A", detail: null }]; }, () => now);
    await cached(); await cached();
    expect(calls).toBe(2);
    now = 61_000; await cached();
    expect(calls).toBe(3);
  });
});

describe("connections page", () => {
  const notion = { state: "not_connected" as const, workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null };
  it("counts read access as connected, notes read only, and keeps the reconsent command, with no token", () => {
    const { app } = appWith({ alpha: ALL, beta: `${GMAIL_READONLY} ${CALENDAR_READONLY}`, gamma: GMAIL_READONLY });
    const view = { whatsapp: { ok: false as const, cause: "not_configured" as const, detail: "x" }, accounts: app.emailAccounts.list(),
      calendar: calendarAccess(app.emailAccounts, app.googleTokens), drive: [], notion, agents: [] };
    const page = connectionsPage(view, Date.now()).html;
    expect(page).toContain('<h3><button type="button" class="svc-open" data-row-open="google-details" aria-haspopup="dialog" aria-label="Google Calendar details">Google Calendar</button></h3>');
    expect(page).toMatch(/id="google-calendar">[\s\S]*?<span class="count">2 accounts<\/span>[\s\S]*?<span class="pill allow">Healthy<\/span>/);
    expect(page).toContain('<li>Calendar <span class="note">read only</span></li>');
    expect(page).not.toContain("Partly on");
    expect(page).toContain("To turn on new events");
    expect(page).toContain("warden google reconsent beta");
    expect(page).toContain("warden google reconsent gamma");
    expect(page).toContain("<dt>Calendar</dt><dd>See events only</dd>");
    expect(page).toContain("<dt>Calendar</dt><dd>Off</dd>");
    expect(page).not.toContain("secret-fictional");
  });

  it("asks to connect Gmail first when no Google account exists", () => {
    const page = connectionsPage({ whatsapp: { ok: false, cause: "not_configured", detail: "x" }, accounts: [], calendar: [], drive: [], notion, agents: [] }, Date.now()).html;
    expect(page).toMatch(/id="google-calendar">[\s\S]*?data-open="connect-google-calendar"/);
    expect(page).toContain("One Google sign-in also asks for Google Calendar and Google Drive.");
  });
});

describe("web app with calendar rules", () => {
  let dir: string; let tokenPath: string; let token: string;
  let web: Awaited<ReturnType<typeof startWeb>> | undefined;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-web-gcal-")); tokenPath = join(dir, "web-token"); token = ensureWebToken(tokenPath).token; });
  afterEach(async () => { await web?.close(); web = undefined; rmSync(dir, { recursive: true, force: true }); });

  function send(method: string, path: string, opts: { cookie?: string; form?: Record<string, string> } = {}) {
    const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
    return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: web!.port, method, path, headers: { Host: `127.0.0.1:${web!.port}`,
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)), Origin: `http://127.0.0.1:${web!.port}` } : {}) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
  const cookieOf = (r: { headers: Record<string, unknown> }, name: string) => ((r.headers["set-cookie"] as string[] | undefined) ?? []).find((c) => c.startsWith(`${name}=`))?.split(";")[0];
  const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  async function login() {
    const form = await send("GET", "/login");
    const done = await send("POST", "/login", { cookie: cookieOf(form, "warden_login")!, form: { csrf: csrfOf(form.body), token } });
    const cookie = cookieOf(done, "warden_session")!;
    return { cookie, csrf: csrfOf((await send("GET", "/rules", { cookie })).body) };
  }

  it("refuses 'primary' with a clear message and saves no rule when Google cannot name the primary calendar", async () => {
    const { app, api } = appWith({ work: ALL });
    app.agents.add("claude-code");
    api.calendars = async () => { throw new Error("fictional outage"); };
    web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
    const { cookie, csrf } = await login();
    const r = await send("POST", "/rules", { cookie, form: { csrf, agent: "claude-code", kind: "gcal-calendar", target: "primary", decision: "allow", operation: "create", note: "" } });
    expect(r.status).toBe(400);
    expect(r.body).toContain("cannot find your primary Google calendar now, so it did not save the rule");
    expect(app.rules.list()).toEqual([]);
  });

  it("saves no rule for 'primary' when two Google accounts have calendar access", async () => {
    const lists: Record<string, FakeCalendarApi> = {
      "alex@work.example": new FakeCalendarApi(CALENDARS),
      "alex@home.example": new FakeCalendarApi([{ id: "shared-home@group.calendar.google.com", summary: "Home shared", primary: false, accessRole: "owner", timeZone: "UTC" }]),
    };
    const app = makeApp({}, undefined, { calendarApiFor: (row) => lists[row.address]! });
    for (const id of ["work", "home"]) {
      app.emailAccounts.add(id, `alex@${id}.example`, "api");
      app.emailAccounts.setStatus(id, "ok");
      app.googleTokens.save(id, { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope: ALL });
    }
    app.agents.add("claude-code");
    web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
    const { cookie, csrf } = await login();
    const r = await send("POST", "/rules", { cookie, form: { csrf, agent: "claude-code", kind: "gcal-calendar", target: "primary", decision: "allow", operation: "create", note: "" } });
    expect(r.status).toBe(400);
    expect(r.body).toContain("Several Google accounts have calendar access");
    expect(app.rules.list()).toEqual([]);
  });

  it("adds a per-calendar create rule by name and shows it as a sentence", async () => {
    const { app } = appWith({ work: ALL });
    app.agents.add("claude-code");
    web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
    const { cookie, csrf } = await login();
    const create = (form: Record<string, string>) => send("POST", "/rules", { cookie, form: { csrf, agent: "claude-code", operation: "*", note: "", ...form } });
    expect((await create({ kind: "gcal-calendar", target: "Family", decision: "allow", operation: "create" })).status).toBe(303);
    expect(app.rules.list().map((r) => [r.resource, r.operation, r.decision])).toEqual([[`gcal:calendar:${FAMILY}`, "create", "allow"]]);
    expect((await send("GET", "/api/rules/names", { cookie })).status).toBe(200);
    const page = await send("GET", "/rules", { cookie });
    expect(page.body).toContain("Always allow Claude Code to add events to your calendar “Family”.");
    expect(page.body).toContain('value="gcal-calendar"');
    expect(page.body).toContain("Adding (Notion pages, calendar events, Drive files, Gmail drafts, Superlist tasks or Beeper drafts)");

    const bad = await create({ kind: "gcal-all", target: "", decision: "allow", operation: "create" });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain("choose one calendar");
    expect((await create({ kind: "email-all", target: "", decision: "allow", operation: "create" })).body).toContain("choose one email account");
    expect((await create({ kind: "gcal-all", target: "", decision: "ask", operation: "digest" })).body).toContain("Google Calendar has no digest.");
    expect((await create({ kind: "gcal-all", target: "", decision: "ask", operation: "create" })).status).toBe(303);

    // 'primary' is saved as the real primary calendar ID.
    expect((await create({ kind: "gcal-calendar", target: "primary", decision: "deny", operation: "*" })).status).toBe(303);
    expect(app.rules.list().find((r) => r.decision === "deny")).toMatchObject({ resource: "gcal:calendar:alex@salvor.example", operation: "*" });
    expect(app.rules.list().some((r) => r.resource.includes("primary"))).toBe(false);

    const services = await send("GET", "/connections", { cookie });
    expect(services.body).toMatch(/id="google-calendar">[\s\S]*?Healthy</);
    expect(services.body).toContain("v3-calendar.svg");
    expect((await send("GET", "/static/v3-calendar.svg")).status).toBe(200);
    expect((await send("GET", "/static/googlecalendar-simple.svg")).status).toBe(200);
  });
});
