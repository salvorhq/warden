import { confirmationDialog } from "./web-confirmation.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.js";
import type { AuditEntry, AuditItem } from "../src/audit.js";
import { DrivePolicy } from "../src/drive/policy.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT, type OwnerAuth } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import type { RuleRow } from "../src/rules.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { activityGroupTag, activityTag, headline } from "../src/web/activity.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { auditPage, matchesDecision, matchesKind } from "../src/web/pages/audit.js";
import { rulesPage } from "../src/web/pages/rules.js";
import { FakeApprover, makeApp } from "./helpers.js";

/** Review round 4 of the Option 10 v2 pages. Fictional data only. */

const HOST = "owner.warden.example";
const CSRF = "c".repeat(43);
const DOB = "vault://person/dob";
const WINES = "vault://preferences/wines";
const ALL = "gdrive:*";
const FINANCE = "gdrive:folder:fldFinance";
const fits = { relevance: 0.9, purposeFit: 0.9 };
const cleanups: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function open(app: App) {
  const dir = mkdtempSync(join(tmpdir(), "warden-review4-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), chain: {} });
  cleanups.push(() => own.close());
  const ownerAuth: OwnerAuth = { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: CSRF }) };
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth, admin: own.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])) });
  return async (path: string) => (await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }))).text();
}
const entry = (items: Array<Partial<AuditItem>>, over: Partial<AuditEntry> = {}): AuditEntry => ({
  ts: "2026-11-11T12:00:00.000Z", agent: "codex", tool: "ask", question: null, purpose: null, task_id: null, jev: null, approval_path: "none", weak: false,
  status: "ok", request_id: null, items: items.map((item, n) => ({ resource: `vault://pref/item${n}`, decision: "ask", rule: "rule: ask (default)", outcome: "pending", ...item })), ...over,
});
const last = (app: App) => app.audit.tail(1)[0]!.entry;

