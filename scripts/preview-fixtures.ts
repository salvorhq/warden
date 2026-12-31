#!/usr/bin/env -S npx tsx
// a fictional WARDEN_HOME for a preview of the Salvor dashboard. Fictional data only: made-up agents and example.com
// addresses. It never reads the real home, never sets WARDEN_ALLOW_LIVE_DB and makes no network call.
//
//   npx tsx scripts/preview-fixtures.ts [--home /tmp/salvor-dashboard-preview-home]
//   WARDEN_HOME=/tmp/salvor-dashboard-preview-home npx tsx src/cli.ts web --host 127.0.0.1 --port 7480
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

const MARKER = ".salvor-preview-fixture";
const { values } = parseArgs({ options: { home: { type: "string", default: "/tmp/salvor-dashboard-preview-home" } } });

/** The home must be a new folder, or an earlier preview home, under /tmp or the OS temp folder. */
function checkHome(path: string): string {
  const home = resolve(path);
  const parent = realpathSync(dirname(home));
  const roots = [...new Set(["/tmp", "/private/tmp", tmpdir()].filter(existsSync).map((r) => realpathSync(r)))];
  if (!roots.some((root) => parent === root || parent.startsWith(root + sep))) throw new Error(`Refusing ${home}: use a folder under /tmp or ${tmpdir()}.`);
  if (process.env.WARDEN_ALLOW_LIVE_DB) throw new Error("Unset WARDEN_ALLOW_LIVE_DB first.");
  if (existsSync(home) && !existsSync(join(home, MARKER))) throw new Error(`Refusing ${home}: it exists and is not a preview home.`);
  return join(parent, home.slice(dirname(home).length + 1));
}

const home = checkHome(values.home!);
rmSync(home, { recursive: true, force: true });
mkdirSync(home, { recursive: true, mode: 0o700 });
writeFileSync(join(home, MARKER), "Fictional preview data for the Salvor dashboard.\n", { mode: 0o600 });
// Every Warden path below comes from WARDEN_HOME. Set it before the app modules load.
process.env.WARDEN_HOME = home;

const { stringify } = await import("yaml");
const { parseConfig } = await import("../src/config.js");
const { openDb } = await import("../src/db.js");
const { buildApp } = await import("../src/app.js");
const { privateWrite } = await import("../src/token-files.js");
const { ensureWebToken } = await import("../src/web/auth.js");
const { RuleChanges } = await import("../src/web/rule-changes.js");
const { GranolaVault } = await import("../src/granola/credentials.js");
type AuditEntry = import("../src/audit.js").AuditEntry;

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);
let clock = ago(4 * 24 * 60);
const now = () => clock;

const config = parseConfig(stringify({
  bind: ["127.0.0.1"], subject: { name: "Alex Example", aliases: ["Alex"] },
  // a 14-day approval TTL, so a request can still wait after 7 days. The default is 24 hours.
  approval_ttl_hours: 14 * 24,
  whatsapp: { db_path: join(home, "missing-whatsapp.sqlite"), socket_path: join(home, "run", "whatsapp.sock") },
}));
privateWrite(join(home, "config.yaml"), stringify(config));
const db = openDb(join(home, "warden.db"));
const offline = {
  async score() { return []; },
  async checkPurpose() { return { fit: null, model: "fictional-preview" }; },
};
const app = buildApp(config, db, offline as never, now);
ensureWebToken();

// Private details for the fictional subject. Agents ask for these by key.
app.vault.set("pref_wines", ["Example Red"]);
app.vault.set("person_dob", "1980-02-29");

// Agents with made-up names. The tokens are not saved: the preview needs no agent.
app.agents.add("demo-agent", { approvalMode: "owner" });
app.agents.add("research-bot", { approvalMode: "client", chatApproval: true });
// An agent with a webhook to a reserved example name. The preview runs no MCP server, so Warden sends nothing.
app.agents.add("grok-bot", { approvalMode: "client", chatApproval: true, client: "grok" });
await app.webhooks!.save("grok-bot", { hold: 12, webhookUrl: "https://hooks.example.com/warden", webhookSecret: "fictional-preview-secret-0123456789" });

