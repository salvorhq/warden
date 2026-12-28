import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CalendarScopeError, GoogleCalendarApi } from "../src/calendar/api.js";
import { calendarAccess } from "../src/calendar/accounts.js";
import { CALENDAR_EVENTS, CALENDAR_FULL, CALENDAR_READONLY, calendarAccessOf, checkScopes, DRIVE, DRIVE_READONLY, GMAIL_READONLY, missingCalendarScopes, refreshAccess, authorizationUrl, ScopeError } from "../src/google/oauth.js";
import { TokenStore } from "../src/google/tokens.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { startFakeOAuth } from "./helpers/fake-google.js";
import { tempDb } from "./helpers.js";

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
function fakeFetch(replies: Reply[]) {
  const seen: Array<{ url: URL; method: string; auth: string | null; body: unknown }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: new URL(String(input)), method: init?.method ?? "GET", auth: headers.get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : null });
    const r = replies.shift() ?? { status: 500 };
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as typeof fetch;
  return { impl, seen };
}
function api(replies: Reply[]) {
  const f = fakeFetch(replies);
  let refreshed = 0;
  let token = "at-1";
  const client = new GoogleCalendarApi({ base: "https://calendar.example/v3", account: "work", fetchImpl: f.impl,
    bearer: async () => token, refresh: async () => { refreshed++; token = "at-2"; } });
  return { client, seen: f.seen, refreshed: () => refreshed };
}

describe("Google Calendar REST client", () => {
  it("lists calendars and events with the right query", async () => {
    const a = api([
      { status: 200, body: { items: [{ id: "alex@salvor.example", summary: "Work", primary: true, accessRole: "owner" }] } },
      { status: 200, body: { items: [{ id: "e1", summary: "Fictional" }] } },
    ]);
    expect((await a.client.calendars()).map((c) => c.id)).toEqual(["alex@salvor.example"]);
    const r = await a.client.events("alex@salvor.example", { timeMin: "2026-10-16T00:00:00.000Z", timeMax: "2026-10-17T00:00:00.000Z", query: "plan", limit: 10 });
    expect(r.events.map((e) => e.id)).toEqual(["e1"]);
    const q = a.seen[1]!.url;
    expect(q.pathname).toBe("/v3/calendars/alex%40salvor.example/events");
    expect(Object.fromEntries(q.searchParams)).toEqual({ timeMin: "2026-10-16T00:00:00.000Z", timeMax: "2026-10-17T00:00:00.000Z",
      singleEvents: "true", orderBy: "startTime", maxResults: "10", q: "plan" });
    expect(a.seen[0]!.auth).toBe("Bearer at-1");
  });

  it("honours Retry-After once on 429 and on a 403 rate limit", async () => {
    const a = api([
      { status: 429, headers: { "retry-after": "0" } },
      { status: 200, body: { items: [] } },
      { status: 403, body: { error: { errors: [{ reason: "rateLimitExceeded" }] } }, headers: { "retry-after": "0" } },
      { status: 200, body: { items: [] } },
    ]);
    expect(await a.client.calendars()).toEqual([]);
    expect(await a.client.calendars()).toEqual([]);
    expect(a.seen).toHaveLength(4);
  });

  it("refreshes the token once after a 401", async () => {
    const a = api([{ status: 401 }, { status: 200, body: { items: [] } }]);
    await a.client.calendars();
    expect(a.refreshed()).toBe(1);
    expect(a.seen[1]!.auth).toBe("Bearer at-2");
  });

  it("turns a missing scope into a reconsent error, and other 403s into a source failure", async () => {
    const scope = api([{ status: 403, body: { error: { status: "PERMISSION_DENIED", errors: [{ reason: "insufficientPermissions" }] } } }]);
    const error = await scope.client.calendars().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CalendarScopeError);
    expect((error as Error).message).toContain("warden google reconsent work");
    const other = api([{ status: 403, body: { error: { errors: [{ reason: "forbidden" }] } } }]);
    await expect(other.client.calendars()).rejects.toBeInstanceOf(SourceUnavailableError);
  });

  it("inserts with the fixed ID, no invitations by default, and files only with supportsAttachments", async () => {
    const event = { id: "0123456789abcdefghijklmnopqrstuv", title: "Fictional", description: null, location: null,
      start: { dateTime: "2026-10-17T19:00:00+01:00" }, end: { dateTime: "2026-10-17T20:00:00+01:00" }, attendees: ["sam@partner.example"],
      sendUpdates: false, attachments: [{ fileUrl: "https://drive.google.com/file/d/f1/view", title: "Menu", mimeType: null }] };
    const a = api([{ status: 200, body: { id: event.id, summary: "Fictional" } }, { status: 409 }]);
    expect(await a.client.insert("cal@example.com", event)).toMatchObject({ id: event.id });
    expect(Object.fromEntries(a.seen[0]!.url.searchParams)).toEqual({ sendUpdates: "none", supportsAttachments: "true" });
    expect(a.seen[0]!.body).toEqual({ id: event.id, summary: "Fictional", start: event.start, end: event.end,
      attendees: [{ email: "sam@partner.example" }], attachments: [{ fileUrl: "https://drive.google.com/file/d/f1/view", title: "Menu" }] });
    expect(await a.client.insert("cal@example.com", event)).toBe("exists");
  });

  it("refuses an invalid response and a missing event", async () => {
    const a = api([{ status: 200, body: { items: [{ summary: "no id" }] } }, { status: 404 }]);
    await expect(a.client.calendars()).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(await a.client.event("cal@example.com", "nope")).toBeNull();
  });
});

