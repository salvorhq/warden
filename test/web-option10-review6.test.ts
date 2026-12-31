import { confirmationDialog } from "./web-confirmation.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { CalendarPolicy } from "../src/calendar/policy.js";
import { DrivePolicy, type DriveTarget } from "../src/drive/policy.js";
import { NotionPolicy } from "../src/notion/policy.js";
import type { RuleRow, RuleStore } from "../src/rules.js";
import { rulesPage } from "../src/web/pages/rules.js";

/** Review round 6 of the Option 10 v2 pages. Fictional data only. */

const CSRF = "c".repeat(43);
const ALL = "gdrive:*";
const FINANCE = "gdrive:folder:fldFinance";
const TAX = "gdrive:folder:fldTax";
const FILE = "gdrive:file:docBudget";
const HOME = "gcal:calendar:sam@home.example";
const WORK = "gcal:calendar:sam@work.example";
const PAGE = `notion:page:${"a".repeat(32)}`;
const CHILD = `notion:page:${"b".repeat(32)}`;
const DECISIONS = ["allow", "ask", "deny"] as const;
type Rule = [agent: string, resource: string, decision: RuleRow["decision"], operation?: RuleRow["operation"]];

const rows = (rules: Rule[]): RuleRow[] => rules.map(([agent, resource, decision, operation = "*"], n) => ({ id: n + 1, agent, resource, operation, decision, source: "owner", created_at: "2026-11-11T12:00:00.000Z", created_by_request: null, note: null }));
const page = (rules: Rule[] | RuleRow[], agents = ["codex", "claude-code"]) => rulesPage(Array.isArray(rules[0]) ? rows(rules as Rule[]) : rules as RuleRow[], agents, CSRF, 0).html;
const removals = (html: string, id = 1) => [...html.matchAll(new RegExp(`action="/rules/${id}/delete"[^>]*data-confirm="([^"]*)"`, "g"))].map((m) => m[1]!);
const cell = (html: string, name: string) => html.split("<td>").find((part) => part.includes(`aria-label="${name}"`))!;
const attr = (part: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(part)?.[1];
const store = (rules: RuleRow[]) => {
  const allFor = (who: string, resource: string, source = "owner") => rules.filter((r) => r.agent === who && r.resource === resource && r.source === source);
  const find = (who: string, resource: string, source: string, op = "*") => allFor(who, resource, source).find((r) => r.operation === op);
  return { list: () => rules, allFor, find, findFor: (who: string, resource: string, source: string, op: string) => find(who, resource, source, op) ?? find(who, resource, source) } as unknown as RuleStore;
};
/** The same numbers in each run. */
const picker = (seed: number) => <T,>(from: readonly T[]): T => { seed = (seed * 1103515245 + 12345) % 2147483648; return from[Math.floor(seed / 65536) % from.length]!; };
const unique = (list: Rule[]) => rows([...new Map(list.map((r) => [`${r[0]} ${r[1]} ${r[3]}`, r])).values()]);

describe("an Ask rule for Drive names the Allow rules that pass without an approval (M1)", () => {
  const drive = (rules: Rule[]) => page(rules).split("Google Drive access</h2>")[1]!;
  it.each<[string, Rule[], string]>([
    ["a file rule", [["codex", ALL, "ask"], ["codex", FILE, "allow"]], "1 Drive file rule"],
    ["a folder rule", [["codex", ALL, "ask"], ["*", FINANCE, "allow"]], "1 Drive folder rule"],
    ["a rule for one kind of request", [["codex", ALL, "ask"], ["codex", ALL, "allow", "read"]], "1 operation rule for all of Google Drive"],
    ["several rules", [["codex", ALL, "ask"], ["codex", FILE, "allow"], ["codex", FINANCE, "allow"], ["codex", TAX, "allow"]], "1 Drive file rule and 2 Drive folder rules"],
  ])("%s", (_, rules, nouns) => {
    expect(drive(rules)).toContain(`Full Drive access needs your approval each time for codex, except where a custom Allow rule applies: ${nouns}.`);
  });

  it("a folder rule, a rule for one kind of request, and the text for no folder", () => {
    expect(drive([["codex", FINANCE, "ask"], ["codex", FILE, "allow"]])).toContain("only when you approve the request, except where a custom Allow rule applies: 1 Drive file rule.");
    expect(drive([["codex", ALL, "ask", "read"], ["codex", FILE, "allow"]])).toContain(", except where a custom Allow rule applies: 1 Drive file rule.");
    expect(drive([["codex", ALL, "ask"], ["codex", FILE, "allow"]])).toContain("An agent can use your Google Drive only when you approve the request, except where a custom Allow rule applies.");
  });

  it("names no exception when no Allow rule can pass", () => {
    const quiet: Rule[][] = [
      [["codex", ALL, "ask"]],
      // The agent's own Ask rule comes before the rule for any agent.
      [["codex", ALL, "ask"], ["*", ALL, "allow"]],
      [["codex", ALL, "ask"], ["claude-code", FILE, "allow"]],
      [["codex", ALL, "ask"], ["codex", FINANCE, "allow"], ["*", FINANCE, "deny"]],
      [["codex", ALL, "ask", "search"], ["codex", FILE, "allow", "read"]],
      // The nearest folder with a rule decides, not the rule on all of Drive.
      [["codex", FINANCE, "ask"], ["codex", ALL, "allow"]],
    ];
    for (const rules of quiet) expect(drive(rules), JSON.stringify(rules)).not.toContain("except where");
  });
});

describe("a default that changes from Ask to Allow names the custom Allow rules (M2)", () => {
  const TEXT = "1 Allow rule can take effect for Codex without your approval: 1 Google calendar rule. Without a question: adding.";
  it.each<[string, Rule[]]>([
    ["a saved Ask, a rule for any agent", [["codex", "gcal:*", "ask"], ["*", HOME, "allow", "create"]]],
    ["a saved Ask, a rule of the agent", [["codex", "gcal:*", "ask"], ["codex", HOME, "allow", "create"]]],
    ["no saved default", [["codex", HOME, "allow", "create"]]],
  ])("%s", (_, rules) => {
    const html = page(rules);
    const part = cell(html, "Google Calendar for Codex");
    expect(attr(part, "data-confirm-allow")).toBe(`Let Codex use all of Google Calendar without a question to you? ${TEXT}`);
    expect(part).not.toContain("If you choose");
    expect(html).toContain(`<b>Google Calendar for Codex.</b> If you choose Allow: ${TEXT}`);
    expect(part).not.toContain("data-confirm-ask");
  });

  it("the calendar policy lets the new event pass after the change", () => {
    const create = (decision: RuleRow["decision"]) => new CalendarPolicy(store(rows([["codex", "gcal:*", decision], ["*", HOME, "allow", "create"]])), 0).calendar({ agent: "codex", operation: "create", calendar: "sam@home.example", purposeFit: 1 }).kind;
    expect([create("ask"), create("allow")]).toEqual(["ask", "allow"]);
  });

  it("has no warning without an Allow rule that applies", () => {
    for (const rules of [[["codex", "gcal:*", "ask"]], [["codex", "gcal:*", "ask"], ["claude-code", HOME, "allow", "create"]]] as Rule[][]) {
      expect(page(rules)).not.toContain("<b>Google Calendar for Codex.</b>");
    }
  });
});

describe("the removal of a specific Calendar or Notion rule names the Allow rules that can apply (M3)", () => {
  it.each<[string, Rule[], string]>([
    ["Calendar Deny", [["codex", HOME, "deny"], ["codex", HOME, "allow", "create"]], "1 Google calendar rule. Without a question: adding."],
    ["Calendar Ask", [["codex", HOME, "ask"], ["*", HOME, "allow", "create"]], "1 Google calendar rule. Without a question: adding."],
    ["Calendar Deny, a wider Allow", [["codex", HOME, "deny"], ["codex", "gcal:*", "allow"]], "1 general rule for all of Google Calendar. Without a question: searching and reading."],
    ["Notion Deny", [["codex", PAGE, "deny"], ["codex", PAGE, "allow", "update"]], "1 Notion page rule. Without a question: changing."],
    ["Notion Deny, a page that can be inside", [["codex", PAGE, "deny"], ["codex", CHILD, "allow", "update"]], "1 Notion page rule. Without a question: changing."],
    ["Notion Ask", [["codex", PAGE, "ask", "update"], ["*", PAGE, "allow", "update"]], "1 Notion page rule. Without a question: changing."],
  ])("%s", (_, rules, text) => {
    const html = page(rules);
    const warning = `This can let 1 Allow rule take effect for Codex without your approval: ${text}`;
    expect(removals(html)).toHaveLength(1);
    expect(removals(html)[0]).toContain(warning);
    expect(html.replace(/<[^>]*>/g, "")).not.toContain(warning);
  });

  it("does not warn when the removal opens nothing", () => {
    const quiet: Rule[][] = [
      [["codex", HOME, "deny"], ["codex", WORK, "allow", "create"]],
      [["codex", HOME, "deny"], ["claude-code", HOME, "allow", "create"]],
      [["codex", HOME, "ask"], ["codex", HOME, "allow", "create"]],
      [["codex", PAGE, "deny", "read"], ["codex", PAGE, "allow", "update"]],
      [["codex", PAGE, "ask"], ["codex", CHILD, "allow", "update"]],
    ];
    for (const rules of quiet) expect(removals(page(rules))[0], JSON.stringify(rules)).not.toContain("without your approval");
  });

  it("never stays silent about a request that the real policy lets pass after the removal", () => {
    const pick = picker(11);
    const calendar = (rules: RuleRow[]) => ["sam@home.example", "sam@work.example"].flatMap((id) => (["search", "read", "create"] as const)
      .filter((operation) => new CalendarPolicy(store(rules), 0).calendar({ agent: "codex", operation, calendar: id, purposeFit: 1 }).kind === "allow").map((op) => `${id} ${op}`));
    const notion = (rules: RuleRow[]) => [{ id: "a".repeat(32), ancestors: [] }, { id: "b".repeat(32), ancestors: ["a".repeat(32)] }].flatMap((chain) => {
      const policy = new NotionPolicy(store(rules));
      return [...(["search", "read"] as const).filter((op) => policy.read("codex", op, chain).kind === "allow"), ...(["update"] as const).filter((op) => policy.write("codex", op, [chain], [chain], false).kind === "allow")].map((op) => `${chain.id} ${op}`);
    });
    for (const [targets, change, passed] of [[["gcal:*", HOME, WORK], "create", calendar], [["notion:*", PAGE, CHILD], "update", notion]] as const) {
      let opened = 0;
      for (let round = 0; round < 1500; round++) {
        const rules = unique(Array.from({ length: 5 }, (): Rule => [pick(["codex", "*"]), pick<string>(targets), pick(DECISIONS), pick(["*", "read", change] as const)]));
        // The removal of an Allow rule keeps its text of the earlier rounds.
        if (rules[0]!.decision === "allow") continue;
        const before = passed(rules);
        if (!passed(rules.slice(1)).some((x) => !before.includes(x))) continue;
        opened++;
        expect(removals(page(rules, ["codex"]))[0], JSON.stringify(rules)).toContain("without your approval");
      }
      expect(opened).toBeGreaterThan(50);
    }
  });
});

describe("the add form warns about the Allow rules that a new rule can open (M4)", () => {
  const TEXT = "This can let 1 Allow rule take effect for Codex without your approval: 1 Drive file rule. Without a question: searching and reading.";
  type Fields = Record<"kind" | "agent" | "decision" | "operation", string>;
  const START: Fields = { kind: "gdrive-folder", agent: "codex", decision: "ask", operation: "*" };
  /** Runs app.js with the add form of a page. */
  function open(html: string) {
    const tag = /<form method="post" action="\/rules" class="builder"[^>]*>/.exec(html)![0];
    const data = attr(tag, "data-add-warnings")?.replaceAll("&#34;", '"') ?? null;
    const values: Fields = { ...START };
    const listeners: Array<() => void> = [];
    let submit!: (e: object) => void;
    const confirm = vi.fn((_: string) => false);
    const element = () => ({ replaceChildren: () => undefined, dataset: {}, className: "", textContent: "" });
    const field = (name: keyof Fields) => ({ get value() { return values[name]; }, selectedOptions: [{ textContent: "", dataset: {}, getAttribute: () => "" }] });
    const form = { getAttribute: (name: string) => (name === "data-add-warnings" ? data : null), elements: { namedItem: field }, addEventListener: (_: string, run: () => void) => { listeners.push(run); } };
    const kind = { get value() { return values.kind; }, form, addEventListener: () => undefined, selectedOptions: [{ getAttribute: () => "" }] };
    const warning = { textContent: "server text", hidden: false };
    const icon = { dataset: { harness: "custom" }, cloneNode: () => element() };
    const byId: Record<string, object | null> = { kind, "add-warning": html.includes('id="add-warning"') ? warning : null, "agent-icons": { content: { children: [icon], querySelector: () => icon } },
      "agent-preview": element(), "service-preview": element(), "decision-preview": element() };
    const document = { addEventListener: (type: string, run: (e: object) => void) => { if (type === "submit") submit = run; }, getElementById: (id: string) => id === "confirmation" ? confirmationDialog(confirm) : byId[id] ?? null, querySelectorAll: () => [], querySelector: () => null, createElement: element };
    runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener: () => undefined }, location: { pathname: "/rules", search: "" }, URLSearchParams });
    return {
      warning,
      set(change: Partial<Fields>) { Object.assign(values, START, change); for (const run of listeners) run(); return warning.hidden ? "" : warning.textContent; },
      save() { confirm.mockClear(); const preventDefault = vi.fn(); submit({ preventDefault, target: form }); expect(preventDefault).toHaveBeenCalledTimes(confirm.mock.calls.length); return confirm.mock.calls[0]?.[0]; },
    };
  }

  it("shows, changes and hides the warning as the fields change, and asks before the save", () => {
    const form = open(page([["codex", FILE, "allow"]]));
    expect(form.warning).toEqual({ textContent: TEXT, hidden: false });
    for (const change of [{}, { decision: "allow" }, { kind: "gdrive-all" }]) {
      expect(form.set(change), JSON.stringify(change)).toBe(TEXT);
      expect(form.save()).toBe(`Save this rule? ${TEXT}`);
    }
    expect(form.set({ operation: "read" })).toBe(TEXT.replace("searching and reading", "reading"));
    for (const change of [{ decision: "deny" }, { agent: "claude-code" }, { kind: "gdrive-file" }, { kind: "email-address" }, { operation: "update" }]) {
      expect(form.set(change), JSON.stringify(change)).toBe("");
      expect(form.save()).toBeUndefined();
    }
  });

  it("a new Allow default for another integration gets the warning of the default table", () => {
    const form = open(page([["*", HOME, "allow", "create"]]));
    const text = "1 Allow rule can take effect for Codex without your approval: 1 Google calendar rule. Without a question: adding.";
    expect(form.set({ kind: "gcal-all", decision: "allow" })).toBe(text);
    expect(form.set({ kind: "gcal-all", decision: "ask" })).toBe("");
    expect(form.set({ kind: "gcal-calendar", decision: "allow" })).toBe("");
  });

  it("a file rule for one kind of request can hide the Ask rule for any agent on that file", () => {
    const form = open(page([["*", FILE, "ask"], ["codex", FINANCE, "allow"]]));
    expect(form.set({ kind: "gdrive-file", operation: "search" })).toBe("This can let 1 Allow rule take effect for Codex without your approval: 1 Drive folder rule. Without a question: reading.");
    expect(form.set({ kind: "gdrive-file" })).toBe("");
  });

  it("without a script, the form has a general warning, and a page without Allow rules has none", () => {
    expect(page([["codex", FILE, "allow"]])).toContain("A new Ask or Allow rule can let your other Allow rules take effect without your approval.");
    const html = page([["codex", ALL, "ask"]]);
    expect(html).not.toMatch(/add-warning/);
    expect(open(html).save()).toBeUndefined();
  });

  it("never stays silent about a request that DrivePolicy lets pass after a new Ask rule", () => {
    const pick = picker(5);
    const targets: DriveTarget[] = [["fldFinance"], ["fldTax"], ["fldFinance", "fldTax"], ["fldTax", "fldFinance"], []].flatMap((chain) => {
      const levels = chain.map((id) => [id]);
      return [{ levels }, { file: "docBudget", levels }];
    });
    const passed = (rules: RuleRow[]) => targets.flatMap((target, n) => (["search", "read", "create", "update", "move"] as const)
      .filter((operation) => new DrivePolicy(store(rules), 0).decide({ agent: "codex", operation, target, purposeFit: 1 }).kind === "allow").map((op) => `${n} ${op}`));
    let opened = 0;
    for (let round = 0; round < 1500; round++) {
      const rules = unique(Array.from({ length: 5 }, (): Rule => [pick(["codex", "*"]), pick([ALL, FINANCE, TAX, FILE]), pick(DECISIONS), pick(["*", "*", "read", "search", "update"] as const)]));
      const added = { ...rules[0]!, decision: "ask" as const };
      const old = rules.slice(1);
      const before = passed(old);
      if (!passed([added, ...old]).some((x) => !before.includes(x))) continue;
      opened++;
      const form = open(page(old, ["codex"]));
      expect(form.set({ kind: added.resource === ALL ? "gdrive-all" : added.resource === FILE ? "gdrive-file" : "gdrive-folder", agent: added.agent, operation: added.operation }), JSON.stringify([added, ...old])).toContain("without your approval");
    }
    expect(opened).toBeGreaterThan(20);
  });
});

