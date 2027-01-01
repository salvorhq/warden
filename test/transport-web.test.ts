import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostedOwnerAuth } from "../src/adapters/auth/hosted.js";
import type { App } from "../src/app.js";
import type { AuditEntry } from "../src/audit.js";
import type { OwnerAuth } from "../src/ports/auth.js";
import { HOSTED, HostedOnlyError } from "../src/ports/profile.js";
import { ensureWebToken } from "../src/web/auth.js";
import { LocalOwnerAuth } from "../src/web/owner-auth.js";
import { pathPattern, type RouteInfo } from "../src/web/routes.js";
import { RuleChanges } from "../src/web/rule-changes.js";
import { startWeb, type WebOptions, type WebServer } from "../src/web/server.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { approvedRequest, contextFor, itemStates, openWorld, type World } from "./golden/worlds.js";
import { connectGoogle, FakeApprover, makeApp, noGoogleFetch, testConfig } from "./helpers.js";
import type { CallContext } from "../src/core.js";
import { removalVersions } from "../src/web/pages/rules.js";

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
type Send = { cookie?: string; form?: Record<string, string>; headers?: Record<string, string> };

let dir: string;
let tokenPath: string;
let token: string;
let web: WebServer | undefined;
let target: { host: string; port: number } | { socketPath: string };
let hostHeader: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "warden-web-routes-"));
  tokenPath = join(dir, "web-token");
  token = ensureWebToken(tokenPath).token;
});
afterEach(async () => {
  await web?.close();
  web = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function serve(app: App, extra: Partial<WebOptions> = {}): Promise<WebServer> {
  web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath, ...extra });
  if (extra.socketPath) {
    target = { socketPath: extra.socketPath };
    hostHeader = "localhost";
  } else {
    target = { host: "127.0.0.1", port: web.port };
    hostHeader = `127.0.0.1:${web.port}`;
  }
  return web;
}

function send(method: string, path: string, opts: Send = {}): Promise<Reply> {
  const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ ...target, method, path, headers: {
      Host: hostHeader,
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)) } : {}),
      ...opts.headers,
    } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const setCookies = (r: Reply) => (r.headers["set-cookie"] as string[] | undefined) ?? [];
const cookieValue = (r: Reply, name: string) => setCookies(r).find((c) => c.startsWith(`${name}=`))?.split(";")[0];
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;

async function login(): Promise<{ cookie: string; csrf: string }> {
  const form = await send("GET", "/login");
  const done = await send("POST", "/login", { cookie: cookieValue(form, "warden_login")!, form: { csrf: csrfOf(form.body), token } });
  expect(done.status).toBe(303);
  const cookie = cookieValue(done, "warden_session")!;
  return { cookie, csrf: csrfOf((await send("GET", "/rules", { cookie })).body) };
}

const entriesOf = (app: App): AuditEntry[] => app.audit.tail(1000).map((row) => row.entry);
const samplePath = (route: RouteInfo) => route.path.replace(":id", "1").replace(":request", "req_AAAAAAAAAAAA").replace(":session", "pair_AAAA").replace(":device", "dev_AAAA").replace("*", "app.css");

/** The route table of the local web app. A new route must come here, with its access. */
const TABLE: Array<[name: string, method: string, path: string, access: string]> = [
  ["static", "GET", "/static/*", "public"],
  ["favicon", "GET", "/favicon.ico", "public"],
  ["login.form", "GET", "/login", "public"],
  ["login.submit", "POST", "/login", "public"],
  ["services.redirect", "GET", "/services", "public"],
  ["logout", "POST", "/logout", "owner"],
  ["overview", "GET", "/", "owner"],
  ["approvals.pending", "GET", "/approvals/pending", "owner"],
  ["connections", "GET", "/connections", "owner"],
  ["beeper.connect", "POST", "/beeper/connect", "owner"],
  ["beeper.accounts", "POST", "/beeper/accounts", "owner"],
  ["beeper.disconnect", "POST", "/beeper/disconnect", "owner"],
  ["tool-changes", "POST", "/tool-changes", "owner"],
  ["audit", "GET", "/audit", "owner"],
  ["audit.entry", "GET", "/audit/:id", "owner"],
  ["approvals", "GET", "/approvals", "owner"],
  ["approvals.show", "GET", "/approvals/:request", "owner"],
  ["approvals.bulk", "POST", "/approvals/bulk", "owner"],
  ["approvals.decide", "POST", "/approvals/:request", "owner"],
  ["approvals.withdraw", "POST", "/approvals/:request/withdraw", "owner"],
  ["agents", "GET", "/agents", "owner"],
  ["agents.create", "POST", "/agents", "owner"],
  ["agents.rotate", "POST", "/agents/rotate", "owner"],
  ["agents.remove", "POST", "/agents/remove", "owner"],
  ["agents.settings", "POST", "/agents/settings", "owner"],
  ["agents.webhook.remove", "POST", "/agents/webhook/remove", "owner"],
  ["devices", "GET", "/devices", "owner"],
  ["devices.pair.start", "POST", "/devices/pair/start", "owner"],
  ["devices.pair.show", "GET", "/devices/pair/:session", "owner"],
  ["devices.pair.confirm", "POST", "/devices/pair/:session/confirm", "owner"],
  ["devices.pair.reject", "POST", "/devices/pair/:session/reject", "owner"],
  ["devices.revoke", "POST", "/devices/:device/revoke", "owner"],
  ["device.pair.register", "POST", "/api/device/pair/register", "device"],
  ["device.pair.status", "POST", "/api/device/pair/status", "device"],
  ["device.me", "GET", "/api/device/me", "device"],
  ["device.approvals", "GET", "/api/device/approvals", "device"],
  ["device.approvals.show", "GET", "/api/device/approvals/:request", "device"],
  ["device.nonce", "POST", "/api/device/nonce", "device"],
  ["device.decide", "POST", "/api/device/approvals/:request/decision", "device"],
  ["device.push.nonce", "POST", "/api/device/push/nonce", "device"],
  ["device.push", "POST", "/api/device/push", "device"],
  ["device.push.remove", "POST", "/api/device/push/remove", "device"],
  ["device.push.revoke", "POST", "/api/device/push/revoke", "device"],
  ["settings", "GET", "/settings", "owner"],
  ["settings.verify-audit", "POST", "/settings/verify-audit", "owner"],
  ["settings.audit-export", "GET", "/settings/audit-export", "owner"],
  ["api.rules", "GET", "/api/rules", "owner"],
  ["api.rules.names", "GET", "/api/rules/names", "owner"],
  ["api.audit", "GET", "/api/audit", "owner"],
  ["rules", "GET", "/rules", "owner"],
  ["rules.create", "POST", "/rules", "owner"],
  ["drive.access.folder", "POST", "/drive/access/folder", "owner"],
  ["drive.access.full", "POST", "/drive/access/full", "owner"],
  ["rules.delete", "POST", "/rules/:id/delete", "owner"],
  ["rules.edit", "GET", "/rules/:id/edit", "owner"],
  ["rules.update", "POST", "/rules/:id", "owner"],
  ["rules.other", "ANY", "/rules/:id", "owner"],
  ["rules.other.edit", "ANY", "/rules/:id/edit", "owner"],
  ["rules.other.delete", "ANY", "/rules/:id/delete", "owner"],
];