describe("scopes", () => {
  it("the reconsent URL asks for the union with prompt=consent and include_granted_scopes", () => {
    const url = new URL(authorizationUrl({ clientId: "cid", clientSecret: "s", authUrl: "https://auth.example/auth", tokenUrl: "", revokeUrl: "" },
      { redirectUri: "http://127.0.0.1:7412/oauth/google/callback", state: "st", challenge: "ch", loginHint: "alex@salvor.example", reconsent: true }));
    expect(url.searchParams.get("scope")!.split(" ")).toEqual([GMAIL_READONLY, "https://www.googleapis.com/auth/gmail.modify", CALENDAR_READONLY, CALENDAR_EVENTS, DRIVE_READONLY, DRIVE]);
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("include_granted_scopes")).toBe("true");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("login_hint")).toBe("alex@salvor.example");
  });

  it("accepts the calendar scopes, still needs Gmail read, still refuses other scopes", () => {
    expect(() => checkScopes(`${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}`)).not.toThrow();
    expect(() => checkScopes(`${CALENDAR_READONLY} ${CALENDAR_EVENTS}`)).toThrow(ScopeError);
    expect(() => checkScopes(`${GMAIL_READONLY} https://www.googleapis.com/auth/calendar`)).toThrow(ScopeError);
    expect(missingCalendarScopes(GMAIL_READONLY)).toEqual([CALENDAR_READONLY, CALENDAR_EVENTS]);
    expect(missingCalendarScopes(`${GMAIL_READONLY} ${CALENDAR_READONLY}`)).toEqual([CALENDAR_EVENTS]);
  });

  describe("calendarAccessOf", () => {
    it("read-only: calendar.readonly reads but cannot write", () => {
      expect(calendarAccessOf(`${GMAIL_READONLY} ${CALENDAR_READONLY}`)).toEqual({ read: true, write: false, missing: [CALENDAR_EVENTS] });
    });
    it("read and write: calendar.readonly with calendar.events", () => {
      expect(calendarAccessOf(`${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}`)).toEqual({ read: true, write: true, missing: [] });
    });
    it("the full calendar scope alone reads and writes", () => {
      expect(calendarAccessOf(`${GMAIL_READONLY} ${CALENDAR_FULL}`)).toEqual({ read: true, write: true, missing: [] });
    });
    it("calendar.events alone gives no read and no write, because every call reads the calendar list first", () => {
      expect(calendarAccessOf(`${GMAIL_READONLY} ${CALENDAR_EVENTS}`)).toEqual({ read: false, write: false, missing: [CALENDAR_READONLY] });
    });
    it("calendar.events.readonly alone gives no read: it cannot read the calendar list", () => {
      expect(calendarAccessOf(`${GMAIL_READONLY} https://www.googleapis.com/auth/calendar.events.readonly`))
        .toEqual({ read: false, write: false, missing: [CALENDAR_READONLY, CALENDAR_EVENTS] });
    });
    it("no calendar scope, and an empty scope", () => {
      expect(calendarAccessOf(GMAIL_READONLY)).toEqual({ read: false, write: false, missing: [CALENDAR_READONLY, CALENDAR_EVENTS] });
      expect(calendarAccessOf("")).toEqual({ read: false, write: false, missing: [CALENDAR_READONLY, CALENDAR_EVENTS] });
    });
    it("calendarAccess carries read and write for each account, and a broken sign-in has neither", () => {
      const store = new TokenStore(mkdtempSync(join(tmpdir(), "warden-tokens-")), () => { throw new Error("no refresh in this test"); });
      const accounts = new EmailAccountStore(tempDb());
      const t = (scope: string) => ({ access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope });
      for (const [id, scope] of [["full", `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}`], ["read", `${GMAIL_READONLY} ${CALENDAR_READONLY}`],
        ["events", `${GMAIL_READONLY} ${CALENDAR_EVENTS}`], ["gmail", GMAIL_READONLY], ["broken", `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}`]] as const) {
        accounts.add(id, `alex@${id}.example`, "api");
        accounts.setStatus(id, "ok");
        store.save(id, t(scope));
      }
      accounts.setStatus("broken", "needs_reconnect");
      accounts.add("none", "alex@none.example", "api");
      accounts.setStatus("none", "ok");
      expect(Object.fromEntries(calendarAccess(accounts, store).map((a) => [a.account.id, [a.read, a.write, a.problem]]))).toEqual({
        full: [true, true, "ok"], read: [true, false, "missing_scopes"], events: [false, false, "missing_scopes"],
        gmail: [false, false, "missing_scopes"], broken: [false, false, "needs_reconnect"], none: [false, false, "no_token"],
      });
    });
  });

  let fake: Awaited<ReturnType<typeof startFakeOAuth>> | undefined;
  afterEach(async () => { await fake?.close(); fake = undefined; });

  it("a refresh without a scope keeps the stored scope", async () => {
    fake = await startFakeOAuth();
    const noScope = { ...fake.client, fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fetch(input, init);
      const body = await res.json() as Record<string, unknown>;
      delete body.scope;
      return new Response(JSON.stringify(body), { status: res.status });
    }) as typeof fetch };
    const union = `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}`;
    expect((await refreshAccess(noScope, "rt-1", Date.now, union)).scope).toBe(union);
    expect((await refreshAccess(noScope, "rt-1")).scope).toBe(GMAIL_READONLY);
  });

  it("an old Gmail-only token still loads and refreshes, so Gmail keeps working", async () => {
    fake = await startFakeOAuth();
    const store = new TokenStore(mkdtempSync(join(tmpdir(), "warden-tokens-")), () => fake!.client);
    store.save("work", { access_token: "at-old", refresh_token: "rt-1", expires_at: 0, scope: GMAIL_READONLY });
    expect(store.load("work")?.scope).toBe(GMAIL_READONLY);
    expect(await store.fresh("work")).toMatch(/^at-refreshed-/);
    expect(store.load("work")?.scope).toBe(GMAIL_READONLY);
    const db = tempDb();
    const accounts = new EmailAccountStore(db);
    accounts.add("work", "alex@salvor.example", "api");
    accounts.setStatus("work", "ok");
    expect(calendarAccess(accounts, store)[0]).toMatchObject({ problem: "missing_scopes", missing: [CALENDAR_READONLY, CALENDAR_EVENTS] });
  });
});