describe("the Drive default without a rule for any kind of request (m1)", () => {
  const drive = (rules: Rule[]) => cell(page(rules), "Google Drive for Codex");
  it("a rule for one kind of request on all of Drive is not Folders only", () => {
    for (const agent of ["codex", "*"]) {
      expect(drive([[agent, ALL, "allow", "read"]])).toContain("selected disabled>No default</option>");
      expect(drive([[agent, ALL, "allow", "read"]])).not.toContain("Folders only");
    }
  });
  it("other rules keep the text", () => {
    for (const rules of [[["codex", FINANCE, "allow", "read"]], [["claude-code", ALL, "allow", "read"]]] as Rule[][]) expect(drive(rules)).toContain("Folders only</option>");
    const saved = drive([["codex", ALL, "ask"], ["codex", ALL, "allow", "read"]]);
    expect(saved).toContain('<option value="ask" selected>Ask me</option>');
    expect(saved).toContain('<option value="remove">No default</option>');
    expect(saved).not.toMatch(/selected[^>]*>No default|Folders only/);
  });
});

describe("the removal of the only rule that gives access to Drive (m2)", () => {
  const WARNING = /without your approval/;
  it("does not name a file rule that has no access then", () => {
    for (const rules of [
      [["codex", ALL, "ask"], ["codex", FILE, "allow"]],
      [["codex", FINANCE, "ask"], ["codex", FILE, "allow"]],
      [["*", ALL, "ask"], ["codex", FILE, "allow"], ["claude-code", FINANCE, "ask"]],
      [["codex", ALL, "ask"], ["codex", FILE, "allow"], ["*", FINANCE, "deny"]],
    ] as Rule[][]) for (const text of removals(page(rules))) expect(text, JSON.stringify(rules)).not.toMatch(WARNING);
  });
  it("still names it when another rule keeps the access", () => {
    for (const other of [["codex", TAX, "ask"], ["*", ALL, "ask"], ["*", TAX, "allow", "read"]] as Rule[]) {
      expect(removals(page([["codex", FINANCE, "ask"], ["codex", FILE, "allow"], other]))[0], JSON.stringify(other)).toMatch(WARNING);
    }
    expect(removals(page([["*", ALL, "ask"], ["codex", FILE, "allow"], ["codex", FINANCE, "ask"]]))[0]).toMatch(WARNING);
  });
});

