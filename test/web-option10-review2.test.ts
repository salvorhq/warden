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
import { activityTag, burstKey, burstSummary, headline, itemDecisionText } from "../src/web/activity.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import type { HostedWebOptions } from "../src/web/hosted.js";
import { AUDIT_DECISIONS, matchesDecision, type AuditDecision } from "../src/web/pages/audit.js";
import { driveDecision, fullDriveAccess } from "../src/web/pages/rules.js";
import { FakeApprover, makeApp } from "./helpers.js";

/** Review round 2 of the Option 10 v2 pages. Fictional data only. */

const HOST = "owner.warden.example";
const CSRF = "c".repeat(43);
const DOB = "vault://person/dob";
const WINES = "vault://preferences/wines";
const fits = { relevance: 0.9, purposeFit: 0.9 };
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function open(app: App = makeApp(), hosted?: HostedWebOptions) {
  const dir = mkdtempSync(join(tmpdir(), "warden-review2-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), chain: {} });
  cleanups.push(() => own.close());
  const ownerAuth: OwnerAuth = { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: CSRF }) };
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth, admin: own.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])), ...(hosted ? { hosted } : {}) });
  return async (path: string) => (await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }))).text();
}
const filters = (e: AuditEntry) => (Object.keys(AUDIT_DECISIONS) as AuditDecision[]).filter((d) => matchesDecision(e, d));
const entry = (items: Array<Partial<AuditItem>>, over: Partial<AuditEntry> = {}): AuditEntry => ({
  ts: new Date().toISOString(), agent: "codex", tool: "ask", question: null, purpose: null, task_id: null, jev: null, approval_path: "none", weak: false,
  status: "ok", request_id: null, items: items.map((item, n) => ({ resource: `vault://pref/item${n}`, decision: "ask", rule: "rule: ask (default)", outcome: "pending", ...item })), ...over,
});
const last = (app: App) => app.audit.tail(1)[0]!;
const ctx = (app: App, approver: FakeApprover, chat = false) => ({ agent: app.agents.get("codex") ?? app.agents.add("codex", { chatApproval: chat }).agent, approver });

describe("an answer from the chat is not an answer from the owner (M3)", () => {
  async function chatAnswer(answer: "allow_once" | "deny") {
    const app = makeApp({ [DOB]: fits });
    const c = ctx(app, new FakeApprover("chat"), true);
    const r = await app.warden.ask(c, { question: "DOB?", purpose: "Tax form" });
    await app.warden.approveRequest(c, r.pending!.request_id, answer);
    return { app, ...last(app) };
  }

  it("labels a weak approval as Approved in chat, with a filter of its own", async () => {
    const { app, seq, entry: e } = await chatAnswer("allow_once");
    expect(e).toMatchObject({ approval_path: "chat", weak: true });
    expect(activityTag(e)?.text).toBe("Approved in chat");
    expect(filters(e)).toEqual(["ask", "chat"]);
    const page = await open(app)(`/audit/${seq}`);
    expect(page).toContain("Approved in chat");
    expect(page).not.toContain("Approved by you");
  });

  it("labels a weak denial as Denied in chat, and never says that the owner denied it", async () => {
    const { app, seq, entry: e } = await chatAnswer("deny");
    expect(activityTag(e)?.text).toBe("Denied in chat");
    expect(filters(e)).toEqual(["ask", "chat_denied"]);
    expect(await open(app)(`/audit/${seq}`)).not.toMatch(/Denied by you|You denied/);
  });

  it("does not say that the owner approved an item, on the page of a weak entry", async () => {
    const app = makeApp();
    app.audit.append(entry([{ rule: "approval", approval: "allow_once", outcome: "approved" }], { approval_path: "chat", weak: true }));
    expect(await open(app)(`/audit/${last(app).seq}`)).not.toContain("You approved it");
  });

  it("keeps Approved by you for a form that the client shows to the owner", async () => {
    const app = makeApp({ [DOB]: fits });
    await app.warden.ask(ctx(app, new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [DOB]: "allow_once" } }))), { question: "DOB?", purpose: "Tax form" });
    expect(activityTag(last(app).entry)?.text).toBe("Approved by you");
    expect(filters(last(app).entry)).toEqual(["ask", "approved"]);
  });
});

