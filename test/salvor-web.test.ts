import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditEntry } from "../src/audit.js";
import type { App } from "../src/app.js";
import { MemoryStore } from "../src/memory/store.js";
import { ensureWebToken } from "../src/web/auth.js";
import { overviewPage } from "../src/web/overview.js";
import { startWeb } from "../src/web/server.js";
import { makeApp } from "./helpers.js";

// the Salvor dashboard chrome (sidebar) and the overview (admin home). Fictional data only.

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
  const store = new MemoryStore(app.db, app.audit, "m_0000000000000003", Buffer.alloc(32, 7));
  const mtime = new Date("2026-11-01T00:00:00Z");
  store.capture({ root: "claude-md", tool: "claude-code", kind: "rules", index: false, project: null, path: ".claude/CLAUDE.md" }, "Use pnpm in this repo.\n", { mtime, key: "a" });
  store.capture({ root: "codex-agents-md", tool: "codex", kind: "rules", index: false, project: null, path: ".codex/AGENTS.md" }, "Keep commits small.\n", { mtime, key: "b" });
  store.capture({ root: "grok-rules", tool: "grok-build", kind: "rules", index: false, project: null, path: ".grok/rules/x.md" }, "Prefer short functions.\n", { mtime, key: "c" });
  const scan = new Date().toISOString();
  for (const source of ["claude-code", "codex-files", "grok-build"] as const) {
    store.recordHealth({ source, state: "ok", last_scan_at: scan, last_success_at: scan, counts: { seen: 1, captured: 1 }, skips: [], errors: [], detail: null });
  }
  // The real scan always writes this row. The overview must not show it as a tool.
  store.recordHealth({ source: "muse-code", state: "unsupported", last_scan_at: scan, last_success_at: null, counts: {}, skips: [], errors: [],
    detail: "Not supported yet: no confirmed Muse Code memory location. On the roadmap." });
  app.agents.add("demo-agent", { approvalMode: "owner" });
  app.audit.append({ ts: new Date().toISOString(), agent: "demo-agent", tool: "granola_list_meetings", question: null, purpose: "Prepare notes", task_id: null, jev: null,
    items: [{ resource: "granola:*", rule: "owner rule", decision: "ask", outcome: "pending" }], approval_path: "owner", weak: false, status: "pending", request_id: null, source: "granola" });
  app.audit.append({ ts: new Date().toISOString(), agent: "demo-agent", tool: "ask", question: "Which wine?", purpose: "Book a table", task_id: null, jev: null,
    items: [{ resource: "pref_wines", rule: "default", decision: "ask", outcome: "denied", approval: "deny" }], approval_path: "owner", weak: false, status: "ok", request_id: null });
  return app;
}

