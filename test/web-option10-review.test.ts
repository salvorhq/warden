import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.js";
import type { AuditEntry, AuditItem } from "../src/audit.js";
import { localMcpUrl } from "../src/cli/web.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT, type OwnerAuth } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import type { RuleRow } from "../src/rules.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { activityTag, headline, itemDecisionText } from "../src/web/activity.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import type { HostedWebOptions } from "../src/web/hosted.js";
import { AUDIT_DECISIONS, matchesDecision, type AuditDecision } from "../src/web/pages/audit.js";
import { driveDecision, fullDriveAccess } from "../src/web/pages/rules.js";
import { serviceOfEntry, serviceOfRequest } from "../src/web/services.js";
import { makeApp, testConfig } from "./helpers.js";

/** Review round 1 of the Option 10 v2 pages. Fictional data only. */

const HOST = "owner.warden.example";
const CSRF = "c".repeat(43);
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function open(app: App = makeApp(), options: { hosted?: HostedWebOptions; mcpUrl?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "warden-review-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), chain: {} });
  cleanups.push(() => own.close());
  const ownerAuth: OwnerAuth = { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: CSRF }) };
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth, admin: own.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])), ...options });
  const text = async (path: string) => (await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }))).text();
  const post = (path: string, fields: Record<string, string> = {}) => handler(new Request(`https://${HOST}${path}`, {
    method: "POST", headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: CSRF, ...fields }).toString(),
  }));
  return { app, text, post };
}
const FLOWERS = { uri: "vault://pref/flowers", description: "Flowers", reason: "ask" };
const VASE = { uri: "vault://pref/vase", description: "Vase", reason: "ask" };
const ask = (app: App, items = [FLOWERS]) => {
  if (!app.agents.get("codex")) app.agents.add("codex", { approvalMode: "owner" });
  return app.pending.create({ agent: "codex", approvalMode: "owner", question: "Which flowers?", purpose: "Send flowers", taskId: null, items }, 24).id;
};
const entry = (item: Partial<AuditItem>, over: Partial<AuditEntry> = {}): AuditEntry => ({
  ts: new Date().toISOString(), agent: "codex", tool: "owner_decision", question: null, purpose: null, task_id: null, jev: null, approval_path: "owner", weak: false,
  status: "decision_recorded", request_id: null, items: [{ resource: "vault://pref/flowers", decision: "ask", rule: "owner approval", outcome: "denied", ...item }], ...over,
});
const between = (page: string, start: string, end: string) => { const at = page.indexOf(start); expect(at, start).toBeGreaterThan(-1); return page.slice(at, page.indexOf(end, at)); };

