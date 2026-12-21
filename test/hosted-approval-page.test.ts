/**
 * Review B1 (CP-1): the hosted approval page shows the names of a Calendar or Drive request. It reads them again from
 * Google at render time, with the owner's token, and writes nothing. When that read fails, the page shows the IDs only.
 * The self-hosted page is unchanged: no read, and no extra row.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebFetchHandler } from "../src/handlers/web.js";
import type { AssetManifest } from "../src/ports/assets.js";
import { LOCAL_TENANT, type OwnerAuth } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { HOSTED } from "../src/ports/profile.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { canaries, canary, fakeGoogle, IDS, type Canaries } from "./helpers/fake-google-fetch.js";
import { ALL_SCOPES, hostedPorts, MemoryTokens, NOW, refuseGlobalFetch, upstream } from "./helpers/hosted-app.js";
import { clockFrom, createTenantContext } from "../src/hosted-entry.js";
import type { App } from "../src/app.js";
import { GMAIL_READONLY } from "../src/google/oauth.js";
import { TARGET_WAIT_MS } from "../src/web/pickers.js";
import { dumpAll, hits } from "./helpers/sqlite-dump.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); vi.unstubAllGlobals(); });

const HOST = "owner.warden.example";
const manifest: AssetManifest = {
  url: (name) => `/static/${name}`,
  get: () => undefined,
  names: () => [],
};
const RANGE = { time_min: "2026-12-15T00:00:00Z", time_max: "2026-12-20T00:00:00Z" };

function web(hosted: boolean, o: { names?: Partial<Canaries>; peek?: boolean } = {}) {
  const google = fakeGoogle({ ...canaries(), ...o.names });
  // The page read can fail on purpose: then Google answers 503 to every call. `hang`: Google never answers, until the
  // read is stopped; `aborted` counts the reads that were stopped.
  const broken = { on: false, hang: false, aborted: 0 };
  const googleFetch: typeof fetch = async (input, init) => {
    if (broken.hang) {
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => { broken.aborted++; reject(new DOMException("stopped", "AbortError")); }));
    }
    return broken.on ? new Response("{}", { status: 503 }) : google.fetch(input, init);
  };
  if (hosted) refuseGlobalFetch(); else vi.stubGlobal("fetch", googleFetch);
  const clock = { at: NOW.getTime() };
  // Hosted: a context of the hosted entry with a token port that gives the connection ID and the display token
  // (peek), as the hosted wiring must (review round 2, findings 5 and 8). `peek: false`: a port without peek().
  const tokens = new MemoryTokens(new Map([["work", ALL_SCOPES]]), new Map([["work", "g1"]]));
  if (o.peek === false) Object.defineProperty(tokens, "peek", { value: undefined });
  const app = hosted
    ? createTenantContext({ ...hostedPorts(tokens), clock: clockFrom(() => new Date(clock.at)), profile: HOSTED }, { googleFetch, watch: false }) as unknown as App
    : makeApp({}, () => new Date(clock.at));
  app.emailAccounts.add("work", google.c.owner, "api");
  app.emailAccounts.setStatus("work", "ok");
  if (!hosted) app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 3_600_000 * 24 * 365, scope: ALL_SCOPES });
  const agent = app.agents.add("agent-one", { approvalMode: "owner" }).agent;
  const ctx = () => ({ agent: app.agents.get(agent.id)!, approver: new FakeApprover("elicitation") });
  const dir = mkdtempSync(join(tmpdir(), "warden-hosted-page-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), now: () => NOW.getTime() });
  cleanups.push(() => own.close());
  // `session.user`: a test changes the owner session while the page reads from Google.
  const session = { user: "owner@example.com" };
  const ownerAuth: OwnerAuth = { authenticate: async () => ({ tenant: LOCAL_TENANT, user: session.user, csrf: "c".repeat(43) }) };
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth, admin: own.admin, assets: manifest,
    originPolicy: new WebOriginPolicy(new Set([HOST])), now: () => NOW.getTime() });
  const get = (id: string) => handler(new Request(`https://${HOST}/approvals/${id}`, { headers: { host: HOST } }));
  const page = async (id: string) => {
    const r = await get(id);
    expect(r.status).toBe(200);
    return r.text();
  };
  return { app, google, broken, ctx, page, get, session, clock, tokens };
}

describe("hosted approval page: names at render time, nothing stored (review B1)", () => {
  it("a Calendar request: the page shows the calendar name from Google, and every table stays free of it", async () => {
    const w = web(true);
    const r = await w.app.calendar.listEvents(w.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan the week" });
    const id = r.pending!.request_id;
    const before = dumpAll(w.app.db);
    const body = await w.page(id);
    expect(body).toContain("<dt>Details</dt>");
    expect(body).toContain(w.google.c.calendarName);
    expect(body).toContain(`gcal:calendar:${IDS.calendar}`);
    expect(dumpAll(w.app.db)).toEqual(before);
    expect(hits(dumpAll(w.app.db), upstream(w.google.c))).toEqual([]);
  });

  it("a Drive request: the page shows the file and folder names from Google", async () => {
    const w = web(true);
    w.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const r = await w.app.drive.getFile(w.ctx(), { file: `gdrive:file:${IDS.file}`, purpose: "read the plan" });
    const body = await w.page(r.pending!.request_id);
    expect(body).toContain(w.google.c.fileName);
    expect(body).toContain(w.google.c.folderName);
    expect(hits(dumpAll(w.app.db), upstream(w.google.c))).toEqual([]);
  });

  it("a failed read shows the IDs only, and the page still renders", async () => {
    const w = web(true);
    const r = await w.app.calendar.listEvents(w.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan the week" });
    w.broken.on = true;
    const body = await w.page(r.pending!.request_id);
    expect(body).not.toContain("<dt>Details</dt>");
    expect(body).not.toContain(w.google.c.calendarName);
    expect(body).toContain(`gcal:calendar:${IDS.calendar}`);
    expect(body).toContain("Approve one time");
  });
});

describe("hosted approval page: read only and bounded (review round 1, M8)", () => {
  const list = (w: ReturnType<typeof web>) => w.app.calendar.listEvents(w.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan the week" });
  const state = (w: ReturnType<typeof web>, id: string) => ({
    audit: w.app.audit.head(),
    request: w.app.db.prepare("SELECT expires_at FROM pending_requests WHERE id = ?").get(id),
    items: w.app.db.prepare("SELECT state FROM pending_items WHERE request_id = ?").all(id),
  });

  it("a name with HTML is escaped on the page", async () => {
    const marker = canary("html");
    const w = web(true, { names: { calendarName: `<img src=x onerror=alert(1)>${marker}` } });
    const r = await list(w);
    const body = await w.page(r.pending!.request_id);
    expect(body).toContain(`&#60;img src=x onerror=alert(1)&#62;${marker}`);
    expect(body).not.toContain("<img src=x");
    expect(hits(dumpAll(w.app.db), { marker })).toEqual([]);
  });

  it("a page view writes nothing: every table, the audit head, the request expiry and the item states stay", async () => {
    const w = web(true);
    const id = (await list(w)).pending!.request_id;
    const before = { dump: dumpAll(w.app.db), state: state(w, id) };
    expect((await w.page(id))).toContain(w.google.c.calendarName);
    expect({ dump: dumpAll(w.app.db), state: state(w, id) }).toEqual(before);
  });

  it("the display read applies no expiry: an expired request shows no names, makes no Google call and writes nothing", async () => {
    const w = web(true);
    const id = (await list(w)).pending!.request_id;
    w.clock.at = Date.parse((w.app.db.prepare("SELECT expires_at FROM pending_requests WHERE id = ?").get(id) as { expires_at: string }).expires_at) + 1_000;
    const before = { dump: dumpAll(w.app.db), calls: w.google.calls.length };
    expect(await w.app.owner.display(id)).toBeNull();
    expect({ dump: dumpAll(w.app.db), calls: w.google.calls.length }).toEqual(before);
  });

  it("the display checks the connector access first: without the Calendar scope it makes no Google call", async () => {
    const w = web(true);
    const id = (await list(w)).pending!.request_id;
    w.tokens.scopes.set("work", GMAIL_READONLY);
    const calls = w.google.calls.length;
    expect(await w.app.owner.display(id)).toBeNull();
    expect(w.google.calls.length).toBe(calls);
  });

  it("a slow read ends at the deadline: the page shows the IDs only, and the Google read is stopped", async () => {
    const w = web(true);
    const id = (await list(w)).pending!.request_id;
    w.broken.hang = true;
    const started = Date.now();
    const body = await w.page(id);
    expect(Date.now() - started).toBeLessThan(TARGET_WAIT_MS + 1_500);
    expect(body).not.toContain("<dt>Details</dt>");
    expect(body).toContain(`gcal:calendar:${IDS.calendar}`);
    expect(w.broken.aborted).toBe(1);
  });

  it("a changed owner session during the read gives the no-session answer, without the names", async () => {
    const w = web(true);
    const id = (await list(w)).pending!.request_id;
    w.google.during.hook = (url) => { if (url.pathname.endsWith("/calendarList")) w.session.user = "someone-else@example.com"; };
    const r = await w.get(id);
    expect(r.status).not.toBe(200);
    expect(await r.text()).not.toContain(w.google.c.calendarName);
  });
});

describe("hosted approval page: the whole GET route is read only (review round 2, finding 8)", () => {
  const list = (w: ReturnType<typeof web>) => w.app.calendar.listEvents(w.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan the week" });
  const expiresAt = (w: ReturnType<typeof web>, id: string) => Date.parse((w.app.db.prepare("SELECT expires_at FROM pending_requests WHERE id = ?").get(id) as { expires_at: string }).expires_at);

  it("GET of an expired request: the page shows it expired, with no names, no Google call and no write to any table", async () => {
    const w = web(true);
    const id = (await list(w)).pending!.request_id;
    w.clock.at = expiresAt(w, id) + 1_000;
    const before = { dump: dumpAll(w.app.db), calls: w.google.calls.length, head: w.app.audit.head() };
    const body = await w.page(id);
    expect(body).not.toContain(w.google.c.calendarName);
    expect(body).not.toContain("Approve one time");
    expect({ dump: dumpAll(w.app.db), calls: w.google.calls.length, head: w.app.audit.head() }).toEqual(before);
    // Guard: the expiry is real. A decision applies it and writes its entry.
    expect(() => w.app.owner.decide(id, "allow_once")).toThrow();
    expect(w.app.audit.head().seq).toBeGreaterThan(before.head.seq);
  });

  it("GET of a live request: the token comes from peek(), never fresh() or invalidate(), and nothing is written", async () => {
    const w = web(true);
    const id = (await list(w)).pending!.request_id;
    const fresh = vi.spyOn(w.tokens, "fresh");
    const invalidate = vi.spyOn(w.tokens, "invalidate");
    const before = dumpAll(w.app.db);
    expect(await w.page(id)).toContain(w.google.c.calendarName);
    expect([fresh.mock.calls.length, invalidate.mock.calls.length, w.tokens.peeks]).toEqual([0, 0, 1]);
    expect(dumpAll(w.app.db)).toEqual(before);
  });

  it("GET while the display token never comes: the page ends at the deadline with the IDs only, and the token wait is stopped", async () => {
    const w = web(true);
    const id = (await list(w)).pending!.request_id;
    w.tokens.peekHang = true;
    const calls = w.google.calls.length;
    const started = Date.now();
    const body = await w.page(id);
    expect(Date.now() - started).toBeLessThan(TARGET_WAIT_MS + 1_500);
    expect(body).not.toContain("<dt>Details</dt>");
    expect(body).toContain(`gcal:calendar:${IDS.calendar}`);
    expect([w.tokens.peeks, w.tokens.peekAborted, w.google.calls.length - calls]).toEqual([1, 1, 0]);
  });

  it("GET with a token port that has no peek(): the page shows the IDs only, with no Google call and no token use", async () => {
    const w = web(true, { peek: false });
    const id = (await list(w)).pending!.request_id;
    const fresh = vi.spyOn(w.tokens, "fresh");
    const calls = w.google.calls.length;
    const body = await w.page(id);
    expect(body).not.toContain("<dt>Details</dt>");
    expect(body).toContain("Approve one time");
    expect([fresh.mock.calls.length, w.google.calls.length - calls]).toEqual([0, 0]);
  });
});

describe("self-hosted approval page: unchanged", () => {
  it("shows the stored question with the names, has no Details row, and makes no Google call for the page", async () => {
    const w = web(false);
    const r = await w.app.calendar.listEvents(w.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan the week" });
    const calls = w.google.calls.length;
    const body = await w.page(r.pending!.request_id);
    expect(body).toContain(w.google.c.calendarName);
    expect(body).not.toContain("<dt>Details</dt>");
    expect(w.google.calls.length).toBe(calls);
  });
});
