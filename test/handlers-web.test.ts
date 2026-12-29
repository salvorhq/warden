import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnerDecisionError } from "../src/application/lifecycle.js";
import { createWebFetchHandler, type WebFetchHandler } from "../src/handlers/web.js";
import type { AssetManifest } from "../src/ports/assets.js";
import { LOCAL_TENANT, type OwnerAuth } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { ensureWebToken } from "../src/web/auth.js";
import { LocalOwnerAuth } from "../src/web/owner-auth.js";
import { RuleInputError } from "../src/web/rule-changes.js";
import { requestBody, startWeb } from "../src/web/server.js";
import { connectGoogle, makeApp } from "./helpers.js";

interface Reply { status: number; headers: Record<string, string | string[]>; body: string }
interface Send { cookie?: string; form?: Record<string, string>; raw?: string; headers?: Record<string, string> }

const NOW = Date.parse("2026-12-01T12:00:00Z");
const now = () => NOW;
/** Headers that only the Node transport sets. They say nothing about the route. */
const TRANSPORT = new Set(["date", "connection", "keep-alive", "transfer-encoding", "content-length"]);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  // The console.error spies of some tests, and every other spy, end with the test.
  vi.restoreAllMocks();
});

/** One app, one owner sign-in and one AdminApi, served two ways: the Node bridge (startWeb) and the fetch handler. */
async function both() {
  const dir = mkdtempSync(join(tmpdir(), "warden-handlers-web-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const tokenPath = join(dir, "web-token");
  const token = ensureWebToken(tokenPath).token;
  const app = makeApp(undefined, () => new Date(NOW));
  const ownerAuth = new LocalOwnerAuth(tokenPath, now);
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: tokenPath, now });
  cleanups.push(() => own.close());
  const web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath, ownerAuth, admin: own.admin, now });
  cleanups.push(() => web.close());
  const port = web.port;
  const handler = createWebFetchHandler(app, {
    tenant: LOCAL_TENANT, ownerAuth, signIn: ownerAuth, admin: own.admin, assets: new DiskAssetManifest(), now, cacheNames: true,
    originPolicy: new WebOriginPolicy(new Set([`127.0.0.1:${port}`, `localhost:${port}`])),
  });
  const host = `127.0.0.1:${port}`;
  const headersOf = (o: Send) => {
    const body = o.raw ?? (o.form ? new URLSearchParams(o.form).toString() : undefined);
    return { body, headers: {
      host, ...(o.cookie ? { cookie: o.cookie } : {}),
      ...(body !== undefined ? { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) } : {}),
      ...o.headers,
    } as Record<string, string> };
  };
  const node = (method: string, path: string, o: Send = {}): Promise<Reply> => {
    const { body, headers } = headersOf(o);
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const out: Record<string, string | string[]> = {};
          for (const [name, value] of Object.entries(res.headers)) if (value !== undefined && !TRANSPORT.has(name)) out[name] = value;
          resolve({ status: res.statusCode!, headers: out, body: Buffer.concat(chunks).toString("utf8") });
        });
      });
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  };
  const fetched = async (method: string, path: string, o: Send = {}): Promise<Reply> => {
    const { body, headers } = headersOf(o);
    const response = await handler(new Request(`http://${host}${path}`, { method, headers, body }), { client: "127.0.0.1" });
    return toReply(response);
  };
  return { app, token, handler, node, fetched, port };
}

async function toReply(response: Response): Promise<Reply> {
  const out: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => { if (name !== "set-cookie" && !TRANSPORT.has(name)) out[name] = value; });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) out["set-cookie"] = cookies;
  return { status: response.status, headers: out, body: await response.text() };
}

const cookies = (r: Reply) => { const c = r.headers["set-cookie"]; return c === undefined ? [] : Array.isArray(c) ? c : [c]; };
const cookieValue = (r: Reply, name: string) => cookies(r).find((c) => c.startsWith(`${name}=`))?.split(";")[0];
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
/** The same reply with each random value replaced: a cookie value and a CSRF token. */
const shape = (r: Reply) => ({
  status: r.status,
  headers: { ...r.headers, ...(r.headers["set-cookie"] ? { "set-cookie": cookies(r).map((c) => c.replace(/^([^=]+)=[^;]*/, "$1=<value>")) } : {}) },
  body: r.body.replace(/name="csrf" value="[^"]+"/g, 'name="csrf" value="<csrf>"'),
});

async function signedIn(t: Awaited<ReturnType<typeof both>>) {
  const form = await t.node("GET", "/login");
  const login = cookieValue(form, "warden_login")!;
  const done = await t.node("POST", "/login", { cookie: login, form: { csrf: csrfOf(form.body), token: t.token } });
  const cookie = cookieValue(done, "warden_session")!;
  const page = await t.node("GET", "/rules", { cookie });
  return { cookie, csrf: csrfOf(page.body), login };
}

/**
 * The Option 10 login page through startWeb. Only
 * the CSRF token (random) and the asset hashes (?v=, they follow the package files) are placeholders. The text is
 * a literal, so a change of the shared renderer core shows here, not only as a difference between the two paths.
 */
const LOGIN_HTML = [
  "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
  "<meta name=\"referrer\" content=\"same-origin\">",
  "<meta name=\"theme-color\" content=\"#07080a\">",
  "<title>Sign in \u00b7 Warden</title>",
  "<link rel=\"icon\" href=\"/static/favicon.svg?v=<hash>\" type=\"image/svg+xml\">",
  "<link rel=\"preload\" href=\"/static/manrope-latin.woff2?v=<hash>\" as=\"font\" type=\"font/woff2\" crossorigin>",
  "<link rel=\"stylesheet\" href=\"/static/app.css?v=<hash>\">",
  "<script src=\"/static/app.js?v=<hash>\" defer></script>",
  "</head><body>",
  "",
  "<main id=\"main\" tabindex=\"-1\">",
  "<div class=\"login-wrap\">",
  "<form method=\"post\" action=\"/login\" class=\"card login\">",
  "<div class=\"login-brand\" role=\"img\" aria-label=\"Warden\"></div>",
  "<h1>Sign in to Warden</h1>",
  "<p class=\"hint\">Run <code>warden token show web</code> on the server to show the access token. Paste it here.</p>",
  "<input type=\"hidden\" name=\"csrf\" value=\"<csrf>\">",
  "<label>Access token <input type=\"password\" name=\"token\" autocomplete=\"current-password\" required autofocus></label>",
  "<button class=\"gold\">Sign in</button>",
  "</form>",
  "</div>",
  "</main>",
  "<div class=\"salvor-toasts\"></div>",
  "</body></html>",
].join("\n");