describe("who decided (M1, M2)", () => {
  const filters = (e: AuditEntry) => (Object.keys(AUDIT_DECISIONS) as AuditDecision[]).filter((d) => matchesDecision(e, d));
  const cases: Array<[string, AuditEntry, string, AuditDecision[]]> = [
    ["the owner denies a query request, which records decision deny", entry({ decision: "deny", rule: "query approval", approval: "deny" }), "Denied by you", ["ask", "refused"]],
    ["the owner denies an item", entry({ approval: "deny" }), "Denied by you", ["ask", "refused"]],
    ["a rule denies a call", entry({ decision: "deny", rule: "rule: deny (owner-all)" }, { tool: "ask" }), "Denied by rule", ["deny"]],
    ["a rule overrides an approval of a query", entry({ decision: "deny", rule: "query approval", approval: "deny", ignored_answer: "allow_once" }), "Denied by rule", ["ask", "deny"]],
    ["a rule overrides an approval of a vault item", entry({ decision: "deny", rule: "rule: deny (owner-all)", approval: "deny" }), "Denied by rule", ["ask", "deny"]],
    ["a rule overrides an approval of a Notion page", entry({ rule: "rule: deny (current rule)", approval: "deny" }), "Denied by rule", ["ask", "deny"]],
    ["the item is gone", entry({ decision: "deny", rule: "resource unavailable", approval: "deny" }), "Denied", ["ask", "denied"]],
    ["a later check finds a denied request", entry({}, { tool: "check_request" }), "Denied", ["ask", "denied"]],
    ["the owner approves", entry({ approval: "allow_once", outcome: "approved" }), "Approved by you", ["ask", "approved"]],
    ["a rule allows", entry({ decision: "allow", rule: "rule: allow (owner-all)", outcome: "returned" }, { tool: "ask" }), "Allowed by rule", ["allow"]],
    ["the owner withdraws", entry({ decision: "deny", rule: "approval withdrawn", approval: "deny" }, { withdrawal: { items: 1 } }), "Withdrawn by you", ["ask", "withdrawn"]],
  ];
  it.each(cases)("%s", (_name, e, label, expected) => {
    expect(activityTag(e)?.text).toBe(label);
    expect(filters(e)).toEqual(expected);
  });

  it("the sentence and the item text name the same decider as the label", () => {
    const say = (item: Partial<AuditItem>) => { const e = entry(item); return [headline(e), itemDecisionText(e.items[0]!)]; };
    expect(say({ decision: "deny", rule: "query approval", approval: "deny" })).toEqual(["You denied a request from Codex", "You denied it"]);
    expect(say({ rule: "rule: deny (current rule)", approval: "deny" })).toEqual(["Your rules denied a request from Codex", "Your rules block it"]);
    expect(say({ decision: "deny", rule: "resource unavailable", approval: "deny" })).toEqual(["A request from Codex was denied", "It is no longer available"]);
  });

  it("a real approval that a new deny rule overrides is never the owner's denial", async () => {
    const app = makeApp();
    const uri = "vault://person/dob";
    const id = ask(app, [{ uri, description: "Item", reason: "ask" }]);
    app.rules.setOwnerRule("codex", uri, "deny");
    const t = open(app);
    expect((await t.post(`/approvals/${id}`, { decision: "allow_once" })).headers.get("location")).toBe("/approvals?ok=deny-rule");
    const seq = app.audit.tail(1)[0]!.seq;
    const listed = async (decision: string) => (await t.text(`/audit?view=flat&decision=${decision}`)).includes(`href="/audit/${seq}?view=flat&#38;decision=${decision}"`);
    expect([await listed("deny"), await listed("refused")]).toEqual([true, false]);
    const page = await t.text(`/audit/${seq}`);
    expect(page).toContain("Denied by rule");
    expect(page).not.toMatch(/Denied by you|You denied/);
  });
});

describe("Google Drive access from the effective rules (M3)", () => {
  let n = 0;
  const rule = (agent: string, resource: string, decision: RuleRow["decision"], operation: RuleRow["operation"] = "*"): RuleRow =>
    ({ id: ++n, agent, resource, operation, decision, source: "owner", created_at: "2026-10-01T00:00:00Z", created_by_request: null, note: null });
  const FOLDER = "gdrive:folder:fldFinance";

  it.each(["allow", "ask", "deny"] as const)("%s on all of Drive, and on one folder", (decision) => {
    expect(fullDriveAccess([rule("codex", "gdrive:*", decision)], ["codex"])).toBe(decision);
    expect(driveDecision([rule("codex", "gdrive:*", decision)], "claude-code")).toBeNull();
    expect(driveDecision([rule("*", FOLDER, decision)], "codex", FOLDER)).toBe(decision);
  });

  it("follows the order of DrivePolicy", () => {
    expect(fullDriveAccess([], ["codex"])).toBeNull();
    // A folder rule gives no access to the rest of Drive.
    expect(fullDriveAccess([rule("codex", FOLDER, "allow")], ["codex"])).toBeNull();
    // A deny for any agent wins over the agent's own allow.
    expect(fullDriveAccess([rule("codex", "gdrive:*", "allow"), rule("*", "gdrive:*", "deny")], ["codex"])).toBe("deny");
    expect(driveDecision([rule("codex", FOLDER, "allow"), rule("*", "gdrive:*", "deny")], "codex", FOLDER)).toBe("deny");
    // The agent's own ask wins over the allow for any agent.
    expect(driveDecision([rule("codex", "gdrive:*", "ask"), rule("*", "gdrive:*", "allow")], "codex")).toBe("ask");
    // A rule for one kind of request is access too.
    expect(fullDriveAccess([rule("codex", "gdrive:*", "ask", "read")], ["codex"])).toBe("ask");
  });

  it("the page shows an ask folder, and an allowed folder that another rule blocks", async () => {
    const app = makeApp();
    app.rules.setOwnerRule("codex", FOLDER, "ask");
    const t = open(app);
    expect(await t.text("/rules")).toContain("Codex can use a Drive folder, and the folders inside it, only when you approve the request.");
    app.rules.setOwnerRule("codex", FOLDER, "allow");
    app.rules.setOwnerRule("*", "gdrive:*", "deny");
    expect(await t.text("/rules")).toContain("Codex can use a Drive folder, and the folders inside it. Another rule blocks this now.");
  });
});

