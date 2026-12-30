import { confirmationDialog } from "./web-confirmation.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditEntry, AuditItem } from "../src/audit.js";
import { DrivePolicy, type DriveTarget } from "../src/drive/policy.js";
import type { DriveOperationName } from "../src/messages/types.js";
import type { RuleRow } from "../src/rules.js";
import { activityGroupTag } from "../src/web/activity.js";
import { editRulePage, rulesPage } from "../src/web/pages/rules.js";
import { makeApp } from "./helpers.js";

/** Review round 5 of the Option 10 v2 pages. Fictional data only. */

const CSRF = "c".repeat(43);
const ALL = "gdrive:*";
const FINANCE = "gdrive:folder:fldFinance";
const TAX = "gdrive:folder:fldTax";
const FILE = "gdrive:file:docBudget";
const PAGE = `notion:page:${"a".repeat(32)}`;
const OPS = ["search", "read", "create", "update", "move"] as const;
const DECISIONS = ["allow", "ask", "deny"] as const;
type Rule = [agent: string, resource: string, decision: RuleRow["decision"], operation?: RuleRow["operation"]];

afterEach(() => { vi.restoreAllMocks(); });
const rows = (rules: Rule[]): RuleRow[] => rules.map(([agent, resource, decision, operation = "*"], n) => ({ id: n + 1, agent, resource, operation, decision, source: "owner", created_at: "2026-11-11T12:00:00.000Z", created_by_request: null, note: null }));
const page = (rules: RuleRow[], agents = ["codex", "claude-code"]) => rulesPage(rules, agents, CSRF, 0).html;
const plain = (text: string) => text.replaceAll("&#34;", '"');
/** The questions before the removal of the first rule, from every list that has it. */
const removals = (html: string, id = 1) => [...html.matchAll(new RegExp(`action="/rules/${id}/delete"[^>]*data-confirm="([^"]*)"`, "g"))].map((m) => m[1]!);
const cell = (html: string, name: string) => html.split("<td>").find((part) => part.includes(`aria-label="${name}"`))!;
const attr = (part: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(part)?.[1];

describe("the removal of a Drive rule names every Allow rule that can apply (M1, M3)", () => {
  const PROMISE = /only with your approval/i;
  it.each<[string, Rule[], string]>([
    ["a file rule", [["codex", ALL, "allow"], ["*", ALL, "ask"], ["codex", FILE, "allow"]], "1 Allow rule take effect for Codex without your approval: 1 Drive file rule."],
    ["a folder rule", [["codex", ALL, "allow"], ["*", ALL, "ask"], ["codex", FINANCE, "allow"]], "1 Allow rule take effect for Codex without your approval: 1 Drive folder rule."],
    ["an operation rule on all of Drive", [["codex", FINANCE, "deny"], ["codex", ALL, "ask"], ["codex", ALL, "allow", "read"]], "1 operation rule for all of Google Drive. Without a question: reading."],
    ["every kind", [["*", FINANCE, "ask"], ["codex", FILE, "allow"], ["codex", TAX, "allow", "update"], ["codex", ALL, "allow", "search"]],
      "3 Allow rules take effect for Codex without your approval: 1 Drive file rule, 1 Drive folder rule and 1 operation rule for all of Google Drive. Without a question: searching, reading and changing files."],
  ])("%s", (_, rules, text) => {
    const found = removals(page(rows(rules)));
    expect(found.length).toBeGreaterThan(0);
    for (const question of found) {
      expect(question).toContain(text);
      expect(question).not.toMatch(PROMISE);
    }
  });

  it("promises an approval only when no Allow rule can apply", () => {
    expect(removals(page(rows([["codex", ALL, "allow"], ["*", ALL, "ask"]])))[0]).toMatch(PROMISE);
  });

  it("does not name a rule that cannot apply", () => {
    const quiet: Rule[][] = [
      // Another file, a change that a file rule cannot allow, a rule of another agent, and a folder that stays denied.
      [["codex", FILE, "ask"], ["codex", "gdrive:file:docOther", "allow"]],
      [["codex", FINANCE, "deny"], ["codex", FILE, "allow", "update"]],
      [["codex", FINANCE, "deny"], ["claude-code", TAX, "allow"]],
      [["codex", FINANCE, "deny"], ["codex", TAX, "allow"], ["*", TAX, "deny"]],
      [["codex", FINANCE, "deny", "update"], ["codex", TAX, "allow", "read"]],
    ];
    for (const rules of quiet) expect(removals(page(rows(rules))).join(), JSON.stringify(rules)).not.toContain("without your approval");
  });

  it("never stays silent about a request that DrivePolicy lets pass after the removal", () => {
    let seed = 7;
    const pick = <T,>(from: readonly T[]): T => { seed = (seed * 1103515245 + 12345) % 2147483648; return from[Math.floor(seed / 65536) % from.length]!; };
    // The start of a search is not here: it gives no file, and Warden then checks each file that it finds.
    const targets: DriveTarget[] = [{ levels: [] }, { file: "docBudget", levels: [] }];
    for (const chain of [["fldFinance"], ["fldTax"], ["fldFinance", "fldTax"], ["fldTax", "fldFinance"]]) {
      const levels = chain.map((id) => [id]);
      targets.push({ levels }, { file: "docBudget", levels });
    }
    const passed = (rules: RuleRow[], agent: string) => {
      const allFor = (who: string, resource: string) => rules.filter((r) => r.agent === who && r.resource === resource);
      const policy = new DrivePolicy({ list: () => rules, allFor, find: (who, resource, _s, op = "*") => allFor(who, resource).find((r) => r.operation === op) }, 0);
      return targets.flatMap((target, n) => OPS.filter((operation: DriveOperationName) => policy.decide({ agent, operation, target, purposeFit: 1 }).kind === "allow").map((op) => `${n} ${op}`));
    };
    let opened = 0;
    for (let round = 0; round < 1500; round++) {
      const keys = new Map<string, Rule>();
      for (let n = 0; n < 5; n++) {
        const rule: Rule = [pick(["codex", "*"]), pick([ALL, FINANCE, TAX, FILE]), pick(DECISIONS), pick(["*", "*", "read", "search", "update"] as const)];
        keys.set(`${rule[0]} ${rule[1]} ${rule[3]}`, rule);
      }
      const rules = rows([...keys.values()]);
      const before = passed(rules, "codex");
      const after = passed(rules.slice(1), "codex");
      const context = JSON.stringify([...keys.values()]);
      const question = removals(page(rules, ["codex"]))[0]!;
      if (after.some((x) => !before.includes(x))) {
        opened++;
        expect(question, context).toMatch(/without your approval|without a question/i);
      }
      if (/Codex[^.]*only with your approval each time/.test(question)) expect(after, context).toEqual([]);
    }
    expect(opened).toBeGreaterThan(50);
  });
});

describe("the Rules page with 800 rules (M2)", () => {
  /** Five rules on each folder, with many sets of decisions. */
  const many = (folders: number, agentOf: (n: number) => string): RuleRow[] => rows(Array.from({ length: folders * 5 }, (_, i): Rule => {
    const folder = Math.floor(i / 5);
    return [agentOf(i), `gdrive:folder:fld${folder}`, DECISIONS[Math.floor(folder / 3 ** (i % 5)) % 3]!, OPS[i % 5]!];
  }));
  const agents = ["codex", "claude-code", "cursor"];
  const renderBudgetMs = /^(true|1)$/i.test(process.env.CI ?? "") ? 500 : 250;

  it.each<[string, (n: number) => string]>([["one agent", () => "codex"], ["any agent", () => "*"], ["four agents", (n) => ["*", ...agents][n % 4]!]])(`renders in less than ${renderBudgetMs} ms for %s`, (_, agentOf) => {
    const rules = many(160, agentOf);
    expect(rules).toHaveLength(800);
    // The fastest of ten: a busy machine must not fail the test.
    const times = Array.from({ length: 10 }, () => { const start = performance.now(); page(rules, agents); return performance.now() - start; });
    expect(Math.min(...times)).toBeLessThan(renderBudgetMs);
  });

  it("the policy calls grow no faster than the rules", () => {
    const decide = vi.spyOn(DrivePolicy.prototype, "decide");
    const calls = (rules: RuleRow[]) => { decide.mockClear(); page(rules, agents); return decide.mock.calls.length; };
    for (const agentOf of [() => "codex", () => "*"]) {
      const few = calls(many(80, agentOf));
      const more = calls(many(160, agentOf));
      expect(few).toBeGreaterThan(0);
      expect(more).toBeLessThanOrEqual(2.2 * few);
      // Ten calls for each distinct rule: five kinds of request, before and after.
      expect(more).toBeLessThanOrEqual(10 * 800);
    }
  });

  it("many agents with a rule on one target, or on all of Drive, stay linear in text", () => {
    const wide = (n: number) => page(rows(Array.from({ length: n }, (_, i): Rule => (i % 2 ? [`agent-${i}`, ALL, "ask"] : ["*", `gdrive:folder:fld${i}`, "deny"]))), agents).length;
    expect(wide(800)).toBeLessThan(2.2 * wide(400));
  });
});

describe("the edit page and a change of the agent, the decision or the kind of request (M4)", () => {
  const rules = rows([["codex", ALL, "deny"], ["codex", FINANCE, "allow"], ["claude-code", FILE, "allow"], ["cursor", FINANCE, "ask"]]);
  const CODEX = "This can let 1 Allow rule take effect for Codex without your approval: 1 Drive folder rule. Without a question: searching and reading.";
  const CLAUDE = "This can let 1 Allow rule take effect for Claude Code without your approval: 1 Drive file rule. Without a question: searching and reading.";

  /** Sends the form of the edit page through app.js. The answer is the question, or undefined when there is none. */
  function ask(html: string, change: Partial<Record<"agent" | "operation" | "decision", string>>, original = { agent: "codex", operation: "*", decision: "deny" }) {
    let submit!: (e: object) => void;
    const confirm = vi.fn((_: string) => false);
    const document = { addEventListener: (type: string, handler: (e: object) => void) => { if (type === "submit") submit = handler; }, getElementById: (id: string) => id === "confirmation" ? confirmationDialog(confirm) : null, querySelectorAll: () => [], querySelector: () => null };
    runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener: () => undefined }, location: { pathname: "/rules/1/edit", search: "" }, URLSearchParams });
    const fields: Record<string, string> = { ...original, ...change };
    const form = /<form[^>]*>/.exec(html)![0];
    const value = attr(form, "data-rule");
    const preventDefault = vi.fn();
    submit({ preventDefault, target: { elements: { namedItem: (name: string) => ({ value: fields[name] }) }, getAttribute: (name: string) => (name === "data-rule" && value ? plain(value) : null) } });
    expect(preventDefault).toHaveBeenCalledTimes(confirm.mock.calls.length);
    return confirm.mock.calls[0]?.[0];
  }
  const html = editRulePage(rules[0]!, ["codex", "claude-code", "cursor"], CSRF, undefined, undefined, rules).html;

  it("asks about the Allow rules of the old agent for each change", () => {
    for (const change of [{ decision: "ask" }, { decision: "allow" }, { operation: "update" }, { agent: "cursor" }]) expect(ask(html, change), JSON.stringify(change)).toBe(`Change this rule? ${CODEX}`);
  });
  it("asks about the Allow rules of the new agent too", () => {
    expect(ask(html, { agent: "claude-code", decision: "ask" })).toBe(`Change this rule? ${CODEX} ${CLAUDE}`);
    // A Deny for the new agent opens nothing for it.
    expect(ask(html, { agent: "claude-code" })).toBe(`Change this rule? ${CODEX}`);
  });
  it("asks nothing when only the note changes, or when the rule closes more", () => {
    expect(ask(html, {})).toBeUndefined();
    const narrow = editRulePage({ ...rules[0]!, operation: "read" }, ["codex"], CSRF, undefined, undefined, [{ ...rules[0]!, operation: "read" }, ...rules.slice(1)]).html;
    expect(ask(narrow, { operation: "*" }, { agent: "codex", operation: "read", decision: "deny" })).toBeUndefined();
  });
  it("shows the warning without a script, and for a calendar or a Notion rule", () => {
    expect(html).toContain(`If you change the decision, the agent or the kind of request: ${CODEX}`);
    expect(html).toContain("If you choose another agent, the Allow rules of that agent can take effect without your approval.");
    for (const [all, one, noun] of [["gcal:*", "gcal:calendar:sam@home.example", "Google calendar rule"], ["notion:*", PAGE, "Notion page rule"]] as const) {
      const list = rows([["codex", all, "deny"], ["codex", one, "allow"]]);
      expect(ask(editRulePage(list[0]!, ["codex"], CSRF, undefined, undefined, list).html, { decision: "ask" })).toContain(`1 ${noun}`);
    }
  });
  it("a rule with no other Allow rule has no question", () => {
    expect(editRulePage(rules[0]!, ["codex"], CSRF, undefined, undefined, [rules[0]!]).html).not.toContain("data-rule");
  });
});