describe("the route table", () => {
  it("lists every route with its method, path and access", async () => {
    const server = await serve(makeApp());
    expect(server.routes.map((r) => [r.name, r.method, r.path, r.access])).toEqual(TABLE);
    // Only the static files, the sign-in form and one redirect need no owner session.
    expect(server.routes.filter((r) => r.access === "public").map((r) => r.name)).toEqual(["static", "favicon", "login.form", "login.submit", "services.redirect"]);
  });

  it("a path parameter accepts only its own shape", () => {
    expect(pathPattern("/rules/:id").test("/rules/12")).toBe(true);
    for (const bad of ["/rules/0", "/rules/01", "/rules/1/", "/rules/1x", "/rules/-1", "/rules/12345678901234567", "/rules//", "/x/rules/1"]) expect(pathPattern("/rules/:id").test(bad)).toBe(false);
    expect(pathPattern("/approvals/:request").test("/approvals/req_abc-DEF_123")).toBe(true);
    for (const bad of ["/approvals/abc", "/approvals/req_", "/approvals/req_a/b", "/approvals/req_a%2Fb", "/approvals/req_a.b"]) expect(pathPattern("/approvals/:request").test(bad)).toBe(false);
    // A dot in a path is a dot, not "any character".
    expect(pathPattern("/favicon.ico").test("/faviconXico")).toBe(false);
  });

  it("every owner route refuses a request with no session, with an agent token and with a forged cookie", async () => {
    const app = makeApp();
    const agentToken = app.agents.add("claude-code").token;
    const server = await serve(app);
    const owner = server.routes.filter((r) => r.access === "owner");
    expect(owner.length).toBe(TABLE.filter((row) => row[3] === "owner").length);
    const before = entriesOf(app).length;
    const attempts: Send[] = [
      {},
      { headers: { Authorization: `Bearer ${agentToken}` } },
      { cookie: `warden_session=${agentToken}` },
      { cookie: `warden_session=${token}` },
      { cookie: "warden_session=abc.def" },
    ];
    for (const route of owner) {
      for (const method of route.method === "ANY" ? ["GET", "POST"] : [route.method]) {
        for (const attempt of attempts) {
          const reply = await send(method, samplePath(route), { ...attempt, ...(method === "POST" ? { form: { csrf: "x", decision: "allow_once", agent: "*", kind: "email-all" } } : {}) });
          if (route.path.startsWith("/api/")) expect([route.name, reply.status, reply.body]).toEqual([route.name, 401, '{"error":"Sign in first."}']);
          else expect([route.name, reply.status, reply.headers.location]).toEqual([route.name, 303,
            // The page of one request keeps its ID for the time after the sign-in.
            route.name === "approvals.show" ? `/login?request=${samplePath(route).slice("/approvals/".length)}` : "/login"]);
        }
      }
    }
    // No refused request changed a rule or wrote an audit entry.
    expect(app.rules.list()).toEqual([]);
    expect(entriesOf(app).length).toBe(before);
  });

  it("every owner POST route refuses a form with no CSRF token or a wrong one, before the handler runs", async () => {
    const app = makeApp();
    const server = await serve(app);
    const s = await login();
    for (const route of server.routes.filter((r) => r.access === "owner" && r.method !== "GET")) {
      for (const form of [{}, { csrf: "wrong" }, { csrf: `${s.csrf}x` }] as Array<Record<string, string>>) {
        const reply = await send("POST", samplePath(route), { cookie: s.cookie, form: { ...form, decision: "deny", agent: "*", kind: "email-all" } });
        expect([route.name, reply.status, reply.body]).toEqual([route.name, 403, "The form expired. Reload the page and try again."]);
      }
    }
    expect(app.rules.list()).toEqual([]);
    // The session still works: a refused form does not end it.
    expect((await send("GET", "/rules", { cookie: s.cookie })).status).toBe(200);
  });

  it("every route answers the owner", async () => {
    const app = connectGoogle(makeApp());
    // The pairing code needs an HTTPS address.
    const server = await serve(app, { publicOrigins: ["https://box.example.ts.net:7443"] });
    const s = await login();
    const get = (path: string) => send("GET", path, { cookie: s.cookie });
    const post = (path: string, form: Record<string, string> = {}) => send("POST", path, { cookie: s.cookie, form: { csrf: s.csrf, ...form } });
    const rule = { agent: "*", decision: "deny", operation: "*", note: "" };
    const hits: Record<string, () => Promise<void>> = {
      "static": async () => { expect((await send("GET", "/static/app.css")).status).toBe(200); },
      "favicon": async () => { expect((await send("GET", "/favicon.ico")).status).toBe(204); },
      "login.form": async () => { expect((await send("GET", "/login")).status).toBe(200); },
      "login.submit": async () => {
        const form = await send("GET", "/login");
        expect((await send("POST", "/login", { cookie: cookieValue(form, "warden_login")!, form: { csrf: csrfOf(form.body), token: "wrong" } })).status).toBe(401);
      },
      "services.redirect": async () => { expect((await send("GET", "/services")).headers.location).toBe("/connections"); },
      "overview": async () => { expect((await get("/")).status).toBe(200); },
      "approvals.pending": async () => { expect((await get("/approvals/pending")).body).toContain("No pending requests"); },
      "connections": async () => { expect((await get("/connections")).status).toBe(200); },
      "beeper.connect": async () => { expect((await post("/beeper/connect", { url: "http://beeper.example", token: "fictional-token" })).status).toBe(400); },
      "beeper.accounts": async () => { expect((await post("/beeper/accounts")).status).toBe(400); },
      "beeper.disconnect": async () => { expect((await post("/beeper/disconnect")).body).toContain("Disconnect Beeper?"); },
      "tool-changes": async () => { expect((await post("/tool-changes", { target: "nothing", mode: "strict" })).status).toBe(400); },
      "rules.create": async () => {
        expect((await post("/rules", { kind: "email-domain", target: "bank.example", ...rule })).headers.location).toBe("/rules?ok=created");
        expect(app.rules.list().map((r) => r.id)).toEqual([1]);
      },
      "rules": async () => { expect((await get("/rules")).body).toContain("bank.example"); },
      "api.rules": async () => { expect(JSON.parse((await get("/api/rules")).body).rules).toHaveLength(1); },
      "rules.edit": async () => { expect((await get("/rules/1/edit")).status).toBe(200); },
      "rules.update": async () => {
        expect((await post("/rules/1", { ...rule, note: "Bank" })).headers.location).toBe("/rules?ok=updated");
        expect(app.rules.get(1)?.note).toBe("Bank");
      },
      "rules.other": async () => {
        const exists = await get("/rules/1");
        expect([exists.status, exists.body.includes("This page does not exist.")]).toEqual([404, true]);
        const missing = await get("/rules/99");
        expect([missing.status, missing.body.includes("This rule does not exist.")]).toEqual([404, true]);
      },
      "rules.other.edit": async () => {
        expect((await post("/rules/1/edit", rule)).body).toContain("This page does not exist.");
        expect((await post("/rules/99/edit", rule)).body).toContain("This rule does not exist.");
        expect(app.rules.get(1)?.note).toBe("Bank");
      },
      "rules.other.delete": async () => {
        // A GET never deletes.
        expect((await get("/rules/1/delete")).status).toBe(404);
        expect(app.rules.get(1)).toBeDefined();
      },
      "audit": async () => { expect((await get("/audit")).status).toBe(200); },
      "audit.entry": async () => {
        expect((await get("/audit/1")).status).toBe(200);
        expect((await get("/audit/9999")).status).toBe(404);
      },
      "api.rules.names": async () => { expect(JSON.parse((await get("/api/rules/names")).body)).toEqual({ names: {}, folders: [] }); },
      "api.audit": async () => {
        const body = JSON.parse((await get("/api/audit")).body) as { entries: unknown[]; next?: number };
        expect(body.entries.length).toBeGreaterThan(0);
        expect(body).not.toHaveProperty("next");
      },
      "approvals": async () => { expect((await get("/approvals")).body).toContain("No pending requests"); },
      "approvals.show": async () => { expect((await get("/approvals/req_AAAAAAAAAAAA")).status).toBe(404); },
      "approvals.decide": async () => {
        expect((await post("/approvals/req_AAAAAAAAAAAA", { decision: "deny" })).status).toBe(404);
        expect((await post("/approvals/req_AAAAAAAAAAAA", { decision: "allow_always" })).status).toBe(400);
      },
      "approvals.bulk": async () => { expect((await post("/approvals/bulk", { decision: "deny", request: "req_AAAAAAAAAAAA" })).status).toBe(409); },
      "agents": async () => { expect((await get("/agents")).status).toBe(200); },
      "agents.create": async () => { expect((await post("/agents", { id: "new-agent" })).status).toBe(200); },
      "agents.rotate": async () => { expect((await post("/agents/rotate", { agent: "new-agent", confirmed: "1" })).body).toContain("Token for"); },
      "agents.settings": async () => { expect((await post("/agents/settings", { agent: "new-agent", revision: app.webhooks!.settings("new-agent")!.revision, approval_hold: "5" })).headers.location).toBe("/agents?ok=settings-saved"); },
      "agents.webhook.remove": async () => { expect((await post("/agents/webhook/remove", { agent: "new-agent", confirmed: "1" })).status).toBe(404); },
      "agents.remove": async () => { expect((await post("/agents/remove", { agent: "new-agent", confirmed: "1" })).headers.location).toBe("/agents?ok=agent-removed"); },
      "devices": async () => { expect((await get("/devices")).body).toContain("No paired iPhones"); },
      "devices.pair.start": async () => { expect((await post("/devices/pair/start")).body).toContain("warden://pair?v=1"); },
      "devices.pair.show": async () => { expect((await get("/devices/pair/pair_AAAA")).body).toContain('data-pairing-state="expired"'); },
      "devices.pair.confirm": async () => { expect((await post("/devices/pair/pair_AAAA/confirm")).status).toBe(409); },
      "devices.pair.reject": async () => { expect((await post("/devices/pair/pair_AAAA/reject")).status).toBe(409); },
      "devices.revoke": async () => { expect((await post("/devices/dev_AAAA/revoke")).status).toBe(409); },
      // The owner session gives nothing on the device routes. test/device-api.test.ts checks their answers.
      ...Object.fromEntries(server.routes.filter((r) => r.access === "device").map((r) => [r.name, async () => {
        const reply = await send(r.method, samplePath(r), { cookie: s.cookie, headers: { "Content-Type": "application/json" } });
        expect(reply.status).toBe(r.name.startsWith("device.pair.") || r.name === "device.push.revoke" ? 400 : 401);
      }])),
      "settings": async () => { expect((await get("/settings")).status).toBe(200); },
      "settings.verify-audit": async () => { expect((await post("/settings/verify-audit")).status).toBe(200); },
      "settings.audit-export": async () => { expect((await get("/settings/audit-export")).headers["content-disposition"]).toContain("warden-audit.json"); },
      "approvals.withdraw": async () => { expect((await post("/approvals/req_AAAAAAAAAAAA/withdraw")).status).toBe(404); },
      "drive.access.folder": async () => { expect((await post("/drive/access/folder", { agent: "*", folder: "" })).status).toBe(400); },
      "drive.access.full": async () => { expect((await post("/drive/access/full", { agent: "*", confirmed: "1" })).headers.location).toBe("/rules?ok=drive-full"); },
      "rules.delete": async () => {
        expect((await post("/rules/1/delete", { confirmed: "1", version: removalVersions(app.rules.list())(app.rules.get(1)!) })).headers.location).toBe("/rules?ok=deleted");
        expect(app.rules.get(1)).toBeUndefined();
      },
      "logout": async () => {
        expect((await post("/logout")).headers.location).toBe("/login");
        expect((await get("/rules")).headers.location).toBe("/login");
      },
    };
    // Each route of the table has a check here, and no check names a route that is gone.
    expect(Object.keys(hits).sort()).toEqual(server.routes.map((r) => r.name).sort());
    for (const [name, hit] of Object.entries(hits)) await hit().catch((error: Error) => { throw new Error(`${name}: ${error.message}`); });
    // Each change of a rule is in the audit log.
    expect(entriesOf(app).filter((e) => e.tool === "rule_change").length).toBeGreaterThanOrEqual(4);
    expect(app.audit.verify().ok).toBe(true);
  });

  it("an unknown address is a 404 page for the owner and a redirect for all others; other methods are refused", async () => {
    await serve(makeApp());
    const s = await login();
    expect((await send("GET", "/nothing")).headers.location).toBe("/login");
    expect((await send("GET", "/nothing", { cookie: s.cookie })).status).toBe(404);
    expect((await send("GET", "/api/nothing", { cookie: s.cookie })).body).toBe('{"error":"Not found."}');
    expect((await send("GET", "/static/no-such-file", { cookie: s.cookie })).status).toBe(404);
    expect((await send("GET", "/static/no-such-file")).headers.location).toBe("/login");
    for (const method of ["PUT", "DELETE", "PATCH", "OPTIONS"]) expect((await send(method, "/rules/1", { cookie: s.cookie })).status).toBe(405);
  });
});

