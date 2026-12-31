import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRow } from "../src/agents.js";
import { buildApp, type App } from "../src/app.js";
import type { AuditEntry } from "../src/audit.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT, type OwnerAuth } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import type { RuleRow } from "../src/rules.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import type { HostedWebOptions } from "../src/web/hosted.js";
import { glyph } from "../src/web/html-core.js";
import { agentsPage } from "../src/web/pages/agents.js";
import { FakeApprover, makeApp, StubResolver, tempDb, testConfig } from "./helpers.js";
import { MemorySource } from "./helpers/fake-granola.js";
import { CONNECTORS, contextFor, openWorld } from "./golden/worlds.js";

const HOST = "owner.warden.example";
const CSRF = "c".repeat(43);
const TOKEN = /wdn_[A-Za-z0-9_-]{43}/;
const MCP = "https://mcp.warden.example/mcp";
/** Every address that only the hosted service has. */
const HOSTED_LINK = /\/(?:connect|account)\//;
const PAGES = ["/", "/approvals", "/rules", "/agents", "/connections", "/audit", "/settings"];

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function open(app: App = makeApp(), options: { hosted?: HostedWebOptions; mcpUrl?: string; ownerAuth?: OwnerAuth } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "warden-parity-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), chain: {} });
  cleanups.push(() => own.close());
  const ownerAuth: OwnerAuth = { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: CSRF }) };
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth, admin: own.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])), ...options });
  const get = (path: string) => handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }));
  const text = async (path: string) => (await get(path)).text();
  const post = (path: string, fields: Record<string, string> = {}) => handler(new Request(`https://${HOST}${path}`, {
    method: "POST", headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: CSRF, ...fields }).toString(),
  }));
  return { app, admin: own.admin, get, text, post };
}