describe("a new Drive default that opens a folder with no question (M1)", () => {
  type Rule = [string, string, RuleRow["decision"], RuleRow["operation"]?];
  function setup(...rules: Rule[]) {
    const app = makeApp();
    app.agents.add("codex");
    app.emailAccounts.add("demo", "demo@example.com", "api");
    app.emailAccounts.setStatus("demo", "ok");
    app.googleTokens.save("demo", { access_token: "fictional", refresh_token: "fictional", expires_at: Date.now() + 86400000, scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly" });
    const [first] = rules.map((rule) => app.rules.setOwnerRule(...rule));
    return { app, text: open(app), id: first!.id };
  }
  const cell = (page: string) => /<td><form(?:(?!<\/td>)[\s\S])*aria-label="Google Drive for Codex"[\s\S]*?<\/td>/.exec(page)![0].split("<td>").at(-1)!;
  const attr = (part: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(part)?.[1];
  const warnings = (page: string) => (JSON.parse(attr(page, "data-rule")!.replaceAll("&#34;", '"')) as { warnings: Record<string, string> }).warnings;
  const OPENS = "This can let 1 Allow rule take effect for Codex without your approval: 1 Drive folder rule. Without a question: searching and reading.";

  it("the cell and its question warn before Deny becomes Ask me", async () => {
    const { app, text, id } = setup(["codex", ALL, "deny"], ["codex", FINANCE, "allow"]);
    const html = await text("/rules");
    const part = cell(html);
    expect(attr(part, "data-confirm-ask")).toBe(`Change this default to Ask me? ${OPENS}`);
    expect(attr(part, "data-confirm-allow")).toContain(OPENS);
    expect(part).not.toContain("If you choose");
    expect(html).toContain(`<b>Google Drive for Codex.</b> If you choose Ask me or Allow: ${OPENS}</p>`);
    // The warning is true: the policy of a real call lets the folder pass after the change.
    const read = () => new DrivePolicy(app.rules, 0).decide({ agent: "codex", operation: "read", target: { levels: [["fldFinance"]] }, purposeFit: 1 }).kind;
    expect(read()).toBe("deny");
    app.rules.updateOwnerRule(id, { agent: "codex", decision: "ask", operation: "*", note: null });
    expect(read()).toBe("allow");
    expect(cell(await text("/rules"))).not.toContain("data-confirm-ask");
  });

  it("counts a folder rule for any agent, a rule for one exact change, and a file rule", async () => {
    expect(cell(await setup(["codex", ALL, "deny"], ["*", FINANCE, "allow"]).text("/rules"))).toContain(OPENS);
    expect(cell(await setup(["codex", ALL, "deny"], ["codex", FINANCE, "allow", "update"]).text("/rules"))).toContain("Without a question: changing files.");
    expect(cell(await setup(["codex", ALL, "deny"], ["codex", "gdrive:file:docBudget", "allow"]).text("/rules"))).toContain("1 Drive file rule");
  });

  it("does not warn when Ask me opens nothing", async () => {
    const quiet: Rule[][] = [
      [["codex", ALL, "deny"]],
      [["codex", ALL, "deny"], ["codex", FINANCE, "ask"]],
      [["codex", ALL, "deny"], ["codex", FINANCE, "allow"], ["*", FINANCE, "deny"]],
      // The Deny for any agent still blocks the folder.
      [["codex", ALL, "deny"], ["*", ALL, "deny"], ["codex", FINANCE, "allow"]],
      // The folder is open now, and stays open.
      [["codex", FINANCE, "allow"]],
    ];
    for (const rules of quiet) expect(cell(await setup(...rules).text("/rules")), JSON.stringify(rules)).not.toContain("data-confirm-ask");
  });

  it("the edit page of the default warns too, also for the default of any agent", async () => {
    const own = setup(["codex", ALL, "deny"], ["codex", FINANCE, "allow"]);
    const page = await own.text(`/rules/${own.id}/edit`);
    expect(warnings(page)).toEqual({ codex: OPENS });
    expect(page).toContain(`If you change the decision, the agent or the kind of request: ${OPENS}`);
    const any = setup(["*", ALL, "deny"], ["codex", FINANCE, "allow"]);
    expect(warnings(await any.text(`/rules/${any.id}/edit`))["*"]).toBe(OPENS);
  });

  it("names the folders that it knows", () => {
    const row = (id: number, resource: string, decision: RuleRow["decision"]): RuleRow => ({ id, agent: "codex", resource, operation: "*", decision, source: "owner", created_at: "2026-11-11T12:00:00.000Z", created_by_request: null, note: null });
    const rules = [row(1, ALL, "deny"), row(2, FINANCE, "allow"), row(3, "gdrive:folder:fldTax", "allow")];
    expect(cell(rulesPage(rules, ["codex"], CSRF, 0, undefined, new Map([[FINANCE, { name: "Finance", kind: "folder" }]])).html))
      .toContain("2 Drive folder rules, such as the Drive folder “Finance”.");
  });

  it("the script asks the question of the chosen decision, and a No stops the form", () => {
    let submit!: (e: object) => void;
    const confirm = vi.fn((_: string) => false);
    const document = { addEventListener: (type: string, handler: (e: object) => void) => { if (type === "submit") submit = handler; }, getElementById: (id: string) => id === "confirmation" ? confirmationDialog(confirm) : null, querySelectorAll: () => [], querySelector: () => null };
    runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener: () => undefined }, location: { pathname: "/rules", search: "" }, URLSearchParams });
    const send = (decision: string) => {
      const preventDefault = vi.fn();
      submit({ preventDefault, target: { elements: { namedItem: () => ({ value: decision }) }, getAttribute: (name: string) => ({ "data-confirm-ask": "ask?", "data-confirm-allow": "allow?" })[name] ?? null } });
      return preventDefault.mock.calls.length;
    };
    expect([send("ask"), send("allow"), send("deny")]).toEqual([1, 1, 0]);
    expect(confirm.mock.calls.map(([text]) => text)).toEqual(["ask?", "allow?"]);
  });
});

describe("the Rules page with many folder rules (M2)", () => {
  const agents = ["codex", "claude-code", "cursor"];
  const decisions = ["allow", "deny", "ask"] as const;
  const rows = (n: number): RuleRow[] => Array.from({ length: n }, (_, i) => ({ id: i + 1, agent: ["*", ...agents][i % 4]!, resource: `gdrive:folder:fld${i}`, operation: "*", decision: decisions[i % 3]!,
    source: "owner", created_at: "2026-11-11T12:00:00.000Z", created_by_request: null, note: null }));

  it("asks the policy the same number of times for 100 rules as for 400", () => {
    const decide = vi.spyOn(DrivePolicy.prototype, "decide");
    const calls = (n: number) => { decide.mockClear(); rulesPage(rows(n), agents, CSRF, 0); return decide.mock.calls.length; };
    const few = calls(100);
    expect(few).toBeGreaterThan(0);
    expect(calls(400)).toBe(few);
  });

  it("renders 3 agents and 100 folder rules in less than 250 ms", () => {
    const rules = rows(100);
    // The fastest of five: a busy machine must not fail the test.
    const times = Array.from({ length: 5 }, () => { const start = performance.now(); rulesPage(rules, agents, CSRF, 0); return performance.now() - start; });
    expect(Math.min(...times)).toBeLessThan(250);
  });
});