describe("a new default for any integration warns about its custom Allow rules (M5)", () => {
  it.each<[string, string, Rule, string]>([
    ["Google Calendar", "gcal:*", ["codex", "gcal:calendar:sam@home.example", "allow", "create"], "1 Google calendar rule. Without a question: adding."],
    ["Notion", "notion:*", ["*", PAGE, "allow", "update"], "1 Notion page rule. Without a question: changing."],
    ["Google Drive", ALL, ["codex", FILE, "allow"], "1 Drive file rule. Without a question: searching and reading."],
    ["Gmail", "email:*", ["codex", "email://addr/x@bank.example", "allow"], "1 email address rule."],
    ["Granola", "granola:*", ["codex", "granola:folder:team", "allow", "transcript"], "1 Granola folder rule. Without a question: reading transcripts."],
  ])("%s", (name, all, custom, text) => {
    const html = page(rows([["codex", all, "deny"], custom]));
    const part = cell(html, `${name} for Codex`);
    const warning = `This can let 1 Allow rule take effect for Codex without your approval: ${text}`;
    expect(attr(part, "data-confirm-ask")).toContain(warning);
    expect(attr(part, "data-confirm-allow")).toContain(warning);
    expect(part).not.toContain("If you choose");
    expect(html).toContain(`<b>${name} for Codex.</b> If you choose Ask me or Allow: ${warning}`);
    // The removal of the default opens the same rules.
    expect(removals(html)[0]).toContain(warning);
  });

  it("does not warn when nothing opens", () => {
    const calendar = "gcal:calendar:sam@home.example";
    const quiet: Rule[][] = [
      [["codex", "gcal:*", "deny"]],
      [["codex", "gcal:*", "ask"], ["codex", calendar, "allow"]],
      [["codex", "gcal:*", "deny"], ["claude-code", calendar, "allow"]],
      [["codex", "gcal:*", "deny"], ["codex", PAGE, "allow"]],
      // The Deny for any agent still blocks the calendar.
      [["codex", "gcal:*", "deny"], ["*", "gcal:*", "deny"], ["codex", calendar, "allow"]],
    ];
    for (const rules of quiet) expect(cell(page(rows(rules)), "Google Calendar for Codex"), JSON.stringify(rules)).not.toContain("data-confirm-ask");
  });

  it("the calendar policy lets the event pass after the change", async () => {
    const { CalendarPolicy } = await import("../src/calendar/policy.js");
    const app = makeApp();
    const rule = app.rules.setOwnerRule("codex", "gcal:*", "deny");
    app.rules.setOwnerRule("codex", "gcal:calendar:sam@home.example", "allow", "create");
    const create = () => new CalendarPolicy(app.rules, 0).calendar({ agent: "codex", operation: "create", purposeFit: 1, calendar: "sam@home.example" }).kind;
    expect(create()).toBe("deny");
    app.rules.updateOwnerRule(rule.id, { agent: "codex", decision: "ask", operation: "*", note: null });
    expect(create()).toBe("allow");
  });
});

