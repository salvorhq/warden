import { mkdtempSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEntry } from "../src/audit.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.js";
import { relativeTime } from "../src/web/words.js";
import { ensureWebToken, LoginLimiter, rotateWebToken } from "../src/web/auth.js";
import { startWeb, validatePublicOrigins, validateWebHostNames, validateWebHosts } from "../src/web/server.js";
import { removalVersions } from "../src/web/pages/rules.js";
import { CHATS } from "./fixtures/whatsapp.js";
import { connectGoogle, FakeApprover, makeApp, makeMessagesApp } from "./helpers.js";

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

let dir: string;
let tokenPath: string;
let token: string;
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
let base: { host: string; port: number };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "warden-web-"));
  tokenPath = join(dir, "web-token");
  token = ensureWebToken(tokenPath).token;
});
afterEach(async () => {
  await web?.close();
  web = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function serve(app: App): Promise<void> {
  web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
  base = { host: "127.0.0.1", port: web.port };
}

function send(method: string, path: string, opts: { cookie?: string; form?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<Reply> {
  const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: base.host, port: base.port, method, path, headers: {
      Host: `127.0.0.1:${base.port}`,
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
  const loginCookie = cookieValue(form, "warden_login")!;
  const done = await send("POST", "/login", { cookie: loginCookie, form: { csrf: csrfOf(form.body), token } });
  expect(done.status).toBe(303);
  const cookie = cookieValue(done, "warden_session")!;
  const page = await send("GET", "/rules", { cookie });
  return { cookie, csrf: csrfOf(page.body) };
}

describe("binding", () => {
  it.each(["0.0.0.0", "::", "[::]", "", "192.168.1.20", "10.0.0.5", "100.200.1.1"])("refuses %j", (host) => {
    expect(() => validateWebHosts([host])).toThrow(/Refusing to bind/);
    expect(() => validateWebHosts(["127.0.0.1", host])).toThrow(/Refusing to bind/);
  });

  it("accepts 127.0.0.1 and Tailscale IPv4 addresses only", () => {
    expect(() => validateWebHosts(["127.0.0.1", "100.101.102.103"])).not.toThrow();
    expect(() => validateWebHosts([])).toThrow();
    expect(() => validateWebHosts(["127.0.0.1", "127.0.0.1"])).toThrow(/duplicate/);
  });

  it("refuses to start on a wildcard address", async () => {
    await expect(startWeb(makeApp(), { hosts: ["0.0.0.0"], port: 0, tokenPath })).rejects.toThrow(/wildcard/);
    await expect(startWeb(makeApp(), { hosts: ["::"], port: 0, tokenPath })).rejects.toThrow(/wildcard/);
  });

  it("stores the token with mode 0600 and refuses a loose file", () => {
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(ensureWebToken(tokenPath)).toEqual({ token, created: false });
  });
});

describe("the approval link without a session (review m2)", () => {
  it("opens exactly its own request after the sign-in, also after a wrong token", async () => {
    const app = makeApp();
    await serve(app);
    const agent = app.agents.add("codex", { approvalMode: "owner" }).agent;
    const [one, two] = ["first", "second"].map((question) =>
      app.pending.create({ approvalMode: "owner", agent: agent.id, question, purpose: "test", taskId: null, items: [{ uri: "vault://test/item", description: "item", reason: "test" }] }, 1).id);
    const lost = await send("GET", `/approvals/${one}`, { cookie: "warden_session=expired" });
    expect([lost.status, lost.headers.location]).toEqual([303, `/login?request=${one}`]);
    const form = await send("GET", `/login?request=${one}`);
    expect(form.body).toContain(`<input type="hidden" name="request" value="${one}">`);
    const wrong = await send("POST", "/login", { cookie: cookieValue(form, "warden_login")!, form: { csrf: csrfOf(form.body), token: "wrong", request: one! } });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toContain(`name="request" value="${one}"`);
    const done = await send("POST", "/login", { cookie: cookieValue(wrong, "warden_login")!, form: { csrf: csrfOf(wrong.body), token, request: one! } });
    expect([done.status, done.headers.location]).toEqual([303, `/approvals/${one}`]);
    const cookie = cookieValue(done, "warden_session")!;
    const page = await send("GET", done.headers.location as string, { cookie });
    expect([page.status, page.body.includes(`action="/approvals/${one}"`), page.body.includes(two!)]).toEqual([200, true, false]);
    // A browser with a session does not see the form.
    expect((await send("GET", `/login?request=${two}`, { cookie })).headers.location).toBe(`/approvals/${two}`);
  });

  it("takes a request ID only, never an address", async () => {
    await serve(makeApp());
    for (const path of ["/approvals/withdraw", "/approvals/req_1.x", "/approvals/req_1/x", "/approvals", "/audit/1"]) {
      expect([path, (await send("GET", path)).headers.location]).toEqual([path, "/login"]);
    }
    for (const bad of ["https://evil.example", "//evil.example", "req_1/../settings", "req_", `req_${"x".repeat(65)}`, "\"><script>"]) {
      const form = await send("GET", `/login?request=${encodeURIComponent(bad)}`);
      expect([bad, form.body.includes('name="request"')]).toEqual([bad, false]);
      const done = await send("POST", "/login", { cookie: cookieValue(form, "warden_login")!, form: { csrf: csrfOf(form.body), token, request: bad } });
      expect([bad, done.headers.location]).toEqual([bad, "/"]);
    }
  });
});

describe("authentication", () => {
  beforeEach(async () => serve(makeApp()));

  it.each(["/", "/connections", "/audit", "/rules", "/rules/1/edit", "/nope"])("redirects %s to the login page", async (path) => {
    const r = await send("GET", path);
    expect(r.status).toBe(303);
    expect(r.headers.location).toBe("/login");
  });

  it.each(["/api/rules", "/api/audit"])("answers 401 for %s", async (path) => {
    const r = await send("GET", path);
    expect(r.status).toBe(401);
    expect(r.body).not.toContain("rules\":[");
  });

  it("refuses a state change without a session", async () => {
    for (const path of ["/rules", "/rules/1", "/rules/1/delete", "/logout"]) {
      const r = await send("POST", path, { form: { csrf: "x", kind: "email-all", agent: "*", decision: "allow" } });
      expect(r.status).toBe(303);
      expect(r.headers.location).toBe("/login");
    }
  });

  it("refuses an unknown Host header", async () => {
    const r = await send("GET", "/login", { headers: { Host: "evil.example" } });
    expect(r.status).toBe(421);
    expect((await send("GET", "/login", { headers: { Host: `localhost:${base.port}` } })).status).toBe(200);
  });

  it("accepts a configured DNS name in the Host header and nothing else", async () => {
    await web?.close();
    web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], hostNames: ["Box.Tail123.ts.net."], port: 0, tokenPath });
    base = { host: "127.0.0.1", port: web.port };
    expect((await send("GET", "/login", { headers: { Host: `box.tail123.ts.net:${base.port}` } })).status).toBe(200);
    expect((await send("GET", "/login", { headers: { Host: `box.tail123.ts.net` } })).status).toBe(421);
    expect((await send("GET", "/login", { headers: { Host: `other.tail123.ts.net:${base.port}` } })).status).toBe(421);
  });

  it("logs in from a configured DNS name with a browser Origin and refuses a foreign Origin", async () => {
    await web?.close();
    web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], hostNames: ["box.tail123.ts.net"], port: 0, tokenPath });
    base = { host: "127.0.0.1", port: web.port };
    const name = `box.tail123.ts.net:${base.port}`;
    const getLogin = async () => {
      const form = await send("GET", "/login", { headers: { Host: name } });
      expect(form.headers["referrer-policy"]).toBe("same-origin");
      const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
      const cookie = ([] as string[]).concat(form.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
      return { csrf, cookie };
    };
    const foreign = await getLogin();
    const refused = await send("POST", "/login", { cookie: foreign.cookie, form: { csrf: foreign.csrf, token },
      headers: { Host: name, Origin: "http://evil.example", "Sec-Fetch-Site": "cross-site" } });
    expect(refused.status).toBe(403);
    const nullOrigin = await send("POST", "/login", { cookie: foreign.cookie, form: { csrf: foreign.csrf, token },
      headers: { Host: name, Origin: "null" } });
    expect(nullOrigin.status).toBe(403);
    const ok = await getLogin();
    const login = await send("POST", "/login", { cookie: ok.cookie, form: { csrf: ok.csrf, token },
      headers: { Host: name, Origin: `http://${name}`, Referer: `http://${name}/login`, "Sec-Fetch-Site": "same-origin" } });
    expect(login.status).toBe(303);
    expect(login.headers.location).toBe("/");
  });

  it("serves an https origin behind the local TLS proxy with Secure __Host- cookies", async () => {
    await web?.close();
    web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], publicOrigins: ["https://box.tail123.ts.net:7443"], port: 0, tokenPath });
    base = { host: "127.0.0.1", port: web.port };
    const proxied = { Host: "box.tail123.ts.net:7443", "X-Forwarded-Proto": "https" };
    const form = await send("GET", "/login", { headers: proxied });
    expect(form.status).toBe(200);
    const set = setCookies(form);
    expect(set[0]).toMatch(/^__Host-warden_login=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=600; Secure$/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
    const cookie = set.map((c) => c.split(";")[0]).join("; ");
    const browser = { ...proxied, Origin: "https://box.tail123.ts.net:7443", Referer: "https://box.tail123.ts.net:7443/login", "Sec-Fetch-Site": "same-origin" };
    expect((await send("POST", "/login", { cookie, form: { csrf, token }, headers: { ...browser, Origin: "http://box.tail123.ts.net:7443" } })).status).toBe(403);
    expect((await send("POST", "/login", { cookie, form: { csrf, token }, headers: { ...browser, Origin: "https://evil.example" } })).status).toBe(403);
    const login = await send("POST", "/login", { cookie, form: { csrf, token }, headers: browser });
    expect(login.status).toBe(303);
    expect(login.headers.location).toBe("/");
    const session = setCookies(login).find((c) => c.startsWith("__Host-warden_session="))!;
    expect(session).toMatch(/^__Host-warden_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
    const sc = session.split(";")[0]!;
    expect((await send("GET", "/connections", { cookie: sc, headers: proxied })).status).toBe(200);
    expect((await send("GET", "/rules", { cookie: sc, headers: proxied })).status).toBe(200);
    // The plain-http name of the https origin is refused, and so is a downgraded proxy request.
    expect((await send("GET", "/login", { headers: { Host: "box.tail123.ts.net:7443", "X-Forwarded-Proto": "http" } })).status).toBe(421);
  });

  it("keeps the login form valid when the browser fetches /favicon.ico or the page again", async () => {
    const first = await send("GET", "/login");
    const csrf = /name="csrf" value="([^"]+)"/.exec(first.body)![1]!;
    const cookie = setCookies(first).map((c) => c.split(";")[0]).join("; ");
    const icon = await send("GET", "/favicon.ico", { cookie });
    expect(icon.status).toBe(204);
    expect(setCookies(icon)).toEqual([]);
    const again = await send("GET", "/login", { cookie });
    expect(/name="csrf" value="([^"]+)"/.exec(again.body)![1]).toBe(csrf);
    const login = await send("POST", "/login", { cookie, form: { csrf, token } });
    expect(login.status).toBe(303);
  });

  it("validates public origins", () => {
    expect(validatePublicOrigins(["https://Box.ts.net:7443", "https://box.ts.net"])).toEqual(["box.ts.net:7443", "box.ts.net"]);
    for (const bad of ["http://box.ts.net", "https://box.ts.net/x", "https://*.ts.net", "https://u:p@box.ts.net", "nope"]) expect(() => validatePublicOrigins([bad])).toThrow();
  });

  it("rejects invalid host names", () => {
    for (const bad of ["*", "*.ts.net", "a b", "host:7420", "0.0.0.0/0", "", "localhost"]) expect(() => validateWebHostNames([bad])).toThrow();
    expect(validateWebHostNames(["Box.ts.net."])).toEqual(["box.ts.net"]);
  });

  it("logs in with the token and sets a lax session cookie", async () => {
    const form = await send("GET", "/login");
    expect(form.status).toBe(200);
    expect(form.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(form.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    const loginCookie = cookieValue(form, "warden_login")!;
    const wrong = await send("POST", "/login", { cookie: loginCookie, form: { csrf: csrfOf(form.body), token: "wrong" } });
    expect(wrong.status).toBe(401);
    expect(cookieValue(wrong, "warden_session")).toBeUndefined();
    const ok = await send("POST", "/login", { cookie: loginCookie, form: { csrf: csrfOf(form.body), token } });
    expect(ok.status).toBe(303);
    const session = setCookies(ok).find((c) => c.startsWith("warden_session="))!;
    expect(session).toMatch(/^warden_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
    expect(setCookies(form)[0]).toMatch(/^warden_login=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=600$/);
    const page = await send("GET", "/connections", { cookie: session.split(";")[0] });
    expect(page.status).toBe(200);
    expect(page.body).toContain("<h1>Integrations</h1>");
    expect(page.body).not.toContain(token);
  });

  it("refuses a login without the login CSRF cookie", async () => {
    const form = await send("GET", "/login");
    const r = await send("POST", "/login", { form: { csrf: csrfOf(form.body), token } });
    expect(r.status).toBe(403);
  });

  it("limits failed logins", async () => {
    const form = await send("GET", "/login");
    const loginCookie = cookieValue(form, "warden_login")!;
    for (let i = 0; i < 5; i++) {
      const r = await send("POST", "/login", { cookie: loginCookie, form: { csrf: csrfOf(form.body), token: `wrong-${i}` } });
      expect(r.status).toBe(401);
    }
    const blocked = await send("POST", "/login", { cookie: loginCookie, form: { csrf: csrfOf(form.body), token } });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("refuses a forged or tampered session cookie", async () => {
    const { cookie } = await login();
    const forged = cookie.slice(0, -2) + (cookie.endsWith("AA") ? "BB" : "AA");
    expect((await send("GET", "/rules", { cookie: forged })).status).toBe(303);
    expect((await send("GET", "/rules", { cookie: "warden_session=abc.def" })).status).toBe(303);
  });

  it("ends the session at logout and after token rotation", async () => {
    const a = await login();
    const out = await send("POST", "/logout", { cookie: a.cookie, form: { csrf: a.csrf } });
    expect(out.status).toBe(303);
    expect((await send("GET", "/rules", { cookie: a.cookie })).status).toBe(303);
    const b = await login();
    rotateWebToken(tokenPath);
    expect((await send("GET", "/rules", { cookie: b.cookie })).status).toBe(303);
  });

  it("serves static assets and no inline script or style", async () => {
    const { cookie } = await login();
    expect((await send("GET", "/static/app.js")).status).toBe(200);
    for (const path of ["/connections", "/audit", "/rules"]) {
      const page = (await send("GET", path, { cookie })).body;
      expect(page).not.toMatch(/<script(?![^>]*\ssrc=)/);
      expect(page).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
      expect(page).not.toMatch(/https?:\/\//);
    }
  });

  const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; " +
    "form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
  const STATIC: Record<string, string> = {
    "app.css": "text/css; charset=utf-8",
    "app.js": "text/javascript; charset=utf-8",
    "favicon.svg": "image/svg+xml",
    "grain.svg": "image/svg+xml",
    "gmail-simple.svg": "image/svg+xml",
    "whatsapp-simple.svg": "image/svg+xml",
    "unica-one-latin.woff2": "font/woff2",
    "chakra-petch-latin.woff2": "font/woff2",
    "asimovian-latin.woff2": "font/woff2",
  };

  it("keeps the CSP; it only adds font-src 'self'", async () => {
    const { cookie } = await login();
    for (const [path, opts] of [["/login", {}], ["/connections", { cookie }], ["/static/app.css", {}], ["/static/unica-one-latin.woff2", {}]] as const) {
      const r = await send("GET", path, opts);
      expect(r.headers["content-security-policy"]).toBe(CSP);
      expect(r.headers["referrer-policy"]).toBe("same-origin");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["x-frame-options"]).toBe("DENY");
      expect(r.headers["cross-origin-resource-policy"]).toBe("same-origin");
    }
  });

  it("serves the CSS, script, fonts, logo, favicon and icons without a session", async () => {
    for (const [name, type] of Object.entries(STATIC)) {
      const r = await send("GET", `/static/${name}`);
      expect(r.status, name).toBe(200);
      expect(r.headers["content-type"], name).toBe(type);
      expect(r.headers["cache-control"], name).toBe("no-store");
      expect(setCookies(r), name).toEqual([]);
      expect(Number(r.headers["content-length"] ?? r.body.length), name).toBeGreaterThan(0);
    }
    const font = await send("GET", "/static/chakra-petch-latin.woff2");
    expect(font.body.startsWith("wOF2")).toBe(true);
    expect((await send("GET", "/favicon.ico")).status).toBe(204);
  });

  it("lets the browser cache a static file only at its current versioned URL", async () => {
    const page = (await send("GET", "/login")).body;
    const urls = [...page.matchAll(/(?:href|src)="(\/static\/[^"]+)"/g)].map((m) => m[1]!.replaceAll("&#38;", "&"));
    expect(urls.map((u) => u.split("?")[0])).toEqual(expect.arrayContaining(["/static/app.css", "/static/app.js", "/static/favicon.svg"]));
    for (const url of urls) {
      expect(url).toMatch(/^\/static\/[a-z0-9.-]+\?v=[A-Za-z0-9_-]{12}$/);
      const r = await send("GET", url);
      expect(r.status).toBe(200);
      expect(r.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    }
    const css = (await send("GET", urls.find((u) => u.startsWith("/static/app.css"))!)).body;
    const refs = [...css.matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref).toMatch(/^\/static\/[a-z0-9.-]+\?v=[A-Za-z0-9_-]{12}$/);
      expect((await send("GET", ref)).headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    }
    expect(css).not.toMatch(/https?:\/\/|@import/);
    expect((await send("GET", "/static/app.css?v=stale")).headers["cache-control"]).toBe("no-store");
  });

  it("serves no other file under /static/", async () => {
    for (const path of ["/static/", "/static/app.css/", "/static/../web-token", "/static/%2e%2e/package.json", "/static/unicaone-OFL.txt", "/static/app.ts"]) {
      const r = await send("GET", path);
      expect(r.status, path).toBe(303);
      expect(r.headers.location, path).toBe("/login");
    }
    expect((await send("POST", "/static/app.css", { form: {} })).status).toBe(303);
  });
});

describe("CSRF", () => {
  beforeEach(async () => serve(makeApp()));
  const rule = { kind: "email-domain", target: "bank.example", agent: "*", decision: "deny", operation: "*", note: "" };

  it("rejects a state change with a missing or wrong token", async () => {
    const { cookie } = await login();
    expect((await send("POST", "/rules", { cookie, form: rule })).status).toBe(403);
    expect((await send("POST", "/rules", { cookie, form: { ...rule, csrf: "wrong" } })).status).toBe(403);
    expect((await send("POST", "/logout", { cookie, form: { csrf: "wrong" } })).status).toBe(403);
    expect((await send("GET", "/api/rules", { cookie })).body).toBe(JSON.stringify({ rules: [] }));
  });

  it("rejects a cross-origin or cross-site request with a valid token", async () => {
    const { cookie, csrf } = await login();
    const origin = await send("POST", "/rules", { cookie, form: { ...rule, csrf }, headers: { Origin: "http://evil.example" } });
    expect(origin.status).toBe(403);
    const site = await send("POST", "/rules", { cookie, form: { ...rule, csrf }, headers: { "Sec-Fetch-Site": "cross-site" } });
    expect(site.status).toBe(403);
    const json = await send("POST", "/rules", { cookie, headers: { "Content-Type": "application/json" } });
    expect(json.status).toBe(415);
    const same = await send("POST", "/rules", { cookie, form: { ...rule, csrf }, headers: { Origin: `http://127.0.0.1:${base.port}`, "Sec-Fetch-Site": "same-origin" } });
    expect(same.status).toBe(303);
  });
});

describe("rule management", () => {
  let app: ReturnType<typeof makeApp>;
  beforeEach(async () => {
    app = connectGoogle(makeApp({}, undefined, { whatsappSetUp: () => true }));
    app.agents.add("claude-code");
    await serve(app);
  });

  it("creates, edits and deletes rules, and audits every change", async () => {
    const { cookie, csrf } = await login();
    const create = (form: Record<string, string>) => send("POST", "/rules", { cookie, form: { csrf, agent: "*", operation: "*", note: "", ...form } });

    expect((await create({ kind: "email-address", target: "Marta@Lawfirm.example", decision: "allow", note: "Lawyer" })).headers.location).toBe("/rules?ok=created");
    expect((await create({ kind: "email-domain", target: "@bank.example", decision: "deny", note: "Bank" })).status).toBe(303);
    expect((await create({ kind: "whatsapp-chat", target: CHATS.marta, decision: "allow", agent: "claude-code", operation: "read" })).status).toBe(303);
    expect((await create({ kind: "vault", target: "person_dob", decision: "deny" })).status).toBe(303);
    expect(app.rules.list().map((r) => [r.agent, r.resource, r.operation, r.decision, r.note])).toEqual([
      ["*", "email://addr/marta@lawfirm.example", "*", "allow", "Lawyer"],
      ["*", "email://domain/bank.example", "*", "deny", "Bank"],
      ["*", "vault://person/dob", "*", "deny", null],
      ["claude-code", CHATS.marta, "read", "allow", null],
    ]);

    const page = await send("GET", "/rules", { cookie });
    expect(page.body).toContain("Never let any agent read, change or send email with anyone at bank.example.");
    expect(page.body).toContain("Always allow Claude Code to open and read the WhatsApp chat with +447700900001.");
    expect(page.body).not.toContain("email://domain/bank.example");

    const bank = app.rules.find("*", "email://domain/bank.example", "owner")!;
    const edit = await send("GET", `/rules/${bank.id}/edit`, { cookie });
    expect(edit.status).toBe(200);
    const update = await send("POST", `/rules/${bank.id}`, { cookie, form: { csrf, agent: "claude-code", decision: "ask", operation: "search", note: "Bank" } });
    expect(update.headers.location).toBe("/rules?ok=updated");
    expect(app.rules.get(bank.id)).toMatchObject({ agent: "claude-code", decision: "ask", operation: "search", resource: "email://domain/bank.example" });

    const del = await send("POST", `/rules/${bank.id}/delete`, { cookie, form: { csrf, confirmed: "1", version: removalVersions(app.rules.list())(app.rules.get(bank.id)!) } });
    expect(del.headers.location).toBe("/rules?ok=deleted");
    expect(app.rules.get(bank.id)).toBeUndefined();

    const changes = app.audit.tail(100).map((t) => t.entry).filter((e) => e.tool === "rule_change");
    expect(changes.map((e) => [e.agent, e.status, e.rule!.action])).toEqual([
      ["owner", "rule_created", "create"], ["owner", "rule_created", "create"], ["owner", "rule_created", "create"],
      ["owner", "rule_created", "create"], ["owner", "rule_updated", "update"], ["owner", "rule_deleted", "delete"],
    ]);
    expect(changes[4]!.rule).toMatchObject({ id: bank.id, before: { decision: "deny", agent: "*" }, after: { decision: "ask", agent: "claude-code" } });
    expect(changes[5]!.rule).toMatchObject({ id: bank.id, before: { decision: "ask" } });
    expect(changes[5]!.rule!.after).toBeUndefined();
    expect(app.audit.verify().ok).toBe(true);

    const audit = await send("GET", "/audit?kind=rules", { cookie });
    expect(audit.body).toContain("Rule removed: Always ask before Claude Code searches emails from anyone at bank.example");
    expect(audit.body).toContain("Rule added: Never let any agent read, change or send email with anyone at bank.example");
    expect((await send("GET", "/audit?kind=denials", { cookie })).body).not.toContain("Rule removed");
  });

  it("refuses invalid input and duplicates without a change or an audit entry", async () => {
    const { cookie, csrf } = await login();
    const create = (form: Record<string, string>) => send("POST", "/rules", { cookie, form: { csrf, agent: "*", operation: "*", note: "", decision: "deny", ...form } });
    expect((await create({ kind: "email-domain", target: "bank.example" })).status).toBe(303);
    const invalid: Array<Record<string, string>> = [
      { kind: "email-domain", target: "bank.example" },
      { kind: "email-address", target: "not an address" },
      { kind: "email-domain", target: "-" },
      { kind: "label", target: "Legal" },
      { kind: "vault", target: "vault://nope" },
      { kind: "vault", target: "person_dob", operation: "read" },
      { kind: "email-all", target: "", decision: "maybe" },
      { kind: "email-all", target: "", agent: "Bad Agent" },
      { kind: "email-all", target: "", operation: "write" },
      { kind: "nope", target: "x" },
      { kind: "whatsapp-chat", target: "Marta" },
    ];
    for (const form of invalid) {
      const r = await create(form);
      expect(r.status, JSON.stringify(form)).toBe(400);
      expect(r.body).toContain('class="flash error"');
    }
    expect(app.rules.list()).toHaveLength(1);
    expect(app.audit.tail(100).filter((t) => t.entry.tool === "rule_change")).toHaveLength(1);
  });

  it("escapes a note and keeps the target fixed on edit", async () => {
    const { cookie, csrf } = await login();
    await send("POST", "/rules", { cookie, form: { csrf, kind: "email-all", target: "", agent: "*", decision: "allow", operation: "*", note: "<script>x</script>" } });
    const page = await send("GET", "/rules", { cookie });
    expect(page.body).not.toContain("<script>x");
    expect(page.body).toContain("&#60;script&#62;x");
    const id = app.rules.list()[0]!.id;
    await send("POST", `/rules/${id}`, { cookie, form: { csrf, agent: "*", decision: "deny", operation: "*", note: "", resource: "vault://person/dob" } });
    expect(app.rules.get(id)).toMatchObject({ resource: "email:*", decision: "deny" });
  });
});

describe("rules from the web app apply to approval flows", () => {
  it("names WhatsApp chats from the reader in the rules list, the edit form and the activity", async () => {
    const { app } = await makeMessagesApp();
    app.agents.add("claude-code");
    await serve(app);
    const { cookie, csrf } = await login();
    await send("POST", "/rules", { cookie, form: { csrf, kind: "whatsapp-chat", target: CHATS.marta, agent: "claude-code", decision: "deny", operation: "*", note: "" } });
    await send("POST", "/rules", { cookie, form: { csrf, kind: "whatsapp-chat", target: CHATS.family, agent: "*", decision: "ask", operation: "*", note: "" } });
    expect((await send("GET", "/api/rules/names", { cookie })).status).toBe(200);
    const list = (await send("GET", "/rules", { cookie })).body;
    expect(list).toContain("Never let Claude Code read the WhatsApp chat with Marta Example.");
    expect(list).toContain("Always ask before any agent reads the WhatsApp group “Family group”.");
    expect(list).not.toContain("+447700900001");
    const id = app.rules.find("claude-code", CHATS.marta, "owner")!.id;
    expect((await send("GET", `/rules/${id}/edit`, { cookie })).body).toContain('<span class="phrase">the WhatsApp chat with Marta Example</span>');
    expect((await send("GET", "/audit?kind=rules", { cookie })).body).toContain("Rule added: Never let Claude Code read the WhatsApp chat with Marta Example");
  });

  it("an always-allow chat rule delivers without a prompt; an always-deny rule withholds", async () => {
    const { app } = await makeMessagesApp();
    const agent = app.agents.add("claude-code").agent;
    await serve(app);
    const { cookie, csrf } = await login();
    await send("POST", "/rules", { cookie, form: { csrf, kind: "whatsapp-chat", target: CHATS.marta, agent: "claude-code", decision: "allow", operation: "*", note: "" } });

    const approver = new FakeApprover("elicitation");
    const allowed = await app.messages.read({ agent, approver }, { chat: CHATS.marta, purpose: "Plan a fictional house visit" });
    expect(approver.prompts).toHaveLength(0);
    expect(allowed.pending).toBeNull();
    expect(allowed.chats[0]!.messages.length).toBeGreaterThan(0);

    const id = app.rules.list()[0]!.id;
    await send("POST", `/rules/${id}`, { cookie, form: { csrf, agent: "claude-code", decision: "deny", operation: "*", note: "" } });
    const denied = await app.messages.read({ agent, approver }, { chat: CHATS.marta, purpose: "Plan a fictional house visit" });
    expect(approver.prompts).toHaveLength(0);
    expect(denied.pending).toBeNull();
    expect(denied.chats.flatMap((c) => c.messages)).toEqual([]);
  });

  it("an email domain deny and an address allow decide each correspondent", async () => {
    const app = connectGoogle(makeApp());
    await serve(app);
    const { cookie, csrf } = await login();
    const base = { csrf, agent: "*", operation: "*", note: "" };
    await send("POST", "/rules", { cookie, form: { ...base, kind: "email-domain", target: "bank.example", decision: "deny" } });
    await send("POST", "/rules", { cookie, form: { ...base, kind: "email-address", target: "friend@mail.example", decision: "allow" } });
    const input = { agent: "claude-code", operation: "read" as const, account: "work", purposeFit: 0.9 };
    expect(app.emailPolicy.correspondent({ ...input, address: "alerts@bank.example" }).kind).toBe("deny");
    expect(app.emailPolicy.correspondent({ ...input, address: "friend@mail.example" }).kind).toBe("allow");
    expect(app.emailPolicy.correspondent({ ...input, address: "other@mail.example" }).kind).toBe("ask");
    expect(app.emailPolicy.message({ ...input, participants: ["friend@mail.example", "alerts@bank.example"], approved: true }).verdict).toBe("deny");
    expect(app.emailPolicy.message({ ...input, participants: ["friend@mail.example"], approved: false }).verdict).toBe("deliver");
  });
});

describe("LoginLimiter", () => {
  it("frees a client after the window", () => {
    let t = 0;
    const limiter = new LoginLimiter(() => t, 1000, 2, 10);
    limiter.fail("a");
    limiter.fail("a");
    expect(limiter.blocked("a")).toBeGreaterThan(0);
    expect(limiter.blocked("b")).toBe(0);
    t = 1001;
    expect(limiter.blocked("a")).toBe(0);
  });

  it("keeps loopback open when tailnet peers fill the total", () => {
    const limiter = new LoginLimiter(() => 0, 1000, 5, 4);
    for (const peer of ["100.64.0.1", "100.64.0.2"]) for (let i = 0; i < 2; i++) limiter.fail(peer);
    expect(limiter.blocked("100.64.0.3")).toBeGreaterThan(0);
    expect(limiter.blocked("127.0.0.1")).toBe(0);
    for (let i = 0; i < 5; i++) limiter.fail("127.0.0.1");
    expect(limiter.blocked("127.0.0.1")).toBeGreaterThan(0);
  });
});

describe("plain-language pages", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const entry = (over: Partial<AuditEntry>): AuditEntry => ({
    ts: ago(2 * 3_600_000), agent: "claude-code", tool: "get_messages", question: null, purpose: null, task_id: null, jev: null,
    items: [], approval_path: "none", weak: false, status: "ok", request_id: "req-secret-1", ...over,
  });
  let app: App;
  beforeEach(async () => {
    app = makeApp();
    app.agents.add("claude-code");
    app.agents.add("quiet-agent");
    await serve(app);
  });

  it("writes relative times and keeps ISO and UTC out of the visible text", () => {
    const now = Date.parse("2026-10-16T12:00:00");
    const at = (iso: string) => relativeTime(iso, now);
    expect(at(new Date(now - 20_000).toISOString())).toBe("just now");
    expect(at(new Date(now - 5 * 60_000).toISOString())).toBe("5 min ago");
    expect(at(new Date(now - 2 * 3_600_000).toISOString())).toBe("2h ago");
    expect(at(new Date(Date.parse("2026-10-15T09:00:00")).toISOString())).toBe("yesterday");
    expect(at(new Date(Date.parse("2026-10-13T09:00:00")).toISOString())).toBe("3 days ago");
    expect(at(new Date(Date.parse("2026-08-02T09:00:00")).toISOString())).toBe("2 Aug");
    expect(at(new Date(Date.parse("2025-08-02T09:00:00")).toISOString())).toBe("2 Aug 2025");
  });

  it("shows a feed of sentences that open an entry page", async () => {
    const { cookie } = await login();
    const first = app.audit.append(entry({ args: { from: "ana@mail.example" }, items: [{ resource: "email:*", rule: "r", decision: "allow", outcome: "returned", delivered_count: 3 }], source: "email" }));
    // more than 24h ago and still on yesterday's date, also just after midnight.
    app.audit.append(entry({ ts: ago(24 * 3_600_000 + Math.min(2 * 3_600_000, (Date.now() - new Date().setHours(0, 0, 0, 0)) / 2)), agent: "claude-code", tool: "search_messages", source: "whatsapp",
      items: [{ resource: "whatsapp:*", rule: "r", decision: "deny", outcome: "denied", delivered_count: 0 }] }));
    app.audit.append(entry({ tool: "owner_decision", status: "decision_recorded", approval_path: "owner",
      items: [{ resource: "warden://request/messages", rule: "r", decision: "ask", approval: "allow_once", outcome: "approved" }] }));

    const feed = (await send("GET", "/audit", { cookie })).body;
    expect(feed).toContain("<h1>Activity</h1>");
    expect(feed).toContain("Read 3 emails from ana@mail.example");
    expect(feed).toContain("Tried to search your WhatsApp and was blocked");
    expect(feed).toContain("You approved a request from Claude Code");
    expect(feed).toMatch(/data-clock[^>]*>[^<]*[AP]M<\/time>/);
    expect(feed).toContain("Claude Code · Gmail");
    expect(feed).toContain("Claude Code · WhatsApp");
    expect(feed).toContain(`href="/audit/${first.seq}"`);
    expect(feed).not.toMatch(/>[^<]*\d{4}-\d{2}-\d{2}T[^<]*</);
    expect(feed).not.toContain("req-secret-1");
    expect(feed).not.toContain("email:*");

    const detail = await send("GET", `/audit/${first.seq}`, { cookie });
    expect(detail.status).toBe(200);
    expect(detail.body).toContain("Claude Code read 3 emails from ana@mail.example");
    expect(detail.body).toContain('href="/audit">← Back to activity');
    expect(detail.body).toContain("all your email");
    expect(detail.body).toContain("Your rules allow it. Shared with the agent.");
    // Technical facts sit behind a toggle.
    expect(detail.body).toMatch(/<details class="more"><summary>Details<\/summary>[\s\S]*req-secret-1/);
    expect((await send("GET", "/audit/99999", { cookie })).status).toBe(404);
    expect((await send("GET", "/audit/abc", { cookie })).status).toBe(404);
  });

  it("filters by kind, agent and limit, and lists only agents with activity", async () => {
    const { cookie } = await login();
    expect((await send("GET", "/audit", { cookie })).body).toContain("Nothing here yet.");
    app.audit.append(entry({ items: [{ resource: "email:*", rule: "r", decision: "allow", outcome: "returned", delivered_count: 1 }], source: "email" }));
    app.audit.append(entry({ agent: "busy-bee", items: [{ resource: "email:*", rule: "r", decision: "deny", outcome: "denied" }], source: "email" }));
    const page = (await send("GET", "/audit", { cookie })).body;
    expect(page).toContain('class="filters"');
    expect(page).toContain('<option value="claude-code">Claude Code</option>');
    expect(page).toContain('<option value="busy-bee">Busy Bee</option>');
    expect(page).not.toContain("quiet-agent");
    expect(page).not.toContain("Quiet Agent");
    const denials = (await send("GET", "/audit?kind=denials&agent=busy-bee&limit=50", { cookie })).body;
    expect(denials).toContain("Tried to read your email and was blocked");
    expect(denials).toContain("Busy Bee · Gmail");
    expect(denials).not.toContain("Claude Code · Gmail");
    expect(denials).toContain('<option value="busy-bee" selected>');
    const limited = (await send("GET", "/audit?limit=50&kind=approvals", { cookie })).body;
    expect(limited).toContain("No entry on this page matches the filters.");
    expect((await send("GET", "/audit?kind=rules", { cookie })).body).toContain("No entry on this page matches the filters.");
    expect((await send("GET", "/audit?agent=quiet-agent", { cookie })).body).toContain("No entry on this page matches the filters.");
  });

  describe("grouped activity", () => {
    const groups = (page: string) => page.match(/<li class="entry thread">[\s\S]*?<\/details><\/li>/g) ?? [];
    const seed = () => {
      const pending = { resource: "home_address", rule: "default", decision: "ask" as const, outcome: "pending" };
      const asked = app.audit.append(entry({ ts: ago(50 * 60_000), tool: "ask", request_id: "req-a", task_id: "dinner", items: [pending] }));
      app.audit.append(entry({ ts: ago(45 * 60_000), tool: "check_request", request_id: "req-a", task_id: "dinner", items: [pending] }));
      app.audit.append(entry({ ts: ago(40 * 60_000), tool: "owner_decision", status: "decision_recorded", approval_path: "owner", request_id: "req-a", task_id: "dinner",
        items: [{ ...pending, outcome: "approved", approval: "allow_once" }] }));
      // The same request id from another agent: never merged.
      const other = app.audit.append(entry({ ts: ago(35 * 60_000), agent: "busy-bee", tool: "check_request", request_id: "req-a", items: [pending] }));
      // One task, no request: grouped by task_id.
      const digest = { resource: "email:*", rule: "r", decision: "allow" as const, outcome: "returned", delivered_count: 2 };
      app.audit.append(entry({ ts: ago(30 * 60_000), tool: "search_messages", source: "email", request_id: null, task_id: "digest", items: [digest] }));
      app.audit.append(entry({ ts: ago(25 * 60_000), tool: "message_digest", source: "email", request_id: null, task_id: "digest", items: [digest] }));
      // No key at all: two single rows. they are more than BURST_GAP_MS apart, so they do not fold into a burst.
      const lone = app.audit.append(entry({ ts: ago(20 * 60_000), request_id: null, source: "email", items: [digest] }));
      app.audit.append(entry({ ts: ago(14 * 60_000), request_id: null, source: "email", items: [{ ...digest, delivered_count: 5 }] }));
      return { asked, other, lone };
    };

    it("groups entries of one request or one task by default, and opens a group to show each entry", async () => {
      const { cookie } = await login();
      const { asked, other, lone } = seed();
      const page = (await send("GET", "/audit", { cookie })).body;
      expect(page).toContain('<a href="/audit?kind=all&#38;agent=&#38;limit=100" aria-current="page">Grouped</a>');
      const found = groups(page);
      expect(found).toHaveLength(2);
      const [task, request] = found as [string, string];
      // The request group: the summary, then each entry behind a native details element.
      expect(request).toContain('<details><summary class="event full">');
      expect(request).toContain("<strong>Asked for your private detail “home address”</strong>");
      expect(request).toContain("Claude Code · Personal Vault");
      expect(request).toContain('<span class="pill allow">Approved by you</span>');
      expect(request).toContain('<span class="count">3 entries</span>');
      expect(request.match(/<li class="entry"><a class="event full" href="\/audit\/\d+">/g)).toHaveLength(3);
      expect(request).toContain(`href="/audit/${asked.seq}"`);
      expect(request).toContain("You approved a request from Claude Code");
      expect(request).not.toContain("Busy Bee");
      expect(task).toContain('<span class="count">2 entries</span>');
      // Another agent with the same request id, and entries with no key, stay single rows outside every group.
      const outside = page.replace(/<li class="entry thread">[\s\S]*?<\/details><\/li>/g, "");
      expect(outside).toContain(`<li class="entry"><a class="event full" href="/audit/${other.seq}">`);
      expect(outside).toContain(`<li class="entry"><a class="event full" href="/audit/${lone.seq}">`);
      expect(outside).toContain("Read 5 emails");
      expect(page).not.toContain("req-a");
      expect(page).not.toContain(">1 entries<");
      expect(page).not.toContain("thread burst");
    });

    it("lists every entry in the flat view and keeps the filters in both links", async () => {
      const { cookie } = await login();
      seed();
      const flat = (await send("GET", "/audit?view=flat&agent=claude-code&limit=50", { cookie })).body;
      expect(groups(flat)).toHaveLength(0);
      expect(flat.match(/<li class="entry"><a class="event full" href="\/audit\/\d+\?view=flat&#38;agent=claude-code&#38;limit=50">/g)).toHaveLength(7);
      expect(flat).toContain('<input type="hidden" name="view" value="flat">');
      expect(flat).toContain('<a href="/audit?kind=all&#38;agent=claude-code&#38;limit=50">Grouped</a>');
      expect(flat).toContain('<a href="/audit?kind=all&#38;agent=claude-code&#38;limit=50&#38;view=flat" aria-current="page">Every entry</a>');
      // An unknown view falls back to grouped. The kind filter works before the grouping.
      expect(groups((await send("GET", "/audit?view=other", { cookie })).body)).toHaveLength(2);
      const approvals = (await send("GET", "/audit?kind=approvals", { cookie })).body;
      expect(groups(approvals)).toHaveLength(0);
      expect(approvals).toContain("You approved a request from Claude Code");
    });

    it("counts the limit in entries, so a group at the edge never shows an entry twice", async () => {
      const { cookie } = await login();
      for (let i = 0; i < 60; i++) app.audit.append(entry({ ts: ago((120 - i) * 60_000), tool: "check_request", request_id: "req-long" }));
      const page = (await send("GET", "/audit?limit=50", { cookie })).body;
      expect(groups(page)).toHaveLength(1);
      expect(page).toContain('<span class="count">50 entries</span>');
      expect(page.match(/<li class="entry"><a class="event full" href="\/audit\/\d+\?limit=50">/g)).toHaveLength(50);
    });

    it("keeps the CSP and omits the CSRF token from both read-only views", async () => {
      const { cookie, csrf } = await login();
      seed();
      const csp = (await send("GET", "/connections", { cookie })).headers["content-security-policy"];
      for (const path of ["/audit", "/audit?view=flat"]) {
        const r = await send("GET", path, { cookie });
        expect(r.headers["content-security-policy"]).toBe(csp);
        expect(r.body).not.toContain(csrf);
        expect(r.body).not.toContain('<form method="post"');
      }
    });
  });

  it("shows connections as connector rows with one status and the details behind a toggle", async () => {
    const { cookie } = await login();
    app.emailAccounts.add("work", "me@example.com", "api");
    app.emailAccounts.setStatus("work", "needs_reconnect", "token revoked");
    const page = (await send("GET", "/connections", { cookie })).body;
    expect(page).toContain("<h1>Integrations</h1>");
    expect(page).toContain('<span class="pill ask">Needs reauth</span>');
    expect(page).toContain("Google signed this account out.");
    expect(page).toContain("me@example.com");
    expect(page).toContain('<details class="more">');
    // Raw IDs and paths are present only inside a details element.
    const outside = page.replace(/<details[\s\S]*?<\/details>/g, "");
    for (const raw of ["token revoked", "needs_reconnect", "claude-code", "quiet-agent", ">work<"]) expect(outside, raw).not.toContain(raw);
    // The agents have their own page, with their IDs.
    expect(page).not.toContain("Agent ID");
    expect((await send("GET", "/agents", { cookie })).body).toContain('<span class="mono">claude-code</span>');
  });

  it("builds rules as sentences with the same field names", async () => {
    const { cookie, csrf } = await login();
    const page = (await send("GET", "/rules", { cookie })).body;
    for (const name of ["kind", "target", "agent", "decision", "note"]) expect(page).toContain(`name="${name}"`);
    expect(page).toContain(">Always allow</option>");
    expect(page).toContain(">Never let</option>");
    expect(page).toContain(">Always ask before</option>");
    for (const label of ["Agent", "Integration", "Decision", "Action", "Scope"]) expect(page).toContain(`${label} <`);
    expect(page).toContain(">any agent</option>");
    expect(page).toContain('<option value="claude-code">Claude Code</option>');
    expect(page).toContain(">emails from</option>");
    expect(page).toContain("No custom rules yet.");

    await send("POST", "/rules", { cookie, form: { csrf, kind: "email-address", target: "x@y.example", agent: "*", decision: "deny", operation: "*", note: "Spam" } });
    const list = (await send("GET", "/rules?ok=created", { cookie })).body;
    expect(list).toContain("The rule is saved.");
    expect(list).toContain("Never let any agent read, change or send email with x@y.example.");
    expect(list).toMatch(/<details class="overflow">[^]*?<a href="\/rules\/\d+\/edit">Edit<\/a>/);
    expect(list).toMatch(/<button class="danger" aria-label="Delete rule: Never let any agent read, change or send email with x@y\.example">Delete<\/button>/);
    const id = app.rules.list()[0]!.id;
    const edit = (await send("GET", `/rules/${id}/edit`, { cookie })).body;
    expect(edit).toContain("Now: Never let any agent read, change or send email with x@y.example.");
    expect(edit).toContain(">read, change or send</span>\n<span class=\"phrase\" data-targets=");
    expect(edit).toMatch(/<span class="phrase"[^>]*>email with x@y\.example<\/span>/);
    expect(edit).not.toMatch(/<span class="phrase"[^>]*>emails from/);
    expect(edit).toContain('value="Spam"');
    expect(edit).not.toContain("email://addr/");
  });
});
