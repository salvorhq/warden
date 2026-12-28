import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.js";
import type { AuditEntry, AuditItem } from "../src/audit.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT, type OwnerAuth } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import type { RuleRow } from "../src/rules.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { activityTag, auditKind, headline } from "../src/web/activity.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { connectionsPage } from "../src/web/pages.js";
import { AUDIT_DECISIONS, matchesDecision, type AuditDecision } from "../src/web/pages/audit.js";
import { FakeApprover, makeApp } from "./helpers.js";

/** Review round 3 of the Option 10 v2 pages. Fictional data only. */

const HOST = "owner.warden.example";
const CSRF = "c".repeat(43);
const DOB = "vault://person/dob";
const WINES = "vault://preferences/wines";
const fits = { relevance: 0.9, purposeFit: 0.9 };
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function open(app: App = makeApp()) {
  const dir = mkdtempSync(join(tmpdir(), "warden-review3-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), chain: {} });
  cleanups.push(() => own.close());
  const ownerAuth: OwnerAuth = { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: CSRF }) };
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth, admin: own.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])) });
  const text = async (path: string) => (await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }))).text();
  const post = (path: string, fields: Record<string, string>) => handler(new Request(`https://${HOST}${path}`, {
    method: "POST", headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: CSRF, ...fields }).toString(),
  }));
  /** The entry is in the list of Activity with this query. */
  const listed = async (query: string, seq: number) => (await text(`/audit?view=flat&${query}`)).includes(`href="/audit/${seq}?view=flat&#38;`);
  return { text, post, listed };
}
const filters = (e: AuditEntry) => (Object.keys(AUDIT_DECISIONS) as AuditDecision[]).filter((d) => matchesDecision(e, d));
const entry = (items: Array<Partial<AuditItem>>, over: Partial<AuditEntry> = {}): AuditEntry => ({
  ts: new Date().toISOString(), agent: "codex", tool: "ask", question: null, purpose: null, task_id: null, jev: null, approval_path: "none", weak: false,
  status: "ok", request_id: null, items: items.map((item, n) => ({ resource: `vault://pref/item${n}`, decision: "ask", rule: "rule: ask (default)", outcome: "pending", ...item })), ...over,
});
const last = (app: App) => app.audit.tail(1)[0]!;

describe("the effect of the removal of a Drive rule (M1)", () => {
  const ALL = "gdrive:*";
  const FINANCE = "gdrive:folder:fldFinance";
  const TAX = "gdrive:folder:fldTax";
  const FILE = "gdrive:file:docBudget";
  type Rule = [string, string, RuleRow["decision"], RuleRow["operation"]?];
  /** The row of the first rule, in the Custom rules list and in the Drive section ("" when that section has no such row). */
  async function rows(...rules: Rule[]) {
    const app = makeApp();
    app.agents.add("codex");
    const [id] = rules.map(([agent, resource, decision, operation]) => app.rules.setOwnerRule(agent, resource, decision, operation).id);
    const page = await open(app).text("/rules");
    const at = page.indexOf("Google Drive access</h2>");
    const row = (part: string) => part.split(/<(?:li|tr)\b/).find((li) => li.includes(`action="/rules/${id}/delete"`))?.split(/<\/(?:li|tr)>/)[0] ?? "";
    return { custom: row(page.slice(0, at)), drive: row(page.slice(at)) };
  }
  /** Only the confirmation shows the effect of removal. */
  const warns = (row: string, text: string) => {
    expect(/data-confirm="([^"]*)"/.exec(row)?.[1]).toContain(text);
    expect(row.replace(/<[^>]*>/g, " ")).not.toContain(text);
  };

  it("both lists warn when an Ask rule of one agent hides an Allow rule for any agent", async () => {
    const { custom, drive } = await rows(["codex", ALL, "ask"], ["*", ALL, "allow"]);
    for (const row of [custom, drive]) warns(row, "This gives Codex more access: full Drive access without a question, from another rule.");
  });

  it("both lists warn for a rule with one kind of request", async () => {
    const { custom, drive } = await rows(["codex", ALL, "ask", "read"], ["codex", ALL, "allow"]);
    for (const row of [custom, drive]) warns(row, "This gives Codex more access: full Drive access without a question, from another rule.");
  });

  it("both lists warn for a folder rule, also when only a change becomes possible without a question", async () => {
    const ask = await rows(["codex", FINANCE, "ask"], ["*", FINANCE, "allow"]);
    for (const row of [ask.custom, ask.drive]) warns(row, "This gives Codex more access: access to this folder without a question, from another rule.");
    const update = await rows(["codex", FINANCE, "ask", "update"], ["*", FINANCE, "allow", "update"]);
    for (const row of [update.custom, update.drive]) warns(row, "Without a question: changing files.");
  });

  it("warns for a Deny rule, and names each agent that gets access", async () => {
    const own = await rows(["codex", ALL, "deny"], ["*", ALL, "allow"]);
    for (const row of [own.custom, own.drive]) warns(row, "This gives Codex more access: full Drive access without a question, from another rule.");
    // The rule for any agent blocks the own rule of an agent.
    const any = await rows(["*", ALL, "deny"], ["codex", ALL, "allow"]);
    for (const row of [any.custom, any.drive]) warns(row, "This gives Codex more access: full Drive access without a question, from another rule.");
  });

  it("a Deny on all of Drive names the folder that opens", async () => {
    const { custom, drive } = await rows(["*", ALL, "deny"], ["codex", FINANCE, "allow"]);
    for (const row of [custom, drive]) warns(row, "This can let 1 Allow rule take effect for Codex without your approval: 1 Drive folder rule.");
  });

  it("a folder rule names the other folders, because the page does not know which folder is inside which", async () => {
    const { custom, drive } = await rows(["codex", TAX, "deny"], ["codex", FINANCE, "allow"]);
    for (const row of [custom, drive]) warns(row, "This can let 1 Allow rule take effect for Codex without your approval: 1 Drive folder rule.");
  });

  it("the Custom rules list warns for a file rule", async () => {
    warns((await rows(["codex", FILE, "ask"], ["codex", ALL, "allow"])).custom, "This gives Codex more access: access to this file without a question, from another rule.");
    warns((await rows(["codex", FILE, "deny"], ["codex", FINANCE, "allow"])).custom, "This can let 1 Allow rule take effect for Codex without your approval: 1 Drive folder rule.");
  });

  it("the filter of one connector does not hide the rule that opens Drive", async () => {
    const app = makeApp();
    app.agents.add("codex");
    app.rules.setOwnerRule("codex", ALL, "ask");
    app.rules.setOwnerRule("*", ALL, "allow");
    expect((await open(app).text("/rules?connector=google-drive")).split("This gives Codex more access")).toHaveLength(3);
  });

  it("does not warn when the removal opens nothing, or for a rule of another service", async () => {
    for (const rules of [[["codex", FINANCE, "allow"]], [["codex", ALL, "deny"]], [["codex", "gcal:*", "ask"], ["*", ALL, "allow"]]] as Rule[][]) {
      const { custom, drive } = await rows(...rules);
      expect(custom).toContain('data-confirm="Delete this rule?');
      expect(`${custom}${drive}`).not.toContain("more access");
    }
  });
});