describe("the headline of an answer in the chat that approved nothing (m1)", () => {
  const chat = (items: Array<Partial<AuditItem>>) => headline(entry(items, { tool: "approve_request", approval_path: "chat", weak: true }));
  it("an unknown request", async () => {
    const app = makeApp({ [DOB]: fits });
    const c = { agent: app.agents.add("codex", { chatApproval: true }).agent, approver: new FakeApprover("chat") };
    await app.warden.approveRequest(c, "req_unknown", "allow_once");
    expect(last(app)).toMatchObject({ tool: "approve_request", items: [] });
    expect(headline(last(app))).toBe("Codex tried to answer an earlier request");
  });
  it("an expired request", async () => {
    let clock = new Date("2026-11-11T12:00:00Z");
    const app = makeApp({ [DOB]: fits }, () => clock);
    const c = { agent: app.agents.add("codex", { chatApproval: true }).agent, approver: new FakeApprover("chat") };
    const id = (await app.warden.ask(c, { question: "DOB?", purpose: "Tax form" })).pending!.request_id;
    clock = new Date("2027-01-11T12:00:00Z");
    await app.warden.approveRequest(c, id, "allow_once");
    expect(last(app).tool).toBe("approve_request");
    expect(headline(last(app))).toBe("Codex tried to answer a request that had expired");
  });
  it("needs a recorded approval, not only a delivery or an ignored answer", () => {
    expect(chat([{ outcome: "pending" }])).toBe("Codex tried to answer an earlier request");
    expect(chat([{ outcome: "already_delivered", ignored_answer: "allow_once" }])).toBe("Codex tried to answer an earlier request");
    expect(chat([{ outcome: "returned", approval: "allow_once" }])).toBe("Codex confirmed an approval");
    expect(chat([{ outcome: "approved" }])).toBe("Codex confirmed an approval");
  });
});

const RETURNED = { decision: "allow", outcome: "returned" } as const;
const DENIED = { decision: "deny", rule: "rule: deny (owner-all)", outcome: "denied" } as const;

it("a request with an allowed, a denied and a waiting item waits, and matches both partial filters (m2)", () => {
  const e = entry([RETURNED, DENIED, {}], { request_id: "req_three" });
  expect(activityTag(e)?.text).toBe("Waiting for you");
  expect([matchesKind(e, "partial"), matchesDecision(e, "partial"), matchesDecision(e, "waiting"), matchesKind(e, "requests")]).toEqual([true, true, true, true]);
  // Without a delivery, nothing is partial.
  const two = entry([DENIED, {}]);
  expect([matchesKind(two, "partial"), matchesDecision(two, "partial")]).toEqual([false, false]);
});

describe("the label of a group (m3)", () => {
  const settled = () => "settled" as const;
  const id = { request_id: "req_group" };
  const denied = { resource: DOB, ...DENIED };
  const asked = entry([denied, { resource: WINES }], id);
  const approved = entry([{ resource: WINES, approval: "allow_once", outcome: "approved" }], { ...id, tool: "owner_decision", approval_path: "owner" });
  const delivered = entry([denied, { resource: WINES, outcome: "returned" }], { ...id, tool: "check_request", approval_path: "owner" });
  const label = (...oldestFirst: AuditEntry[]) => activityGroupTag([...oldestFirst].reverse(), settled)?.text;

  it("tells the result of every item of the request", () => {
    expect(activityGroupTag([asked], () => "waiting")?.text).toBe("Waiting for you");
    expect(label(asked)).toBe("Denied by rule");
    expect(label(asked, approved)).toBe("Partially approved");
    expect(label(asked, approved, delivered)).toBe("Partially allowed");
  });

  it("an item that was denied first and delivered later is not a denial", () => {
    expect(label(entry([{ resource: WINES, ...DENIED }], id), approved, entry([{ resource: WINES, outcome: "returned" }], { ...id, tool: "check_request" }))).toBe("Approved by you");
  });

  it("keeps who decided when the last entry does not say it", () => {
    const refused = entry([{ resource: WINES, approval: "deny", rule: "approval", outcome: "denied" }], { ...id, tool: "owner_decision", approval_path: "owner" });
    expect(label(entry([{ resource: WINES }], id), refused, entry([{ resource: WINES, outcome: "denied" }], { ...id, tool: "check_request" }))).toBe("Denied by you");
    const withdrawn = entry([{ resource: WINES, approval: "deny", decision: "deny", rule: "approval withdrawn", outcome: "denied" }], { ...id, tool: "owner_decision", approval_path: "owner", withdrawal: { items: 1 } });
    expect(label(entry([{ resource: WINES }], id), approved, withdrawn)).toBe("Withdrawn by you");
  });

  it("a filter that hides the delivery does not change the label", () => {
    const again = { ...asked, tool: "check_request" } as AuditEntry;
    const scan = [delivered, approved, again, asked].map((e, n) => ({ seq: 4 - n, entry: e }));
    const page = auditPage(scan.slice(2), { kind: "denials", agent: "", limit: 100, view: "grouped" }, ["codex"], { ok: true }, Date.parse(asked.ts), undefined, settled, undefined, scan).html;
    const summary = /<summary class="event full">[\s\S]*?<\/summary>/.exec(page)![0];
    expect(summary).toContain("Partially allowed");
    expect(summary).not.toContain("Denied by rule");
  });
});