describe("createWebFetchHandler and the Node bridge give the same answer (hosted plan S4)", () => {
  it("renders a brief notice for each confirmation and keeps the Salvor stack empty without JavaScript", async () => {
    const t = await both();
    const { cookie } = await signedIn(t);
    const saved = "Saved. Strict works at once. Auto-accept works after warden service restart.";
    const drive = {
      updated: "The rule is changed.",
      deleted: "The rule is deleted.",
      "drive-folder": "The folder is allowed. Agents can use it and the folders inside it.",
      "drive-full": "Full Drive access is on.",
    };
    const answers = { approved: "Approved once", denied: "Denied", withdrawn: "Approval withdrawn" };
    const confirmations = {
      "/rules": { created: "The rule is saved.", ...drive },
      "/connections": { ...drive, "tool-changes": saved },
      "/settings": { "tool-changes": saved },
      "/approvals": answers,
      "/": answers,
      "/agents": { "agent-removed": "The agent is removed. Its token does not work now." },
    };
    for (const [page, values] of Object.entries(confirmations)) {
      for (const [ok, text] of Object.entries(values)) {
        const path = `${page}?ok=${ok}`;
        const { body, status } = await t.fetched("GET", path, { cookie });
        expect(status, path).toBe(200);
        expect(body, path).toContain(`<p class="notice" role="status" data-toast data-toast-kind="success">${text}</p>`);
        expect(body, path).toContain('<div class="salvor-toasts"></div>\n</body>');
        expect(body, path).not.toMatch(/class="flash ok"|<script(?![^>]*\ssrc=)|<style|\sstyle=|\son[a-z]+=/i);
      }
    }
    for (const ok of ["unknown", "constructor", "__proto__"]) {
      expect((await t.fetched("GET", `/rules?ok=${ok}`, { cookie })).body).not.toMatch(/data-toast|class="flash /);
    }
  });

  it("keeps all approval explanations on the page", async () => {
    const t = await both();
    const { cookie } = await signedIn(t);
    for (const ok of ["mixed", "deny-rule", "bulk-denied", "bulk-partial", "bulk-decided"]) {
      const { body } = await t.fetched("GET", `/approvals?ok=${ok}`, { cookie });
      expect(body).toContain(`<p class="flash ${ok === "bulk-decided" ? "ok" : "warn"}" role="status">`);
      expect(body).not.toContain("data-toast");
    }
  });

  it("every GET page, redirect, API answer, static file and 404 is the same through both paths", async () => {
    const t = await both();
    const { cookie, csrf } = await signedIn(t);
    // One rule change, so the audit log has entry 1 and the pages have a row to show.
    expect((await t.node("POST", "/rules", { cookie, form: { csrf, kind: "vault", target: "vault://person/dob", agent: "codex", decision: "deny", operation: "*", note: "" } })).status).toBe(303);
    const css = new DiskAssetManifest().url("app.css");
    const cases: Array<[string, Send]> = [
      ["/", { cookie }], ["/connections", { cookie }], ["/connections?ok=tool-changes", { cookie }], ["/audit", { cookie }],
      ["/audit?view=flat&limit=50", { cookie }], ["/audit/1", { cookie }], ["/audit/999", { cookie }], ["/approvals", { cookie }],
      ["/approvals?ok=denied", { cookie }], ["/approvals/req_missing", { cookie }], ["/rules", { cookie }], ["/rules?ok=created&connector=notion", { cookie }],
      ["/rules/999/edit", { cookie }], ["/nope", { cookie }], ["/api/rules", { cookie }], ["/api/audit", { cookie }], ["/api/nope", { cookie }],
      ["/services", {}], ["/favicon.ico", {}], [css, {}], ["/static/app.css", {}], ["/static/app.js?v=old", {}], ["/static/no-such-file", { cookie }],
      ["/static/no-such-file", {}], ["/rules", {}], ["/api/rules", {}], ["/", { cookie: "warden_session=forged" }],
    ];
    const statuses: number[] = [];
    for (const [path, o] of cases) {
      const [a, b] = [await t.node("GET", path, o), await t.fetched("GET", path, o)];
      expect({ path, ...b }).toEqual({ path, ...a });
      statuses.push(a.status);
    }
    // The expected answer of each case, so two equal errors cannot pass.
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 404, 200, 200, 404, 200, 200, 404, 404, 200, 200, 404,
      302, 204, 200, 200, 200, 404, 303, 303, 401, 303]);
    // HEAD: the same status and headers. The fetch handler sends no body, as Node does not.
    const [headNode, headFetch] = [await t.node("HEAD", "/rules", { cookie }), await t.fetched("HEAD", "/rules", { cookie })];
    expect(headFetch).toEqual({ ...headNode, body: "" });
    // The hashed URL may be cached, any other URL may not.
    const cached = await t.fetched("GET", css);
    expect(cached.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(cached.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect((await t.fetched("GET", "/static/app.css")).headers["cache-control"]).toBe("no-store");
    expect((await t.fetched("GET", "/rules")).headers.location).toBe("/login");
  });

  it("the sign-in form, a wrong token, a sign-in with two Set-Cookie headers and the sign-out are the same", async () => {
    const t = await both();
    // A well-formed login cookie is used again, so the two answers are byte for byte the same.
    const form = await t.node("GET", "/login");
    const login = cookieValue(form, "warden_login")!;
    expect(await t.fetched("GET", "/login", { cookie: login })).toEqual(await t.node("GET", "/login", { cookie: login }));
    expect(shape(await t.fetched("GET", "/login"))).toEqual(shape(form));
    const csrf = csrfOf(form.body);
    const wrong = [await t.node("POST", "/login", { cookie: login, form: { csrf, token: "wrong" } }), await t.fetched("POST", "/login", { cookie: login, form: { csrf, token: "wrong" } })];
    expect(wrong[0]!.status).toBe(401);
    expect(wrong[0]!.body).toContain('<p class="flash error" role="status">');
    expect(wrong[0]!.body).not.toContain("data-toast");
    expect(shape(wrong[1]!)).toEqual(shape(wrong[0]!));
    const fresh = cookieValue(wrong[0]!, "warden_login")!;
    const freshCsrf = csrfOf(wrong[0]!.body);
    const fresh2 = cookieValue(wrong[1]!, "warden_login")!;
    const freshCsrf2 = csrfOf(wrong[1]!.body);
    const ok = [await t.node("POST", "/login", { cookie: fresh, form: { csrf: freshCsrf, token: t.token } }),
      await t.fetched("POST", "/login", { cookie: fresh2, form: { csrf: freshCsrf2, token: t.token } })];
    expect(ok[0]!.status).toBe(303);
    expect(shape(ok[1]!)).toEqual(shape(ok[0]!));
    // Two Set-Cookie headers on both paths: the new session, and the login cookie cleared.
    for (const reply of ok) {
      expect(cookies(reply)).toHaveLength(2);
      expect(cookies(reply)[0]).toMatch(/^warden_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
      expect(cookies(reply)[1]).toBe("warden_login=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
    }
    // Each session works on the other path: one sign-in, one session store.
    const fromFetch = cookieValue(ok[1]!, "warden_session")!;
    expect((await t.node("GET", "/rules", { cookie: fromFetch })).status).toBe(200);
    const out = csrfOf((await t.node("GET", "/rules", { cookie: fromFetch })).body);
    const signOut = await t.fetched("POST", "/logout", { cookie: fromFetch, form: { csrf: out } });
    expect(signOut.status).toBe(303);
    expect(signOut.headers.location).toBe("/login");
    expect(cookies(signOut)).toEqual(["warden_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"]);
    expect((await t.node("GET", "/rules", { cookie: fromFetch })).headers.location).toBe("/login");
  });

  it("a form POST with the CSRF token changes state the same way, and a bad token, origin, host, method or type is refused the same way", async () => {
    const t = await both();
    const { cookie, csrf } = await signedIn(t);
    const create = (n: number) => ({ cookie, form: { csrf, kind: "vault", target: `vault://person/dob`, agent: `agent${n}`, decision: "deny", operation: "*", note: "" } });
    const created = [await t.node("POST", "/rules", create(1)), await t.fetched("POST", "/rules", create(2))];
    expect(created[0]!.status).toBe(303);
    expect(created[1]).toEqual(created[0]);
    expect(t.app.rules.list().map((rule) => rule.agent).sort()).toEqual(["agent1", "agent2"]);
    const refusals: Array<[string, string, Send, number]> = [
      ["CSRF", "/rules", { cookie, form: { csrf: "wrong", kind: "vault" } }, 403],
      ["no CSRF", "/rules", { cookie, form: { kind: "vault" } }, 403],
      ["no session", "/rules", { form: { csrf } }, 303],
      ["forged session", "/api/rules", { cookie: "warden_session=forged", form: { csrf } }, 401],
      ["origin", "/rules", { cookie, form: { csrf }, headers: { origin: "http://evil.example" } }, 403],
      ["fetch site", "/rules", { cookie, form: { csrf }, headers: { "sec-fetch-site": "cross-site" } }, 403],
      ["host", "/rules", { cookie, form: { csrf }, headers: { host: "evil.example" } }, 421],
      ["type", "/rules", { cookie, raw: "csrf=x", headers: { "content-type": "text/plain" } }, 415],
      ["missing rule", "/rules/999/delete", { cookie, form: { csrf } }, 404],
      ["choice", "/approvals/req_missing", { cookie, form: { csrf, decision: "maybe" } }, 400],
      ["decide missing", "/approvals/req_missing", { cookie, form: { csrf, decision: "deny" } }, 404],
      ["tool-changes", "/tool-changes", { cookie, form: { csrf, target: "x", mode: "y" } }, 400],
    ];
    for (const [name, path, o, status] of refusals) {
      const [a, b] = [await t.node("POST", path, o), await t.fetched("POST", path, o)];
      expect({ name, status: a.status }).toEqual({ name, status });
      expect({ name, ...shape(b) }).toEqual({ name, ...shape(a) });
    }
    for (const method of ["PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const [a, b] = [await t.node(method, "/rules", { cookie }), await t.fetched(method, "/rules", { cookie })];
      expect([a.status, a.headers.allow, a.body]).toEqual([405, "GET, HEAD, POST", "Method not allowed."]);
      expect(b).toEqual(a);
    }
    expect(t.app.rules.list()).toHaveLength(2);
  });

  it("a form over the limit gets 413 from the fetch handler, with or without Content-Length, and a readable 413 from the Node bridge", async () => {
    const t = await both();
    const { cookie, csrf } = await signedIn(t);
    const big = `csrf=${csrf}&note=${"x".repeat(17 * 1024)}`;
    const declared = await t.fetched("POST", "/rules", { cookie, raw: big });
    expect([declared.status, declared.body]).toEqual([413, "The form is too large."]);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { pulled += 1; controller.enqueue(new TextEncoder().encode("x".repeat(4096))); } });
    const response = await t.handler(new Request(`http://127.0.0.1:${t.port}/rules`, {
      method: "POST", headers: { host: `127.0.0.1:${t.port}`, cookie, "content-type": "application/x-www-form-urlencoded" }, body: stream, duplex: "half",
    } as RequestInit));
    expect([response.status, await response.text()]).toEqual([413, "The form is too large."]);
    expect(pulled).toBeLessThan(10);
    // Node: the bridge stops the read and drains the rest (below the drain limit), so the client reads the 413.
    // The case above the drain limit, where the connection closes, is in the m9 test below.
    const node = await t.node("POST", "/rules", { cookie, raw: big });
    expect([node.status, node.body]).toEqual([413, "The form is too large."]);
    expect(t.app.rules.list()).toHaveLength(0);
  });

  it("the route table of startWeb is the route table of the core", async () => {
    const t = await both();
    const names = t.handler.routes.map((route) => route.name);
    expect(names).toContain("login.form");
    expect(names).toContain("logout");
    expect(names[0]).toBe("static");
  });
});

describe("createWebFetchHandler for a hosted root (no Node, no disk, no sign-in form)", () => {
  /** A manifest in memory, as a build step can make it. */
  const manifest: AssetManifest = {
    url: (name) => `/static/${name}?v=h-${name.length}`,
    get: (name) => ["app.css", "app.js", "favicon.svg", "v3-gmail.svg"].includes(name)
      ? { type: name.endsWith(".css") ? "text/css; charset=utf-8" : "text/plain", version: `h-${name.length}`, bytes: () => new TextEncoder().encode(`/* ${name} */`) }
      : undefined,
    names: () => ["app.css", "app.js"],
  };
  const HOST = "owner.warden.example";
  function hosted(session: boolean) {
    const app = makeApp();
    const ownerAuth: OwnerAuth = { authenticate: async () => session ? { tenant: LOCAL_TENANT, user: "owner@example.com", csrf: "c".repeat(43) } : null };
    const dir = mkdtempSync(join(tmpdir(), "warden-handlers-web-hosted-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), now });
    cleanups.push(() => own.close());
    const handler: WebFetchHandler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth, admin: own.admin, assets: manifest, originPolicy: new WebOriginPolicy(new Set([HOST])), now });
    const call = (method: string, path: string, init: RequestInit = {}) =>
      handler(new Request(`https://${HOST}${path}`, { method, ...init, headers: { host: HOST, ...(init.headers as Record<string, string> | undefined) } }));
    return { app, handler, call };
  }

  it("has no sign-in routes, and an owner route without a session gets 401", async () => {
    const { handler, call } = hosted(false);
    expect(handler.routes.map((r) => r.name)).not.toContain("login.form");
    expect(handler.routes.map((r) => r.name)).not.toContain("logout");
    const r = await call("GET", "/rules");
    expect([r.status, await r.text()]).toEqual([401, "Sign in first."]);
    expect((await call("GET", "/login")).status).toBe(401);
    const api = await call("GET", "/api/rules");
    expect([api.status, await api.json()]).toEqual([401, { error: "Sign in first." }]);
  });

  it("serves the static files of its manifest and renders the pages with its URLs", async () => {
    const { call } = hosted(true);
    const css = await call("GET", "/static/app.css?v=h-7");
    expect([css.status, css.headers.get("cache-control"), await css.text()]).toEqual([200, "private, max-age=31536000, immutable", "/* app.css */"]);
    expect((await call("GET", "/static/app.css")).headers.get("cache-control")).toBe("no-store");
    const page = await call("GET", "/connections");
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain('href="/static/app.css?v=h-7"');
    expect(body).toContain('src="/static/v3-gmail.svg?v=h-12"');
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    const head = await call("HEAD", "/connections");
    expect([head.status, await head.text()]).toEqual([200, ""]);
  });

  it("checks the Host on every request, the Origin and the CSRF token on every POST, and reads the scheme from the URL", async () => {
    const { call, app } = hosted(true);
    expect((await call("GET", "/rules", { headers: { host: "evil.example" } })).status).toBe(421);
    const form = (csrf: string, origin = `https://${HOST}`) => ({ headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, kind: "vault", target: "vault://person/dob", agent: "codex", decision: "deny" }).toString() });
    expect((await call("POST", "/rules", form("c".repeat(43), `http://${HOST}`))).status).toBe(403);
    expect((await call("POST", "/rules", form("wrong"))).status).toBe(403);
    const ok = await call("POST", "/rules", form("c".repeat(43)));
    expect([ok.status, ok.headers.get("location")]).toEqual([303, "/rules?ok=created"]);
    expect(app.rules.list()).toHaveLength(1);
  });

  it("refuses to build without its ports", () => {
    const app = makeApp();
    const base = { tenant: LOCAL_TENANT, ownerAuth: { authenticate: async () => null }, admin: {} as never, assets: manifest, originPolicy: new WebOriginPolicy(new Set([HOST])) };
    expect(() => createWebFetchHandler(app, { ...base, tenant: "" })).toThrow("tenant");
    expect(() => createWebFetchHandler(app, { ...base, ownerAuth: undefined as never })).toThrow("OwnerAuth");
    expect(() => createWebFetchHandler(app, { ...base, admin: undefined as never })).toThrow("AdminApi");
    expect(() => createWebFetchHandler(app, { ...base, assets: undefined as never })).toThrow("AssetManifest");
    expect(() => createWebFetchHandler(app, { ...base, originPolicy: undefined as never })).toThrow("OriginPolicy");
    expect(() => createWebFetchHandler(app, { ...base, maxFormBytes: 0 })).toThrow("positive integer");
  });
});