// One fictional Google account (no sign-in token, so the page shows it as needing attention) and a fictional Granola sign-in.
app.emailAccounts.add("demo", "demo@example.com", "api");
// a second fictional broken Google account. Each one shows on its own row on the Overview.
app.emailAccounts.add("team", "team@example.com", "api");
new GranolaVault(join(home, "granola")).save({
  resource: "https://mcp.example.com/mcp",
  server: { issuer: "https://auth.example.com", authorization_endpoint: "https://auth.example.com/auth", token_endpoint: "https://auth.example.com/token",
    registration_endpoint: "https://auth.example.com/reg", scopes_supported: [] },
  client: { client_id: "fictional-client", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
  tokens: { access_token: "fictional-access", refresh_token: "fictional-refresh", expires_at: NOW + 3_600_000 },
  fingerprint: { all: "fictional", tools: {} },
} as never);

const changes = new RuleChanges(db, app.rules, app.audit, now);
const entry = (e: Partial<AuditEntry> & Pick<AuditEntry, "agent" | "tool" | "items" | "status">): AuditEntry => ({
  ts: clock.toISOString(), question: null, purpose: null, task_id: null, jev: null, approval_path: "none", weak: false, request_id: null, ...e,
});

/** an owner request as the app makes it: a pending row with the configured TTL, and its audit entry with the request_id. */
const ownerRequest = (question: string, purpose: string, resource: string, description: string) => {
  const request = app.pending.create({ agent: "demo-agent", approvalMode: "owner", question, purpose, taskId: null,
    items: [{ uri: resource, description, reason: "rule: ask (default)" }] }, config.approval_ttl_hours);
  app.audit.append(entry({ agent: "demo-agent", tool: "ask", question, purpose, status: "pending", approval_path: "owner", request_id: request.id,
    items: [{ resource, rule: "default", decision: "ask", outcome: "pending" }] }));
};

const steps: Array<[number, () => void | Promise<void>]> = [
  // a request that expired with no answer (20 days old, the TTL is 14 days). It must not count as waiting.
  [20 * 24 * 60, () => { ownerRequest("What colour does Alex prefer?", "Pick a gift", "pref_colour", "Alex's favourite colour"); }],
  // an older still-waiting request (9 days old, open for 5 more days) must still show on Overview, outside the 7-day request window.
  [9 * 24 * 60, () => { ownerRequest("Which flowers does Alex like?", "Send flowers for the anniversary", "pref_flowers", "Alex's favourite flowers"); }],
  // the owner lists the open requests 5 days ago. Warden applies the expiry of the colour request and writes its request_expired entry.
  [5 * 24 * 60, () => { app.owner.list(); }],
  [4 * 24 * 60, () => { changes.create("whatsapp:*", { agent: "*", decision: "deny", operation: "*", note: "Chats stay private" }); }],
  [4 * 24 * 60 - 5, () => { changes.create("email://addr/newsletter@example.com", { agent: "research-bot", decision: "allow", operation: "read", note: "" }); }],
  [4 * 24 * 60 - 9, () => { changes.create("granola:*", { agent: "demo-agent", decision: "ask", operation: "*", note: "" }); }],
  [30 * 60, () => { app.audit.append(entry({ agent: "research-bot", tool: "search_messages", source: "email", status: "ok", purpose: "Summarize this week's newsletters",
    args: { query: "weekly digest" } as never, items: [{ resource: "email://addr/newsletter@example.com", rule: "owner rule 2", rule_source: "owner", decision: "allow", outcome: "returned", count: 3, delivered_count: 3 }] })); }],
  [20 * 60, () => { app.audit.append(entry({ agent: "demo-agent", tool: "ask", question: "Which wine does Alex like?", purpose: "Book a table for Friday", status: "ok", approval_path: "owner",
    items: [{ resource: "pref_wines", rule: "default", decision: "ask", outcome: "approved", approval: "allow_once" }] })); }],
  [6 * 60, () => { app.audit.append(entry({ agent: "research-bot", tool: "search_messages", source: "whatsapp", status: "ok", purpose: "Find the team lunch plan",
    items: [{ resource: "whatsapp:*", rule: "owner rule 1", rule_source: "owner", decision: "deny", outcome: "denied" }] })); }],
  [3 * 60, () => { app.audit.append(entry({ agent: "demo-agent", tool: "ask", question: "When was Alex born?", purpose: "Fill in a form", status: "ok", approval_path: "owner",
    items: [{ resource: "person_dob", rule: "default", decision: "ask", outcome: "denied", approval: "deny" }] })); }],
  [50, () => { app.audit.append(entry({ agent: "demo-agent", tool: "granola_list_meetings", source: "granola", status: "pending", approval_path: "owner", purpose: "Prepare the Monday notes",
    items: [{ resource: "granola:*", rule: "owner rule 3", rule_source: "owner", decision: "ask", outcome: "pending" }] })); }],
  // related entries, so the grouped Activity view has groups. One pending request for Demo Agent (one request_id),
  // and one task for Research Bot (one task_id, no request). The entries above stay single rows.
  [46, () => { app.audit.append(entry({ agent: "demo-agent", tool: "ask", question: "Where does Alex live?", purpose: "Send the dinner invitation", status: "ok", approval_path: "owner",
    request_id: "req_demo_0001", task_id: "dinner-invite", items: [{ resource: "home_address", rule: "default", decision: "ask", outcome: "pending" }] })); }],
  [45, () => { app.audit.append(entry({ agent: "demo-agent", tool: "check_request", purpose: "Send the dinner invitation", status: "ok",
    request_id: "req_demo_0001", task_id: "dinner-invite", items: [{ resource: "home_address", rule: "default", decision: "ask", outcome: "pending" }] })); }],
  [41, () => { app.audit.append(entry({ agent: "demo-agent", tool: "owner_decision", purpose: "Send the dinner invitation", status: "decision_recorded", approval_path: "owner",
    request_id: "req_demo_0001", task_id: "dinner-invite", items: [{ resource: "home_address", rule: "default", decision: "ask", outcome: "approved", approval: "allow_once" }] })); }],
  [40, () => { app.audit.append(entry({ agent: "demo-agent", tool: "check_request", purpose: "Send the dinner invitation", status: "ok",
    request_id: "req_demo_0001", task_id: "dinner-invite", items: [{ resource: "home_address", rule: "default", decision: "ask", outcome: "returned" }] })); }],
  [25, () => { app.audit.append(entry({ agent: "research-bot", tool: "search_messages", source: "email", status: "ok", purpose: "Write the newsletter digest", task_id: "newsletter-digest",
    args: { query: "this week" } as never, items: [{ resource: "email://addr/newsletter@example.com", rule: "owner rule 2", rule_source: "owner", decision: "allow", outcome: "returned", count: 4, delivered_count: 4 }] })); }],
  [23, () => { app.audit.append(entry({ agent: "research-bot", tool: "get_messages", source: "email", status: "ok", purpose: "Write the newsletter digest", task_id: "newsletter-digest",
    args: { from: "newsletter@example.com" } as never, items: [{ resource: "email://addr/newsletter@example.com", rule: "owner rule 2", rule_source: "owner", decision: "allow", outcome: "returned", count: 2, delivered_count: 2 }] })); }],
  [22, () => { app.audit.append(entry({ agent: "research-bot", tool: "message_digest", source: "email", status: "ok", purpose: "Write the newsletter digest", task_id: "newsletter-digest",
    items: [{ resource: "email://addr/newsletter@example.com", rule: "owner rule 2", rule_source: "owner", decision: "allow", outcome: "returned", count: 4, delivered_count: 4 }] })); }],
  [30, () => { const rule = app.rules.list().find((r) => r.resource === "granola:*")!; changes.update(rule.id, { agent: "demo-agent", decision: "ask", operation: "*", note: "Meeting notes ask first" }); }],
];
for (const [minutes, step] of steps.sort((a, b) => b[0] - a[0])) {
  clock = ago(minutes);
  await step();
}

const shown = resolve(values.home!);
console.log(`Fictional preview home: ${shown}`);
console.log(`Agents ${app.agents.list().length}, rules ${app.rules.list().length}, audit entries ${app.audit.tail(1000).length}.`);
console.log(`Run: WARDEN_HOME=${shown} npx tsx src/cli.ts web --host 127.0.0.1 --port 7480`);
app.close();
