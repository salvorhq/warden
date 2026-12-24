import { confirmationDialog } from "./web-confirmation.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { CalendarPolicy } from "../src/calendar/policy.js";
import { GranolaPolicy } from "../src/granola/policy.js";
import { EmailPolicy } from "../src/messages/email/policy.js";
import { MessagePolicy } from "../src/messages/policy.js";
import { NotionPolicy } from "../src/notion/policy.js";
import type { RuleRow, RuleStore } from "../src/rules.js";
import { rulesPage } from "../src/web/pages/rules.js";
import { kindOf } from "../src/web/targets.js";

/** Review round 7 of the Option 10 v2 pages. Fictional data only. */

const CSRF = "c".repeat(43);
const FOLDER = "granola:folder:team";
const OTHER_FOLDER = "granola:folder:board";
const MEETING = "granola:meeting:m1";
const ADDRESS = "email://addr/sam@bank.example";
const DOMAIN = "email://domain/bank.example";
const ACCOUNT = "email:work:*";
const CHAT = "whatsapp://chat/marta@s.whatsapp.net";
const CALENDAR = "gcal:calendar:sam@home.example";
const PAGE = `notion:page:${"a".repeat(32)}`;
const DECISIONS = ["allow", "ask", "deny"] as const;
type Rule = [agent: string, resource: string, decision: RuleRow["decision"], operation?: RuleRow["operation"], source?: RuleRow["source"]];

const rows = (rules: Rule[]): RuleRow[] => rules.map(([agent, resource, decision, operation = "*", source = "owner"], n) => ({ id: n + 1, agent, resource, operation, decision, source, created_at: "2026-11-11T12:00:00.000Z", created_by_request: null, note: null }));
const page = (rules: RuleRow[], agents = ["codex", "claude-code"]) => rulesPage(rules, agents, CSRF, 0).html;
const removals = (html: string, id = 1) => [...html.matchAll(new RegExp(`action="/rules/${id}/delete"[^>]*data-confirm="([^"]*)"`, "g"))].map((m) => m[1]!);
const store = (rules: RuleRow[]) => {
  const find = (who: string, resource: string, source: string, op = "*") => rules.find((r) => r.agent === who && r.resource === resource && r.source === source && r.operation === op);
  return { list: () => rules, find, findFor: (who: string, resource: string, source: string, op: string) => find(who, resource, source, op) ?? find(who, resource, source) } as unknown as RuleStore;
};
/** The same numbers in each run. */
const picker = (seed: number) => <T,>(from: readonly T[]): T => { seed = (seed * 1103515245 + 12345) % 2147483648; return from[Math.floor(seed / 65536) % from.length]!; };
const keyOf = (r: Rule) => `${r[0]} ${r[1]} ${r[3] ?? "*"} ${r[4] ?? "owner"}`;
const unique = (list: Rule[]) => [...new Map(list.map((r) => [keyOf(r), r])).values()];

/** The requests that the real policy lets pass without a question, for Codex. */
const noLabels = { labelsOf: () => [], chatsOf: () => [] };
const PASSED: Record<string, (rules: RuleRow[]) => string[]> = {
  granola: (rules) => [["m1", ["team"]], ["m1", ["team", "board"]], ["m2", ["team"]], ["m2", []]].flatMap(([id, folders]) => (["search", "read", "transcript", "private_notes"] as const)
    .filter((op) => new GranolaPolicy(store(rules)).meeting("codex", op, id as string, folders as string[]).kind === "allow").map((op) => `${id} ${folders} ${op}`)),
  gmail: (rules) => ["sam@bank.example", "kim@bank.example", "lee@shop.example"].flatMap((address) => (["search", "read", "digest"] as const)
    .filter((operation) => new EmailPolicy(store(rules), noLabels, 0).correspondent({ agent: "codex", operation, account: "work", address, purposeFit: 1 }).kind === "allow").map((op) => `${address} ${op}`)),
  whatsapp: (rules) => [CHAT, "whatsapp://chat/lee@s.whatsapp.net"].flatMap((chat) => (["search", "read", "digest"] as const)
    .filter((operation) => new MessagePolicy(store(rules), noLabels, 0).decide({ agent: "codex", operation, purpose: "", taskId: null, need: "", purposeFit: 1, chats: [chat] })[0]!.kind === "allow").map((op) => `${chat} ${op}`)),
  calendar: (rules) => ["sam@home.example", "sam@work.example"].flatMap((calendar) => (["search", "read", "create"] as const)
    .filter((operation) => new CalendarPolicy(store(rules), 0).calendar({ agent: "codex", operation, calendar, purposeFit: 1 }).kind === "allow").map((op) => `${calendar} ${op}`)),
  notion: (rules) => [{ id: "a".repeat(32), ancestors: [] }, { id: "b".repeat(32), ancestors: ["a".repeat(32)] }].flatMap((chain) => {
    const policy = new NotionPolicy(store(rules));
    return [...(["search", "read"] as const).filter((op) => policy.read("codex", op, chain).kind === "allow"), ...(["update"] as const).filter((op) => policy.write("codex", op, [chain], [chain]).kind === "allow")].map((op) => `${chain.id} ${op}`);
  }),
};
const TARGETS: Record<string, readonly string[]> = {
  granola: ["granola:*", FOLDER, OTHER_FOLDER, MEETING],
  gmail: ["email:*", ACCOUNT, DOMAIN, ADDRESS],
  whatsapp: ["whatsapp:*", CHAT],
  calendar: ["gcal:*", CALENDAR],
  notion: ["notion:*", PAGE, `notion:page:${"b".repeat(32)}`],
};
const OPS: Record<string, readonly RuleRow["operation"][]> = { granola: ["*", "*", "read", "transcript", "private_notes"], gmail: ["*", "*", "read", "digest"], whatsapp: ["*", "*", "read", "digest"], calendar: ["*", "*", "read", "create"], notion: ["*", "*", "read", "update"] };
/** Sometimes an older permission: a grant on one chat or address. */
const ruleOf = (pick: ReturnType<typeof picker>, name: string): Rule => {
  const leaf = { gmail: ADDRESS, whatsapp: CHAT }[name];
  if (leaf && pick([0, 0, 1])) return ["codex", leaf, "allow", pick(["read", "digest"] as const), "grant"];
  return [pick(["codex", "*"]), pick(TARGETS[name]!), pick(DECISIONS), pick(OPS[name]!)];
};