it("no page says that a change always asks, because an exact rule can allow it (M2)", async () => {
  const app = makeApp();
  app.agents.add("codex");
  app.emailAccounts.add("home", "sam@home.example", "api");
  app.emailAccounts.setStatus("home", "ok");
  const scope = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/calendar.readonly", "https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/drive"].join(" ");
  app.googleTokens.save("home", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope });
  // The exact rules that let a change pass without a question.
  app.rules.setOwnerRule("codex", "gdrive:folder:fldFinance", "allow", "update");
  app.rules.setOwnerRule("codex", "gcal:calendar:sam@home.example", "allow", "create");
  app.rules.setOwnerRule("codex", `notion:page:${"a".repeat(32)}`, "allow", "update");
  const t = open(app);
  const plain = async (path: string) => (await t.text(path)).replace(/<[^>]*>/g, " ");
  const notion = connectionsPage({ whatsapp: { ok: false, cause: "not_configured", detail: "" }, accounts: [], calendar: [], drive: [], agents: [],
    notion: { state: "ok", workspace: "Example Co", tools: 12, hidden: [], changed: [], reviewedAt: null } }, Date.now()).html;
  const connections = await plain("/connections");
  const rules = await plain("/rules");
  expect(connections).toContain("Read events, add or change with approval unless a custom rule allows it");
  expect(connections).toContain("Read files, change with approval unless a custom rule allows it");
  expect(connections).toContain("See events, and add or change events (each one asks you, unless a custom rule allows it)");
  expect(connections).toContain("Read files, and change files (each change asks you, unless a custom rule allows it)");
  expect(notion).toContain("Read pages, change with approval unless a custom rule allows it");
  expect(rules).toContain("A change to your data still asks you, unless a custom rule allows that exact change.");
  for (const page of [connections, rules, notion]) expect(page).not.toMatch(/still asks? you\.|asks you first\.|with approval(?! unless)|asks you\)/);
});