describe("the Rules page with 800 rules stays under 250 ms", () => {
  const agents = ["codex", "claude-code", "cursor"];
  it.each<[string, (n: number) => Rule]>([
    ["Ask folders and file rules of many agents", (n) => (n % 2 ? ["*", `gdrive:folder:fld${n}`, "ask"] : [`agent-${n}`, `gdrive:file:doc${n}`, "allow"])],
    ["Ask file rules for any agent", (n) => (n % 2 ? ["*", `gdrive:file:doc${n}`, "ask"] : [`agent-${n}`, `gdrive:folder:fld${n}`, "allow"])],
    ["Ask rules on all of Drive", (n) => (n % 2 ? [`agent-${n}`, ALL, "ask"] : [`agent-${n - 1}`, `gdrive:file:doc${n}`, "allow"])],
    ["calendars", (n) => [["*", "codex"][n % 2]!, `gcal:calendar:c${n >> 1}@home.example`, DECISIONS[n % 3]!, n % 5 ? "*" : "create"]],
    ["Notion pages", (n) => [["*", "codex"][n % 2]!, `notion:page:${n.toString(16).padStart(32, "0")}`, DECISIONS[n % 3]!, n % 5 ? "*" : "update"]],
  ])("%s", (_, ruleOf) => {
    const rules = rows(Array.from({ length: 800 }, (_x, n) => ruleOf(n)));
    // The fastest of ten: a busy machine must not fail the test.
    const times = Array.from({ length: 10 }, () => { const start = performance.now(); page(rules, agents); return performance.now() - start; });
    expect(Math.min(...times)).toBeLessThan(250);
  });
});