describe("Salvor dashboard", () => {
  it("brands the login page as Salvor and keeps the token command", async () => {
    web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], port: 0, tokenPath });
    port = web.port;
    const page = (await send("GET", "/login")).body;
    expect(page).toContain("<title>Log in · Salvor</title>");
    expect(page).toContain('<span class="salvor-name">Salvor</span>');
    expect(page).toContain("<code>warden token show web</code>");
    expect(page).not.toContain("· Warden</title>");
  });

  it("uses Salvor titles and a sidebar with the navigation grouped by product", async () => {
    const app = fictionalApp();
    const cookie = await serve(app);
    const id = /href="\/memory\/(\d+)"/.exec((await send("GET", "/memory", { cookie })).body)![1]!;
    const seq = app.audit.tail(1)[0]!.seq;
    const pages = [
      ["/", "Overview", "/", ""], ["/audit", "Activity", "/audit", "warden"], ["/audit?view=flat", "Activity", "/audit", "warden"],
      [`/audit/${seq}`, "Activity", "/audit", "warden"], ["/connections", "Connections", "/connections", "warden"], ["/rules", "Rules", "/rules", "warden"],
      ["/memory", "Memory", "/memory", "vault"], [`/memory/${id}`, "Memory", "/memory", "vault"],
    ] as const;
    for (const [path, title, current, product] of pages) {
      const page = (await send("GET", path, { cookie })).body;
      expect(page, path).toContain(`<title>${title} · Salvor</title>`);
      expect(page, path).toContain(`<body class="signed-in${product ? ` ${product}` : ""}">`);
      // The desktop sidebar and the phone menu: the same navigation, with unique label ids.
      expect(page, path).toContain('<aside class="side">\n<a class="brand" href="/" aria-label="Salvor Security: overview">');
      expect(page, path).toContain('<header class="bar">\n<a class="brand" href="/" aria-label="Salvor Security: overview">');
      expect(page, path).toContain('<details class="menu"><summary>Menu</summary><div class="menu-panel"><nav class="side-nav" aria-label="Main">');
      for (const where of ["side", "menu"]) {
        expect(page, path).toContain(`<div class="nav-group warden" role="group" aria-labelledby="${where}-warden"><p class="nav-label" id="${where}-warden">Warden</p>`);
        expect(page, path).toContain(`<div class="nav-group vault" role="group" aria-labelledby="${where}-vault"><p class="nav-label" id="${where}-vault">GAIA</p>`);
      }
      const navs = page.match(/<nav class="side-nav" aria-label="Main">[\s\S]*?<\/nav>/g)!;
      expect(navs, path).toHaveLength(2);
      for (const nav of navs) {
        expect(nav).toMatch(/<ul class="nav-list"><li><a href="\/"[^>]*>Overview<\/a><\/li><\/ul>/);
        expect(nav).toMatch(/Warden<\/p><ul class="nav-list"><li><a href="\/audit"[^>]*>Activity<\/a><\/li><li><a href="\/approvals"[^>]*>Approvals<\/a><\/li><li><a href="\/connections"[^>]*>Connections<\/a><\/li><li><a href="\/rules"[^>]*>Rules<\/a><\/li><\/ul>/);
        expect(nav).toMatch(/GAIA<\/p><ul class="nav-list"><li><a href="\/memory"[^>]*>Memory<\/a><\/li><\/ul>/);
        // Exactly one current item: the page itself.
        expect(nav.match(/aria-current="page"/g), path).toHaveLength(1);
        expect(nav, path).toContain(`<a href="${current}" aria-current="page">`);
      }
      // Log out stays a POST form with the CSRF field, in the sidebar and in the menu.
      const logouts = page.match(/<form method="post" action="\/logout" class="logout"><input type="hidden" name="csrf" value="[^"]+"><button class="page-control">/g);
      expect(logouts, path).toHaveLength(2);
      // The old top navigation is gone.
      expect(page, path).not.toContain('<header class="top">');
      expect(page, path).not.toContain("nav-links");
      expect(page, path).not.toContain("\u2014");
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
    expect(page).not.toContain('class="side"');
    expect(page).not.toContain('class="bar"');
    expect(page).not.toContain('action="/logout"');
  });

  it("shows the overview as an admin home with facts the app already has", async () => {
    const cookie = await serve(fictionalApp());
    const page = await send("GET", "/", { cookie });
    expect(page.status).toBe(200);
    const body = page.body;
    expect(body).toContain("<title>Overview · Salvor</title>");
    expect(body).toContain("<h1>Overview</h1>");
    // No lander: no product cards, no large wordmarks, no taglines.
    for (const old of ['class="products"', "product-warden", "product-vault", "product-lead", "wordmark", "vault-mark", "vault-dial", "source-button", "role=\"tooltip\""]) {
      expect(body).not.toContain(old);
    }
    for (const tagline of ["AI agents get your private data only through requests you approve.", "The memory your AI coding tools wrote or loaded"]) {
      expect(body).not.toContain(tagline);
    }
    // What waits for the owner, with a link to Activity.
    expect(body).toMatch(/<section class="needs" aria-labelledby="needs-title">[\s\S]*1 request waits for you\.<\/span><a href="\/audit">Open Activity<\/a>/);
    // The counts: the audit log of the last 7 days, the rules, the agents and the memory items.
    expect(body).toMatch(/<ul class="stats" aria-label="At a glance">/);
    expect(body).toMatch(/<a href="\/audit"><strong>2<\/strong><span class="stat-label">Requests<\/span><span class="stat-note">Last 7 days<\/span><\/a>/);
    expect(body).toMatch(/<li class="stat ask"><a href="\/audit"><strong>1<\/strong><span class="stat-label">Waiting for you<\/span>/);
    expect(body).toMatch(/<a href="\/audit\?kind=denials"><strong>1<\/strong><span class="stat-label">Blocked<\/span>/);
    expect(body).toMatch(/<a href="\/rules"><strong>0<\/strong><span class="stat-label">Rules<\/span>/);
    expect(body).toMatch(/<a href="\/connections#agents-title"><strong>1<\/strong><span class="stat-label">Agent<\/span>/);
    expect(body).toMatch(/<a href="\/memory"><strong>3<\/strong><span class="stat-label">Memory items<\/span>/);
    // Connections (Warden) and memory sources (GAIA): short lists with a small mark and a state.
    expect(body).toContain('<h2 id="connections-title"><span class="product-label">Warden</span>Connections</h2><a class="panel-link" href="/connections">Open Connections</a>');
    expect(body).toContain('<h2 id="sources-title"><span class="product-label">GAIA</span>Memory sources</h2><a class="panel-link" href="/memory">Open Memory</a>');
    for (const name of ["Gmail", "Google Calendar", "Google Drive", "Notion", "Granola", "WhatsApp", "Claude Code", "Codex files", "Grok Build"]) {
      expect(body).toMatch(new RegExp(`<span class="status-name"><img src="/static/[a-z-]+\\.svg\\?v=[^"]+" width="16" height="16" alt=""><span class="status-copy">${name}</span></span><span class="status`));
    }
    expect(body).toContain('<span class="status-name"><img src="/static/claude-official.svg');
    expect(body).toContain("3 of 3 tools working.");
    // Muse Code is never a tool.
    expect(body).not.toMatch(/muse/i);
    expect(body).not.toContain("Private data access");
    expect(body).not.toContain("Universal memory");
    expect(body).not.toContain("\u2014");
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
    const app = makeApp();
    const cookie = await serve(app);
    const body = (await send("GET", "/", { cookie })).body;
    expect(body).toContain('<p class="needs-none">');
    expect(body).toContain("Nothing waits for you.");
    expect(body).not.toContain('<section class="needs"');
    expect(body).toContain("No scan yet.");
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
    expect(css).toContain(".side {");
    expect(css).toContain("details.menu > summary");
  });

  it("shows the tool marks on the memory pages and keeps them read-only", async () => {
    const cookie = await serve(fictionalApp());
    const page = (await send("GET", "/memory", { cookie })).body;
    // an unsupported source (Muse Code) is not listed on the dashboard.
    expect(page).not.toMatch(/muse/i);
    expect(page).toContain('<p class="eyebrow">GAIA</p>');
    expect(page).toContain("Gaia, the world that is one shared mind. Collective memory.");
    expect(page).toMatch(/<span class="tool"><img src="\/static\/claude-official\.svg\?v=[^"]+" width="16" height="16" alt="">Claude Code<\/span>/);
    expect(page).toContain('<span class="source-name">Codex files</span>');
    expect(page).not.toMatch(/<form method="post"(?! action="\/logout")/);
    const id = /href="\/memory\/(\d+)"/.exec(page)![1]!;
    const item = (await send("GET", `/memory/${id}`, { cookie })).body;
    expect(item).toContain(`warden memory history ${id} --diff`);
    expect(item).toContain(`warden memory correct ${id} --note`);
    expect(item).toContain("warden memory forget --path");
    expect(item).not.toMatch(/<form method="post"(?! action="\/logout")/);
  });

  it("keeps a clear space before code in hints", async () => {
    const app = fictionalApp();
    new MemoryStore(app.db, app.audit, "m_0000000000000003", Buffer.alloc(32, 7)).recordHealth({ source: "codex-sessions", state: "off", last_scan_at: new Date().toISOString(),
      last_success_at: null, counts: {}, skips: [], errors: [], detail: "Off. Set memory.codex_sessions: true in config.yaml to capture Codex sessions." });
    const cookie = await serve(app);
    expect((await send("GET", "/login")).body).toContain('<p class="hint">Run <code>warden token show web</code> on the server');
    expect((await send("GET", "/memory", { cookie })).body).toContain('<p class="meta">Off. Set <code>memory.codex_sessions: true</code> in config.yaml to capture Codex sessions.</p>');
    expect((await send("GET", "/static/app.css")).body).toContain(".hint code, .source-text .meta code { padding-left: .35em; }");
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
  it("counts broken accounts, not connections, in the attention lines", () => {
    const view = (attention: { google: string[]; other: number }) => overviewPage({
      connectors: [
        ...(["gmail", "google-calendar", "google-drive"] as const).map((id) => ({ id, state: "error" as const })),
        ...(["notion", "granola", "whatsapp"] as const).map((id) => ({ id, state: "off" as const })),
      ],
      attention, audit: [], rules: 0, agents: 0, memory: { health: [], items: 0, capped: false },
    }, Date.now()).html;
    // One broken Google account makes three rows red, but counts once. its address shows once, on its own row.
    const one = view({ google: ["demo@example.com"], other: 0 });
    expect(one).toContain("1 Google account needs attention.</span>");
    expect(one).toContain("0 of 6 connected<span class=\"alert\"> · 1 Google account needs attention</span>");
    expect(one).not.toContain("connection needs attention");
    expect(one).not.toContain("1 account needs attention");
    // the account row has the address only. The three service rows keep the red "Needs attention" state.
    const accountRow = (address: string) => `<li class="status-sub"><span class="status-name"><span class="status-copy"><span class="status-account">${address}</span></span></span></li>`;
    expect(one.split("Needs attention").length - 1).toBe(3);
    expect(view({ google: ["demo@example.com", "alex@example.com"], other: 0 }).split("Needs attention").length - 1).toBe(3);
    for (const name of ["Gmail", "Google Calendar", "Google Drive"]) expect(one).toContain(`<span class="status-copy">${name}</span></span>`);
    expect(one.split("demo@example.com").length - 1).toBe(1);
    expect(one).toContain(`Google Drive</span></span><span class="status alert"><span class="dot error" aria-hidden="true"></span>Needs attention</span></li>${accountRow("demo@example.com")}<li>`);
    const twoGoogle = view({ google: ["demo@example.com", "alex@example.com"], other: 0 });
    expect(twoGoogle).toContain("2 Google accounts need attention.</span>");
    expect(twoGoogle).toContain(" · 2 Google accounts need attention</span>");
    // each broken account has its own row with only its own address. No row lists both.
    expect(twoGoogle).toContain(accountRow("demo@example.com") + accountRow("alex@example.com"));
    expect(twoGoogle).not.toContain("demo@example.com, alex@example.com");
    expect(twoGoogle.split("alex@example.com").length - 1).toBe(1);
    // A non-Google broken account keeps the generic wording, and the Google rows stay quiet.
    const other = view({ google: [], other: 1 });
    expect(other).toContain("1 account needs attention.</span>");
    expect(other).toContain(" · 1 account needs attention</span>");
    expect(other).not.toContain("Google account");
    expect(other).not.toContain("status-account");
    const mixed = view({ google: ["demo@example.com"], other: 1 });
    expect(mixed).toContain("2 accounts need attention.</span>");
    expect(mixed).toContain(" · 2 accounts need attention</span>");
    expect(mixed).toContain(accountRow("demo@example.com"));
  });

  it("shows still-waiting requests of any age, and keeps the 7-day window for request and blocked counts", () => {
    const now = Date.parse("2026-11-11T12:00:00Z");
    const request = (ts: string, outcome: "pending" | "denied" | "returned" | "approved", request_id: string | null = null): AuditEntry => ({
      ts, agent: "demo-agent", tool: "ask", question: "Which wine?", purpose: "Book a table", task_id: null, jev: null,
      items: [{ resource: "pref_wines", rule: "default", decision: "ask", outcome,
        ...(outcome === "denied" ? { approval: "deny" as const } : outcome === "approved" ? { approval: "allow_once" as const } : {}) }],
      approval_path: "owner", weak: false, status: outcome === "pending" ? "pending" : "ok", request_id,
    });
    const body = overviewPage({
      connectors: (["gmail", "google-calendar", "google-drive", "notion", "granola", "whatsapp"] as const).map((id) => ({ id, state: "off" as const })),
      attention: { google: [], other: 0 },
      audit: [
        { seq: 1, entry: request("2026-11-01T12:00:00Z", "pending") },
        { seq: 2, entry: request("2026-11-01T13:00:00Z", "denied") },
        { seq: 3, entry: request("2026-11-10T12:00:00Z", "returned") },
        { seq: 4, entry: request("2026-11-10T13:00:00Z", "pending") },
        // A later owner_decision in the same group replaces Waiting for you, even if the first entry is older than 7 days.
        { seq: 5, entry: request("2026-11-01T14:00:00Z", "pending", "req_answered") },
        { seq: 6, entry: { ...request("2026-11-10T14:00:00Z", "approved", "req_answered"), tool: "owner_decision", status: "decision_recorded" } },
      ],
      rules: 0, agents: 1, memory: { health: [], items: 0, capped: false },
    }, now).html;
    expect(body).toContain("2 requests wait for you.</span>");
    expect(body).toMatch(/<a href="\/audit"><strong>2<\/strong><span class="stat-label">Waiting for you<\/span><span class="stat-note">Open now<\/span><\/a>/);
    // Requests and Blocked stay last 7 days: the 10-day-old pending and blocked entries are out of that window.
    expect(body).toMatch(/<a href="\/audit"><strong>2<\/strong><span class="stat-label">Requests<\/span><span class="stat-note">Last 7 days<\/span><\/a>/);
    expect(body).toMatch(/<a href="\/audit\?kind=denials"><strong>0<\/strong><span class="stat-label">Blocked<\/span><span class="stat-note">Last 7 days<\/span><\/a>/);
  });
});