describe("a partial delivery (M4)", () => {
  it("shows both outcomes of a request that returns one item and denies another", async () => {
    const app = makeApp({ [WINES]: fits, [DOB]: fits });
    app.rules.setOwnerRule("*", DOB, "deny");
    const r = await app.warden.ask(ctx(app, new FakeApprover("none")), { question: "Everything", purpose: "Dinner" });
    expect(r.items.map((i) => i.resource)).toEqual([WINES]);
    const { seq, entry: e } = last(app);
    expect(activityTag(e)?.text).toBe("Partially allowed");
    expect(filters(e)).toEqual(["allow", "deny", "partial"]);
    expect(headline(e)).not.toContain("was blocked");
    const text = open(app);
    for (const decision of ["allow", "deny", "partial"]) expect(await text(`/audit?view=flat&decision=${decision}`)).toContain(`href="/audit/${seq}?`);
    expect(await text("/audit?view=flat&decision=approved")).not.toContain(`href="/audit/${seq}?`);
  });

  it("keeps who approved and who denied in the filters", () => {
    const approved = { rule: "approval", approval: "allow_once", outcome: "returned" } as const;
    const denied = { rule: "approval", approval: "deny", outcome: "denied" } as const;
    expect(filters(entry([approved, denied], { approval_path: "elicitation" }))).toEqual(["ask", "approved", "refused", "partial"]);
    expect(filters(entry([approved, denied], { approval_path: "chat", weak: true }))).toEqual(["ask", "chat", "chat_denied", "partial"]);
  });

  it("a denial with nothing delivered in this call stays a denial", () => {
    const denied = { decision: "deny", rule: "rule: deny (owner-all)", outcome: "denied" } as const;
    for (const outcome of ["not_returned", "already_delivered"]) expect(activityTag(entry([{ decision: "allow", outcome }, denied]))?.text).toBe("Denied by rule");
  });

  it("a burst never mixes a partial delivery with a block", () => {
    const denied = { decision: "deny", rule: "rule: deny (owner-all)", outcome: "denied" } as const;
    const partial = entry([{ decision: "allow", outcome: "returned" }, denied]);
    expect(burstKey(partial)).not.toBe(burstKey(entry([denied])));
    expect(burstSummary([partial, partial])).not.toContain("blocked");
  });
});

describe("the Asked you filter (M5)", () => {
  it("leaves out a request that had no approval path", async () => {
    const app = makeApp({ [DOB]: fits });
    await app.warden.ask(ctx(app, new FakeApprover("none")), { question: "DOB?", purpose: "Tax form" });
    expect(last(app).entry).toMatchObject({ approval_path: "none", items: [{ decision: "ask", outcome: "no_approval_path" }] });
    expect(filters(last(app).entry)).toEqual([]);
  });

  it("leaves out a Drive or Calendar call that ended before a request existed", () => {
    expect(filters(entry([{ outcome: "not_returned" }], { tool: "gdrive_read_file", source: "gdrive", status: "not_available", note: "no_approval_path" }))).toEqual([]);
  });

  it("keeps each entry of a request that did reach the owner", () => {
    // A native request and an expiry have the path "none". The request itself proves that Warden asked.
    expect(filters(entry([{ outcome: "pending" }], { request_id: "req-1" }))).toContain("ask");
    expect(filters(entry([{ outcome: "expired" }], { tool: "request_expired", request_id: "req-1" }))).toContain("ask");
    expect(filters(entry([{ outcome: "returned" }], { tool: "check_request", request_id: "req-1" }))).toContain("ask");
    expect(filters(entry([{ outcome: "pending" }], { approval_path: "owner" }))).toContain("ask");
  });
});

it("a missing resource with no approval field is not a rule denial (m1)", () => {
  const e = entry([{ decision: "deny", rule: "resource unavailable", outcome: "denied" }], { tool: "check_request", request_id: "req-1" });
  expect(activityTag(e)?.text).toBe("Denied");
  expect(filters(e)).not.toContain("deny");
  expect(itemDecisionText(e.items[0]!)).toBe("It is no longer available");
});