describe("the MCP address (M4)", () => {
  it("is the TCP address only when Warden listens on TCP", async () => {
    const config = testConfig();
    expect(localMcpUrl(config)).toBe(`http://127.0.0.1:${config.port}/mcp`);
    expect(localMcpUrl(testConfig("mcp:\n  socket_path: /tmp/warden-example.sock\n"))).toBeUndefined();
    const app = makeApp();
    app.agents.add("codex");
    const page = await open(app).text("/agents");
    expect(page).toContain("mcp.socket_path");
    expect(page).toContain('data-copy="&#60;warden-mcp-url&#62;"');
  });
});

it("a message query with an unknown source belongs to Warden (m1)", () => {
  const request = (description: string) => serviceOfRequest({ items: [{ resource: "warden://request/messages", description, reason: "ask", state: "pending", count: null }] });
  expect([request("Email query"), request("WhatsApp query"), request("Query")]).toEqual(["gmail", "whatsapp", "warden"]);
  const expired = (resource: string, over: Partial<AuditEntry> = {}) => serviceOfEntry(entry({ resource, outcome: "expired" }, { tool: "request_expired", ...over }));
  expect([expired("warden://request/messages"), expired("warden://request/messages", { source: "email" }), expired("warden://request/calendar"), expired("vault://pref/flowers"), expired("person_dob")])
    .toEqual(["warden", "gmail", "google-calendar", "vault", "vault"]);
});

describe("the Approvals pages (m2, m3, m4, n2)", () => {
  it("keeps the oldest first through the forms, the details and the redirects", async () => {
    const app = makeApp();
    const ids = [ask(app), ask(app), ask(app), ask(app)];
    const t = open(app);
    const field = '<input type="hidden" name="sort" value="oldest">';
    const list = await t.text("/approvals?sort=oldest");
    // Four answer forms and the bulk form.
    expect(list.split(field)).toHaveLength(6);
    expect(list).toContain(`href="/approvals/${ids[0]}?sort=oldest"`);
    const details = await t.text(`/approvals/${ids[0]}?sort=oldest`);
    expect(details).toContain(field);
    expect(details).toContain('href="/approvals?sort=oldest">← All approvals');
    for (const path of ["/approvals", `/approvals/${ids[0]}`]) expect(await t.text(path)).not.toContain(field);
    const go = async (path: string, fields: Record<string, string>) => (await t.post(path, fields)).headers.get("location");
    const sort = "oldest";
    expect(await go(`/approvals/${ids[0]}`, { decision: "deny", sort })).toBe("/approvals?ok=denied&sort=oldest");
    expect(await go("/approvals/bulk", { decision: "deny", request: ids[1]!, sort })).toBe("/approvals?ok=bulk-decided&sort=oldest");
    expect(await go(`/approvals/${ids[2]}`, { decision: "deny", sort: "https://evil.example" })).toBe("/approvals?ok=denied");
    // A refusal shows the list in the same order.
    const refused = await t.post(`/approvals/${ids[0]}`, { decision: "deny", sort });
    expect([refused.status, (await refused.text()).includes('<option value="oldest" selected>')]).toEqual([409, true]);
    app.pending.answer(ids[3]!, { [FLOWERS.uri]: "allow_once" });
    expect(await t.text("/approvals?sort=oldest")).toMatch(new RegExp(`/approvals/${ids[3]}/withdraw"[^>]*>[\\s\\S]*?${field}`));
    const version = /name="version" value="([^"]+)"/.exec(await t.text(`/approvals/${ids[3]}`))![1]!;
    expect(await go(`/approvals/${ids[3]}/withdraw`, { sort, confirmed: "1", version })).toBe("/approvals?ok=withdrawn&sort=oldest");
  });

  it("the large card counts the items of the request, and one request has no View all", async () => {
    const one = makeApp();
    ask(one);
    const single = await open(one).text("/");
    expect(single).not.toContain("This approval covers");
    expect(single).toContain('href="/approvals">View approval ');
    const two = makeApp();
    ask(two, [FLOWERS, VASE]);
    for (const path of ["/", "/approvals"]) expect(await open(two).text(path)).toContain("This approval covers 2 items.");
  });

  it("Getting started says where an approval shows", async () => {
    expect(await open().text("/")).toContain("The request shows on this Dashboard. A client that supports forms also asks you there.");
  });
});