/** Runs app.js with the add form of a page. */
function open(html: string) {
  const data = /<form method="post" action="\/rules" class="builder"[^>]*?data-add-warnings="([^"]*)"/.exec(html)?.[1]?.replaceAll("&#34;", '"') ?? null;
  const values: Record<string, string> = { kind: "granola-all", agent: "codex", decision: "ask", operation: "*" };
  let changed = () => undefined as void;
  let submit!: (e: object) => void;
  const confirm = vi.fn((_: string) => false);
  const element = () => ({ replaceChildren: () => undefined, dataset: {}, className: "", textContent: "" });
  const form = { getAttribute: (name: string) => (name === "data-add-warnings" ? data : null), elements: { namedItem: (name: string) => ({ get value() { return values[name]; }, selectedOptions: [{ textContent: "", dataset: {}, getAttribute: () => "" }] }) },
    addEventListener: (_: string, run: () => void) => { const before = changed; changed = () => { before(); run(); }; } };
  const kind = { get value() { return values.kind; }, form, addEventListener: () => undefined, selectedOptions: [{ getAttribute: () => "" }] };
  const warning = { textContent: "", hidden: false };
  const icon = { dataset: { harness: "custom" }, cloneNode: () => element() };
  const byId: Record<string, object | null> = { kind, "add-warning": html.includes('id="add-warning"') ? warning : null, "agent-icons": { content: { children: [icon], querySelector: () => icon } },
    "agent-preview": element(), "service-preview": element(), "decision-preview": element() };
  const document = { addEventListener: (type: string, run: (e: object) => void) => { if (type === "submit") submit = run; }, getElementById: (id: string) => id === "confirmation" ? confirmationDialog(confirm) : byId[id] ?? null, querySelectorAll: () => [], querySelector: () => null, createElement: element };
  runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener: () => undefined }, location: { pathname: "/rules", search: "" }, URLSearchParams });
  /** The text in the form. The question before the save must have the same text. */
  return (change: Record<string, string>): string => {
    Object.assign(values, { agent: "codex", decision: "ask", operation: "*" }, change);
    changed();
    const text = warning.hidden ? "" : warning.textContent;
    confirm.mockClear();
    submit({ preventDefault: () => undefined, target: form });
    expect(confirm.mock.calls[0]?.[0] ?? "").toBe(text && `Save this rule? ${text}`);
    return text;
  };
}