describe("review fixes of the web fetch handler", () => {
  const HOST = "owner.warden.example";
  const manifest: AssetManifest = {
    url: (name) => `/static/${name}?v=h-${name.length}`,
    get: (name) => name === "app.css" ? { type: "text/css; charset=utf-8", version: "h-7", bytes: () => new TextEncoder().encode("/* css */") } : undefined,
    names: () => ["app.css"],
  };
  const CSRF = "c".repeat(43);
  /** A hosted handler whose AdminApi records each use. `owner` decides the session of each call. */
  function hostedWith(owner: () => { tenant: string } | null, extra: Partial<Parameters<typeof createWebFetchHandler>[1]> = {}) {
    const app = connectGoogle(makeApp());
    const dir = mkdtempSync(join(tmpdir(), "warden-handlers-web-fix-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), now });
    cleanups.push(() => own.close());
    const used: string[] = [];
    const admin = new Proxy(own.admin, { get(target, key) { used.push(String(key)); return target[key as keyof typeof target]; } });
    const ownerAuth: OwnerAuth = { authenticate: async () => { const o = owner(); return o ? { tenant: o.tenant, user: "owner@example.com", csrf: CSRF } : null; } };
    const handler = createWebFetchHandler(app, { tenant: "tenant-b", ownerAuth, admin, assets: manifest, originPolicy: new WebOriginPolicy(new Set([HOST])), now, ...extra });
    const call = (method: string, path: string, init: RequestInit = {}) =>
      handler(new Request(`https://${HOST}${path}`, { method, ...init, headers: { host: HOST, ...(init.headers as Record<string, string> | undefined) } }));
    const form = (fields: Record<string, string>) => ({ headers: { origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString() });
    return { app, handler, call, form, used, own };
  }

  it("B1: an owner session of another tenant gets the refusal of no session, on GET and POST, and the AdminApi is never called", async () => {
    const t = hostedWith(() => ({ tenant: "tenant-a" }));
    const page = await t.call("GET", "/rules");
    expect([page.status, await page.text()]).toEqual([401, "Sign in first."]);
    const api = await t.call("GET", "/api/audit");
    expect([api.status, await api.json()]).toEqual([401, { error: "Sign in first." }]);
    const post = await t.call("POST", "/drive/access/full", t.form({ csrf: CSRF, agent: "codex" }));
    expect([post.status, await post.text()]).toEqual([401, "Sign in first."]);
    const rule = await t.call("POST", "/rules", t.form({ csrf: CSRF, kind: "vault", target: "vault://person/dob", agent: "codex", decision: "deny" }));
    expect(rule.status).toBe(401);
    expect(t.used).toEqual([]);
    expect(t.app.rules.list()).toHaveLength(0);
    // The same handler with a session of its own tenant works.
    const ok = hostedWith(() => ({ tenant: "tenant-b" }));
    expect((await ok.call("GET", "/api/rules")).status).toBe(200);
    expect((await ok.call("POST", "/drive/access/full", ok.form({ csrf: CSRF, agent: "codex", confirmed: "1" }))).status).toBe(303);
    expect(ok.app.rules.list()).toHaveLength(1);
  });

  it("M2: an unexpected error logs a fixed word and the class, never the message, also for a thrown null", async () => {
    const t = hostedWith(() => ({ tenant: "tenant-b" }));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(t.own.admin.rules, "list").mockRejectedValueOnce(new RangeError("db-secret-8812 SELECT token"));
    const failed = await t.call("GET", "/api/rules");
    const text = await failed.text();
    expect([failed.status, text]).toEqual([500, "Internal error."]);
    vi.spyOn(t.own.admin.rules, "list").mockRejectedValueOnce(null);
    const nulled = await t.call("GET", "/api/rules");
    expect([nulled.status, await nulled.text()]).toEqual([500, "Internal error."]);
    const lines = log.mock.calls.map((call) => call.join(" "));
    expect(lines.join("\n")).not.toContain("db-secret-8812");
    expect(lines).toEqual(["[warden-web] error: RangeError", "[warden-web] error: unknown"]);
    log.mockRestore();
  });

  it("M3: an owner whose session ends while the form arrives changes nothing", async () => {
    let signedIn = true;
    const t = hostedWith(() => signedIn ? { tenant: "tenant-b" } : null);
    const fields = new URLSearchParams({ csrf: CSRF, kind: "vault", target: "vault://person/dob", agent: "codex", decision: "deny" }).toString();
    let sent = false;
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      if (sent) return controller.close();
      // The owner signs out in another tab while this form is on the way.
      signedIn = false; sent = true;
      controller.enqueue(new TextEncoder().encode(fields));
    } });
    const r = await t.call("POST", "/rules", { headers: { origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" }, body, duplex: "half" } as RequestInit);
    expect([r.status, await r.text()]).toEqual([401, "Sign in first."]);
    expect(t.app.rules.list()).toHaveLength(0);
    expect(t.used).not.toContain("rules");
  });

  it("M4: a stalled form stops on a client abort (400) or on the form deadline (408)", async () => {
    const never = () => new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined) }, { highWaterMark: 0 });
    const headers = { origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" };
    const t = hostedWith(() => ({ tenant: "tenant-b" }));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    // The signal goes on the Request itself: undici follows a given signal only through a WeakRef, which a GC can drop.
    const request = new Request(`https://${HOST}/rules`, { method: "POST", headers: { host: HOST, ...headers }, body: never(), duplex: "half" } as RequestInit);
    Object.defineProperty(request, "signal", { value: controller.signal });
    const aborted = await t.handler(request);
    expect([aborted.status, await aborted.text()]).toEqual([400, "Invalid request."]);
    const d = hostedWith(() => ({ tenant: "tenant-b" }), { formDeadlineMs: 20 });
    const late = await d.call("POST", "/rules", { headers, body: never(), duplex: "half" } as RequestInit);
    expect([late.status, await late.text()]).toEqual([408, "The form took too long."]);
    expect(d.app.rules.list()).toHaveLength(0);
  });

  it("m3: an ambiguous target gets 400 before the owner check, on both paths; a normal path and a trailing slash keep their answer", async () => {
    const t = await both();
    const { cookie } = await signedIn(t);
    for (const path of ["//ignored/rules", "/%2frules", "/rules%2F1/edit", "/a%5cb", "/static%5Capp.css"]) {
      for (const o of [{}, { cookie }]) {
        const [a, b] = [await t.node("GET", path, o), await t.fetched("GET", path, o)];
        expect({ path, status: a.status, body: a.body }).toEqual({ path, status: 400, body: "Bad request." });
        expect({ path, ...b }).toEqual({ path, ...a });
      }
    }
    // A dot segment that leaves "//" at the start of the parsed path (review V4): 400 on both paths, the same answer.
    for (const path of ["/a/..//rules", "/a/%2e%2e//rules", "/a/%2E%2e//rules", "/a/.%2e//rules", "/static/..//web-token"]) {
      for (const o of [{}, { cookie }]) {
        const [a, b] = [await t.node("GET", path, o), await t.fetched("GET", path, o)];
        expect({ path, status: a.status, body: a.body }).toEqual({ path, status: 400, body: "Bad request." });
        expect({ path, ...b }).toEqual({ path, ...a });
      }
    }
    // An encoded dot segment that resolves to a plain path keeps its answer, the same on both paths.
    for (const path of ["/a/%2e%2e/rules", "/static/%2e%2e/rules"]) {
      const [a, b] = [await t.node("GET", path, { cookie }), await t.fetched("GET", path, { cookie })];
      expect({ path, status: a.status }).toEqual({ path, status: 200 });
      expect({ path, ...shape(b) }).toEqual({ path, ...shape(a) });
    }
    // A backslash: only the Node bridge sees it as sent. A Request turns it into a slash before the core.
    expect((await t.node("GET", "/rules\\x", { cookie })).status).toBe(400);
    // Dot segments resolve once, as before (test/web.test.ts pins it): no second parse reads them another way.
    expect((await t.node("GET", "/static/../rules", { cookie })).status).toBe(200);
    for (const path of ["/rules", "/rules/", "/audit?view=flat", "/rules?ok=created"]) {
      const [a, b] = [await t.node("GET", path, { cookie }), await t.fetched("GET", path, { cookie })];
      expect({ path, ...b }).toEqual({ path, ...a });
    }
    expect((await t.node("GET", "/rules/", { cookie })).status).toBe(404);
  });

  it("m5: the local Settings page has the sign-out control", async () => {
    const t = hostedWith(() => ({ tenant: "tenant-b" }));
    const body = await (await t.call("GET", "/rules")).text();
    expect(body).toContain('class="side-nav"');
    expect(body).not.toContain('action="/logout"');
    const local = await both();
    const { cookie } = await signedIn(local);
    expect((await local.node("GET", "/settings", { cookie })).body).toContain('action="/logout"');
    expect((await local.fetched("GET", "/settings", { cookie })).body).toContain('action="/logout"');
  });

  it("m8: every answer that is not a hashed static file carries Cache-Control: no-store", async () => {
    const t = hostedWith(() => ({ tenant: "tenant-b" }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const replies = [await t.call("GET", "/rules"), await t.call("GET", "/api/rules"), await t.call("GET", "/nope"), await t.call("PUT", "/rules"),
      await t.call("GET", "//x"), await t.call("GET", "/services"), await t.call("GET", "/static/app.css"),
      await t.call("POST", "/rules", t.form({ csrf: "wrong" })), await t.call("GET", "/rules", { headers: { host: "evil.example" } })];
    for (const r of replies) expect({ status: r.status, cache: r.headers.get("cache-control") }).toEqual({ status: r.status, cache: "no-store" });
    expect((await t.call("GET", "/static/app.css?v=h-7")).headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    const anonymous = hostedWith(() => null);
    expect((await anonymous.call("GET", "/rules")).headers.get("cache-control")).toBe("no-store");
  });

  it("N3: the Allow header of a 405 names HEAD", async () => {
    const t = hostedWith(() => ({ tenant: "tenant-b" }));
    const r = await t.call("DELETE", "/rules");
    expect([r.status, r.headers.get("allow")]).toEqual([405, "GET, HEAD, POST"]);
  });

  it("m9: through a real Node socket, a form over the limit (declared or sent) gets a readable 413, and changes nothing", async () => {
    const t = await both();
    const { cookie, csrf } = await signedIn(t);
    const big = `csrf=${csrf}&kind=vault&target=vault%3A%2F%2Fperson%2Fdob&agent=codex&decision=deny&note=${"x".repeat(17 * 1024)}`;
    const raw = (chunked: boolean) => new Promise<string>((resolve) => {
      const req = httpRequest({ host: "127.0.0.1", port: t.port, method: "POST", path: "/rules", headers: {
        host: `127.0.0.1:${t.port}`, cookie, "content-type": "application/x-www-form-urlencoded",
        ...(chunked ? {} : { "content-length": String(Buffer.byteLength(big)) }),
      } }, (res) => { res.resume(); res.on("end", () => resolve(String(res.statusCode))); });
      req.on("error", () => resolve("closed"));
      req.write(big);
      req.end();
    });
    for (let n = 0; n < 10; n++) {
      expect(await raw(false)).toBe("413");
      expect(await raw(true)).toBe("413");
    }
    // A rest over the drain limit (1 MiB) closes the connection. The client can see the 413 first or not.
    const huge = `csrf=${csrf}&note=${"x".repeat(3 * 1024 * 1024)}`;
    const closed = await new Promise<string>((resolve) => {
      const req = httpRequest({ host: "127.0.0.1", port: t.port, method: "POST", path: "/rules", headers: {
        host: `127.0.0.1:${t.port}`, cookie, "content-type": "application/x-www-form-urlencoded" } }, (res) => { res.resume(); res.on("end", () => resolve(String(res.statusCode))); res.on("error", () => resolve("closed")); });
      req.on("error", () => resolve("closed"));
      req.end(huge);
    });
    expect(["413", "closed"]).toContain(closed);
    expect(t.app.rules.list()).toHaveLength(0);
    // The server goes on: the next request gets its answer.
    expect((await t.node("GET", "/rules", { cookie })).status).toBe(200);
  });
});

describe("the drain limit of the Node bridge on a raw socket (review V22)", () => {
  it("an endless upload after a 413 closes the original connection within a bounded time, and a new connection works", async () => {
    const t = await both();
    const { cookie } = await signedIn(t);
    const socket = connect(t.port, "127.0.0.1");
    socket.on("error", () => undefined);
    let received = "";
    socket.on("data", (chunk: Buffer) => { received += chunk.toString("latin1"); });
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    let open = true;
    void closed.then(() => { open = false; });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    // A chunked body with no end: a bridge that drained without a limit would read it for ever and never close.
    socket.write(`POST /rules HTTP/1.1\r\nHost: 127.0.0.1:${t.port}\r\nCookie: ${cookie}\r\n` +
      "Content-Type: application/x-www-form-urlencoded\r\nTransfer-Encoding: chunked\r\n\r\n");
    const chunk = Buffer.alloc(64 * 1024, 0x78);
    const frame = Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from("\r\n")]);
    const CEILING = 64 * 1024 * 1024;
    let written = 0;
    const started = Date.now();
    while (open && written < CEILING && Date.now() - started < 10_000) {
      const more = socket.write(frame);
      written += chunk.length;
      // Wait for the socket buffer, or for the close.
      if (!more) await Promise.race([new Promise<void>((resolve) => socket.once("drain", () => resolve())), closed]);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([closed.then(() => "closed"), new Promise<string>((resolve) => { timer = setTimeout(() => resolve("open"), 10_000); })]);
    clearTimeout(timer);
    socket.destroy();
    // The connection closed, well before the client sent all that it wanted to send.
    expect(result).toBe("closed");
    expect(written).toBeLessThan(CEILING);
    // When the answer came before the close, it is the readable 413.
    if (received) expect(received.startsWith("HTTP/1.1 413")).toBe(true);
    expect(t.app.rules.list()).toHaveLength(0);
    // A separate connection gets its answer.
    expect((await t.node("GET", "/rules", { cookie })).status).toBe(200);
  }, 30_000);
});

describe("old renderer calls keep working (review m6)", () => {
  it("layout(page), connectionsPage(view, now[, csrf]), overviewPage(view, now) and connectors() with the rendered icon", async () => {
    const { layout } = await import("../src/web/html.js");
    const { connectionsPage, connectors } = await import("../src/web/pages/connections.js");
    const pages = await import("../src/web/pages.js");
    const { overviewPage } = await import("../src/web/overview.js");
    const { raw, Raw } = await import("../src/web/html.js");
    const css = new DiskAssetManifest().url("app.css");
    const page = layout({ title: "T", nav: "rules", csrf: "x".repeat(43), body: raw("<p>b</p>") });
    expect(page).toContain(`href="${css}"`);
    expect(page).not.toContain('action="/logout"');
    const view = { whatsapp: { ok: false, cause: "not_configured", detail: "x" }, accounts: [], calendar: [], drive: [], notion: { state: "not_connected" }, agents: [] } as never;
    const icon = new DiskAssetManifest().url("v3-gmail.svg");
    expect(connectionsPage(view, NOW).html).toContain(`src="${icon}"`);
    expect(connectionsPage(view, NOW, "x".repeat(43)).html).toBe(pages.connectionsPage(view, NOW, "x".repeat(43)).html);
    const rows = connectors(view, NOW);
    expect(rows[0]!.icon).toBeInstanceOf(Raw);
    expect(rows[0]!.icon.html).toBe(`<span class="tile"><img src="${icon}" width="20" height="20" alt=""></span>`);
    expect(rows.map((row) => row.id)).toEqual(pages.connectors(view, NOW).map((row) => row.id));
    const overview = overviewPage({ connectors: [{ id: "gmail", state: "off" }], attention: [], audit: [], approvals: [], agents: 0, csrf: "x".repeat(43) }, NOW);
    expect(overview.html).toContain(`src="${new DiskAssetManifest().url("v3-gmail.svg")}"`);
  });
});

describe("the Node bridge body stream (review V5)", () => {
  /** A plain Node server on 127.0.0.1 that hands each request to the test. */
  async function server() {
    const requests: Array<{ req: IncomingMessage; res: ServerResponse }> = [];
    const waiters: Array<() => void> = [];
    const http = createServer((req, res) => { requests.push({ req, res }); for (const w of waiters.splice(0)) w(); });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => { http.closeAllConnections(); http.close(() => resolve()); }));
    const port = (http.address() as AddressInfo).port;
    const next = () => new Promise<{ req: IncomingMessage; res: ServerResponse }>((resolve) => {
      const take = () => resolve(requests.shift()!);
      if (requests.length) take(); else waiters.push(take);
    });
    /** A raw client: the headers of a POST with this Content-Length, and the first bytes of the body. */
    const client = (length: number, first: string) => {
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => undefined);
      socket.write(`POST /rules HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${length}\r\n\r\n${first}`);
      return socket;
    };
    return { next, client };
  }
  const EVENTS = ["data", "end", "error", "close"] as const;
  const counts = (req: IncomingMessage) => Object.fromEntries(EVENTS.map((e) => [e, req.listenerCount(e)]));
  const closed = (req: IncomingMessage) => new Promise<void>((resolve) => { if (req.destroyed) resolve(); else req.once("close", () => resolve()); });
  const settles = <T>(promise: Promise<T>, ms = 2000) =>
    Promise.race([promise.then(() => "settled", () => "settled"), new Promise<string>((resolve) => setTimeout(() => resolve("hangs"), ms))]);

  it("a client that leaves during the owner check: the stream starts after the close and fails at once", async () => {
    const s = await server();
    const socket = s.client(100, "csrf=x");
    const { req, res } = await s.next();
    // The owner check runs here. The client leaves before the core asks for the body.
    socket.destroy();
    await closed(req);
    const baseline = counts(req);
    const reader = requestBody(req).getReader();
    expect(await settles(reader.read())).toBe("settled");
    await expect(reader.read()).rejects.toThrow("request aborted");
    expect(counts(req)).toEqual(baseline);
    res.destroy();
  });

  it("a client that leaves during the drain after a cancel: every listener of the bridge is removed", async () => {
    const s = await server();
    const socket = s.client(64 * 1024, "a".repeat(1024));
    const { req, res } = await s.next();
    const baseline = counts(req);
    const reader = requestBody(req).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    // The core refuses the form (as over the limit) and cancels: the bridge drains the rest.
    await reader.cancel();
    socket.write("b".repeat(4096));
    await new Promise((resolve) => setTimeout(resolve, 20));
    socket.destroy();
    await closed(req);
    expect(counts(req)).toEqual(baseline);
    res.destroy();
  });

  it("a body read to its end removes every listener of the bridge, and a cancel after the end adds none", async () => {
    const s = await server();
    const socket = s.client(6, "a=1&b=");
    const { req, res } = await s.next();
    const baseline = counts(req);
    const stream = requestBody(req);
    const reader = stream.getReader();
    let text = "";
    for (;;) { const step = await reader.read(); if (step.done) break; text += Buffer.from(step.value).toString("utf8"); }
    expect(text).toBe("a=1&b=");
    expect(counts(req)).toEqual(baseline);
    await reader.cancel();
    expect(counts(req)).toEqual(baseline);
    res.end();
    socket.destroy();
  });
});