/** An app with a clock that moves, so that requests have an order. */
function clocked() {
  let at = Date.now() - 3_600_000;
  const app = makeApp({}, () => new Date(at));
  return { app, tick: () => { at += 60_000; } };
}
/** A request that waits. The owner list shows only the requests of an agent that exists. */
const ask = (app: App, question: string, agent = "codex") => {
  if (!app.agents.get(agent)) app.agents.add(agent, { approvalMode: "owner" });
  return app.pending.create({
    agent, approvalMode: "owner", question, purpose: "Send flowers", taskId: null,
    items: [{ uri: "vault://pref/flowers", description: "Flowers", reason: "ask" }],
  }, 24).id;
};
const entry = (over: Partial<AuditEntry> = {}): AuditEntry => ({
  ts: new Date().toISOString(), agent: "codex", tool: "ask", question: null, purpose: null, task_id: null, jev: null, approval_path: "none", weak: false, status: "ok", request_id: null,
  items: [{ resource: "vault://pref/flowers", decision: "allow", rule: "owner", outcome: "returned" }], ...over,
});
/** A Google account with a fictional address. */
function google(app: App, id: string, status: "ok" | "needs_reconnect" = "ok") {
  app.emailAccounts.add(id, `sam@${id}.example`, "api");
  app.emailAccounts.setStatus(id, status);
  app.googleTokens.save(id, { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/drive.readonly" });
}
const between = (page: string, start: string, end: string) => { const at = page.indexOf(start); expect(at, start).toBeGreaterThan(-1); return page.slice(at, page.indexOf(end, at)); };

describe("the shell", () => {
  it("has six main links, and Settings alone in the footer group", async () => {
    const page = await open().text("/rules");
    const [main, foot] = between(page, '<nav class="side-nav"', "</nav>").split('<div class="nav-foot">') as [string, string];
    const links = (part: string) => [...part.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
    expect(main).toMatch(/<h2>Monitor<\/h2>[^]*Dashboard[^]*Approvals[^]*Activity[^]*<h2>Access<\/h2>[^]*Agents[^]*Integrations[^]*Rules/);
    expect(links(main)).toEqual(["/", "/approvals", "/audit", "/agents", "/connections", "/rules"]);
    expect(links(foot)).toEqual(["/settings"]);
    const css = readFileSync(join(import.meta.dirname, "../web/assets/app.css"), "utf8");
    expect(css).toMatch(/\.nav-foot \{[^}]*margin-top: auto/);
  });

  it("contains the hidden header and wide rules inside the table scroll area", async () => {
    const t = open();
    t.app.agents.add("codex");
    t.app.rules.setOwnerRule("codex", "vault://pref/flowers", "deny");
    const agents = await t.text("/agents");
    const rules = await t.text("/rules");
    expect(agents).toMatch(/<div class="scroll"[^>]*>\s*<table class="people">[^]*?<span class="sr">Actions<\/span>/);
    expect(rules).toMatch(/<div class="scroll"[^>]*>\s*<table class="custom">/);
    const css = readFileSync(join(import.meta.dirname, "../web/assets/app.css"), "utf8");
    expect(css).toMatch(/\.scroll \{[^}]*position: relative[^}]*overflow-x: auto/);
    expect(css).toMatch(/\.scroll table\.custom \{[^}]*min-width: 760px/);
    expect(css).not.toMatch(/\.scroll\s+\.custom\b/);
    expect(css).toMatch(/\.matrix \.connect-button,\.matrix \.info-wrap \{[^}]*vertical-align: middle/);
  });

  it("shows the pending count on each page only when a request waits", async () => {
    const t = open();
    for (const path of PAGES) expect(await t.text(path), path).not.toContain('class="badge"');
    ask(t.app, "Which flowers?");
    ask(t.app, "Which vase?");
    for (const path of PAGES) expect(await t.text(path), path).toContain('<span class="badge">2<span class="sr"> pending</span></span>');
  });

  it("a count that cannot be read does not break a page", async () => {
    const t = open();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(t.admin.approvals, "list").mockRejectedValue(new Error("secret-detail"));
    const r = await t.get("/rules");
    expect(r.status).toBe(200);
    expect(await r.text()).not.toContain("secret-detail");
  });
});

describe("owner console navigation and data", () => {
  it("uses the same queue status on both pages, and shows the latest answer without a sort control", async () => {
    const t = open();
    const answer = t.app.audit.append(entry({ tool: "owner_decision", approval_path: "owner", question: "Flowers for Sam?",
      items: [{ resource: "vault://pref/flowers", rule: "r", decision: "ask", approval: "allow_once", outcome: "approved" }] }));
    const home = await t.text("/");
    const queue = await t.text("/approvals");
    const status = between(home, '<span class="queue-state">', "</span>") + "</span>";
    expect(status).toContain("No pending requests");
    expect(queue).toContain(`<section class="panel health">${status}</section>`);
    expect(queue).not.toContain('aria-label="Sort approvals"');
    expect(queue).toContain(`href="/audit/${answer.seq}"`);
    expect(queue).toContain("Flowers for Sam?");
    expect(queue).toContain("Approved by you");
    expect(home).toContain('href="/audit?decision=approved"');
    ask(t.app, "One more?");
    expect(await t.text("/approvals")).toContain('aria-label="Sort approvals"');
    expect(await t.text("/")).toContain("1 pending request");
  });

  it("groups services, restores time order, and keeps an escaped search across views", async () => {
    const t = open();
    t.app.agents.add("codex");
    t.app.audit.append(entry({ purpose: "Find <lilies>", task_id: "one task" }));
    t.app.audit.append(entry({ task_id: "one task", tool: "search_messages", source: "email", items: [{ resource: "email:*", rule: "r", decision: "allow", outcome: "returned" }] }));
    t.app.audit.append(entry());
    const grouped = await t.text("/audit");
    expect(grouped.match(/<h2>Personal Vault<\/h2>/g)).toHaveLength(1);
    expect(grouped).toMatch(/<h2>Personal Vault<\/h2>[^]*href="\/audit\/3"[^]*href="\/audit\/1"[^]*<h2>Gmail<\/h2>[^]*href="\/audit\/2"/);
    const flat = await t.text("/audit?view=flat");
    expect(flat).toMatch(/href="\/audit\/3\?[^]*href="\/audit\/2\?[^]*href="\/audit\/1\?/);
    const search = await t.text("/audit?q=%3Clilies%3E");
    expect(search).not.toContain("<lilies>");
    expect(search).toContain('value="&#60;lilies&#62;"');
    expect(search).toContain("q=%3Clilies%3E&#38;view=flat");
    expect(search).toContain('href="/audit/1?q=%3Clilies%3E"');
    expect(search).not.toMatch(/href="\/audit\/[23]/);
    expect(await t.text("/agents")).toContain('href="/audit?agent=codex">3 requests</a>');
  });

  it("omits the session timeout when the host gives no value", async () => {
    const settings = await open(makeApp(), { hosted: { enabled: true } }).text("/settings");
    expect(settings).not.toContain("Session timeout");
  });

  it("keeps hosted account details inert and separates both exports", async () => {
    const hosted = { enabled: true, ownerEmail: "<owner>", sessionTimeout: "1 hour", signedCheckpoint: "<checkpoint>", auditExportAction: "/account/log" };
    const settings = await open(makeApp(), { hosted }).text("/settings");
    expect(settings).toContain("&#60;owner&#62;");
    expect(settings).toContain("&#60;checkpoint&#62;");
    expect(settings).toContain("1 hour");
    expect(settings).toContain('href="/account/log">Export log');
    expect(settings).toContain('href="/account/export">Export account');
    expect(() => open(makeApp(), { hosted: { ...hosted, auditExportAction: "//outside.example/log" } })).toThrow(/auditExportAction/);
  });
});

describe("live approvals", () => {
  it.each([false, true])("reads only the pending queue and agent names (hosted = %s)", async enabled => {
    const { app, tick } = clocked();
    const t = open(app, { hosted: { enabled } });
    const tail = vi.spyOn(t.admin.audit, "tail");
    const status = vi.spyOn(t.admin.connections, "status");
    const list = vi.spyOn(t.admin.approvals, "list");
    const empty = await t.text("/approvals/pending");
    expect(empty).toContain("No pending requests");
    expect(empty).not.toContain('class="badge"');
    ask(app, "First request");
    tick();
    const id = ask(app, "Second request");
    const response = await t.get("/approvals/pending");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toContain("text/html");
    const body = await response.text();
    expect(body).toContain("<main data-pending>");
    expect(body).toContain('<span class="badge">2<span class="sr"> pending</span></span>');
    expect(body).toContain("2 pending requests");
    expect(body).toContain(`action="/approvals/${id}"`);
    expect(body).toContain(`name="csrf" value="${CSRF}"`);
    expect(body).toContain('name="return_to" value="/"');
    expect(body).not.toMatch(/First request|Recent activity|healthy integration|<script/);
    expect(list.mock.calls).toEqual([[{ readOnly: true }], [{ readOnly: true }]]);
    expect(tail).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();

    expect(await t.text("/approvals")).toContain("No recent decisions.");
    expect(tail).toHaveBeenCalledExactlyOnceWith(200);
    expect(status).not.toHaveBeenCalled();
  });

  it("requires the same owner session before and after the queue read", async () => {
    const authenticate = vi.fn<OwnerAuth["authenticate"]>().mockResolvedValue(null);
    const t = open(makeApp(), { hosted: { enabled: true }, ownerAuth: { authenticate } });
    const list = vi.spyOn(t.admin.approvals, "list");
    ask(t.app, "Private request");
    expect((await t.get("/approvals/pending")).status).toBe(401);
    expect(list).not.toHaveBeenCalled();
    authenticate.mockResolvedValueOnce({ tenant: LOCAL_TENANT, user: "sam", csrf: CSRF });
    const expired = await t.get("/approvals/pending");
    expect(list).toHaveBeenCalledOnce();
    expect(expired.status).toBe(401);
    expect(await expired.text()).not.toContain("Private request");
  });
});

describe("the Dashboard", () => {
  it("shows the newest request large, with the real answers, and the decision chart", async () => {
    const { app, tick } = clocked();
    ask(app, "Which vase?");
    tick();
    const id = ask(app, "Which flowers?\nFor: Alex");
    const page = await open(app).text("/");
    const hero = between(page, '<section class="panel feature"', "</section>");
    expect(hero).toContain("<h2>Which flowers?</h2>");
    expect(hero).toContain('<p class="lines">For: Alex</p>');
    expect(hero).toContain('<p class="purpose">Send flowers</p>');
    expect(hero).toContain(`action="/approvals/${id}"`);
    expect(hero.match(/Allow once/g)).toHaveLength(1);
    expect(hero).toMatch(/Allow once<\/button>[^]*data-options[^]*<a href="\/rules\?open=add[^"]*">Always allow<\/a>/);
    expect(hero).toContain('value="deny">Deny</button>');
    expect(hero).toContain("View all 2 approvals ");
    expect(hero).toContain('class="contours" aria-hidden="true"');
    expect(page).toContain('class="panel breakdown"');
  });

  it("Needs attention: no integration, all healthy, and a broken account", async () => {
    const app = makeApp();
    const t = open(app);
    const panel = async () => between(await t.text("/"), '<div class="panel health">', "</div>");
    expect(await panel()).toContain('href="/connections"');
    expect(await panel()).toContain("0 healthy integrations");
    google(app, "home");
    expect(await panel()).toContain("3 healthy integrations");
    expect(await t.text("/")).not.toContain("needs-attention");
    google(app, "old", "needs_reconnect");
    const broken = between(await t.text("/"), '<section class="panel needs-attention"', "</section>");
    expect(broken).toContain("sam@old.example");
    expect(broken).not.toContain("sam@home.example");
    expect(broken).toContain('<a class="button small ghost" href="/connections#google-problems">Reauthenticate</a>');
    expect(broken).not.toContain("healthy");
    expect(broken).not.toContain("gold");
    ask(app, "May I read this?");
    const dashboard = await t.text("/");
    expect(dashboard).not.toContain("Connect your first integration");
    expect(dashboard).not.toContain("2 of 3 steps done");
    expect(dashboard).toContain("0 healthy integrations");
    expect(dashboard).toContain("sam@old.example");
    expect(between(dashboard, "<main", "</main>").match(/class="(?:button )?gold"/g)).toBeNull();
  });

  it("Getting started marks each finished step and goes away after the third", async () => {
    const app = makeApp();
    const t = open(app);
    const card = async () => /<section class="panel onboarding"[\s\S]*?<\/section>/.exec(await t.text("/"))?.[0];
    expect((await t.text("/")).match(/class="button gold"/g)).toBeNull();
    const first = (await card())!;
    expect(first).toContain("0 of 3 steps done");
    expect(first).toContain('class="button secondary" href="/agents?add=1">Connect an agent</a>');
    for (const id of ["gmail", "google-calendar", "google-drive", "notion", "granola", "whatsapp"]) expect(first).toContain(`href="/connections#${id}"`);
    expect(first).toContain("data-dismiss-onboarding");
    google(app, "home");
    const second = (await card())!;
    expect(second).toContain("1 of 3 steps done");
    expect(second).toContain('class="button secondary" href="/agents?add=1">Connect an agent</a>');
    app.agents.add("codex");
    expect(await card()).toContain("2 of 3 steps done");
    // The owner's own changes are not a protected call.
    app.audit.append(entry({ agent: "owner", tool: "rule_change", items: [] }));
    expect(await card()).toContain("2 of 3 steps done");
    app.audit.append(entry());
    expect(await card()).toBeUndefined();
  });
});

describe("the Approvals page", () => {
  it("sorts by age: the first request is the large card and the table has the rest", async () => {
    const { app, tick } = clocked();
    const ids = ["One?", "Two?", "Three?"].map((q) => { const id = ask(app, q); tick(); return id; });
    const t = open(app);
    const order = async (path: string) => [...(await t.text(path)).matchAll(/class="details-link" href="\/approvals\/([^"?]+)[^"]*"/g)].map((m) => m[1]);
    expect(await order("/approvals")).toEqual([...ids].reverse());
    expect(await order("/approvals?sort=oldest")).toEqual(ids);
    expect(await order("/approvals?sort=nope")).toEqual([...ids].reverse());
    expect(await t.text("/approvals?sort=oldest")).toContain('<option value="oldest" selected>');
  });

  it("one request has no table and no select-all box, and escapes its text", async () => {
    const app = makeApp();
    ask(app, "<img src=x onerror=alert(1)>\n<b>more</b>");
    const page = await open(app).text("/approvals");
    expect(page).toContain("data-request");
    expect(page).not.toContain('id="all"');
    expect(page).not.toContain("<img src=x");
    expect(page).not.toContain("<b>more</b>");
  });
});

describe("two agents with the same name show their agent ID on each page (round 12, M1)", () => {
  const BARE = /Work Bot(?! \(work[-_]bot\))/;
  function pair() {
    const { app, tick } = clocked();
    const ids = ["work-bot", "work_bot", "codex"].map((agent) => { const id = ask(app, `Question of ${agent}?`, agent); tick(); return id; });
    return { app, ids, t: open(app) };
  }

  it("Approvals: the large card, the list, the undelivered list and the detail page", async () => {
    const { app, ids, t } = pair();
    const hero = (page: string) => between(page, '<section class="panel feature"', "</section>");
    const oldest = await t.text("/approvals?sort=oldest");
    expect(hero(oldest)).toContain("Work Bot (work-bot)");
    expect(between(oldest, '<table class="data">', "</table>")).toContain("Work Bot (work_bot)");
    expect(oldest).toContain("Codex</span>");
    expect(oldest).not.toMatch(BARE);
    for (const [n, name] of ["Work Bot (work-bot)", "Work Bot (work_bot)", "Codex"].entries()) {
      const detail = await t.text(`/approvals/${ids[n]}`);
      expect(between(detail, '<div class="detail-flow">', "</div>")).toContain(`${name}</span>`);
      expect(detail).toContain(`<dt>Agent</dt><dd>${name}</dd>`);
      expect(detail).not.toMatch(BARE);
    }
    // The fictional item is not in the catalog, so the test approves it in the store.
    app.pending.answer(ids[0]!, { "vault://pref/flowers": "allow_once" });
    const undelivered = await t.text("/approvals");
    expect(between(undelivered, "Approved, not delivered yet", "</section>")).toContain("Work Bot (work-bot) · ");
    expect(undelivered).not.toMatch(BARE);
    expect(app.agents.list()).toHaveLength(3);
  });

  it("one waiting request is enough: the other agent has none", async () => {
    const app = makeApp();
    app.agents.add("work_bot");
    const id = ask(app, "Which flowers?", "work-bot");
    const t = open(app);
    for (const path of ["/", "/approvals/pending", "/approvals", `/approvals/${id}`]) {
      const page = await t.text(path);
      expect(page, path).toContain("Work Bot (work-bot)");
      expect(page, path).not.toMatch(BARE);
    }
  });

  it("Dashboard: the large card and the recent activity", async () => {
    const app = makeApp();
    ask(app, "Which flowers?", "work-bot");
    for (const agent of ["work-bot", "work_bot"]) app.audit.append(entry({ agent, items: [{ resource: "vault://pref/flowers", decision: "ask", rule: "owner", outcome: "approved" }] }));
    const page = await open(app).text("/");
    expect(between(page, '<section class="panel feature"', "</section>")).toContain("Work Bot (work-bot)</span>");
    const recent = between(page, '<ul class="recent-list">', "</ul>");
    for (const id of ["work-bot", "work_bot"]) {
      const row = recent.split("</li>").find(part => part.includes(`Work Bot (${id}) · Personal Vault`));
      expect(row).toContain("Asked for");
    }
    expect(page).not.toMatch(BARE);
  });

  it("Agents and Activity: the rows, the filter, the groups and the entry page", async () => {
    const { app, t } = pair();
    for (const agent of ["work-bot", "work-bot", "work-bot", "work-bot", "work_bot"]) app.audit.append(entry({ agent, tool: "get_messages", source: "gmail" }));
    for (const path of ["/agents", "/audit", "/audit?view=flat", "/audit?sort=oldest", "/audit/1"]) expect(await t.text(path), path).not.toMatch(BARE);
    const agents = await t.text("/agents");
    const activity = await t.text("/audit");
    for (const id of ["work-bot", "work_bot"]) {
      expect(agents).toContain(`Work Bot (${id})</span>`);
      expect(activity).toContain(`<option value="${id}">Work Bot (${id})</option>`);
    }
    expect(await t.text("/audit/1")).toMatch(/<dt>Who<\/dt><dd>Work Bot \(work[-_]bot\)<\/dd>/);
    expect(await (await t.post("/agents/rotate", { agent: "work-bot", harness: "custom", confirmed: "1" })).text()).toContain("Token for Work Bot (work-bot)");
  });

  it("the entry page keeps the agent IDs of removed agents apart", async () => {
    const app = makeApp();
    for (const agent of ["work-bot", "work_bot", "codex"]) app.audit.append(entry({ agent }));
    expect(app.agents.list()).toHaveLength(0);
    const t = open(app);
    // Each entry finds the other agent in the entries before it or after it.
    for (const [n, id] of ["work-bot", "work_bot"].entries()) {
      const page = await t.text(`/audit/${n + 1}`);
      expect(page).toContain(`<dt>Who</dt><dd>Work Bot (${id})</dd>`);
      expect(page).not.toMatch(BARE);
    }
    expect(await t.text("/audit/3")).toContain("<dt>Who</dt><dd>Codex</dd>");
  });

  it("the entry page of an old entry finds the other removed agent on both sides", async () => {
    const app = makeApp();
    for (const agent of ["work_bot", "work-bot", "work_bot"]) app.audit.append(entry({ agent }));
    app.db.transaction(() => { for (let n = 0; n < 5001; n++) app.audit.append(entry()); })();
    const t = open(app);
    for (const [n, id] of ["work_bot", "work-bot", "work_bot"].entries()) expect(await t.text(`/audit/${n + 1}`)).toContain(`<dt>Who</dt><dd>Work Bot (${id})</dd>`);
  });

  it("a name that one agent has stays short", async () => {
    const app = makeApp();
    ask(app, "Which flowers?", "work-bot");
    app.audit.append(entry({ agent: "work-bot" }));
    const t = open(app);
    for (const path of ["/", "/approvals", "/agents", "/audit"]) expect(await t.text(path), path).not.toContain("(work-bot)");
  });
});

describe("the default rules", () => {
  const cell = (page: string, label: string) => new RegExp(`<select name="decision" class="decision ([a-z]+)" aria-label="${label}"`).exec(page)?.[1];

  it("keeps the saved default in the dropdown when Gmail is unavailable", async () => {
    const t = open();
    google(t.app, "work");
    t.app.agents.add("codex");
    t.app.rules.setOwnerRule("codex", "email:*", "allow");
    t.app.emailAccounts.setStatus("work", "unavailable");
    const table = between(await t.text("/rules"), '<table class="matrix">', "</table>");
    expect(cell(table, "Gmail for Codex")).toBe("allow");
    expect(table).not.toContain('aria-label="Connect Gmail"');
  });

  it("keeps the Notion dropdowns when the connector has an error", async () => {
    const t = open();
    t.app.agents.add("codex");
    t.app.agents.add("cursor");
    vi.spyOn(t.app, "notionStatus").mockReturnValue({ state: "blocked", workspace: "Demo", tools: 1, hidden: [], changed: ["notion-fetch"], reviewedAt: null });
    const table = between(await t.text("/rules"), '<table class="matrix">', "</table>");
    expect(cell(table, "Notion for Codex")).toBeDefined();
    expect(cell(table, "Notion for Cursor")).toBeDefined();
    expect(table).not.toContain('aria-label="Connect Notion"');
  });

  it.each([["GET", 200], ["POST", 400]] as const)("claims no integration state on %s /rules if the status check fails", async (method, status) => {
    const t = open();
    t.app.agents.add("codex");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(t.admin.connections, "localStatus").mockRejectedValue(new TypeError("private detail"));
    const response = method === "GET" ? await t.get("/rules") : await t.post("/rules", { kind: "invalid" });
    expect(response.status).toBe(status);
    const section = between(await response.text(), 'aria-labelledby="defaults-title"', "</section>");
    expect(section).toContain("Warden cannot check your integrations now.");
    expect(section).toContain('href="/rules">Retry</a>');
    expect(section).not.toMatch(/<table|<select|>Connect<\/a>/);
    expect(log.mock.calls).toEqual([["[warden-web] error: TypeError"]]);
  });

  it("show the decision that Warden applies", async () => {
    const app = makeApp();
    google(app, "home");
    app.agents.add("codex");
    const t = open(app);
    let page = await t.text("/rules");
    expect(cell(page, "Gmail for Codex")).toBe("ask");
    // Without a rule, Drive is closed except for the allowed folders.
    expect(page).toContain("Folders only</option>");
    app.rules.setOwnerRule("*", "email:*", "deny");
    app.rules.setOwnerRule("codex", "email:*", "allow");
    app.rules.setOwnerRule("*", "gcal:*", "deny");
    app.rules.setOwnerRule("codex", "gcal:*", "allow");
    page = await t.text("/rules");
    // Gmail: the agent's own rule wins. Calendar: a deny for any agent wins.
    expect(cell(page, "Gmail for Codex")).toBe("allow");
    expect(cell(page, "Google Calendar for Codex")).toBe("deny");
    // The inherited option says where the decision comes from. The field has no description that stays after another choice.
    expect(page).toContain('aria-label="Google Calendar for Codex" required><option value="inherited" selected aria-label="Inherited (Deny), from any agent">Inherited (Deny)</option>');
    expect(page).not.toContain('aria-describedby="inherited-');
  });

  it("an agent can save its own Ask next to the same shared default, and the inherited option saves nothing", async () => {
    const app = makeApp();
    google(app, "home");
    app.agents.add("codex");
    app.rules.setOwnerRule("*", "email:*", "ask");
    const t = open(app);
    expect(await t.text("/rules")).toContain('<option value="inherited" selected aria-label="Inherited (Ask me), from any agent">Inherited (Ask me)</option>');
    const fields = { kind: "email-all", target: "", agent: "codex", operation: "*", note: "" };
    expect((await t.post("/rules", { ...fields, decision: "inherited" })).status).toBe(400);
    expect(await t.admin.rules.list()).toHaveLength(1);
    expect((await t.post("/rules", { ...fields, decision: "ask" })).status).toBe(303);
    expect((await t.admin.rules.list()).map((r) => [r.agent, r.decision])).toEqual([["*", "ask"], ["codex", "ask"]]);
    expect(await t.text("/rules")).not.toContain("Inherited (");
  });

  it("a cell saves a rule and changes it, with no second rule", async () => {
    const app = makeApp();
    google(app, "home");
    app.agents.add("codex");
    const t = open(app);
    const fields = { kind: "email-all", target: "", agent: "codex", operation: "*", note: "" };
    expect((await t.post("/rules", { ...fields, decision: "deny" })).status).toBe(303);
    const [rule] = await t.admin.rules.list();
    const page = await t.text("/rules");
    expect(page).toContain(`action="/rules/${rule!.id}" class="default-cell"`);
    expect((await t.post(`/rules/${rule!.id}`, { agent: "codex", operation: "*", note: "", decision: "ask" })).status).toBe(303);
    expect((await t.admin.rules.list()).map((r) => [r.agent, r.resource, r.decision])).toEqual([["codex", "email:*", "ask"]]);
  });
});

describe("the Agents page", () => {
  /** The page text of a list with one agent row for each entry, as an AdminApi of a host gives it. */
  const rows = (agents: AgentRow[], rules: RuleRow[] = []) => agentsPage(agents, rules, "c", NOW, undefined, undefined, MCP).html;
  const NOW = Date.parse("2026-12-01T12:00:00Z");
  const row = (over: Partial<AgentRow>): AgentRow => ({ id: "codex", approval_mode: "owner", chat_approval: false, prompt_wait_s: null, created_at: "2026-12-01T11:00:00Z", ...over });
  const HOST_ID = "ag_515fb3d9-8c3e-430c-b558-29742e4ed144";
  const title = (page: string) => /<div class="agent-id"><span class="who"><span class="tile"[^>]*>.*?<\/span>([^<]*)<\/span>/s.exec(page)?.[1];

  it("the title of a row is the label, else the name from the ID, and never a generated ID", () => {
    expect(title(rows([row({ id: HOST_ID, label: "ChatGPT" })]))).toBe("ChatGPT");
    expect(title(rows([row({ id: HOST_ID, label: "<b>x</b>" })]))).toBe("&#60;b&#62;x&#60;/b&#62;");
    for (const label of [undefined, "", "  "]) expect(title(rows([row({ id: HOST_ID, ...(label === undefined ? {} : { label }) })]))).toBe("Unnamed agent");
    expect(title(rows([row({ id: "claude-code" })]))).toBe("Claude Code");
    expect(rows([row({ id: HOST_ID, label: "Claude Code" })])).toContain('data-harness="claude"');
    // The ID shows one time, in the Manage panel, and in the hidden field of each form.
    expect(rows([row({ id: HOST_ID, label: "ChatGPT" })]).split(`>${HOST_ID}<`)).toHaveLength(2);
    expect(rows([row({ id: HOST_ID, label: "ChatGPT" })])).not.toContain("Ag 515fb3d9");
  });

  it("an agent row shows the status, rule count and actions", () => {
    const rule = (agent: string) => ({ agent }) as RuleRow;
    const page = rows([row({})], [rule("codex"), rule("*")]);
    const line = between(page, '<tr>\n<td><div class="agent-id">', "</tr>");
    expect(line).toContain('<span class="pill allow">Active</span>');
    expect(line).toContain('<a class="agent-rules" href="/rules">1 rule</a>');
    expect(line).toMatch(/<button type="button" data-copy="[^"]+" aria-label="Copy the MCP URL for Codex">.*Copy MCP URL<\/button>/);
    expect(line).toMatch(/<details class="overflow">[^]*More actions for Codex[^]*Copy MCP URL<\/button>[^]*>Details<\/summary>[^]*>Rotate token<\/button>[^]*>Remove agent<\/button>[^]*<\/details>/);
    expect(between(page, 'id="agent-rules-info" hidden>', "</div>")).toContain("When you revoke an agent, its rules stay");
    expect(line).toContain('<summary class="button" aria-label="Manage Codex">Details</summary>');
    expect(line).toContain('data-confirm="Revoke Codex? Its token stops at once."');
    expect(between(line, 'action="/agents/remove"', "</form>")).toContain('data-confirm-style="danger"');
    expect(between(line, 'action="/agents/rotate"', "</form>")).not.toContain('data-confirm-style="danger"');
    // The script selects this text when the browser refuses the clipboard.
    expect(line).toContain(`<div class="copy-box"><code>${MCP}</code></div>`);
    expect(rows([row({})], [rule("codex"), rule("codex")])).toContain(">2 rules</a>");
    expect(rows([row({})])).toContain(">0 rules</a>");
    expect(page).not.toMatch(/You answer in this app|Agent tokens page|>Copy<\/button><\/div><\/li>/);
    expect(page).not.toMatch(/Ask me in Warden|Approval mode|name="mode"/);
  });

  it("serves the normal Agents page for the Dashboard link without JavaScript", async () => {
    const t = open();
    const response = await t.get("/agents?add=1");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(await t.text("/agents"));
  });

  it("Add agent opens the dialog on this page, and the answer has the token and the setup on this page", async () => {
    const t = open(makeApp(), { mcpUrl: MCP });
    const page = await t.text("/agents");
    expect(page).toContain('data-open="add-agent"');
    expect(page).toContain('<dialog id="add-agent"');
    expect(page).not.toContain("/account/tokens");
    const created = await (await t.post("/agents", { id: "work-laptop", harness: "cursor" })).text();
    expect(page).toContain('class="gold" type="button" data-open="add-agent"');
    expect(created).toContain('class="gold" type="button" data-open="add-agent"');
    expect(created).toMatch(/<button type="button" class="ghost" data-copy>.*Copy token<\/button>/);
    expect(created).toContain("Token for Work Laptop</h2>");
    expect(created).toContain("Set up your client");
    expect([...created.matchAll(/data-tab="([\w-]+)"/g)].map((m) => m[1])).toEqual(["codex", "claude", "claude-desktop", "chatgpt", "cursor", "grok", "muse", "custom"]);
    expect(created).toContain('id="tab-cursor" checked>');
    expect(created).toContain('aria-current="page"');
    // Each tab has its rule in the style sheet, also the one that is not offered.
    const css = readFileSync(join(import.meta.dirname, "../web/assets/app.css"), "utf8");
    for (const key of ["claude", "claude-desktop", "codex", "chatgpt", "grok", "muse", "cursor", "vscode", "custom"]) expect(css).toContain(`.harness:has(#tab-${key}:checked) [data-tab="${key}"]`);
  });

  it("lists each agent with the MCP URL and no token prefix", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const page = await open(app, { mcpUrl: MCP }).text("/agents");
    expect(page).toContain('<h2 class="sr" id="agents-title">Connected agents</h2>');
    expect(page).toContain(`data-copy="${MCP}"`);
    expect(page).not.toContain("wdn_");
    const revoke = between(page, '<form method="post" action="/agents/remove"', "</form>");
    expect(revoke).toContain(`name="csrf" value="${CSRF}"`);
    expect(revoke).toContain('name="agent" value="codex"');
    expect(page).not.toContain(token);
    for (const action of ["rotate", "remove"]) expect(page).toContain(`action="/agents/${action}"`);
    expect(page.match(/class="setup-steps"/g)).toHaveLength(8);
  });

  it("POST /agents/rotate shows a new token one time and stops the old one", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex", { approvalMode: "owner" });
    const t = open(app);
    const r = await t.post("/agents/rotate", { agent: "codex", confirmed: "1" });
    const body = await r.text();
    expect([r.status, r.headers.get("cache-control")]).toEqual([200, "no-store"]);
    expect(body.match(new RegExp(TOKEN, "g"))).toHaveLength(1);
    expect(body).toContain('class="gold" type="button" data-open="add-agent"');
    expect(body).toMatch(/<button type="button" class="ghost" data-copy>.*Copy token<\/button>/);
    const next = TOKEN.exec(body)![0];
    expect(app.agents.verify(token)).toBeUndefined();
    expect(app.agents.verify(next)).toMatchObject({ id: "codex", approval_mode: "owner" });
    expect(await t.text("/agents")).not.toContain(next);
  });

  it("POST /agents/rotate refuses a bad ID, an unknown agent and a wrong CSRF token", async () => {
    const app = makeApp();
    const { token } = app.agents.add("codex");
    const t = open(app);
    expect((await t.post("/agents/rotate", { agent: "../x" })).status).toBe(400);
    expect((await t.post("/agents/rotate", { agent: "nobody" })).status).toBe(404);
    expect((await t.post("/agents/rotate", { agent: "codex", csrf: "wrong" })).status).toBe(403);
    expect(app.agents.verify(token)).toMatchObject({ id: "codex" });
  });
});

describe("the Activity page", () => {
  it("filters by integration and sorts by age", async () => {
    const app = makeApp();
    const mail = app.audit.append(entry({ tool: "search_messages", source: "email", items: [{ resource: "email:*", rule: "r", decision: "allow", outcome: "returned", delivered_count: 2 }] })).seq;
    const vault = app.audit.append(entry()).seq;
    const t = open(app);
    const seqs = async (query: string) => [...(await t.text(`/audit?view=flat${query}`)).matchAll(/href="\/audit\/(\d+)\?view=flat[^"]*"/g)].map((m) => Number(m[1]));
    expect(await seqs("")).toEqual([vault, mail]);
    expect(await seqs("&sort=oldest")).toEqual([mail, vault]);
    expect(await seqs("&integration=gmail")).toEqual([mail]);
    expect(await seqs("&integration=vault")).toEqual([vault]);
    expect(await seqs("&integration=nope")).toEqual([vault, mail]);
    expect(await t.text("/audit?integration=gmail")).toContain('<option value="gmail" selected>');
  });

  it("the oldest first has a next page, and no entry shows two times", async () => {
    const app = makeApp();
    for (let n = 0; n < 60; n++) app.audit.append(entry());
    const t = open(app);
    const seen: number[] = [];
    let path: string | undefined = "/audit?view=flat&limit=50&sort=oldest";
    for (let n = 0; path && n < 5; n++) {
      const page: string = await t.text(path);
      seen.push(...[...page.matchAll(/href="\/audit\/(\d+)\?[^"]*view=flat[^"]*"/g)].map((m) => Number(m[1])));
      path = /href="(\/audit\?[^"]*after=\d+[^"]*)"/.exec(page)?.[1]!.replaceAll("&#38;", "&");
    }
    expect(seen).toEqual(app.audit.tail(1000).map((row) => row.seq));
  });
});

describe("the Settings page", () => {
  it("shows the account, tool changes, audit export and keyboard shortcuts", async () => {
    const page = await open().text("/settings");
    for (const title of ["Account", "Audit log", "Account data"]) expect(page).toContain(`<h2>${title}</h2>`);
    expect(page).toContain('<h2 id="trust-title">Tool changes</h2>');
    expect(page).toContain("<summary>Keyboard shortcuts</summary>");
    expect(page).not.toContain("Notification Preferences");
    const info = between(page, 'id="trust-info" hidden>', "</div>");
    expect(info).toContain("When a trusted service changes");
    expect(info).not.toContain("approval mode");
    expect(page).toContain("The log has 0 entries.");
    for (const key of ["J", "K", "X", "Enter", "A", "D", "1", "7"]) expect(page).toContain(`<kbd>${key}</kbd>`);
    expect(page).toContain('href="/settings/audit-export?format=csv"');
  });

  it("the CSV export quotes its fields and stops a spreadsheet formula", async () => {
    const app = makeApp();
    app.audit.append(entry({ question: '=HYPERLINK("https://evil.example"),\nnext' }));
    const r = await open(app).get("/settings/audit-export?format=csv");
    expect([r.status, r.headers.get("content-type"), r.headers.get("cache-control")]).toEqual([200, "text/csv; charset=utf-8", "no-store"]);
    expect(r.headers.get("content-disposition")).toContain("warden-audit.csv");
    const body = await r.text();
    expect(body).toContain(`'=HYPERLINK(""https://evil.example"")`);
    expect(body).not.toMatch(/(^|[,"])=HYPERLINK/m);
  });
});

describe("the hosted option", () => {
  const hosted = { hosted: { enabled: true }, mcpUrl: MCP };

  it("is off by default: no page has a hosted link, also with enabled: false", async () => {
    const app = makeApp();
    google(app, "old", "needs_reconnect");
    app.agents.add("codex");
    for (const t of [open(app), open(app, { hosted: { enabled: false } })]) {
      for (const path of PAGES) {
        const page = await t.text(path);
        expect(page.match(/(?:href|action)="[^"]*"/g)!.filter((link) => HOSTED_LINK.test(link)), path).toEqual([]);
        expect(page, path).not.toContain("Self-hosted macOS only");
      }
    }
  });

  it("Integrations: each service starts at its hosted address, and WhatsApp has no Connect", async () => {
    const page = await open(makeApp(), hosted).text("/connections");
    const menu = between(page, '<tr class="svc" id="gmail">', "</tr>");
    expect(page).not.toContain("Add integration");
    expect(menu).toContain('data-open="connect-gmail" aria-haspopup="dialog" href="/connect/google/start?connector=gmail"');
    for (const link of ["/connect/google/start?connector=gmail", "/connect/google/start?connector=calendar", "/connect/google/start?connector=drive", "/connect/notion/start", "/connect/granola/start"]) {
      expect(page).toContain(`href="${link}"`);
    }
    const whatsapp = between(page, '<tr class="svc unavailable" id="whatsapp" aria-disabled="true">', "</tr>");
    expect(whatsapp).toContain("Self-hosted macOS only");
    expect(whatsapp).not.toMatch(/Connect<|<button|<form/);
    // No command for a server that the owner does not have.
    expect(page).not.toMatch(/warden (?:google|notion|granola|setup|service|trust)/);
  });

  it("a connected Notion has the hosted disconnect as a POST with the CSRF token", async () => {
    const app = makeApp();
    vi.spyOn(app, "notionStatus").mockReturnValue({ state: "ok", workspace: "Example Co", tools: 3, hidden: [], changed: [], reviewedAt: null });
    const form = between(await open(app, hosted).text("/connections"), '<form method="post" action="/connect/notion/disconnect"', "</form>");
    expect(form).toContain('<button class="danger">Disconnect</button>');
    expect(form).toContain(`name="csrf" value="${CSRF}"`);
  });

  it("Dashboard: the steps and a broken account go to the hosted addresses", async () => {
    const app = makeApp();
    const t = open(app, hosted);
    const start = between(await t.text("/"), 'id="getting-started"', "</section>");
    expect(start).toContain('href="/agents?add=1">Connect an agent</a>');
    expect(start).toContain('href="/connect/google/start?connector=gmail"');
    expect(start).toContain("WhatsApp works only with self-hosted Warden on macOS.");
    expect(start).not.toContain("whatsapp");
    google(app, "old", "needs_reconnect");
    expect(await t.text("/")).toContain('href="/connect/google/start?connector=gmail">Reauthenticate</a>');
  });

  it("Settings: passkeys, agents and the hosted export", async () => {
    const page = await open(makeApp(), hosted).text("/settings");
    for (const link of ["/account/passkeys", "/agents", "/account/export"]) expect(page).toContain(`href="${link}"`);
    expect(page).not.toContain("/settings/audit-export");
  });

  it("opens no new route", async () => {
    const t = open(makeApp(), hosted);
    for (const path of ["/account/tokens", "/account/export", "/connect/notion/start"]) expect((await t.get(path)).status, path).toBe(404);
  });

  it("has no inline script, inline style or long dash", async () => {
    const app = makeApp();
    app.agents.add("codex");
    ask(app, "Which flowers?");
    for (const t of [open(app, hosted), open(app)]) {
      for (const path of PAGES) {
        const page = await t.text(path);
        expect(page, path).not.toMatch(/<script(?![^>]*\ssrc=)|<style|\sstyle=|\son[a-z]+=/i);
        expect(page, path).not.toMatch(/[\u2013\u2014]/);
      }
    }
  });
});

it("the web sources have no long dash", () => {
  const root = join(import.meta.dirname, "..");
  const files = [...readdirSync(join(root, "src/web"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => join("src/web", f)), "src/handlers/web.ts", "web/assets/app.css", "web/assets/app.js"];
  expect(files.filter((f) => /[\u2013\u2014]/.test(readFileSync(join(root, f), "utf8")))).toEqual([]);
});

describe("the configured default of a vault item (round 13, M1)", () => {
  const WINES = "vault://preferences/wines";
  const save = (t: ReturnType<typeof open>, agent: string, decision: string, resource = WINES) => t.admin.rules.create(resource, { agent, decision, operation: "*", note: "" });

  it.each([["ask", "codex", "Codex"], ["deny", "codex", "Codex"], ["ask", "*", "any agent without its own rule"], ["deny", "*", "any agent without its own rule"]])("a %s rule for %s on a low sensitivity item", async (decision, agent, who) => {
    const app = makeApp();
    app.agents.add("codex");
    const t = open(app);
    const { id } = await save(t, agent, decision);
    const text = `This can let the default for low sensitivity details take effect for ${who} without your approval: Allow.`;
    const page = await t.text("/rules");
    expect(page).not.toContain("If you remove this rule");
    expect(/data-confirm="(Delete this rule[^"]*)"/.exec(page)![1]).toContain(text);
    expect(between(page, `action="/rules/${id}/delete"`, "</form>")).toContain('data-confirm-style="danger"');
    expect(await t.text(`/rules/${id}/edit`)).toContain(`If you change the agent: ${text}</p>`);
  });

  it("follows the settings of the owner", async () => {
    const t = open(buildApp(testConfig("defaults: { low: ask, medium: allow, high: ask }"), tempDb(), new StubResolver({})));
    await save(t, "codex", "deny");
    expect(await t.text("/rules")).not.toContain("This can let the default for low sensitivity details");
    await save(t, "codex", "deny", "vault://person/phone");
    expect(await t.text("/rules")).toContain("the default for medium sensitivity details take effect for Codex without your approval: Allow.");
  });
});

describe("core web UI", () => {
  it("keeps the names of both row menus and shows only the ellipsis icon in each summary", async () => {
    const t = open();
    t.app.agents.add("codex");
    vi.spyOn(t.app, "granolaStatus").mockReturnValue({ state: "ok" });
    const icon = glyph("ellipsis").html;
    expect(icon).toContain('<svg aria-hidden="true" class="icon ellipsis" viewBox="0 0 24 24"');
    expect(await t.text("/agents")).toContain(`<summary class="button small" aria-label="More actions for Codex">${icon}</summary>`);
    expect(await t.text("/connections")).toContain(`<summary class="button" aria-label="Actions for Granola">${icon}</summary>`);
  });

  it("uses the same desktop offset and height for the brand and page titles", async () => {
    const css = readFileSync(join(import.meta.dirname, "../web/assets/app.css"), "utf8");
    expect(css).toMatch(/#rail \{[^}]*padding: var\(--top\)/);
    expect(css).toMatch(/\.signed-in main \{[^}]*padding: var\(--top\)/);
    expect(css).toContain("#brand-row,.heading { min-height: var(--heading-height)");
    const t = open();
    for (const path of PAGES) {
      const page = await t.text(path);
      expect(page).toContain('<div class="heading between"><h1>');
      expect(between(page, '<aside id="rail">', "</aside>")).not.toMatch(/logout|sign-out|Sign out/);
      const visible = page.replace(/<dialog[\s\S]*?<\/dialog>/g, "");
      expect(visible.match(/class="gold"/g) ?? [], path).toHaveLength(["/agents", "/rules"].includes(path) ? 1 : 0);
    }
  });

  it("keeps decisions on the Dashboard and polls and pending requests in Activity", async () => {
    const t = open();
    const item = { resource: "email:*", rule: "default", decision: "ask" as const };
    const approved = entry({ tool: "owner_decision", items: [{ ...item, outcome: "approved", approval: "allow_once" }] });
    t.app.audit.append({ ...approved, ts: "2020-01-01T12:00:00Z" });
    t.app.audit.append(approved);
    t.app.audit.append(entry({ tool: "owner_decision", items: [{ ...item, outcome: "denied", approval: "deny" }] }));
    t.app.audit.append(entry({ tool: "owner_decision", withdrawal: { items: 1 }, items: [{ ...item, outcome: "denied" }] }));
    t.app.audit.append(entry({ tool: "trust", trust: { upstream: "gmail", trusted: false, by: "web" } }));
    t.app.audit.append(entry({ tool: "get_messages", source: "email", items: [{ ...item, outcome: "pending" }] }));
    for (const phase of ["intent", "receipt"] as const) t.app.audit.append({ ...approved, write: { command_id: "cmd_demo", phase } });
    for (let i = 0; i < 6; i++) t.app.audit.append({ ...approved, tool: "check_request" });
    const page = await t.text("/");
    expect(page).toContain("Approved today (UTC)</dt><dd>1");
    expect(page).toContain("Denied</dt><dd>1");
    expect(page).toContain("Total approved</dt><dd>2");
    const recent = between(page, 'class="recent-list"', "</ul>");
    expect(recent.match(/href="\/audit\/\d+"/g)).toHaveLength(5);
    expect(recent).toContain("Trust revoked");
    expect(recent).toContain("You withdrew");
    expect(recent).not.toMatch(/checked on an earlier request|wants to read/);
    const audit = await t.text("/audit?view=flat");
    expect(audit).toContain("Checked on an earlier request");
    expect(audit).toContain("Asked to read");
  });

  it("shows a client answer from check_request in Recent activity and Stats", async () => {
    const t = open();
    const { seq } = t.app.audit.append(entry({ tool: "check_request", approval_path: "elicitation",
      items: [{ resource: "email:*", rule: "default", decision: "ask", outcome: "returned", approval: "allow_once" }] }));
    const page = await t.text("/");
    expect(between(page, 'class="recent-list"', "</ul>")).toContain(`href="/audit/${seq}"`);
    expect(page).toContain("Approved today (UTC)</dt><dd>1");
    expect(page).toContain("Total approved</dt><dd>1");
  });

  it("excludes owner checks and polls without a new answer from Recent activity and Stats", async () => {
    const t = open();
    const item = { resource: "email:*", rule: "default", decision: "ask" as const };
    t.app.audit.append(entry({ tool: "check_request", approval_path: "owner",
      items: [{ ...item, outcome: "approved", approval: "allow_once" }] }));
    t.app.audit.append(entry({ tool: "check_request", approval_path: "elicitation", items: [{ ...item, outcome: "denied" }] }));
    t.app.audit.append(entry({ tool: "check_request", items: [{ ...item, outcome: "approved" }] }));
    const page = await t.text("/");
    expect(page).toContain("No major events yet.");
    expect(page).toContain("Approved today (UTC)</dt><dd>0");
    expect(page).toContain("Total approved</dt><dd>0");
    expect(page).toContain("Denied</dt><dd>0");
  });

  it("counts a rule denial while another vault item waits for the owner", async () => {
    const t = open();
    const request_id = "req_mixed";
    const item = { resource: "vault://pref/flowers", rule: "default", decision: "ask" as const };
    const { seq } = t.app.audit.append(entry({ request_id, status: "pending", approval_path: "owner", items: [
      { resource: "vault://person/phone", rule: "rule: deny", decision: "deny", outcome: "denied" },
      { ...item, outcome: "pending" },
    ] }));
    const page = await t.text("/");
    expect(page).toContain("Denied</dt><dd>1</dd>");
    expect(page).toContain("Total approved</dt><dd>0</dd>");
    expect(page).not.toContain(`href="/audit/${seq}"`);
    t.app.audit.append(entry({ request_id, tool: "owner_decision", approval_path: "owner",
      items: [{ ...item, outcome: "approved", approval: "allow_once" }] }));
    const answered = await t.text("/");
    expect(answered).toContain("Denied</dt><dd>1</dd>");
    expect(answered).toContain("Total approved</dt><dd>1</dd>");
  });

  it("excludes only the withdrawn resource of the same request on the original UTC day", async () => {
    const t = open();
    const approved = { resource: "vault://pref/flowers", rule: "default", decision: "ask", outcome: "approved", approval: "allow_once" } as const;
    const answer = entry({ tool: "owner_decision", approval_path: "owner", request_id: "req_first", items: [approved] });
    t.app.audit.append({ ...answer, ts: "2020-01-01T12:00:00Z", items: [approved, { ...approved, resource: "vault://person/phone" }] });
    t.app.audit.append({ ...answer, request_id: "req_second" });
    const withdraw = (request_id: string) => t.app.audit.append({ ...answer, request_id, status: "approval_withdrawn",
      withdrawal: { items: 1 }, items: [{ ...approved, rule: "approval withdrawn", decision: "deny", approval: "deny", outcome: "denied" }] });
    withdraw("req_first");
    const page = await t.text("/");
    expect(page).toContain("Approved today (UTC)</dt><dd>1</dd>");
    expect(page).toContain("Total approved</dt><dd>2</dd>");
    withdraw("req_second");
    const after = await t.text("/");
    expect(after).toContain("Approved today (UTC)</dt><dd>0</dd>");
    expect(after).toContain("Total approved</dt><dd>1</dd>");
    expect(after).toContain("Denied</dt><dd>0</dd>");
  });

  it.each([
    ["deny", 1], ["deny", 2], ["allow_once", 1],
  ] as const)("counts one owner answer (%s, %i resources) during a held call once for each resource", async (answer, count) => {
    const fits = { relevance: 0.95, purposeFit: 0.95 };
    const resources = ["vault://person/dob", "vault://home/address"].slice(0, count);
    const app = makeApp(Object.fromEntries(resources.map((resource) => [resource, fits])), undefined, {}, "sync_wait_seconds: 20");
    app.agents.add("codex");
    const t = open(app);
    const reply = app.warden.ask({ agent: app.agents.get("codex")!, approver: new FakeApprover("none"), signal: new AbortController().signal },
      { question: "Birthday and address?", purpose: "Fill in a fictional form" });
    const id = await vi.waitFor(() => { const found = app.owner.list()[0]?.id; expect(found).toBeDefined(); return found!; });
    app.owner.decide(id, answer);
    await reply;
    const entries = app.audit.tail(10).map((row) => row.entry).filter((e) => e.request_id === id);
    expect(entries.map((e) => [e.tool, e.items.length])).toEqual([["owner_decision", count], ["ask", count]]);
    const page = await t.text("/");
    expect(page).toContain(`Denied</dt><dd>${answer === "deny" ? count : 0}</dd>`);
    expect(page).toContain(`Total approved</dt><dd>${answer === "deny" ? 0 : count}</dd>`);
  });

  it.each(["in the held call", "in check_request"])("counts an approval that a deny rule stops before the delivery as denied only (%s)", async (where) => {
    const resource = "vault://person/dob";
    const held = where === "in the held call";
    const app = makeApp({ [resource]: { relevance: 0.95, purposeFit: 0.95 } }, undefined, {}, held ? "sync_wait_seconds: 20" : "");
    app.agents.add("codex");
    const t = open(app);
    const ctx = { agent: app.agents.get("codex")!, approver: new FakeApprover("none"), signal: new AbortController().signal };
    const reply = app.warden.ask(ctx, { question: "Birthday?", purpose: "Fill in a fictional form" });
    const id = await vi.waitFor(() => { const found = app.owner.list()[0]?.id; expect(found).toBeDefined(); return found!; });
    if (!held) await reply;
    app.owner.decide(id, "allow_once");
    app.rules.setOwnerRule("codex", resource, "deny");
    const last = held ? await reply : await app.warden.checkRequest(ctx, id);
    expect(last.items).toEqual([]);
    const page = await t.text("/");
    expect(page).toContain("Approved today (UTC)</dt><dd>0</dd>");
    expect(page).toContain("Total approved</dt><dd>0</dd>");
    expect(page).toContain("Denied</dt><dd>1</dd>");
  });

  const stat = (page: string, name: string) => Number(new RegExp(`${name}</dt><dd>(\\d+)</dd>`).exec(page)![1]);
  const heldCtx = (app: App) => ({ agent: app.agents.get("codex")!, approver: new FakeApprover("none"), signal: new AbortController().signal });
  const waitingRequest = (app: App) => vi.waitFor(() => { const found = app.owner.list()[0]?.id; expect(found).toBeDefined(); return found!; });

  it.each([
    ["meetings", "in the held call", 3], ["meetings", "in check_request", 1],
    ["folders", "in the held call", 2], ["folders", "in check_request", 1],
  ] as const)("Granola %s: an approval of the list that a deny rule stops is not approved (%s)", async (what, where, denials) => {
    const held = where === "in the held call";
    const app = makeApp({}, undefined, { granolaSource: new MemorySource() }, held ? "sync_wait_seconds: 20" : "");
    app.agents.add("codex");
    const t = open(app);
    const ctx = heldCtx(app);
    const reply = what === "meetings" ? app.granola.listMeetings(ctx, { limit: 20, purpose: "Plan" }) : app.granola.listFolders(ctx, { purpose: "Plan" });
    const id = await waitingRequest(app);
    if (!held) await reply;
    // No await between the two: the held call must find the rule at its delivery.
    app.owner.decide(id, "allow_once");
    app.rules.setOwnerRule("codex", "granola:*", "deny");
    const last = held ? await reply : await app.granola.resume(ctx, id);
    expect([last.meetings, last.folders]).toEqual([[], []]);
    const page = await t.text("/");
    expect(stat(page, "Total approved")).toBe(0);
    expect(page).toContain("Approved today (UTC)</dt><dd>0</dd>");
    expect(stat(page, "Denied")).toBe(denials);
  });

  it("Granola: a delivered list stays approved when only some meetings are denied, and after a later deny rule", async () => {
    const app = makeApp({}, undefined, { granolaSource: new MemorySource() }, "sync_wait_seconds: 20");
    app.agents.add("codex");
    app.rules.setOwnerRule("codex", "granola:meeting:m-board-3", "deny");
    const t = open(app);
    const ctx = heldCtx(app);
    const reply = app.granola.listMeetings(ctx, { limit: 20, purpose: "Plan" });
    const id = await waitingRequest(app);
    app.owner.decide(id, "allow_once");
    expect((await reply).meetings).toHaveLength(2);
    const counts = async () => { const page = await t.text("/"); return [stat(page, "Total approved"), stat(page, "Denied")]; };
    expect(await counts()).toEqual([1, 1]);
    app.rules.setOwnerRule("codex", "granola:*", "deny");
    await app.granola.resume(ctx, id);
    expect(await counts()).toEqual([1, 1]);
  });

  it.each(CONNECTORS)("a withdrawal before the held call resumes is no approval and no denial (%s)", async (connector) => {
    const world = await openWorld(connector, "sync_wait_seconds: 20");
    const t = open(world.app);
    const reply = world.read({ ...contextFor(world, new FakeApprover("elicitation", () => new Promise(() => undefined))), signal: new AbortController().signal } as never);
    const id = await waitingRequest(world.app);
    world.app.owner.decide(id, "allow_once");
    world.app.owner.withdraw(id);
    expect(world.hasData(await reply as never)).toBe(false);
    expect(world.app.audit.tail(1)[0]!.entry).toMatchObject({ request_id: id });
    expect(world.app.audit.tail(1)[0]!.entry.tool).not.toBe("owner_decision");
    const page = await t.text("/");
    expect(stat(page, "Total approved")).toBe(0);
    expect(stat(page, "Denied")).toBe(0);
  });

  it("keeps a delivered approval as approved when a later deny rule refuses a new check", async () => {
    const t = open();
    const item = { resource: "granola:meeting:m1", rule: "default", decision: "ask" } as const;
    const request = entry({ request_id: "req_given", approval_path: "owner" });
    t.app.audit.append({ ...request, tool: "owner_decision", items: [{ ...item, outcome: "approved", approval: "allow_once" }] });
    t.app.audit.append({ ...request, tool: "check_request", items: [{ ...item, outcome: "returned" }] });
    t.app.audit.append({ ...request, tool: "check_request", items: [{ ...item, rule: "rule: deny", decision: "deny", outcome: "denied" }] });
    const page = await t.text("/");
    expect(page).toContain("Total approved</dt><dd>1</dd>");
    expect(page).toContain("Denied</dt><dd>0</dd>");
  });

  it("counts an approval once, on the day of the answer, when the call did not deliver it", async () => {
    const t = open();
    const item = { resource: "email:*", rule: "default", decision: "ask", outcome: "approved" } as const;
    const answer = entry({ tool: "owner_decision", approval_path: "owner", request_id: "req_held", items: [{ ...item, approval: "allow_once" }] });
    t.app.audit.append({ ...answer, ts: "2020-01-01T23:59:59Z" });
    t.app.audit.append({ ...answer, tool: "search_messages", items: [item] });
    const page = await t.text("/");
    expect(page).toContain("Approved today (UTC)</dt><dd>0</dd>");
    expect(page).toContain("Total approved</dt><dd>1</dd>");
  });

  it("counts each approval and denial in a partial answer", async () => {
    const t = open();
    const item = { rule: "default", decision: "ask" as const };
    t.app.audit.append(entry({ tool: "owner_decision", approval_path: "owner", items: [
      { ...item, resource: "email:*", outcome: "approved", approval: "allow_once" },
      { ...item, resource: "gcal:*", outcome: "approved", approval: "allow_once" },
      { ...item, resource: "gdrive:*", outcome: "denied", approval: "deny" },
    ] }));
    const page = await t.text("/");
    expect(page).toContain("Approved today (UTC)</dt><dd>2");
    expect(page).toContain("Total approved</dt><dd>2");
    expect(page).toContain("Denied</dt><dd>1");
  });

  it("counts items in full and partial answers in Stats", async () => {
    const t = open();
    const resources = ["email:*", "gcal:*", "gdrive:*"];
    const answer = (approved: number) => t.app.audit.append(entry({
      tool: "owner_decision", approval_path: "owner",
      items: resources.map((resource, index) => ({
        resource, rule: "default", decision: "ask",
        outcome: index < approved ? "approved" : "denied", approval: index < approved ? "allow_once" : "deny",
      })),
    }));
    answer(3);
    answer(2);
    const page = await t.text("/");
    expect(page).toContain("Approved today (UTC)</dt><dd>5</dd>");
    expect(page).toContain("Total approved</dt><dd>5</dd>");
    expect(page).toContain("Denied</dt><dd>1</dd>");
    answer(0);
    expect(await t.text("/")).toContain("Denied</dt><dd>4</dd>");
  });

  it("lists connected defaults first and gives each other service one Connect link", async () => {
    const t = open();
    t.app.agents.add("codex");
    t.app.agents.add("cursor");
    vi.spyOn(t.app, "notionStatus").mockReturnValue({ state: "ok", workspace: "Demo", tools: 1, hidden: [], changed: [], reviewedAt: null });
    t.app.rules.setOwnerRule("codex", "gdrive:folder:fldFinance", "allow");
    const page = await t.text("/rules");
    const table = between(page, '<table class="matrix">', "</table>");
    expect(table.indexOf("Notion")).toBeLessThan(table.indexOf("Gmail"));
    expect(table.match(/class="default-cell"/g)).toHaveLength(2);
    expect(table.match(/<td colspan="2"><a [^>]+><svg [^>]+><path [^>]+><\/svg>Connect<\/a>/g)).toHaveLength(7);
    expect(table).not.toContain("Gmail for Codex");
    expect(page).toContain('<table class="matrix drive-table">');
    for (const id of ["defaults", "custom", "drive", "drive-full"]) {
      expect(page).toContain(`aria-expanded="false" aria-controls="${id}-info">i</button>`);
      expect(page).toContain(`class="info-panel" tabindex="0" id="${id}-info" hidden>`);
    }
    const connections = await t.text("/connections");
    const row = between(connections, '<tr class="svc" id="notion">', "</tr>");
    expect(row).toMatch(/class="svc-menu"[^]*href="\/rules\?connector=notion"/);
    expect(connections).not.toContain('id="trust-info"');
    expect(await t.text("/settings")).toContain('class="info-panel" tabindex="0" id="trust-info" hidden>');
    const menu = between(connections, '<tr class="svc" id="gmail">', "</tr>");
    expect(menu).toContain('data-open="connect-gmail" aria-haspopup="dialog" href="#connect-gmail"');
  });

  it("shows inactive names only when the host still knows them", () => {
    const inactive = [{ id: "old", label: "Old <agent>" }];
    const page = agentsPage([], [], CSRF, 0, undefined, undefined, MCP, inactive).html;
    expect(page).toContain("Expired and revoked");
    expect(page).toContain("Old &#60;agent&#62;");
    expect(page).not.toMatch(/wdn_|\/agents\/remove|<agent>/);
    expect(agentsPage(null, [], CSRF, 0, undefined, undefined, MCP, inactive).html).not.toContain("Expired and revoked");
  });

  it("names all Activity filters, marks the active view and omits the verification footer", async () => {
    const t = open();
    for (const [path, label] of [["/audit", "Grouped"], ["/audit?view=flat", "Every entry"]] as const) {
      const page = await t.text(path);
      const filters = between(page, '<form method="get" action="/audit" class="filters" role="search">', "</form>");
      expect(filters).toContain('type="search" name="q"');
      expect(filters.match(/<select [^>]*aria-label=/g)).toHaveLength(6);
      expect(filters).not.toMatch(/<label>(Agent|Integration|Decision or status|Sort by)/);
      const row = filters.slice(0, filters.indexOf("<details"));
      expect([...row.matchAll(/<select name="([^"]+)"[^>]*data-autosubmit>/g)].map((m) => m[1])).toEqual(["agent", "integration", "decision", "sort"]);
      expect(filters).toContain(`<details class="more-filters"><summary class="button">${glyph("rules").html}More filters</summary><div class="menu-panel">`);
      const menu = between(filters, '<div class="menu-panel">', "</details>");
      expect(menu).toContain('<label>Kind of entry <select name="kind" aria-label="Kind of entry" data-autosubmit>');
      expect(menu).toContain('<label>Entries on a page <select name="limit" aria-label="Entries on a page" data-autosubmit>');
      expect(filters).toContain('<button class="no-script">Show</button>');
      expect(between(page, '<nav class="view-switch"', "</nav>")).toContain(`aria-current="page">${label}</a>`);
      expect(page).not.toMatch(/Everything your agents did|Last verified at/);
    }
  });

  it("counts active filters in the closed Activity menu", async () => {
    const t = open();
    for (const [query, count] of [["kind=rules", 1], ["limit=50", 1], ["kind=rules&limit=50", 2]] as const) {
      const page = await t.text(`/audit?view=flat&${query}`);
      const menu = between(page, '<details class="more-filters">', "</details>");
      expect(menu).toContain(`More filters<span class="badge">${count}<span class="sr"> on</span></span></summary>`);
      if (query.includes("kind=")) expect(menu).toContain('<option value="rules" selected>Rule changes</option>');
      if (query.includes("limit=")) expect(menu).toContain("<option selected>50</option>");
    }
  });
});

describe("page titles and return links", () => {
  it("places notices after the title and puts the Back link in the detail header", async () => {
    const t = open();
    const id = ask(t.app, "Which vase?");
    const seq = t.app.audit.append(entry()).seq;
    const rule = t.app.rules.setOwnerRule("codex", "email:*", "ask");
    expect(await (await t.post("/settings/verify-audit", {})).text()).toMatch(/<h1>Settings<\/h1>[^]*class="flash ok"/);
    expect(await t.text("/approvals?ok=approved")).toMatch(/<h1>Approvals<\/h1>[^]*data-toast/);
    for (const path of [`/approvals/${id}`, `/audit/${seq}`, `/rules/${rule.id}/edit`]) {
      expect(await t.text(path)).toMatch(/class="heading between detail-heading"><h1>[^<]+<\/h1><a href="/);
    }
  });

  it.each(["view=flat&sort=oldest&after=1", "view=grouped&before=4"])("preserves the Activity page with %s", async (cursor) => {
    const t = open();
    t.app.audit.append(entry());
    const seq = t.app.audit.append(entry()).seq;
    const query = `agent=codex&integration=vault&decision=allow&kind=all&limit=50&${cursor}`;
    const encoded = query.replaceAll("&", "&#38;");
    expect(await t.text(`/audit?${query}`)).toContain(`href="/audit/${seq}?${encoded}"`);
    expect(await t.text(`/audit/${seq}?${query}`)).toContain(`href="/audit?${encoded}">← Back to activity`);
  });

  it("uses the heading scale, small controls and one row of filters at desktop widths", () => {
    const css = readFileSync(join(import.meta.dirname, "../web/assets/app.css"), "utf8");
    for (const [level, size, weight] of [[1, 30, 740], [2, 20, 700], [3, 16, 680]]) {
      expect(css).toMatch(new RegExp(`h${level} \\{ font-size: ${size}px;[^}]*font-weight: ${weight}`));
    }
    expect(css).toContain(".button.small { min-height: 31px; font-size: 12px");
    expect(css).toMatch(/@media \(min-width: 900px\) and \(max-width: 1240px\) \{\s*form.filters \{ grid-template-columns: (minmax\([^)]+\) ){5}auto/);
  });
});

it("keeps a short queue row with one direct answer and a menu for the other actions", async () => {
  const { app, tick } = clocked();
  ask(app, "Which flowers?");
  tick();
  ask(app, "Newer");
  const page = await open(app).text("/approvals");
  const row = between(page, "<tbody>", "</tbody>");
  expect(row).toContain("Flowers · Send flowers");
  expect(row).not.toContain("data-deny-only");
  expect(row).not.toContain("gold");
  expect(row.match(/Allow once/g)).toHaveLength(1);
  expect(row).toMatch(/Allow once<\/button><details class="overflow">[^]*>Details [^]*Always allow[^]*>Deny<\/button><\/div><\/details>/);
  expect(page).toMatch(/id="selection"[^]*class="quiet" name="decision" value="allow_once"/);
});

it("clips queue text only when the owner must open Details", async () => {
  const { app, tick } = clocked();
  ask(app, "X".repeat(101));
  tick();
  ask(app, "X".repeat(100) + "\n" + "Y".repeat(135));
  tick();
  ask(app, "Newer");
  const rows = between(await open(app).text("/approvals"), "<tbody>", "</tbody>");
  const [direct, gated] = rows.split("</tr>");
  expect(direct).toContain("Allow once");
  expect(direct).toContain("Y".repeat(135) + " · Flowers · Send flowers");
  expect(direct).not.toContain("review-required");
  expect(gated).toContain('class="request review-required"');
  expect(gated).toContain("data-deny-only");
  expect(gated).not.toContain("Allow once");

  const css = readFileSync(join(import.meta.dirname, "../web/assets/app.css"), "utf8");
  expect(css).toMatch(/\.request\.review-required :is\(\.request-title,\.lines\) \{[^}]*text-overflow: ellipsis/);
  expect(css).not.toMatch(/\.request :is\(\.request-title,\.lines\) \{[^}]*(nowrap|hidden|ellipsis)/);
});

it.each([
  { reason: "several vault items", descriptions: ["Favorite flowers", "Passport number", "Tax number"] },
  { reason: "a cut title", question: "x".repeat(101) },
  { reason: "a cut description", descriptions: ["x".repeat(161)] },
  { reason: "a cut purpose", purpose: "x".repeat(151) },
  { reason: "a long request", question: "Read this?\n" + "x".repeat(2000), purpose: "x".repeat(2000),
    descriptions: Array.from({ length: 5 }, (_, i) => `Item ${i} ${"x".repeat(2000)}`) },
])("requires Details and refuses bulk Allow once for $reason", async ({ question = "Read this?", purpose = "Send flowers", descriptions = ["Flowers"] }) => {
  const { app, tick } = clocked();
  app.agents.add("codex", { approvalMode: "owner" });
  const id = app.pending.create({
    agent: "codex", approvalMode: "owner", question, purpose, taskId: null,
    items: descriptions.map((description, i) => ({ uri: `vault://pref/item${i}`, description, reason: "ask" })),
  }, 24).id;
  tick();
  ask(app, "Newer");
  const t = open(app);
  const row = between(await t.text("/approvals"), "<tbody>", "</tbody>");
  expect(row).toContain(`value="${id}" aria-label="Select ${id}" data-deny-only`);
  expect(between(row, '<form method="post"', '<details class="overflow">')).toContain(`class="details-link" href="/approvals/${id}">Details`);
  expect(row).not.toContain('value="allow_once"');
  expect(row).toContain('value="deny"');
  expect(row).not.toContain("x".repeat(161));
  if (descriptions.length > 1) {
    expect(row).toContain(`${descriptions.length} items`);
    expect(row).toContain(descriptions.length === 3 ? "Favorite flowers · Send flowers" : "Item 0");
  } else {
    expect(row).toContain("…");
  }
  const card = between(await t.text("/approvals?sort=oldest"), '<section class="panel feature"', "</section>");
  expect(card).toContain(`value="${id}" aria-label="Select ${id}" data-deny-only`);
  const result = await t.post("/approvals/bulk", { decision: "allow_once", request: id });
  expect(result.status).toBe(409);
  expect(await result.text()).toContain("Open Details");
  expect((await t.admin.approvals.show(id)).items.map((item) => item.state)).toEqual(descriptions.map(() => "pending"));
  const detail = await t.text(`/approvals/${id}`);
  for (const description of descriptions) expect(detail).toContain(description);
  expect(detail).toContain(purpose);
  expect(detail).toContain('value="allow_once"');
});

it("gives a legacy approval a plain label", async () => {
  const t = open();
  const id = ask(t.app, "Which vase?");
  t.app.db.prepare("UPDATE pending_items SET state = 'approved_always' WHERE request_id = ?").run(id);
  const detail = await t.text(`/approvals/${id}`);
  expect(detail).toContain("Always approved");
  expect(detail).not.toContain("approved_always");
});

it("uses warning banners after a partial answer or a denial by a rule", async () => {
  const t = open();
  const id = ask(t.app, "Which vase?");
  t.app.rules.setOwnerRule("codex", "vault://pref/flowers", "deny");
  const result = await t.post("/approvals/bulk", { decision: "allow_once", request: id });
  expect(result.headers.get("location")).toBe("/approvals?ok=bulk-denied");
  for (const outcome of ["mixed", "deny-rule", "bulk-partial", "bulk-denied"]) {
    expect(await t.text(`/approvals?ok=${outcome}`)).toContain('class="flash warn"');
  }
  expect(await t.text("/approvals?ok=bulk-decided")).toContain('class="flash ok"');
});