describe("the add form warns for every integration where a new rule can hide a Deny (M1)", () => {
  it.each<[string, Rule[], string, string]>([
    ["Granola, all", [["*", "granola:*", "deny"], ["codex", MEETING, "allow"]], "granola-all", "1 Granola meeting rule. Without a question: searching, reading and reading transcripts."],
    ["Granola, one folder", [["*", FOLDER, "deny"], ["codex", MEETING, "allow"]], "granola-folder", "1 Granola meeting rule. Without a question: searching, reading and reading transcripts."],
    ["Gmail, all", [["*", "email:*", "deny"], ["codex", ADDRESS, "allow"]], "email-all", "1 email address rule. Without a question: searching, reading and getting a digest."],
    ["Gmail, one domain", [["*", DOMAIN, "deny"], ["codex", ADDRESS, "allow"]], "email-domain", "1 email address rule. Without a question: searching, reading and getting a digest."],
    ["WhatsApp, all", [["*", "whatsapp:*", "deny"], ["codex", CHAT, "allow"]], "whatsapp-all", "1 WhatsApp chat rule. Without a question: searching, reading and getting a digest."],
  ])("%s", (_, rules, kind, text) => {
    const html = page(rows(rules));
    const form = open(html);
    expect(form({ kind })).toBe(`This can let 1 Allow rule take effect for Codex without your approval: ${text}`);
    expect(form({ kind, decision: "allow" })).toContain(`take effect for Codex without your approval: ${text}`);
    expect(form({ kind, decision: "deny" })).toBe("");
    expect(form({ kind, agent: "claude-code" })).toBe("");
    // A rule for any agent does not hide the Deny for any agent. A rule for one kind of request does.
    expect(form({ kind, agent: "*" })).toBe("");
    for (const agent of ["codex", "*"]) for (const decision of ["ask", "allow"]) {
      expect(form({ kind, agent, decision, operation: "read" })).toBe(`This can let 1 Allow rule take effect for Codex without your approval: ${text.replace(/question: .*/, "question: reading.")}`);
    }
    expect(html).toContain("A new Ask or Allow rule can let your other Allow rules take effect without your approval.");
  });

  it("the Granola policy lets the meeting pass after the new Ask default", () => {
    const old: Rule[] = [["*", "granola:*", "deny"], ["codex", MEETING, "allow"]];
    expect(PASSED.granola!(rows(old))).toEqual([]);
    expect(PASSED.granola!(rows([...old, ["codex", "granola:*", "ask"]]))).toContain("m1 team read");
  });

  it("does not warn when the new rule opens nothing", () => {
    const quiet: Array<[Rule[], string]> = [
      [[["codex", MEETING, "allow"]], "granola-all"],
      [[["*", "granola:*", "ask"], ["codex", MEETING, "allow"]], "granola-all"],
      [[["*", "granola:*", "deny"], ["claude-code", MEETING, "allow"]], "granola-all"],
      [[["*", "granola:*", "deny"], ["codex", "granola:*", "ask"], ["codex", MEETING, "allow"]], "granola-all"],
      [[["*", MEETING, "deny"], ["codex", FOLDER, "allow"]], "granola-meeting"],
      [[["*", "granola:*", "deny"], ["codex", ADDRESS, "allow"]], "granola-all"],
      // In these integrations a Deny wins over every other rule.
      [[["*", "gcal:*", "deny"], ["codex", CALENDAR, "allow"]], "gcal-all"],
      [[["*", "notion:*", "deny"], ["codex", PAGE, "allow"]], "notion-all"],
    ];
    for (const [rules, kind] of quiet) expect(open(page(rows(rules)))({ kind }), JSON.stringify(rules)).toBe("");
  });

  it.each(["granola", "gmail", "whatsapp", "calendar", "notion"])("never stays silent about a request that the real policy lets pass after a new Ask rule: %s", (name) => {
    const pick = picker(17);
    let opened = 0;
    for (let round = 0; round < 12000; round++) {
      const added: Rule = [pick(["codex", "*"]), pick(TARGETS[name]!), "ask", pick(OPS[name]!)];
      const old = unique(Array.from({ length: 5 }, () => ruleOf(pick, name))).filter((r) => keyOf(r) !== keyOf(added));
      const before = PASSED[name]!(rows(old));
      if (!PASSED[name]!(rows([...old, added])).some((x) => !before.includes(x))) continue;
      opened++;
      expect(open(page(rows(old), ["codex"]))({ kind: kindOf(added[1]), agent: added[0], operation: added[3]! }), JSON.stringify([added, ...old])).toContain("without your approval");
    }
    if (name === "calendar" || name === "notion") expect(opened).toBe(0);
    else expect(opened).toBeGreaterThan(20);
  });
});