describe("HTML parity for the login page", () => {
  it("the login page through the fetch handler and through the Node bridge matches the login fixture", async () => {
    const t = await both();
    const hashes = (html: string) => [...html.matchAll(/\?v=([A-Za-z0-9_-]{12})/g)].map((m) => m[1]);
    const manifest = new DiskAssetManifest();
    for (const reply of [await t.fetched("GET", "/login"), await t.node("GET", "/login")]) {
      expect([reply.status, reply.headers["content-type"]]).toEqual([200, "text/html; charset=utf-8"]);
      const normal = reply.body.replace(/name="csrf" value="[^"]+"/g, 'name="csrf" value="<csrf>"').replace(/\?v=[A-Za-z0-9_-]{12}/g, "?v=<hash>");
      expect(normal).toBe(LOGIN_HTML);
      // Each hash is the hash of the package file that the URL names.
      const urls = [...reply.body.matchAll(/\/static\/([a-z0-9.-]+)\?v=/g)].map((m) => m[1]!);
      expect(hashes(reply.body)).toEqual(urls.map((name) => manifest.get(name)!.version));
    }
  });
});

describe("review round 2 of the web fetch handler: the owner again before each change (review V3)", () => {
  const HOST = "owner.warden.example";
  const CSRF = "c".repeat(43);
  const manifest: AssetManifest = { url: (name) => `/static/${name}`, get: () => undefined, names: () => [] };
  /** A hosted handler. `owner()` gives the session of each check. */
  function hosted(owner: () => { tenant: string; user?: string; csrf?: string } | null) {
    const app = connectGoogle(makeApp());
    const dir = mkdtempSync(join(tmpdir(), "warden-handlers-web-v3-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), now });
    cleanups.push(() => own.close());
    const ownerAuth: OwnerAuth = { authenticate: async () => {
      const o = owner();
      return o ? { tenant: o.tenant, user: o.user ?? "owner@example.com", csrf: o.csrf ?? CSRF } : null;
    } };
    const handler = createWebFetchHandler(app, { tenant: "tenant-b", ownerAuth, admin: own.admin, assets: manifest, originPolicy: new WebOriginPolicy(new Set([HOST])), now });
    const post = (path: string, fields: Record<string, string>) => handler(new Request(`https://${HOST}${path}`, { method: "POST",
      headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: CSRF, ...fields }).toString() }));
    const changes = () => ({
      create: vi.spyOn(own.admin.rules, "create"), update: vi.spyOn(own.admin.rules, "update"), remove: vi.spyOn(own.admin.rules, "remove"),
      decide: vi.spyOn(own.admin.approvals, "decide"), withdraw: vi.spyOn(own.admin.approvals, "withdraw"), setMode: vi.spyOn(own.admin.trust, "setMode"),
    });
    /** A form POST whose body arrives in one chunk; `during()` runs while the form is on the way (the first pull is the read). */
    const postStream = (path: string, fields: Record<string, string>, during: () => void) => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({ pull(controller) {
        if (sent) return controller.close();
        sent = true;
        during();
        controller.enqueue(new TextEncoder().encode(new URLSearchParams(fields).toString()));
      } }, { highWaterMark: 0 });
      return handler(new Request(`https://${HOST}${path}`, { method: "POST", body, duplex: "half",
        headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" } } as RequestInit));
    };
    const get = (path: string) => handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }));
    /** The protected reads of the refusal pages. */
    const reads = () => ({
      rulesList: vi.spyOn(own.admin.rules, "list"), agentsList: vi.spyOn(own.admin.agents, "list"), approvalsList: vi.spyOn(own.admin.approvals, "list"),
    });
    return { app, own, handler, post, changes, postStream, get, reads };
  }
  const noRead = (spies: Record<string, { mock: { calls: unknown[] } }>) =>
    expect(Object.fromEntries(Object.entries(spies).map(([k, v]) => [k, v.mock.calls.length]))).toEqual({ rulesList: 0, agentsList: 0, approvalsList: 0 });
  const noChange = (spies: Record<string, { mock: { calls: unknown[] } }>) =>
    expect(Object.fromEntries(Object.entries(spies).map(([k, v]) => [k, v.mock.calls.length]))).toEqual({ create: 0, update: 0, remove: 0, decide: 0, withdraw: 0, setMode: 0 });
  const FOLDERS = { folders: [], failed: [], truncated: [], accounts: [] };
  const CALENDARS = { calendars: [], failed: [], accounts: [] };

  type Gap = "end" | "tenant" | "user" | "csrf";
  const states: Record<Gap, () => { tenant: string; user?: string; csrf?: string } | null> = {
    end: () => null,
    tenant: () => ({ tenant: "tenant-a" }),
    user: () => ({ tenant: "tenant-b", user: "someone-else@example.com" }),
    csrf: () => ({ tenant: "tenant-b", csrf: "d".repeat(43) }),
  };

  for (const gap of Object.keys(states) as Gap[]) {
    it(`a Drive folder rule: the session ${gap === "end" ? "ends" : `changes its ${gap}`} during the folder lookup, so no rule is made`, async () => {
      let state: () => { tenant: string; user?: string; csrf?: string } | null = () => ({ tenant: "tenant-b" });
      const t = hosted(() => state());
      vi.spyOn(t.app.drive, "ownerFolders").mockImplementation(async () => { state = states[gap]; return FOLDERS as never; });
      const spies = t.changes();
      const r = await t.post("/drive/access/folder", { agent: "codex", folder: "https://drive.google.com/drive/folders/abc123DEF" });
      expect([r.status, await r.text()]).toEqual([401, "Sign in first."]);
      noChange(spies);
      expect(t.app.rules.list()).toHaveLength(0);
    });
  }

  it("a calendar rule and a folder rule on /rules: a session that ends during the lookup makes no rule", async () => {
    let signedIn = true;
    const t = hosted(() => signedIn ? { tenant: "tenant-b" } : null);
    vi.spyOn(t.app.calendar, "ownerCalendars").mockImplementation(async () => { signedIn = false; return CALENDARS as never; });
    vi.spyOn(t.app.drive, "ownerFolders").mockImplementation(async () => { signedIn = false; return FOLDERS as never; });
    const spies = t.changes();
    const cal = await t.post("/rules", { kind: "gcal-calendar", target: "team@group.calendar.google.com", agent: "codex", decision: "allow" });
    expect([cal.status, await cal.text()]).toEqual([401, "Sign in first."]);
    signedIn = true;
    const folder = await t.post("/rules", { kind: "gdrive-folder", target: "https://drive.google.com/drive/folders/abc123DEF", agent: "codex", decision: "allow" });
    expect([folder.status, await folder.text()]).toEqual([401, "Sign in first."]);
    noChange(spies);
    expect(t.app.rules.list()).toHaveLength(0);
    // The same requests with the session intact make the rules.
    const ok = hosted(() => ({ tenant: "tenant-b" }));
    vi.spyOn(ok.app.calendar, "ownerCalendars").mockResolvedValue(CALENDARS as never);
    expect((await ok.post("/rules", { kind: "gcal-calendar", target: "team@group.calendar.google.com", agent: "codex", decision: "allow" })).status).toBe(303);
    expect(ok.app.rules.list()).toHaveLength(1);
  });

  it("a rule update or removal: a session that ends during the rule lookup changes nothing", async () => {
    let signedIn = true;
    const t = hosted(() => signedIn ? { tenant: "tenant-b" } : null);
    await t.own.admin.rules.create("vault://person/dob", { agent: "codex", decision: "deny", operation: "*", note: "" });
    const [rule] = await t.own.admin.rules.list();
    const get = t.own.admin.rules.get.bind(t.own.admin.rules);
    vi.spyOn(t.own.admin.rules, "get").mockImplementation(async (id) => { signedIn = false; return get(id); });
    const spies = t.changes();
    const update = await t.post(`/rules/${rule!.id}`, { agent: "codex", decision: "allow", operation: "*", note: "" });
    expect([update.status, await update.text()]).toEqual([401, "Sign in first."]);
    signedIn = true;
    const remove = await t.post(`/rules/${rule!.id}/delete`, {});
    expect([remove.status, await remove.text()]).toEqual([401, "Sign in first."]);
    noChange(spies);
    expect((await t.own.admin.rules.list()).map((r) => r.decision)).toEqual(["deny"]);
  });

  it("V13: the user changes while the form arrives: the original user is the one that counts, so no rule is made", async () => {
    let user = "owner@example.com";
    const t = hosted(() => ({ tenant: "tenant-b", user }));
    const spies = t.changes();
    const r = await t.postStream("/drive/access/full", { csrf: CSRF, agent: "codex" }, () => { user = "someone-else@example.com"; });
    expect([r.status, await r.text()]).toEqual([401, "Sign in first."]);
    noChange(spies);
    expect(t.app.rules.list()).toHaveLength(0);
  });

  it("V13: the CSRF token changes while the form arrives, and the form carries the new token: no change", async () => {
    let csrf = CSRF;
    const t = hosted(() => ({ tenant: "tenant-b", csrf }));
    const spies = t.changes();
    const fresh = "e".repeat(43);
    const r = await t.postStream("/drive/access/full", { csrf: fresh, agent: "codex" }, () => { csrf = fresh; });
    expect([r.status, await r.text()]).toEqual([401, "Sign in first."]);
    noChange(spies);
    expect(t.app.rules.list()).toHaveLength(0);
  });

  it("V13: an adapter that gives the same object each time, changed during the form read or the lookup: no change", async () => {
    const app = makeApp();
    const dir = mkdtempSync(join(tmpdir(), "warden-handlers-web-v13-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), now });
    cleanups.push(() => own.close());
    // One mutable object. A copy of a reference would follow each change.
    const shared = { tenant: "tenant-b", user: "owner@example.com", csrf: CSRF };
    const handler = createWebFetchHandler(app, { tenant: "tenant-b", ownerAuth: { authenticate: async () => shared }, admin: own.admin, assets: manifest,
      originPolicy: new WebOriginPolicy(new Set([HOST])), now });
    const create = vi.spyOn(own.admin.rules, "create");
    const send = (fields: Record<string, string>, during: () => void) => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({ pull(controller) {
        if (sent) return controller.close();
        sent = true; during();
        controller.enqueue(new TextEncoder().encode(new URLSearchParams(fields).toString()));
      } }, { highWaterMark: 0 });
      return handler(new Request(`https://${HOST}/drive/access/full`, { method: "POST", body, duplex: "half",
        headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" } } as RequestInit));
    };
    const user = await send({ csrf: CSRF, agent: "codex" }, () => { shared.user = "someone-else@example.com"; });
    expect([user.status, await user.text()]).toEqual([401, "Sign in first."]);
    shared.user = "owner@example.com";
    const fresh = "f".repeat(43);
    const token = await send({ csrf: fresh, agent: "codex" }, () => { shared.csrf = fresh; });
    expect([token.status, await token.text()]).toEqual([401, "Sign in first."]);
    shared.csrf = CSRF;
    // The same object changed during a folder lookup, after the form.
    vi.spyOn(app.drive, "ownerFolders").mockImplementation(async () => { shared.user = "someone-else@example.com"; return FOLDERS as never; });
    const lookup = await handler(new Request(`https://${HOST}/drive/access/folder`, { method: "POST",
      headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: CSRF, agent: "codex", folder: "https://drive.google.com/drive/folders/abc123DEF" }).toString() }));
    expect([lookup.status, await lookup.text()]).toEqual([401, "Sign in first."]);
    expect(create).not.toHaveBeenCalled();
    expect(app.rules.list()).toHaveLength(0);
  });

  const BUDGETS = { folders: [{ resource: "gdrive:folder:aaa111", name: "Budget", detail: "a@example.com" }, { resource: "gdrive:folder:bbb222", name: "Budget", detail: "b@example.com" }], failed: [], truncated: [], accounts: [] };
  for (const [label, report] of [["a missing folder", FOLDERS], ["an ambiguous folder", BUDGETS]] as const) {
    it(`V14: ${label}: a session that ends during the lookup gets no refusal page and no protected read`, async () => {
      let signedIn = true;
      const t = hosted(() => signedIn ? { tenant: "tenant-b" } : null);
      vi.spyOn(t.app.drive, "ownerFolders").mockImplementation(async () => { signedIn = false; return report as never; });
      const spies = t.changes();
      const read = t.reads();
      const folder = await t.post("/drive/access/folder", { agent: "codex", folder: "Budget" });
      expect([folder.status, await folder.text()]).toEqual([401, "Sign in first."]);
      signedIn = true;
      const rule = await t.post("/rules", { kind: "gdrive-folder", target: "Budget", agent: "codex", decision: "allow" });
      expect([rule.status, await rule.text()]).toEqual([401, "Sign in first."]);
      noChange(spies);
      noRead(read);
      // With the session intact, the same lookup gives the refusal page with its message.
      const ok = hosted(() => ({ tenant: "tenant-b" }));
      vi.spyOn(ok.app.drive, "ownerFolders").mockResolvedValue(report as never);
      const page = await ok.post("/drive/access/folder", { agent: "codex", folder: "Budget" });
      expect(page.status).toBe(400);
      expect(await page.text()).toContain(label === "a missing folder" ? "Warden cannot list your Drive folders now" : "Several Drive folders have this name");
    });
  }

  it("V14: a missing rule after the session ends gets no rules page, for each method of a rule address", async () => {
    let signedIn = true;
    const t = hosted(() => signedIn ? { tenant: "tenant-b" } : null);
    const get = t.own.admin.rules.get.bind(t.own.admin.rules);
    vi.spyOn(t.own.admin.rules, "get").mockImplementation(async (id) => { signedIn = false; return get(id); });
    const read = t.reads();
    const spies = t.changes();
    for (const call of [() => t.get("/rules/999/edit"), () => t.get("/rules/999"), () => t.post("/rules/999", { agent: "codex", decision: "allow" }), () => t.post("/rules/999/delete", {})]) {
      signedIn = true;
      const r = await call();
      expect([r.status, await r.text()]).toEqual([401, "Sign in first."]);
    }
    noRead(read);
    noChange(spies);
  });

  it("V14: a GET that waits for protected data while the session ends gets the answer of no session", async () => {
    let signedIn = true;
    const t = hosted(() => signedIn ? { tenant: "tenant-b" } : null);
    await t.own.admin.rules.create("vault://person/dob", { agent: "codex", decision: "deny", operation: "*", note: "secret-note-4417" });
    const list = t.own.admin.rules.list.bind(t.own.admin.rules);
    vi.spyOn(t.own.admin.rules, "list").mockImplementation(async () => { signedIn = false; return list(); });
    const approvals = t.own.admin.approvals.list.bind(t.own.admin.approvals);
    vi.spyOn(t.own.admin.approvals, "list").mockImplementation(async () => { signedIn = false; return approvals(); });
    for (const path of ["/rules", "/approvals", "/", "/rules?connector=gdrive", "/nothing-here"]) {
      signedIn = true;
      const r = await t.get(path);
      const text = await r.text();
      expect({ path, status: r.status, text }).toEqual({ path, status: 401, text: "Sign in first." });
    }
    signedIn = true;
    const api = await t.get("/api/rules");
    expect([api.status, await api.json()]).toEqual([401, { error: "Sign in first." }]);
    // With the session intact the pages show.
    const ok = hosted(() => ({ tenant: "tenant-b" }));
    expect((await ok.get("/rules")).status).toBe(200);
    expect((await ok.get("/api/rules")).status).toBe(200);
  });

  for (const [label, thrown] of [
    ["a normal Error", () => new Error("adapter-secret-7731")],
    ["null", () => null],
    ["an OwnerDecisionError", () => new OwnerDecisionError("answered", "adapter-secret-7731")],
    ["a RuleInputError", () => new RuleInputError("adapter-secret-7731")],
  ] as const) {
    it(`V17: ${label} from the third owner check gives the fixed 500, with no refusal page, no protected read and no change`, async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let calls = 0;
      const t = hosted(() => { if (++calls % 3 === 0) throw thrown(); return { tenant: "tenant-b" }; });
      await t.own.admin.rules.create("vault://person/dob", { agent: "codex", decision: "deny", operation: "*", note: "" });
      const [rule] = await t.own.admin.rules.list();
      const read = t.reads();
      const spies = t.changes();
      for (const [path, fields] of [["/approvals/req_1", { decision: "deny" }], ["/approvals/req_1/withdraw", {}], ["/drive/access/full", { agent: "codex" }],
        [`/rules/${rule!.id}`, { agent: "codex", decision: "allow", operation: "*", note: "" }], ["/tool-changes", { target: "notion", mode: "strict" }]] as const) {
        calls = 0;
        const r = await t.post(path, fields);
        const text = await r.text();
        expect({ path, status: r.status, text }).toEqual({ path, status: 500, text: "Internal error." });
      }
      noRead(read);
      noChange(spies);
      expect(log.mock.calls.map((call) => call.join(" ")).join("\n")).not.toContain("adapter-secret-7731");
    });
  }

  it("V20: a form body that was read in part and released gets 400 and changes nothing; the owner check still comes first", async () => {
    let signedIn = true;
    const t = hosted(() => signedIn ? { tenant: "tenant-b" } : null);
    const spies = t.changes();
    const partly = async () => {
      const text = new URLSearchParams({ csrf: CSRF, agent: "codex" }).toString();
      let step = 0;
      const body = new ReadableStream<Uint8Array>({ pull(controller) {
        if (step === 0) controller.enqueue(new TextEncoder().encode(text.slice(0, 5)));
        else if (step === 1) controller.enqueue(new TextEncoder().encode(text.slice(5)));
        else controller.close();
        step += 1;
      } }, { highWaterMark: 0 });
      const request = new Request(`https://${HOST}/drive/access/full`, { method: "POST", body, duplex: "half",
        headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" } } as RequestInit);
      const reader = request.body!.getReader();
      await reader.read();
      reader.releaseLock();
      expect([request.bodyUsed, request.body!.locked]).toEqual([true, false]);
      return request;
    };
    const used = await t.handler(await partly());
    expect([used.status, await used.text()]).toEqual([400, "Invalid request."]);
    signedIn = false;
    const anonymous = await t.handler(await partly());
    expect([anonymous.status, await anonymous.text()]).toEqual([401, "Sign in first."]);
    noChange(spies);
    expect(t.app.rules.list()).toHaveLength(0);
  });

  it("an approval answer, a withdrawal and a trust setting check the owner again right before the AdminApi call", async () => {
    let calls = 0;
    // The first check passes (before the form), the second passes (after the form), the third (before the change) fails.
    const t = hosted(() => (++calls % 3 === 0 ? null : { tenant: "tenant-b" }));
    const spies = t.changes();
    for (const [path, fields] of [["/approvals/req_1", { decision: "deny" }], ["/approvals/req_1/withdraw", {}], ["/tool-changes", { target: "notion", mode: "strict" }]] as const) {
      calls = 0;
      const r = await t.post(path, fields);
      expect({ path, status: r.status, body: await r.text() }).toEqual({ path, status: 401, body: "Sign in first." });
      expect({ path, calls }).toEqual({ path, calls: 3 });
    }
    noChange(spies);
  });

  it("V27: the session ends during admin.rules.get() for GET /rules/1/edit: a grant rule and a missing rule get the same 401", async () => {
    let signedIn = true;
    const t = hosted(() => signedIn ? { tenant: "tenant-b" } : null);
    const grant = { id: 1, agent: "codex", resource: "vault://person/dob", operation: "*", decision: "allow", source: "grant",
      created_at: "2026-12-01T12:00:00.000Z", created_by_request: "req_1", note: null } as const;
    vi.spyOn(t.own.admin.rules, "get").mockImplementation(async (id) => { signedIn = false; return id === 1 ? grant : undefined; });
    const read = t.reads();
    const replies: Array<{ status: number; location: string | null; text: string }> = [];
    for (const path of ["/rules/1/edit", "/rules/999/edit"]) {
      signedIn = true;
      const r = await t.get(path);
      replies.push({ status: r.status, location: r.headers.get("location"), text: await r.text() });
    }
    expect(replies).toEqual([
      { status: 401, location: null, text: "Sign in first." },
      { status: 401, location: null, text: "Sign in first." },
    ]);
    noRead(read);
    // With the session intact, a grant rule still redirects to the list.
    signedIn = true;
    vi.mocked(t.own.admin.rules.get).mockImplementation(async () => grant);
    const ok = await t.get("/rules/1/edit");
    expect([ok.status, ok.headers.get("location")]).toEqual([303, "/rules"]);
  });

  it("V27: the session ends after the approval command produced its result: approved and deny-rule both get 401, with no Location", async () => {
    let signedIn = true;
    const t = hosted(() => signedIn ? { tenant: "tenant-b" } : null);
    const results = [{ changed: 1, denied: 0 }, { changed: 1, denied: 1 }];
    let next = 0;
    // The command completes (it is committed), then the session ends before the answer leaves.
    const decide = vi.spyOn(t.own.admin.approvals, "decide").mockImplementation(async () => { signedIn = false; return results[next++]!; });
    for (let n = 0; n < 2; n++) {
      signedIn = true;
      const r = await t.post("/approvals/req_1", { decision: "allow_once" });
      expect([r.status, r.headers.get("location"), await r.text()]).toEqual([401, null, "Sign in first."]);
    }
    // Each command ran one time: a completed change is not retried.
    expect(decide).toHaveBeenCalledTimes(2);
    // A still-current owner gets the normal redirect.
    decide.mockImplementation(async () => ({ changed: 1, denied: 1 }));
    signedIn = true;
    const ok = await t.post("/approvals/req_1", { decision: "allow_once" });
    expect([ok.status, ok.headers.get("location")]).toEqual([303, "/approvals?ok=deny-rule"]);
    decide.mockImplementation(async () => ({ changed: 1, denied: 0 }));
    const ok2 = await t.post("/approvals/req_1", { decision: "allow_once" });
    expect([ok2.status, ok2.headers.get("location")]).toEqual([303, "/approvals?ok=approved"]);
  });

  it("V27: the 404 of an unknown /api/* path also gets the last owner check", async () => {
    let calls = 0;
    // The first check passes, the last one (right before the answer leaves) fails.
    const t = hosted(() => (++calls >= 2 ? null : { tenant: "tenant-b" }));
    const r = await t.get("/api/nothing-here");
    expect([r.status, await r.json()]).toEqual([401, { error: "Sign in first." }]);
    const ok = hosted(() => ({ tenant: "tenant-b" }));
    const found = await ok.get("/api/nothing-here");
    expect([found.status, await found.json()]).toEqual([404, { error: "Not found." }]);
  });
});