describe("a request with a denied item and a waiting item (M3)", () => {
  async function mixed() {
    const app = makeApp({ [WINES]: fits, [DOB]: fits });
    const agent = app.agents.add("codex", { approvalMode: "owner" }).agent;
    app.rules.setOwnerRule("*", DOB, "deny");
    app.rules.setOwnerRule("*", WINES, "ask");
    await app.warden.ask({ agent, approver: new FakeApprover("none") }, { question: "Everything", purpose: "Dinner" });
    return { app, ...last(app) };
  }

  it("waits for the owner, and matches the Waiting filter", async () => {
    const { app, seq, entry: e } = await mixed();
    expect(e.items.map((i) => i.outcome).sort()).toEqual(["denied", "pending"]);
    expect(activityTag(e)?.text).toBe("Waiting for you");
    expect(filters(e)).toEqual(["ask", "deny", "waiting"]);
    expect(headline(e)).toBe("Codex wants 2 private details");
    const t = open(app);
    expect(await t.listed("decision=waiting", seq)).toBe(true);
    expect([await t.listed("kind=denials", seq), await t.listed("kind=requests", seq)]).toEqual([false, true]);
    expect(await t.text("/")).not.toContain("Waiting for you");
  });

  it("shows the denial when nothing waits any more", async () => {
    const { app, seq, entry: e } = await mixed();
    const t = open(app);
    await t.post(`/approvals/${e.request_id}`, { decision: "deny" });
    expect(activityTag(e, () => "settled")?.text).toBe("Denied by rule");
    expect(activityTag(e, () => "expired")?.text).toBe("Denied by rule");
    expect([await t.listed("decision=waiting", seq), await t.listed("kind=denials", seq)]).toEqual([false, true]);
  });
});

describe("an answer that approves one item and denies another (M4)", () => {
  async function answer() {
    const app = makeApp();
    app.agents.add("codex", { approvalMode: "owner" });
    const id = app.pending.create({ agent: "codex", approvalMode: "owner", question: "Everything", purpose: "Dinner", taskId: null,
      items: [WINES, DOB].map((uri) => ({ uri, description: "Item", reason: "ask" })) }, 24).id;
    app.rules.setOwnerRule("codex", DOB, "deny");
    const t = open(app);
    const location = (await t.post(`/approvals/${id}`, { decision: "allow_once" })).headers.get("location")!;
    return { t, location, ...last(app) };
  }

  it("the confirmation names both results", async () => {
    const { t, location } = await answer();
    expect(location).toBe("/approvals?ok=mixed");
    const page = await t.text(location);
    expect(page).toContain("Warden approved a part of the request one time, and denied the other part.");
    expect(page).not.toContain("The request is denied.");
  });

  it("the label and the headline name both results, and the filters of both match", async () => {
    const { t, seq, entry: e } = await answer();
    expect(e.tool).toBe("owner_decision");
    expect(activityTag(e)?.text).toBe("Partially approved");
    expect(headline(e)).toBe("You approved a part of a request from Codex");
    expect(filters(e)).toEqual(["ask", "deny", "approved", "mixed"]);
    for (const query of ["decision=approved", "decision=deny", "kind=approvals", "kind=denials"]) expect(await t.listed(query, seq), query).toBe(true);
  });

  it("an answer from the chat keeps its own filters", () => {
    const e = entry([{ rule: "approval", approval: "allow_once", outcome: "approved" }, { rule: "approval", approval: "deny", outcome: "denied" }], { tool: "approve_request", approval_path: "chat", weak: true });
    expect(activityTag(e)?.text).toBe("Partially approved");
    expect(filters(e)).toEqual(["ask", "chat", "chat_denied", "mixed"]);
  });
});

describe("the headline of an answer in the chat (m1)", () => {
  async function chat(answer: "allow_once" | "deny", rule = false) {
    const app = makeApp({ [DOB]: fits });
    const c = { agent: app.agents.add("codex", { chatApproval: true }).agent, approver: new FakeApprover("chat") };
    const r = await app.warden.ask(c, { question: "DOB?", purpose: "Tax form" });
    if (rule) app.rules.setOwnerRule("*", DOB, "deny");
    await app.warden.approveRequest(c, r.pending!.request_id, answer);
    expect(last(app).entry.tool).toBe("approve_request");
    return headline(last(app).entry);
  }
  it("names the recorded decision", async () => {
    expect(await chat("allow_once")).toBe("Codex confirmed an approval");
    expect(await chat("deny")).toBe("A request from Codex was denied in chat");
    expect(await chat("allow_once", true)).toBe("Your rules denied a request from Codex");
  });
});

it("the Blocked filter leaves out a partial delivery, which has a filter of its own (m2)", async () => {
  const app = makeApp();
  const denied = { decision: "deny", rule: "rule: deny (owner-all)", outcome: "denied" } as const;
  app.audit.append(entry([{ decision: "allow", outcome: "returned" }, denied]));
  const partial = last(app);
  app.audit.append(entry([denied]));
  const blocked = last(app);
  expect([auditKind(partial.entry), auditKind(blocked.entry)]).toEqual(["partial", "denials"]);
  const t = open(app);
  expect([await t.listed("kind=denials", partial.seq), await t.listed("kind=denials", blocked.seq)]).toEqual([false, true]);
  expect([await t.listed("kind=partial", partial.seq), await t.listed("kind=partial", blocked.seq)]).toEqual([true, false]);
  expect(await t.text("/audit")).toContain('<option value="partial">Partially allowed</option>');
});