describe("the owner sign-in seam", () => {
  it("the local adapter gives a session only for its own signed cookie", async () => {
    const auth = new LocalOwnerAuth(tokenPath);
    expect(await auth.authenticate({ headers: {}, secure: false })).toBeNull();
    expect(auth.signIn({ headers: {}, secure: false }, "127.0.0.1", "wrong")).toBeNull();
    const signedIn = auth.signIn({ headers: {}, secure: false }, "127.0.0.1", token)!;
    const cookie = signedIn.setCookie[0]!.split(";")[0]!;
    expect(await auth.authenticate({ headers: { cookie }, secure: false })).toMatchObject({ tenant: "local", user: "owner" });
    // The cookie of the plain origin is not the cookie of the HTTPS origin.
    expect(await auth.authenticate({ headers: { cookie }, secure: true })).toBeNull();
    expect(await auth.authenticate({ headers: { cookie: `${cookie}x` }, secure: false })).toBeNull();
    expect(auth.signOut({ headers: { cookie }, secure: false })).toContain("Max-Age=0");
    expect(await auth.authenticate({ headers: { cookie }, secure: false })).toBeNull();
  });

  it("the local adapter refuses to start without a valid token file", () => {
    expect(() => new LocalOwnerAuth(join(dir, "missing-token"))).toThrow();
  });

  it("an adapter from outside replaces the sign-in form: the server has no /login and no /logout", async () => {
    const app = connectGoogle(makeApp());
    const ownerAuth: OwnerAuth = {
      authenticate: async (request) => request.headers["x-test-owner"] === "yes" ? { tenant: "local", user: "sam", csrf: "c".repeat(43) } : null,
    };
    const server = await serve(app, { ownerAuth });
    expect(server.routes.map((r) => r.name)).not.toContain("login.form");
    expect(server.routes.map((r) => r.name)).not.toContain("login.submit");
    expect(server.routes.map((r) => r.name)).not.toContain("logout");
    // No session: a plain refusal. The local token gives nothing here.
    expect((await send("GET", "/rules")).status).toBe(401);
    expect((await send("GET", "/login")).status).toBe(401);
    const form = await send("GET", "/login");
    expect(setCookies(form)).toEqual([]);
    expect((await send("POST", "/login", { form: { csrf: "x", token } })).status).toBe(401);
    expect((await send("GET", "/api/rules")).status).toBe(401);
    // The adapter's session reaches the owner routes, and its CSRF token guards each POST.
    const owner = { headers: { "x-test-owner": "yes" } };
    expect((await send("GET", "/rules", owner)).status).toBe(200);
    expect((await send("POST", "/drive/access/full", { ...owner, form: { agent: "*" } })).status).toBe(403);
    expect((await send("POST", "/drive/access/full", { ...owner, form: { agent: "*", csrf: "c".repeat(43), confirmed: "1" } })).status).toBe(303);
  });

  it("the hosted profile refuses to start the web app without a hosted sign-in adapter", async () => {
    const app = makeApp({}, undefined, { ports: { profile: HOSTED }, googleFetch: noGoogleFetch });
    await expect(startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath })).rejects.toThrow(HostedOnlyError);
    await expect(startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath })).rejects.toThrow("not available in self-hosted Warden");
    // The stub of this build refuses each request: it never gives a session.
    await expect(hostedOwnerAuth.authenticate({ headers: {}, secure: true })).rejects.toThrow(HostedOnlyError);
    await serve(app, { ownerAuth: hostedOwnerAuth });
    expect((await send("GET", "/rules")).status).toBe(500);
    expect((await send("GET", "/api/rules")).status).toBe(500);
  });
});

