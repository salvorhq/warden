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
import { fakeGoogle, IDS } from "./helpers/fake-google-fetch.js";
import { ALL_SCOPES, NOW, refuseGlobalFetch, upstream } from "./helpers/hosted-app.js";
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

function web(hosted: boolean) {
  const google = fakeGoogle();
  // The page read can fail on purpose: then Google answers 503 to every call.
  const broken = { on: false };
  const googleFetch: typeof fetch = async (input, init) => broken.on ? new Response("{}", { status: 503 }) : google.fetch(input, init);
  if (hosted) refuseGlobalFetch(); else vi.stubGlobal("fetch", googleFetch);
  const app = makeApp({}, () => NOW, hosted ? { ports: { profile: HOSTED }, googleFetch } : {});
  app.emailAccounts.add("work", google.c.owner, "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 3_600_000 * 24 * 365, scope: ALL_SCOPES });
  const agent = app.agents.add("agent-one", { approvalMode: "owner" }).agent;
  const ctx = () => ({ agent: app.agents.get(agent.id)!, approver: new FakeApprover("elicitation") });
  const dir = mkdtempSync(join(tmpdir(), "warden-hosted-page-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), now: () => NOW.getTime() });
  cleanups.push(() => own.close());
  const ownerAuth: OwnerAuth = { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "owner@example.com", csrf: "c".repeat(43) }) };
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth, admin: own.admin, assets: manifest,
    originPolicy: new WebOriginPolicy(new Set([HOST])), now: () => NOW.getTime() });
  const page = async (id: string) => {
    const r = await handler(new Request(`https://${HOST}/approvals/${id}`, { headers: { host: HOST } }));
    expect(r.status).toBe(200);
    return r.text();
  };
  return { app, google, broken, ctx, page };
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