describe("the label of calls that share only a task (m1)", () => {
  const call = (item: Partial<AuditItem>, over: Partial<AuditEntry> = {}): AuditEntry => ({
    ts: "2026-11-11T12:00:00.000Z", agent: "codex", tool: "ask", question: null, purpose: null, task_id: "task-1", jev: null, approval_path: "none", weak: false, status: "ok", request_id: null,
    items: [{ resource: "vault://person/dob", decision: "deny", rule: "rule: deny (owner-all)", outcome: "denied", ...item }], ...over,
  });
  const given = { decision: "allow", rule: "rule: allow (owner-all)", outcome: "returned" } as const;
  // Newest first.
  it("an allowed call does not hide an earlier denied call", () => {
    expect(activityGroupTag([call(given), call({})])?.text).toBe("Partially allowed");
    expect(activityGroupTag([call({}), call(given)])?.text).toBe("Partially allowed");
    expect(activityGroupTag([call(given), call({})].map((e) => ({ ...e, task_id: null })))?.text).toBe("Partially allowed");
  });
  it("two requests of one task keep their own results", () => {
    expect(activityGroupTag([call(given, { request_id: "req_b" }), call({}, { request_id: "req_a" })])?.text).toBe("Partially allowed");
  });
  it("one request still gives its final result", () => {
    expect(activityGroupTag([call(given, { request_id: "req_a" }), call({}, { request_id: "req_a" })])?.text).toBe("Allowed by rule");
  });
});