describe("the web origin policy", () => {
  it("is the check that the server runs: host first, then the origin of each POST", async () => {
    const app = connectGoogle(makeApp());
    await serve(app);
    const s = await login();
    const port = web!.port;
    const post = (headers: Record<string, string>) => send("POST", "/drive/access/full", { cookie: s.cookie, form: { csrf: s.csrf, agent: "*", confirmed: "1" }, headers });
    expect((await send("GET", "/login", { headers: { Host: "evil.example" } })).status).toBe(421);
    expect((await send("GET", "/login", { headers: { Host: `127.0.0.1:${port + 1}` } })).status).toBe(421);
    expect((await post({ Origin: "http://evil.example" })).status).toBe(403);
    expect((await post({ Origin: `https://127.0.0.1:${port}` })).status).toBe(403);
    expect((await post({ Origin: `http://localhost:${port}` })).status).toBe(403);
    expect((await post({ Origin: "null" })).status).toBe(403);
    expect((await post({ "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post({ "Sec-Fetch-Site": "same-site" })).status).toBe(403);
    expect(app.rules.list()).toEqual([]);
    expect((await post({ Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" })).status).toBe(303);
    expect(app.rules.list()).toHaveLength(1);
  });

  it("allows only the listed hosts, and an origin that names the host of the request", () => {
    const policy = new WebOriginPolicy(new Set(["127.0.0.1:7000", "localhost:7000", "box.ts.net"]));
    expect(policy.checkHost({ host: "LOCALHOST:7000", origin: undefined })).toEqual({ ok: true });
    expect(policy.checkHost({ host: undefined, origin: undefined })).toMatchObject({ ok: false, status: 421 });
    expect(policy.checkOrigin({ host: "localhost:7000", origin: "http://127.0.0.1:7000" })).toMatchObject({ ok: false, status: 403 });
    expect(policy.checkOrigin({ host: "box.ts.net", origin: "https://box.ts.net", secure: true })).toEqual({ ok: true });
    expect(policy.checkOrigin({ host: "box.ts.net", origin: "http://box.ts.net", secure: true })).toMatchObject({ ok: false });
    expect(policy.checkOrigin({ host: "box.ts.net", origin: "https://box.ts.net", secure: false })).toMatchObject({ ok: false });
    expect(policy.checkOrigin({ host: "evil.example", origin: "http://evil.example" })).toMatchObject({ ok: false });
  });
});

describe("the web app on a Unix socket", () => {
  it("listens on a private socket file and on no TCP port, with the same checks", async () => {
    const socketPath = join(process.env.WARDEN_HOME!, `web-${Math.random().toString(36).slice(2, 8)}.sock`);
    expect(socketPath.startsWith("/tmp/") || socketPath.includes("warden")).toBe(true);
    const app = makeApp();
    const server = await serve(app, { hosts: [], socketPath });
    expect(server.urls).toEqual([`unix:${socketPath}`]);
    expect(server.port).toBe(0);
    expect(statSync(socketPath).isSocket()).toBe(true);
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    expect((await send("GET", "/rules")).headers.location).toBe("/login");
    expect((await send("GET", "/login", { headers: { Host: "127.0.0.1:7420" } })).status).toBe(421);
    const s = await login();
    expect((await send("GET", "/rules", { cookie: s.cookie })).status).toBe(200);
    expect((await send("POST", "/drive/access/full", { cookie: s.cookie, form: { csrf: s.csrf, agent: "*", confirmed: "1" }, headers: { Origin: "http://evil.example" } })).status).toBe(403);
    await server.close();
    web = undefined;
    expect(existsSync(socketPath)).toBe(false);
  });

  it("refuses a socket host that is not a host name", async () => {
    const socketPath = join(process.env.WARDEN_HOME!, `web-${Math.random().toString(36).slice(2, 8)}.sock`);
    await expect(startWeb(makeApp(), { hosts: [], socketPath, socketHosts: ["bad host/"], tokenPath })).rejects.toThrow("Not a valid host for the socket");
    expect(existsSync(socketPath)).toBe(false);
  });

  it("without a socket path, an empty address list is refused", async () => {
    await expect(startWeb(makeApp(), { hosts: [], port: 0, tokenPath })).rejects.toThrow("Give at least one address to bind.");
    await expect(startWeb(makeApp(), { hosts: [], socketPath: "relative.sock", tokenPath })).rejects.toThrow();
  });
});

describe("the approval page", () => {
  const check = (world: World, ctx: CallContext, requestId: string) => world.app.warden.checkRequest(ctx, requestId) as unknown as Promise<Record<string, unknown>>;
  const decisions = (world: World) => entriesOf(world.app).filter((e) => e.tool === "owner_decision");

  /** A request of an agent that uses owner approval. It waits: no data was delivered. */
  async function waiting(world: World): Promise<{ ctx: CallContext; requestId: string }> {
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const first = await world.read(ctx);
    expect(world.hasData(first)).toBe(false);
    return { ctx, requestId: (first as { pending: { request_id: string } }).pending.request_id };
  }

  it("shows the request that waits, and the owner approves it one time", async () => {
    const world = await openWorld("vault");
    const { ctx, requestId } = await waiting(world);
    await serve(world.app);
    const s = await login();
    const list = await send("GET", "/approvals", { cookie: s.cookie });
    expect(list.body).toContain(`/approvals/${requestId}`);
    const detail = await send("GET", `/approvals/${requestId}`, { cookie: s.cookie });
    expect(detail.status).toBe(200);
    expect(detail.body).toContain("Allow once");
    expect(detail.body).toContain('name="decision" value="deny"');
    // The page shows the request. It shows no private value.
    expect(world.hasData(await check(world, ctx, requestId))).toBe(false);

    const done = await send("POST", `/approvals/${requestId}`, { cookie: s.cookie, form: { csrf: s.csrf, decision: "allow_once" } });
    expect([done.status, done.headers.location]).toEqual([303, "/approvals?ok=approved"]);
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
    // One audit entry for the answer. Only an answer from the web page names its surface.
    expect(decisions(world)).toHaveLength(1);
    expect(decisions(world)[0]).toMatchObject({ status: "decision_recorded", request_id: requestId, approval_path: "owner", approved_by: { surface: "web", user: "owner" } });

    // The approval works one time.
    expect(world.hasData(await check(world, ctx, requestId))).toBe(true);
    expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
    expect((await send("GET", "/approvals", { cookie: s.cookie })).body).toContain("No pending requests");
    expect(world.app.audit.verify().ok).toBe(true);
  });

  it("refuses a second answer: an approval after an approval, and a deny after an approval", async () => {
    const world = await openWorld("vault");
    const { ctx, requestId } = await waiting(world);
    await serve(world.app);
    const s = await login();
    const answer = (decision: string) => send("POST", `/approvals/${requestId}`, { cookie: s.cookie, form: { csrf: s.csrf, decision } });
    expect((await answer("allow_once")).status).toBe(303);
    const before = entriesOf(world.app).length;
    for (const decision of ["allow_once", "deny"]) {
      const again = await answer(decision);
      expect(again.status).toBe(409);
      expect(again.body).toContain("No item awaits a decision.");
    }
    // The refused answers changed nothing and wrote nothing.
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
    expect(entriesOf(world.app).length).toBe(before);
    expect(decisions(world)).toHaveLength(1);
    // The one approval still delivers one time only.
    expect(world.hasData(await check(world, ctx, requestId))).toBe(true);
    expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
    expect((await answer("allow_once")).status).toBe(409);
  });

  it("the owner denies one time: the agent gets nothing, and a later approval is refused", async () => {
    const world = await openWorld("vault");
    const { ctx, requestId } = await waiting(world);
    await serve(world.app);
    const s = await login();
    const answer = (decision: string) => send("POST", `/approvals/${requestId}`, { cookie: s.cookie, form: { csrf: s.csrf, decision } });
    const denied = await answer("deny");
    expect([denied.status, denied.headers.location]).toEqual([303, "/approvals?ok=denied"]);
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    expect(decisions(world)[0]).toMatchObject({ approved_by: { surface: "web", user: "owner" } });
    expect(decisions(world)[0]!.items[0]).toMatchObject({ approval: "deny", outcome: "denied" });
    // A deny is final. An approval after it is refused and changes nothing.
    expect((await answer("allow_once")).status).toBe(409);
    expect((await answer("deny")).status).toBe(409);
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    expect(decisions(world)).toHaveLength(1);
    expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
  });

  it("two answers at the same time: one wins, and the other is refused", async () => {
    const world = await openWorld("vault");
    const { requestId } = await waiting(world);
    await serve(world.app);
    const s = await login();
    const answer = (decision: string) => send("POST", `/approvals/${requestId}`, { cookie: s.cookie, form: { csrf: s.csrf, decision } });
    const replies = await Promise.all([answer("allow_once"), answer("deny"), answer("allow_once"), answer("deny")]);
    expect(replies.map((r) => r.status).sort()).toEqual([303, 409, 409, 409]);
    expect(decisions(world)).toHaveLength(1);
    expect(itemStates(world, requestId)).toHaveLength(1);
  });

  it("a current deny rule defeats an approval on the page", async () => {
    const world = await openWorld("vault");
    const { ctx, requestId } = await waiting(world);
    world.ruleForRead("deny");
    await serve(world.app);
    const s = await login();
    const done = await send("POST", `/approvals/${requestId}`, { cookie: s.cookie, form: { csrf: s.csrf, decision: "allow_once" } });
    expect(done.headers.location).toBe("/approvals?ok=deny-rule");
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
  });

  it("a deny during the delivery sends nothing: the owner's deny on the web app arrives while the provider read runs", async () => {
    const world = await openWorld("drive");
    const { ctx, requestId } = await waiting(world);
    await serve(world.app);
    const s = await login();
    // The owner approves the request on the page.
    expect((await send("POST", `/approvals/${requestId}`, { cookie: s.cookie, form: { csrf: s.csrf, decision: "allow_once" } })).status).toBe(303);
    expect(itemStates(world, requestId)).toEqual(["approved_once"]);
    // The download is slow. While it runs, the owner uses the web app: first the Deny button of the request, then a deny rule.
    const api = (world.app.drive as unknown as { deps: { apiFor(account: unknown): Record<string, unknown> } }).deps.apiFor(null);
    const real = (api.export as (...args: unknown[]) => Promise<unknown>).bind(api);
    const rule = world.app.rules.list().find((r) => r.resource === "gdrive:*")!;
    const during: Reply[] = [];
    api.export = async (...args: unknown[]) => {
      const value = await real(...args);
      during.push(await send("POST", `/approvals/${requestId}`, { cookie: s.cookie, form: { csrf: s.csrf, decision: "deny" } }));
      during.push(await send("POST", `/rules/${rule.id}`, { cookie: s.cookie, form: { csrf: s.csrf, agent: "*", decision: "deny", operation: "*", note: "" } }));
      return value;
    };
    const reply = await check(world, ctx, requestId);
    expect(world.providerCalls().some((call) => call.startsWith("export:"))).toBe(true);
    // The Deny button is a second answer: the request has its one answer already. The deny rule is the owner's stop.
    expect(during.map((r) => r.status)).toEqual([409, 303]);
    expect(world.hasData(reply)).toBe(false);
    expect(reply).toMatchObject({ status: "not_available", content: null, files: [] });
    expect(itemStates(world, requestId)).toEqual(["denied"]);
    const last = entriesOf(world.app).at(-1)!;
    expect(last).toMatchObject({ status: "not_available", note: "denied" });
    expect(last.items[0]).toMatchObject({ decision: "deny", outcome: "denied", delivered_count: 0 });
    expect(last.items[0]).not.toHaveProperty("content_sha256");
    // The deny is final: a later call gets nothing.
    expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
    expect(world.app.audit.verify().ok).toBe(true);
  });

  it("a deny on the page before the agent asks again sends nothing, also when the provider read is slow", async () => {
    const world = await openWorld("drive");
    const { ctx, requestId } = await waiting(world);
    await serve(world.app);
    const s = await login();
    expect((await send("POST", `/approvals/${requestId}`, { cookie: s.cookie, form: { csrf: s.csrf, decision: "deny" } })).status).toBe(303);
    const calls = world.providerCalls().length;
    const reply = await check(world, ctx, requestId);
    expect(world.hasData(reply)).toBe(false);
    // A denied request makes no provider read.
    expect(world.providerCalls().filter((call) => call.startsWith("export:")).length).toBe(0);
    expect(world.providerCalls().length).toBeGreaterThanOrEqual(calls);
  });

  describe("withdraw approval", () => {
    const withdrawals = (world: World) => decisions(world).filter((e) => e.status === "approval_withdrawn");
    /** A request that the owner approved on the page. Nothing was delivered yet. */
    async function approvedOnPage(id: "vault" | "drive" = "vault") {
      const world = await openWorld(id);
      const { ctx, requestId } = await waiting(world);
      await serve(world.app);
      const s = await login();
      const post = (path: string, form: Record<string, string> = {}) => send("POST", path, { cookie: s.cookie, form: { csrf: s.csrf, ...form } });
      expect((await post(`/approvals/${requestId}`, { decision: "allow_once" })).status).toBe(303);
      expect(itemStates(world, requestId)).toEqual(["approved_once"]);
      // The form that the page has now, as the confirmation modal sends it.
      const version = /name="version" value="([^"]+)"/.exec((await send("GET", `/approvals/${requestId}`, { cookie: s.cookie })).body)![1]!;
      return { world, ctx, requestId, s, post, withdraw: () => post(`/approvals/${requestId}/withdraw`, { confirmed: "1", version }) };
    }

    it("before the delivery: the request is denied, the agent gets nothing, and one audit entry records it", async () => {
      const { world, ctx, requestId, s, post, withdraw } = await approvedOnPage();
      // The page offers the withdrawal only for an approved request that was not delivered.
      const list = await send("GET", "/approvals", { cookie: s.cookie });
      expect(list.body).toContain("Approved, not delivered yet");
      expect(list.body).toContain(`/approvals/${requestId}`);
      const detail = await send("GET", `/approvals/${requestId}`, { cookie: s.cookie });
      expect(detail.body).toContain(`action="/approvals/${requestId}/withdraw"`);
      expect(detail.body).toContain("Withdraw approval");

      const done = await withdraw();
      expect([done.status, done.headers.location]).toEqual([303, "/approvals?ok=withdrawn"]);
      expect((await send("GET", "/approvals?ok=withdrawn", { cookie: s.cookie })).body).toContain("Approval withdrawn");
      expect(itemStates(world, requestId)).toEqual(["denied"]);
      expect(withdrawals(world)).toHaveLength(1);
      expect(withdrawals(world)[0]).toMatchObject({
        tool: "owner_decision", status: "approval_withdrawn", request_id: requestId, approval_path: "owner", weak: false,
        withdrawal: { items: 1 }, approved_by: { surface: "web", user: "owner" },
      });
      expect(withdrawals(world)[0]!.items).toEqual([expect.objectContaining({ rule: "approval withdrawn", decision: "deny", approval: "deny", outcome: "denied", delivered_count: 0 })]);
      // The first answer of the owner keeps its bytes: it has no new field.
      expect(decisions(world)[0]).not.toHaveProperty("withdrawal");

      // As for a deny: the agent gets nothing, now and later. No answer can open the request again.
      expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
      expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
      expect((await post(`/approvals/${requestId}`, { decision: "allow_once" })).status).toBe(409);
      expect(itemStates(world, requestId)).toEqual(["denied"]);
      const after = await send("GET", `/approvals/${requestId}`, { cookie: s.cookie });
      expect(after.body).not.toContain("Withdraw approval");
      expect((await send("GET", "/approvals", { cookie: s.cookie })).body).not.toContain("Approved, not delivered yet");
      // The Activity page names the withdrawal.
      expect((await send("GET", "/audit?view=flat", { cookie: s.cookie })).body).toContain("You withdrew your approval of a request from");
      expect(world.app.audit.verify().ok).toBe(true);
    });

    it("a second withdrawal is refused and changes nothing", async () => {
      const { world, requestId, withdraw } = await approvedOnPage();
      expect((await withdraw()).status).toBe(303);
      const before = entriesOf(world.app).length;
      const again = await withdraw();
      expect(again.status).toBe(409);
      expect(again.body).toContain("No approval remains to withdraw. The request is denied or expired already.");
      expect(itemStates(world, requestId)).toEqual(["denied"]);
      expect(entriesOf(world.app).length).toBe(before);
      expect(withdrawals(world)).toHaveLength(1);
    });

    it("two withdrawals at the same time: one wins", async () => {
      const { world, withdraw } = await approvedOnPage();
      const replies = await Promise.all([withdraw(), withdraw(), withdraw()]);
      expect(replies.map((r) => r.status).sort()).toEqual([303, 409, 409]);
      expect(withdrawals(world)).toHaveLength(1);
    });

    it("after the delivery: the withdrawal is refused with a clear message, and it changes nothing", async () => {
      const { world, ctx, requestId, s, withdraw } = await approvedOnPage();
      expect(world.hasData(await check(world, ctx, requestId))).toBe(true);
      expect(itemStates(world, requestId)).toEqual(["delivered"]);
      // The page offers no withdrawal after the delivery. A form that was open before still posts.
      expect((await send("GET", `/approvals/${requestId}`, { cookie: s.cookie })).body).not.toContain("Withdraw approval");
      const before = entriesOf(world.app).length;
      const late = await withdraw();
      expect(late.status).toBe(409);
      expect(late.body).toContain("The delivery already happened or started. The approval cannot be withdrawn.");
      expect(itemStates(world, requestId)).toEqual(["delivered"]);
      expect(entriesOf(world.app).length).toBe(before);
      expect(withdrawals(world)).toHaveLength(0);
      // Single use holds: the delivered approval gives no second delivery.
      expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
    });

    it("during the delivery: a withdrawal that arrives while the provider read runs wins, and nothing is sent", async () => {
      const { world, ctx, requestId, withdraw } = await approvedOnPage("drive");
      const api = (world.app.drive as unknown as { deps: { apiFor(account: unknown): Record<string, unknown> } }).deps.apiFor(null);
      const real = (api.export as (...args: unknown[]) => Promise<unknown>).bind(api);
      const during: Reply[] = [];
      api.export = async (...args: unknown[]) => {
        const value = await real(...args);
        during.push(await withdraw());
        return value;
      };
      const reply = await check(world, ctx, requestId);
      expect(world.providerCalls().some((call) => call.startsWith("export:"))).toBe(true);
      // The delivery had not claimed the approval yet, so the withdrawal took it. The claim of the delivery then changed no row.
      expect(during.map((r) => r.status)).toEqual([303]);
      expect(world.hasData(reply)).toBe(false);
      expect(reply).toMatchObject({ status: "not_available", content: null, files: [] });
      expect(itemStates(world, requestId)).toEqual(["denied"]);
      const last = entriesOf(world.app).at(-1)!;
      // The entry of the call: the file was not returned, and the approval item is denied.
      expect(last).toMatchObject({ tool: "check_request", status: "not_available", request_id: requestId });
      expect(last.items.map((item) => [item.outcome, item.delivered_count])).toEqual([["not_returned", 0], ["denied", 0]]);
      for (const item of last.items) expect(item).not.toHaveProperty("content_sha256");
      expect(withdrawals(world)).toHaveLength(1);
      expect(world.hasData(await check(world, ctx, requestId))).toBe(false);
      expect(world.app.audit.verify().ok).toBe(true);
    });

    it("a request that still waits is not approved: the withdrawal is refused, and the owner denies it instead", async () => {
      const world = await openWorld("vault");
      const { requestId } = await waiting(world);
      await serve(world.app);
      const s = await login();
      expect((await send("GET", `/approvals/${requestId}`, { cookie: s.cookie })).body).not.toContain("Withdraw approval");
      const reply = await send("POST", `/approvals/${requestId}/withdraw`, { cookie: s.cookie, form: { csrf: s.csrf, confirmed: "1" } });
      expect(reply.status).toBe(409);
      expect(reply.body).toContain("The request is not approved. Deny it instead.");
      expect(itemStates(world, requestId)).toEqual(["pending"]);
      expect(decisions(world)).toHaveLength(0);
    });

    it("only the owner can withdraw: an agent token, a missing CSRF token and a foreign origin are refused", async () => {
      const { world, requestId, s } = await approvedOnPage();
      const before = entriesOf(world.app).length;
      const agentToken = world.app.agents.rotate(world.app.agents.list()[0]!.id);
      const path = `/approvals/${requestId}/withdraw`;
      // An agent token is no owner session, as a header or as a cookie.
      for (const attempt of [{ headers: { Authorization: `Bearer ${agentToken}` } }, { cookie: `warden_session=${agentToken}` }] as Send[]) {
        const reply = await send("POST", path, { ...attempt, form: { csrf: agentToken } });
        expect([reply.status, reply.headers.location]).toEqual([303, "/login"]);
      }
      // The owner session with no CSRF token, and with a wrong one.
      expect((await send("POST", path, { cookie: s.cookie, form: { confirmed: "1" } })).status).toBe(403);
      expect((await send("POST", path, { cookie: s.cookie, form: { csrf: "wrong", confirmed: "1" } })).status).toBe(403);
      // The owner session and its CSRF token, from another origin.
      expect((await send("POST", path, { cookie: s.cookie, form: { csrf: s.csrf, confirmed: "1" }, headers: { Origin: "https://evil.example" } })).status).toBe(403);
      // A GET never withdraws.
      expect((await send("GET", path, { cookie: s.cookie })).status).toBe(404);
      expect(itemStates(world, requestId)).toEqual(["approved_once"]);
      expect(entriesOf(world.app).length).toBe(before);
      expect(withdrawals(world)).toHaveLength(0);
    });

    it("an unknown request gets 404", async () => {
      const world = await openWorld("vault");
      await serve(world.app);
      const s = await login();
      expect((await send("POST", "/approvals/req_AAAAAAAAAAAA/withdraw", { cookie: s.cookie, form: { csrf: s.csrf, confirmed: "1" } })).status).toBe(404);
    });
  });

  it("an agent cannot answer: its token is no owner session, and its own request is not on its page", async () => {
    const world = await openWorld("vault");
    const { requestId } = await waiting(world);
    const agentToken = world.app.agents.rotate(world.app.agents.list()[0]!.id);
    await serve(world.app);
    for (const attempt of [{ headers: { Authorization: `Bearer ${agentToken}` } }, { cookie: `warden_session=${agentToken}` }] as Send[]) {
      const reply = await send("POST", `/approvals/${requestId}`, { ...attempt, form: { csrf: agentToken, decision: "allow_once" } });
      expect([reply.status, reply.headers.location]).toEqual([303, "/login"]);
      expect((await send("GET", `/approvals/${requestId}`, attempt)).headers.location).toBe(`/login?request=${requestId}`);
    }
    expect(itemStates(world, requestId)).toEqual(["pending"]);
    expect(decisions(world)).toHaveLength(0);
  });

  it("shows a request of a client mode agent, and takes the owner's answer", async () => {
    const world = await openWorld("vault");
    const { pending } = await world.read(contextFor(world, new FakeApprover("none"), "client")) as { pending: { request_id: string } };
    await serve(world.app);
    const s = await login();
    const id = pending.request_id;
    expect((await send("GET", "/approvals", { cookie: s.cookie })).body).toContain(`/approvals/${id}`);
    expect((await send("GET", `/approvals/${id}`, { cookie: s.cookie })).status).toBe(200);
    expect((await send("POST", `/approvals/${id}`, { cookie: s.cookie, form: { csrf: s.csrf, decision: "allow_once" } })).status).toBe(303);
    expect(itemStates(world, id)).toEqual(["approved_once"]);
  });

  it("escapes the text of a request", async () => {
    const world = await openWorld("vault");
    const { requestId } = await waiting(world);
    // The text of a request comes from the agent. A hostile agent can send markup.
    world.app.db.prepare("UPDATE pending_requests SET question = ?, purpose = ? WHERE id = ?").run("<script>alert(1)</script> date of birth?", "<img src=x onerror=alert(2)> review", requestId);
    world.app.db.prepare("UPDATE pending_items SET description = ?, reason = ? WHERE request_id = ?").run("<b>bold</b>", "<i>why</i>", requestId);
    await serve(world.app);
    const s = await login();
    const detail = await send("GET", `/approvals/${requestId}`, { cookie: s.cookie });
    expect(detail.status).toBe(200);
    const html = (await send("GET", "/approvals", { cookie: s.cookie })).body + detail.body;
    expect(html).toContain("&#60;script&#62;alert(1)");
    for (const raw of ["<script>alert(1)", "<img src=x", "<b>bold</b>", "<i>why</i>"]) expect(html).not.toContain(raw);
  });
});

describe("the approval link in a pending answer", () => {
  it("is a path by default, and web.approval_origin must be an address with no path", async () => {
    const plain = await openWorld("vault");
    const first = await plain.read(contextFor(plain, new FakeApprover("none"), "owner")) as { pending: Record<string, unknown> };
    expect(first.pending.approval_url).toBe(`/approvals/${first.pending.request_id}`);
    expect(testConfig().web).not.toHaveProperty("approval_origin");
    expect(() => testConfig('web: { approval_origin: "https://box.ts.net:7443/path" }')).toThrow();
    expect(() => testConfig('web: { approval_origin: "ftp://box.ts.net" }')).toThrow();
    expect(testConfig('web: { approval_origin: "https://box.ts.net:7443" }').web.approval_origin).toBe("https://box.ts.net:7443");
  });
});

describe("audit paging", () => {
  /** One rule change with its audit entry, as the web app writes it. */
  const fill = (app: App, n: number) => new RuleChanges(app.db, app.rules, app.audit, () => new Date())
    .create(`email://domain/site${n}.example`, { agent: "*", decision: "deny", operation: "*", note: "" });

  it("the Activity page and /api/audit read older entries with a cursor", async () => {
    const app = makeApp();
    for (let n = 0; n < 130; n++) fill(app, n);
    const total = app.audit.head().seq;
    await serve(app);
    const s = await login();
    const api = async (query: string) => JSON.parse((await send("GET", `/api/audit${query}`, { cookie: s.cookie })).body) as { entries: Array<{ seq: number }>; next?: number };
    const first = await api("?limit=50");
    expect(first.entries.map((e) => e.seq)).toEqual(Array.from({ length: 50 }, (_, i) => total - i));
    expect(first.next).toBe(total - 49);
    const seen = [...first.entries.map((e) => e.seq)];
    let cursor = first.next;
    while (cursor !== undefined) {
      const next = await api(`?limit=50&before=${cursor}`);
      seen.push(...next.entries.map((e) => e.seq));
      cursor = next.next;
    }
    // Each entry one time, newest first, down to the first entry.
    expect(seen).toEqual(Array.from({ length: total }, (_, i) => total - i));
    const page = await send("GET", "/audit?limit=50", { cookie: s.cookie });
    expect(page.body).toContain(`before=${total - 49}`);
    expect(page.body).toContain("Older entries");
    const lastPage = await send("GET", `/audit?limit=50&before=${50}`, { cookie: s.cookie });
    expect(lastPage.body).not.toContain("Older entries");
    // A bad cursor is the first page.
    expect((await api("?limit=50&before=abc")).entries[0]!.seq).toBe(total);
    expect((await api("?limit=50&before=0")).entries[0]!.seq).toBe(total);
    expect((await send("GET", "/audit/1", { cookie: s.cookie })).status).toBe(200);
  });

  /** A log that is longer than the limit of the full check at each view (5000 entries). */
  const longLog = (app: App) => {
    for (let n = 0; n < 5010; n++) app.audit.append({ ts: new Date(1_700_000_000_000 + n).toISOString(), agent: "agent-a", tool: "ask", question: null, purpose: "test", task_id: null, jev: null, items: [], approval_path: "none", weak: false, status: "not_available", request_id: null });
  };

  it("the web app verifies the full log one time at startup, and omits the success message from Activity", async () => {
    const app = makeApp();
    longLog(app);
    const at = Date.parse("2026-10-14T08:00:00Z");
    await serve(app, { now: () => at });
    const s = await login();
    const settings = (await send("GET", "/settings", { cookie: s.cookie })).body;
    expect(settings).toContain("No change found");
    const page = (await send("GET", "/audit", { cookie: s.cookie })).body;
    expect(page).not.toContain("Nobody has changed the log.");
    expect(page).not.toContain("runs now");
    expect(page).not.toContain("Last verified at");
    expect(page).not.toContain("Result: no change found.");
  });

  it("a failed check at startup fails closed as each other check: the break is reported and stays reported", async () => {
    const app = makeApp();
    longLog(app);
    // An old entry. The check of the newest entries at each view does not reach it.
    app.db.prepare("UPDATE audit SET entry = replace(entry, 'agent-a', 'agent-b') WHERE seq = 5").run();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await serve(app);
      expect(logged.mock.calls.map((call) => String(call[0]))).toContain("[warden-web] warning: the audit log was changed near entry 5.");
    } finally { logged.mockRestore(); }
    const s = await login();
    for (let view = 0; view < 2; view++) {
      const page = (await send("GET", "/audit", { cookie: s.cookie })).body;
      expect(page).toContain("Warning: the log was changed near entry 5.");
      expect(page).not.toContain("Nobody has changed the log.");
      expect(page).not.toContain("Last verified at <time");
      expect(page).not.toContain("Result: the log was changed.");
    }
  });

  it("an error of the check at startup stops the start: the web app does not serve", async () => {
    const app = makeApp();
    const verify = app.audit.verify.bind(app.audit);
    (app.audit as { verify: unknown }).verify = () => { throw new Error("disk I/O error"); };
    await expect(startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath })).rejects.toThrow("disk I/O error");
    (app.audit as { verify: unknown }).verify = verify;
  });

  it("the Activity page reports a changed log", async () => {
    const app = makeApp();
    for (let n = 0; n < 5; n++) fill(app, n);
    await serve(app);
    const s = await login();
    const whole = (await send("GET", "/audit", { cookie: s.cookie })).body;
    expect(whole).not.toContain("Nobody has changed the log.");
    expect(whole).not.toContain("Result: no change found.");
    app.db.prepare("UPDATE audit SET entry = replace(entry, 'site2', 'site9') WHERE seq = 3").run();
    const changed = (await send("GET", "/audit", { cookie: s.cookie })).body;
    expect(changed).toContain("Warning: the log was changed near entry 3.");
    expect(changed).not.toContain("Result: the log was changed.");
  });
});