describe("the removal of a specific rule warns in every integration (M2)", () => {
  it.each<[string, Rule[], string]>([
    ["Gmail address Deny", [["codex", ADDRESS, "deny"], ["codex", "email:*", "allow"]], "1 general rule for all of Gmail. Without a question: searching, reading and getting a digest."],
    ["Gmail address Ask", [["codex", ADDRESS, "ask"], ["codex", DOMAIN, "allow", "read"]], "1 email domain rule. Without a question: reading."],
    ["Gmail domain Deny", [["codex", DOMAIN, "deny"], ["*", ADDRESS, "allow"]], "1 email address rule. Without a question: searching, reading and getting a digest."],
    ["Granola folder Deny", [["codex", FOLDER, "deny"], ["codex", MEETING, "allow"]], "1 Granola meeting rule. Without a question: searching, reading and reading transcripts."],
    ["Granola meeting Deny", [["codex", MEETING, "deny"], ["codex", FOLDER, "allow"]], "1 Granola folder rule. Without a question: searching, reading and reading transcripts."],
    ["WhatsApp chat Deny", [["codex", CHAT, "deny"], ["codex", "whatsapp:*", "allow"]], "1 general rule for all of WhatsApp. Without a question: searching, reading and getting a digest."],
    ["Calendar Deny", [["codex", CALENDAR, "deny"], ["codex", "gcal:*", "allow"]], "1 general rule for all of Google Calendar. Without a question: searching and reading."],
    ["Notion Deny", [["codex", PAGE, "deny"], ["codex", "notion:*", "allow"]], "1 general rule for all of Notion. Without a question: searching and reading."],
    ["Drive Deny", [["codex", "gdrive:file:docBudget", "deny"], ["codex", "gdrive:folder:fldFinance", "allow"]], "1 Drive folder rule. Without a question: searching and reading."],
  ])("%s", (_, rules, text) => {
    const html = page(rows(rules));
    const warning = `This can let 1 Allow rule take effect for Codex without your approval: ${text}`;
    expect(removals(html)).toHaveLength(1);
    expect(removals(html)[0]).toContain(warning);
    expect(html).toMatch(/<span class="muted">If you remove this rule: /);
    expect(html.split('<span class="muted">If you remove this rule: ')[1]).toContain(warning);
  });

  it("does not warn when the removal opens nothing", () => {
    const quiet: Rule[][] = [
      [["codex", ADDRESS, "deny"]],
      [["codex", ADDRESS, "deny"], ["codex", "email://addr/lee@shop.example", "allow"]],
      [["codex", ADDRESS, "deny"], ["claude-code", "email:*", "allow"]],
      [["codex", ADDRESS, "deny", "read"], ["codex", "email:*", "allow", "digest"]],
      [["codex", FOLDER, "deny"], ["codex", CHAT, "allow"]],
      [["codex", MEETING, "deny"], ["codex", "granola:meeting:m2", "allow"]],
      [["codex", ADDRESS, "allow"], ["codex", "email:*", "allow"]],
    ];
    for (const rules of quiet) expect(removals(page(rows(rules)))[0], JSON.stringify(rules)).not.toContain("without your approval");
  });

  it.each(["granola", "gmail", "whatsapp", "calendar", "notion"])("never stays silent about a request that the real policy lets pass after the removal: %s", (name) => {
    const pick = picker(23);
    let opened = 0;
    for (let round = 0; round < 2000; round++) {
      const rules = unique(Array.from({ length: 5 }, () => ruleOf(pick, name)));
      if (rules[0]![2] === "allow") continue;
      const before = PASSED[name]!(rows(rules));
      if (!PASSED[name]!(rows(rules.slice(1))).some((x) => !before.includes(x))) continue;
      opened++;
      expect(removals(page(rows(rules), ["codex"]))[0], JSON.stringify(rules)).toContain("without your approval");
    }
    expect(opened).toBeGreaterThan(50);
  });
});

describe("the Rules page with many message and meeting rules takes linear time", () => {
  it.each<[string, (n: number) => Rule]>([
    ["Gmail", (n) => [["*", `agent-${n}`][n % 2]!, `email://addr/p${n >> 1}@bank.example`, DECISIONS[n % 3]!, n % 5 ? "*" : "read"]],
    ["Granola", (n) => [["*", `agent-${n}`][n % 2]!, n % 4 < 2 ? `granola:folder:f${n >> 2}` : `granola:meeting:m${n}`, DECISIONS[n % 3]!, n % 5 ? "*" : "read"]],
    ["WhatsApp, one Deny default for each agent", (n) => (n % 2 ? [`agent-${n}`, "whatsapp:*", "deny"] : [`agent-${n + 1}`, `whatsapp://chat/c${n}@s.whatsapp.net`, "allow"])],
  ])("%s", (_, make) => {
    const rules = rows(Array.from({ length: 800 }, (_x, n) => make(n)));
    // The fastest of ten: a busy machine must not fail the test.
    const times = Array.from({ length: 10 }, () => { const start = performance.now(); page(rules, ["codex", "claude-code", "cursor"]); return performance.now() - start; });
    expect(Math.min(...times)).toBeLessThan(250);
  });
});