describe("Google Drive rules by kind of request (M1, M2)", () => {
  const ALL = "gdrive:*";
  const FOLDER = "gdrive:folder:fldFinance";
  let n = 0;
  const rule = (agent: string, decision: RuleRow["decision"], operation: RuleRow["operation"] = "*", resource = ALL): RuleRow =>
    ({ id: ++n, agent, resource, operation, decision, source: "owner", created_at: "2026-10-01T00:00:00Z", created_by_request: null, note: null });
  type Rule = [string, string, RuleRow["decision"], RuleRow["operation"]?];
  /** The Drive section of the Rules page, with these rules. */
  async function drive(...rules: Rule[]) {
    const app = makeApp();
    app.agents.add("codex");
    for (const [agent, resource, decision, operation] of rules) app.rules.setOwnerRule(agent, resource, decision, operation);
    const page = await open(app)("/rules");
    return page.slice(page.indexOf("Google Drive access</h2>"));
  }

  it("an allowed search never hides a blocked read", async () => {
    const rules = [rule("codex", "allow", "search"), rule("codex", "deny", "read")];
    expect(driveDecision(rules, "codex")).toBe("mixed");
    expect(fullDriveAccess(rules, ["codex"])).toBe("mixed");
    const section = await drive(["codex", ALL, "allow", "search"], ["codex", ALL, "deny", "read"]);
    expect(section).toContain('<span class="tag ask">Partly on</span>');
    expect(section).not.toMatch(/Full Drive access is on|without a question\.</);
    // Each rule is judged by its own kind of request, so the allowed search is not "blocked now".
    expect(section).not.toContain("Another rule blocks");
  });

  it("a rule for all kinds names the kinds that another rule blocks or asks about", async () => {
    expect(await drive(["codex", ALL, "allow"], ["codex", ALL, "deny", "read"])).toContain("Full Drive access is on for codex. Another rule blocks reading now.");
    expect(await drive(["codex", ALL, "allow"], ["codex", ALL, "ask", "read"])).toContain("Another rule makes Warden ask you about reading.");
    expect(await drive(["codex", ALL, "ask"], ["codex", ALL, "allow", "search"])).toContain("Another rule allows searching without a question.");
    expect(await drive(["codex", FOLDER, "allow"], ["codex", FOLDER, "deny", "search"])).toContain("Another rule blocks searching now.");
  });

  it("an allowed read that a wider rule blocks says so, also when the search is open", async () => {
    const section = await drive(["codex", ALL, "allow", "search"], ["codex", ALL, "allow", "read"], ["*", ALL, "deny", "read"]);
    expect(section.split("Another rule blocks this now.")).toHaveLength(2);
  });

  it("an allow for one kind of request is not full access", () => {
    expect(driveDecision([rule("codex", "allow", "search")], "codex")).toBe("mixed");
    expect(driveDecision([rule("codex", "allow")], "codex")).toBe("allow");
  });

  it("warns before the removal of an ask rule that would give more access", async () => {
    const section = await drive(["codex", ALL, "ask"], ["*", ALL, "allow"]);
    const row = section.slice(section.indexOf("Full Drive access needs your approval each time for codex"));
    const item = row.slice(0, row.indexOf("</tr>"));
    const warning = "This gives Codex more access: full Drive access without a question, from another rule.";
    expect(/data-confirm="([^"]*)"/.exec(item)?.[1]).toContain(warning);
    expect(item.replace(/<[^>]*>/g, "")).not.toContain(warning);
    expect(item).toMatch(/<details class="overflow">[^]*?<button class="danger">Remove rule<\/button><\/form><\/div><\/details>/);
    expect(item).not.toMatch(/Turn off/);
  });

  it("names the access that stays after the removal", async () => {
    expect(await drive(["codex", ALL, "allow"], ["*", ALL, "ask"])).toContain("Codex keeps full Drive access, only with your approval each time, from another rule.");
    const partly = await drive(["codex", ALL, "ask"], ["codex", ALL, "allow", "search"]);
    expect(partly).toContain("Codex keeps a part of Drive access from another rule. Without a question: searching.");
    // Only reading stays open, so the text does not say "full".
    expect(await drive(["codex", ALL, "ask"], ["codex", ALL, "ask", "read"])).toContain("Codex keeps a part of Drive access from another rule. Only with your approval: reading.");
    // The rule for any agent: an agent with a rule of its own keeps it.
    expect(await drive(["*", ALL, "allow"], ["codex", ALL, "allow"])).toContain("Codex keeps its access from its own rule.");
  });

  it("keeps Turn off when the removal closes Drive", async () => {
    const section = await drive(["codex", ALL, "allow"]);
    expect(section).toContain('data-confirm="Turn off full Drive access for Codex?"');
    expect(section).toMatch(/<details class="overflow">[^]*?<button class="danger">Turn off<\/button><\/form><\/div><\/details>/);
  });
});

describe("the hosted form addresses (M6)", () => {
  const bad = ["https://evil.example/out", "//evil.example/out", "/\\evil.example", "account/sign-out", "", "javascript:alert(1)", "/https://evil.example", "/account\n/out", "/\t/evil.example", "/account\u0000", "/account\u0085", "/account out", " /account"];
  for (const name of ["signOutAction", "googleDisconnectAction"] as const) {
    it.each(bad)(`${name} refuses %j when the handler starts`, (value) => {
      for (const enabled of [true, false]) expect(() => open(makeApp(), { enabled, [name]: value })).toThrow(`hosted.${name} must be a path on this origin`);
    });
    it(`${name} refuses a value that is not text`, () => {
      expect(() => open(makeApp(), { enabled: true, [name]: 5 as never })).toThrow(`hosted.${name}`);
    });
    it(`${name} accepts a path on this origin`, () => {
      for (const value of ["/account/sign-out", "/account/sign-out?all=1", undefined]) expect(() => open(makeApp(), { enabled: true, [name]: value } as HostedWebOptions)).not.toThrow();
    });
  }
});

it("the Google disconnect form shows its effect without a script (m2)", async () => {
  const app = makeApp();
  app.emailAccounts.add("home", "sam@home.example", "api");
  app.emailAccounts.setStatus("home", "ok");
  app.googleTokens.save("home", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope: "https://www.googleapis.com/auth/gmail.readonly" });
  const page = await open(app, { enabled: true, googleDisconnectAction: "/connect/google/disconnect" })("/connections");
  const at = page.indexOf('<form method="post" action="/connect/google/disconnect"');
  expect(at).toBeGreaterThan(-1);
  const visible = page.slice(at, page.indexOf("</form>", at)).replace(/<[^>]*>/g, " ");
  expect(visible).toContain("Gmail, Google Calendar and Google Drive share one sign-in.");
  expect(page.slice(0, page.indexOf("</table>"))).not.toContain("share one sign-in");
});