it("a rotation keeps the client that the owner chooses for a custom agent ID (m5)", async () => {
  const app = makeApp();
  app.agents.add("work-laptop");
  app.agents.add("codex");
  const t = open(app);
  const page = await t.text("/agents");
  expect(page).toContain('aria-label="Client of Work Laptop"');
  expect(page).not.toContain('aria-label="Client of Codex"');
  const setup = async (fields: Record<string, string>) => / checked><label for="tab-\w+">([^<]+)</.exec(await (await t.post("/agents/rotate", { ...fields, confirmed: "1" })).text())?.[1];
  expect(await setup({ agent: "work-laptop", harness: "claude" })).toBe("Claude Code");
  expect(await setup({ agent: "work-laptop" })).toBe("Custom");
  expect(await setup({ agent: "work-laptop", harness: "nope" })).toBe("Custom");
  expect(await setup({ agent: "codex" })).toBe("Codex");
});

describe("the hosted pages (m8, sign-out, Google disconnect)", () => {
  function google(app: App, status: "ok" | "needs_reconnect" | "unavailable") {
    app.emailAccounts.add("home", "sam@home.example", "api");
    app.emailAccounts.setStatus("home", status);
    app.googleTokens.save("home", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope: "https://www.googleapis.com/auth/gmail.readonly" });
  }

  it("offers Reauthenticate only for a lost sign-in", async () => {
    const lost = makeApp();
    google(lost, "needs_reconnect");
    const signIn = open(lost, { hosted: { enabled: true } });
    const signInPage = await signIn.text("/connections");
    expect(between(signInPage, 'id="google-details"', "</dialog>")).toContain(">Reauthenticate</a>");
    expect(between(signInPage, 'id="gmail"', "</tr>")).toContain("Needs reauth");

    const app = makeApp();
    google(app, "unavailable");
    vi.spyOn(app, "notionStatus").mockReturnValue({ state: "blocked", workspace: "Example Co", tools: 3, hidden: [], changed: ["notion-fetch"], reviewedAt: null });
    const t = open(app, { hosted: { enabled: true } });
    const page = await t.text("/connections");
    expect(page).not.toMatch(/Reauthenticate|Needs reauth/);
    expect(between(page, 'id="gmail"', "</tr>")).toContain("Needs attention");
    expect(between(page, 'id="google-details"', "</dialog>")).toContain('href="#google">Manage</a>');
    expect(page).toContain('href="/settings#tool-changes">Review</a>');
    const panel = between(await t.text("/"), '<section class="panel needs-attention"', "</section>");
    expect(panel).not.toContain("Reauthenticate");
    for (const link of ["/connections#google-problems", "/connections#notion"]) expect(panel).toContain(`href="${link}">Review</a>`);
  });

  it("shows the sign-out and the Google disconnect only with their options", async () => {
    const app = makeApp();
    google(app, "ok");
    const actions = { signOutAction: "/account/sign-out", googleDisconnectAction: "/connect/google/disconnect" };
    const on = open(app, { hosted: { enabled: true, ...actions } });
    const rows = await on.text("/connections");
    const form = between(rows, `<form method="post" action="${actions.googleDisconnectAction}"`, "</form>");
    expect(form).toContain(`name="csrf" value="${CSRF}"`);
    expect(form).toContain("share one sign-in");
    const settings = await on.text("/settings");
    // Only the account card.
    expect(settings.split(`action="${actions.signOutAction}"`)).toHaveLength(2);
    expect(settings).toContain(`method="post" action="${actions.signOutAction}" class="inline"><input type="hidden" name="csrf" value="${CSRF}"`);
    expect(settings).not.toContain('action="/logout"');
    for (const t of [open(app, { hosted: { enabled: true } }), open(app, { hosted: { enabled: false, ...actions } })]) {
      for (const path of ["/connections", "/settings"]) expect(await t.text(path)).not.toMatch(/sign-out"|google\/disconnect|action="\/logout"/);
    }
  });
});
