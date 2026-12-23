import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.js";
import { ensureWebToken } from "../src/web/auth.js";
import { overviewPage } from "../src/web/overview.js";
import type { AttentionItem } from "../src/web/pages/connections-core.js";
import { startWeb } from "../src/web/server.js";
import { makeApp } from "./helpers.js";
import { MemorySource } from "./helpers/fake-granola.js";

// the Warden dashboard chrome (sidebar) and the overview (admin home). Fictional data only.

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
let dir: string;
let tokenPath: string;
let token: string;
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
let port: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "warden-salvor-web-"));
  tokenPath = join(dir, "web-token");
  token = ensureWebToken(tokenPath).token;
});
afterEach(async () => {
  await web?.close();
  web = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function send(method: string, path: string, opts: { cookie?: string; form?: Record<string, string> } = {}): Promise<Reply> {
  const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: {
      Host: `127.0.0.1:${port}`, ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)), Origin: `http://127.0.0.1:${port}` } : {}),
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
const cookieOf = (r: Reply, name: string) => ((r.headers["set-cookie"] as string[] | undefined) ?? []).find((c) => c.startsWith(`${name}=`))?.split(";")[0];

async function serve(app: App): Promise<string> {
  web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
  port = web.port;
  const form = await send("GET", "/login");
  const done = await send("POST", "/login", { cookie: cookieOf(form, "warden_login")!, form: { csrf: /name="csrf" value="([^"]+)"/.exec(form.body)![1]!, token } });
  expect(done.status).toBe(303);
  expect(done.headers.location).toBe("/");
  return cookieOf(done, "warden_session")!;
}

function fictionalApp(): App {
  const app = makeApp();
  app.agents.add("demo-agent", { approvalMode: "owner" });
  const request = app.pending.create({ agent: "demo-agent", approvalMode: "owner", question: "Which meetings?", purpose: "Prepare notes",
    taskId: null, items: [{ uri: "granola:*", description: "Meetings", reason: "owner rule" }] }, 24);
  app.audit.append({ ts: new Date().toISOString(), agent: "demo-agent", tool: "granola_list_meetings", question: null, purpose: "Prepare notes", task_id: null, jev: null,
    items: [{ resource: "granola:*", rule: "owner rule", decision: "ask", outcome: "pending" }], approval_path: "owner", weak: false, status: "pending", request_id: request.id, source: "granola" });
  app.audit.append({ ts: new Date().toISOString(), agent: "demo-agent", tool: "ask", question: "Which wine?", purpose: "Book a table", task_id: null, jev: null,
    items: [{ resource: "pref_wines", rule: "default", decision: "ask", outcome: "denied", approval: "deny" }], approval_path: "owner", weak: false, status: "ok", request_id: null });
  return app;
}

describe("Warden dashboard", () => {
  it("brands the login page as Warden and keeps the token command", async () => {
    web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], port: 0, tokenPath });
    port = web.port;
    const page = (await send("GET", "/login")).body;
    expect(page).toContain("<title>Log in · Warden</title>");
    expect(page).toContain('<div class="login-brand" role="img" aria-label="Warden">');
    expect(page).toContain("<code>warden token show web</code>");
    expect(page).not.toContain("· Salvor</title>");
  });

  it("shares the Warden navigation between desktop and mobile", async () => {
    const app = fictionalApp();
    const cookie = await serve(app);
    const seq = app.audit.tail(1)[0]!.seq;
    const pages = [
      ["/", "Dashboard", "/"], ["/audit", "Activity", "/audit"], ["/audit?view=flat", "Activity", "/audit"],
      [`/audit/${seq}`, "Activity", "/audit"], ["/connections", "Integrations", "/connections"], ["/rules", "Rules", "/rules"],
      ["/agents", "Agents", "/agents"], ["/settings", "Settings", "/settings"], ["/approvals", "Approvals", "/approvals"],
    ] as const;
    for (const [path, title, current] of pages) {
      const page = (await send("GET", path, { cookie })).body;
      expect(page, path).toContain(`<title>${title} · Warden</title>`);
      expect(page, path).toContain('<body class="signed-in">');
      expect(page, path).toContain('<aside id="rail">');
      expect(page, path).toContain('<header id="mobile">');
      expect(page, path).toContain('aria-controls="rail" aria-expanded="false"');
      expect(page, path).toContain('src="/static/mascot.svg?v=');
      const navs = page.match(/<nav class="side-nav" aria-label="Main">[\s\S]*?<\/nav>/g)!;
      expect(navs, path).toHaveLength(1);
      for (const nav of navs) {
        expect([...nav.matchAll(/<a href="([^"]+)"[^>]*><svg[^>]*>.*?<\/svg>([^<]+)(?:<span class="badge">.*?<\/span><\/span>)?<\/a>/g)].map((m) => m.slice(1))).toEqual([
          ["/", "Dashboard"], ["/approvals", "Approvals"], ["/rules", "Rules"], ["/agents", "Agents"],
          ["/connections", "Integrations"], ["/audit", "Activity"], ["/settings", "Settings"],
        ]);
        // GAIA is removed: no GAIA group and no Memory page in the navigation.
        expect(nav).not.toContain("GAIA");
        expect(nav).not.toContain('href="/memory"');
        // Exactly one current item: the page itself.
        expect(nav.match(/aria-current="page"/g), path).toHaveLength(1);
        expect(nav, path).toContain(`<a href="${current}" aria-current="page">`);
      }
      // Log out stays a POST form with the CSRF field, in the shared rail.
      const logouts = page.match(/<form method="post" action="\/logout" class="logout"><input type="hidden" name="csrf" value="[^"]+"><button class="page-control">/g);
      expect(logouts, path).toHaveLength(1);
      // The old top navigation is gone.
      expect(page, path).not.toContain('<header class="top">');
      expect(page, path).not.toContain("nav-links");
      expect(page, path).not.toMatch(/[\u2013\u2014]/);
      expect(page, path).not.toMatch(/<script(?![^>]*\ssrc=)/);
      expect(page, path).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
    }
  });

  it("logs out with the CSRF field from the sidebar form", async () => {
    const cookie = await serve(fictionalApp());
    const page = (await send("GET", "/", { cookie })).body;
    const csrf = /action="\/logout" class="logout"><input type="hidden" name="csrf" value="([^"]+)"/.exec(page)![1]!;
    expect((await send("POST", "/logout", { cookie, form: { csrf: "wrong" } })).status).not.toBe(303);
    const out = await send("POST", "/logout", { cookie, form: { csrf } });
    expect(out.status).toBe(303);
    expect(out.headers.location).toBe("/login");
  });

  it("shows no sidebar on the login page", async () => {
    web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], port: 0, tokenPath });
    port = web.port;
    const page = (await send("GET", "/login")).body;
    expect(page).toContain("<body>");
    expect(page).not.toContain('id="rail"');
    expect(page).not.toContain('id="mobile"');
    expect(page).not.toContain('action="/logout"');
  });

  it("shows the overview as an admin home with facts the app already has", async () => {
    const cookie = await serve(fictionalApp());
    const page = await send("GET", "/", { cookie });
    expect(page.status).toBe(200);
    const body = page.body;
    expect(body).toContain("<title>Dashboard · Warden</title>");
    expect(body).toContain("<h1>Dashboard</h1>");
    // No lander: no product cards, no large wordmarks, no taglines.
    for (const old of ['class="products"', "product-warden", "product-vault", "product-lead", "wordmark", "vault-mark", "vault-dial", "source-button", "role=\"tooltip\""]) {
      expect(body).not.toContain(old);
    }
    for (const tagline of ["AI agents get your private data only through requests you approve.", "The memory your AI coding tools wrote or loaded"]) {
      expect(body).not.toContain(tagline);
    }
    // The request that waits, with its real answers. No KPI row and no counts of the last 7 days.
    expect(body).toMatch(/<section class="panel feature"[^>]*>[\s\S]*action="\/approvals\/req_[\w-]+"[\s\S]*href="\/approvals">View approval /);
    expect(body).toContain("Recent activity");
    for (const old of ['class="stats"', "stat-label", "Last 7 days", "Audit activity", "0 Blocked"]) expect(body, old).not.toContain(old);
    expect(body).toContain('id="attention-title"');
    expect(body).toContain('id="getting-started"');
    expect(body).not.toContain("GAIA");
    expect(body).not.toContain("sources-title");
    expect(body).not.toContain("/memory");
    expect(body).not.toContain("Memory item");
    for (const name of ["Gmail", "Google Calendar", "Google Drive", "Notion", "Granola", "WhatsApp"]) {
      expect(body).toMatch(new RegExp(`<a class="button" href="/connections#[a-z-]+"><span class="tile"[^>]*><img src="/static/[a-z0-9-]+\\.svg\\?v=[^"]+"[^>]*></span>${name}</a>`));
    }
    expect(body).not.toContain("Private data access");
    expect(body).not.toContain("Universal memory");
    expect(body).not.toMatch(/[\u2013\u2014]/);
    // Every mark comes from the static allow-list.
    for (const [, name] of body.matchAll(/<img src="\/static\/([a-z0-9.-]+)\?v=/g)) expect((await send("GET", `/static/${name}`)).status, name).toBe(200);
    // CSP: the header does not change, no inline script or style, and no external URL.
    expect(page.headers["content-security-policy"]).toBe("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; " +
      "form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    expect(body).not.toMatch(/<script(?![^>]*\ssrc=)/);
    expect(body).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
    expect(body).not.toMatch(/https?:\/\//);
  });

  it("says so when nothing waits for the owner", async () => {
    const app = makeApp({}, undefined, { granolaSource: new MemorySource() });
    app.agents.add("demo-agent", { approvalMode: "owner" });
    const cookie = await serve(app);
    const body = (await send("GET", "/", { cookie })).body;
    expect(body).toContain('<p class="needs-none">');
    expect(body).toContain("Nothing waits for you.");
    expect(body).not.toContain('<section class="needs"');
    expect(body).not.toContain("No scan yet.");
  });

  it("keeps no CSS for the old top nav and lander cards", async () => {
    const css = (await (async () => {
      web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], port: 0, tokenPath });
      port = web.port;
      return send("GET", "/static/app.css");
    })()).body;
    for (const old of [".top ", ".top nav", ".nav-links", ".products", ".product-warden", ".product-vault", ".product-lead", ".wordmark", ".vault-mark", ".vault-dial", ".source-button", ".source-tooltip", ".stats-note", ".product-links"]) {
      expect(css, old).not.toContain(old);
    }
    // the GAIA styles are gone with GAIA.
    for (const gaia of [".vault", ".memory-text", ".source-row", "GAIA"]) expect(css, gaia).not.toContain(gaia);
    expect(css).toContain("#rail {");
    expect(css).toContain(".drawer #rail");
  });

  it("has no memory pages", async () => {
    const cookie = await serve(fictionalApp());
    for (const path of ["/memory", "/memory/1"]) expect((await send("GET", path, { cookie })).status, path).toBe(404);
  });

  it("keeps a clear space before code in hints", async () => {
    web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], port: 0, tokenPath });
    port = web.port;
    expect((await send("GET", "/login")).body).toContain('<p class="hint">Run <code>warden token show web</code> on the server');
    expect((await send("GET", "/static/app.css")).body).toContain(".hint code { padding-left: .35em; }");
  });

  it("serves the tool marks as static files", async () => {
    web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], port: 0, tokenPath });
    port = web.port;
    for (const name of ["claude-official.svg", "openai-official.svg", "grok-official.svg", "granola.svg"]) {
      const r = await send("GET", `/static/${name}`);
      expect(r.status).toBe(200);
      expect(r.headers["content-type"]).toBe("image/svg+xml");
    }
    expect((await send("GET", "/static/favicon-salvor.svg")).status).not.toBe(200);
  });
  it("lists broken accounts, not connections, in Needs attention", () => {
    const google = (account: string) => ({ id: "gmail" as const, anchor: "google-problems", name: "Google", account, text: "Google signed this account out.", reauth: true });
    const view = (attention: AttentionItem[]) => overviewPage({
      connectors: [
        ...(["gmail", "google-calendar", "google-drive"] as const).map((id) => ({ id, state: "error" as const })),
        ...(["notion", "granola", "whatsapp"] as const).map((id) => ({ id, state: "off" as const })),
      ],
      attention, audit: [], approvals: [], clientPending: 0, agents: 0, csrf: "c",
    }, Date.now()).html;
    const items = (page: string) => /<ul class="attention">([\s\S]*?)<\/ul>/.exec(page)![1]!.split("<li>").length - 1;
    // One broken Google account breaks three services, but it is one item with its address.
    const one = view([google("demo@example.com")]);
    expect(items(one)).toBe(1);
    expect(one.split("demo@example.com").length - 1).toBe(1);
    expect(one).toContain('href="/connections#google-problems">Reauthenticate</a>');
    // Each broken account has its own item with only its own address.
    const two = view([google("demo@example.com"), google("alex@example.com")]);
    expect(items(two)).toBe(2);
    expect(two).not.toContain("demo@example.com, alex@example.com");
    // A problem that a new sign-in does not fix asks for a review.
    const other = view([{ id: "whatsapp", anchor: "whatsapp", name: "WhatsApp", text: "The reader is not running.", reauth: false }]);
    expect(other).toContain('href="/connections#whatsapp">Review</a>');
    expect(other).not.toContain("Reauthenticate");
  });

  it("shows still-waiting requests of any age, newest first, with the full count", () => {
    const now = Date.parse("2026-11-11T12:00:00Z");
    const approvals = ["2026-11-01T12:00:00Z", "2026-11-10T13:00:00Z"].map((created_at, n) => ({
      id: `req_${n}`, created_at, agent: "demo-agent", approval_mode: "owner" as const, question: `Which wine ${n}?`, purpose: "Book a table", task_id: null,
      expires_at: "2026-11-20T12:00:00Z", operation: null, items: [],
    }));
    const body = overviewPage({
      connectors: [{ id: "granola", state: "ok" }], attention: [], approvals, clientPending: 0, audit: [], agents: 1, csrf: "c",
    }, now).html;
    expect(body).toContain("<h2>Which wine 1?</h2>");
    expect(body).not.toContain("Which wine 0?");
    expect(body).toContain("View all 2 approvals ");
    expect(body).not.toContain("Nothing waits for you.");
  });
});
