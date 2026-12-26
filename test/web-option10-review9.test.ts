import { confirmationDialog } from "./web-confirmation.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { CalendarPolicy } from "../src/calendar/policy.js";
import { GranolaPolicy } from "../src/granola/policy.js";
import { EmailPolicy } from "../src/messages/email/policy.js";
import { MessagePolicy } from "../src/messages/policy.js";
import type { RuleRow, RuleStore } from "../src/rules.js";
import { SqlitePolicy } from "../src/policy.js";
import { editRulePage, rulesPage, type VaultDefaultOf } from "../src/web/pages/rules.js";

/** Review rounds 9 to 14 of the Option 10 v2 pages. Fictional data only. */

const CSRF = "c".repeat(43);
const FOLDER = "granola:folder:team";
const MEETING = "granola:meeting:m1";
const ADDRESS = "email://addr/sam@bank.example";
const DOMAIN = "email://domain/bank.example";
const ACCOUNT = "email:work:*";
const CHAT = "whatsapp://chat/marta@s.whatsapp.net";
const LABEL = "label:legal";
const OTHER_LABEL = "label:family";
const OPERATIONS = ["search", "read", "digest"] as const;
const ALL_KINDS = "Without a question: searching, reading and getting a digest.";
type Rule = [agent: string, resource: string, decision: RuleRow["decision"], operation?: RuleRow["operation"], source?: RuleRow["source"]];

const rows = (rules: Rule[]): RuleRow[] => rules.map(([agent, resource, decision, operation = "*", source = "owner"], n) => ({ id: n + 1, agent, resource, operation, decision, source, created_at: "2026-11-11T12:00:00.000Z", created_by_request: null, note: null }));
const page = (rules: RuleRow[], agents = ["codex", "claude-code"], vaultDefault?: VaultDefaultOf) => rulesPage(rules, agents, CSRF, 0, undefined, undefined, undefined, undefined, undefined, false, vaultDefault).html;
const removals = (html: string, id = 1) => [...html.matchAll(new RegExp(`action="/rules/${id}/delete"[^>]*data-confirm="([^"]*)"`, "g"))].map((m) => m[1]!);
const store = (rules: RuleRow[]) => {
  const find = (who: string, resource: string, source: string, op = "*") => rules.find((r) => r.agent === who && r.resource === resource && r.source === source && r.operation === op);
  return { list: () => rules, find, findFor: (who: string, resource: string, source: string, op: string) => find(who, resource, source, op) ?? find(who, resource, source) } as unknown as RuleStore;
};
/** The same numbers in each run. */
const picker = (seed: number) => <T,>(from: readonly T[]): T => { seed = (seed * 1103515245 + 12345) % 2147483648; return from[Math.floor(seed / 65536) % from.length]!; };
const keyOf = (r: Rule) => `${r[0]} ${r[1]} ${r[3] ?? "*"} ${r[4] ?? "owner"}`;
const unique = (list: Rule[]) => [...new Map(list.map((r) => [keyOf(r), r])).values()];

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

const queryPolicy: Record<string, (rules: RuleRow[], operation: "search" | "read" | "digest") => boolean> = {
  gmail: (rules, operation) => new EmailPolicy(store(rules), { labelsOf: () => [], chatsOf: () => [] }, 0).requiresQueryApproval({ agent: "codex", operation, purposeFit: 1, accounts: ["work"] }),
  whatsapp: (rules, operation) => new MessagePolicy(store(rules), { labelsOf: () => [] }, 0).requiresQueryApproval({ agent: "codex", operation, purpose: "", taskId: null, need: "", purposeFit: 1 }),
};

/** The warning in the question before removal of the first rule. */
const warned = (rules: Rule[], vaultDefault?: VaultDefaultOf): string => {
  const html = page(rows(rules), undefined, vaultDefault);
  const [question] = removals(html);
  expect(question).toBeDefined();
  const note = question!.match(/This can let .+$/)?.[0] ?? "";
  if (!note) expect(question).not.toContain("without your approval");
  return note;
};

/** Sends the edit form of the first rule through app.js. The answer is the question, or "" when there is none. */
function edit(rules: Rule[], change: Partial<Record<"agent" | "operation" | "decision", string>>, vaultDefault?: VaultDefaultOf): string {
  const list = rows(rules);
  const html = editRulePage(list[0]!, ["codex", "claude-code"], CSRF, undefined, undefined, list, vaultDefault).html;
  const value = /<form[^>]*? data-rule="([^"]*)"/.exec(html)?.[1]?.replaceAll("&#34;", '"') ?? null;
  let submit!: (e: object) => void;
  const confirm = vi.fn((_: string) => false);
  const document = { addEventListener: (type: string, run: (e: object) => void) => { if (type === "submit") submit = run; }, getElementById: (id: string) => id === "confirmation" ? confirmationDialog(confirm) : null, querySelectorAll: () => [], querySelector: () => null };
  runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener: () => undefined }, location: { pathname: "/rules/1/edit", search: "" }, URLSearchParams });
  const { agent, operation, decision } = list[0]!;
  const fields: Record<string, string> = { agent, operation, decision, ...change };
  submit({ preventDefault: () => undefined, target: { elements: { namedItem: (name: string) => ({ value: fields[name] }) }, getAttribute: (name: string) => (name === "data-rule" ? value : null) } });
  return confirm.mock.calls[0]?.[0] ?? "";
}
const dropped = (name: string, before: Rule[], after: Rule[]) => OPERATIONS.some((op) => queryPolicy[name]!(rows(before), op) && !queryPolicy[name]!(rows(after), op));
const general = (service: string, what = ALL_KINDS) => `This can let 1 Allow rule take effect for Codex without your approval: 1 general rule for all of ${service}. ${what}`;
const MESSAGES: Array<[name: string, all: string, target: string, service: string]> = [["gmail", "email:*", ADDRESS, "Gmail"], ["whatsapp", "whatsapp:*", CHAT, "WhatsApp"]];

describe("the edit form asks before Ask becomes Deny (M1)", () => {
  it.each(MESSAGES)("%s", (name, all, target, service) => {
    for (const resource of [target, LABEL]) for (const agent of ["codex", "*"]) {
      const rest: Rule[] = [["codex", all, "allow"]];
      const rules: Rule[] = [[agent, resource, "ask"], ...rest];
      expect(dropped(name, rules, [[agent, resource, "deny"], ...rest])).toBe(true);
      expect(edit(rules, { decision: "deny" })).toBe(`Change this rule? ${general(service)}`);
    }
    expect(edit([["codex", target, "ask", "read"], ["codex", all, "allow"]], { decision: "deny", operation: "*" })).toBe(`Change this rule? ${general(service, "Without a question: reading.")}`);
    // A shared Ask on all of the integration does not hide the agent's own Allow, but it asks about each query.
    expect(edit([["*", all, "ask"], ["codex", all, "allow"]], { decision: "deny" })).toBe(`Change this rule? ${general(service)}`);
  });

  it.each(MESSAGES)("%s: asks nothing when a query keeps its approval", (_, all, target) => {
    const quiet: Rule[][] = [
      [["codex", target, "ask"]],
      [["codex", target, "ask"], ["claude-code", all, "allow"]],
      [["codex", target, "ask"], ["codex", target, "ask", "read"], ["codex", all, "allow", "read"]],
      [["codex", target, "ask"], ["codex", all, "allow"], ["*", all, "ask"]],
      [["codex", target, "deny", "read"], ["codex", all, "allow"]],
      [["codex", all, "ask"], ["*", all, "allow"]],
    ];
    for (const rules of quiet) expect(edit(rules, { decision: "deny", operation: "*" }), JSON.stringify(rules)).toBe("");
  });

  it.each(MESSAGES)("%s: never stays silent when the real policy drops the query approval", (name, all, target) => {
    const pick = picker(53);
    const targets = [all, ...(name === "gmail" ? [ACCOUNT, DOMAIN] : []), target, LABEL];
    let lost = 0;
    for (let round = 0; round < 4000; round++) {
      const rules = unique([[pick(["codex", "*"]), pick(targets), "ask", pick(["*", "read"] as const)], ...Array.from({ length: 3 }, (): Rule => [pick(["codex", "*"]), pick(targets), pick(["allow", "allow", "ask", "deny"] as const), pick(["*", "*", "read"] as const)])]);
      const [first, ...rest] = rules as [Rule, ...Rule[]];
      const denied: Rule = [first[0], first[1], "deny", "*"];
      if (first[2] !== "ask" || rest.some((r) => keyOf(r) === keyOf(denied)) || !dropped(name, rules, [denied, ...rest])) continue;
      lost++;
      expect(edit(rules, { decision: "deny", operation: "*" }), JSON.stringify(rules)).toContain("without your approval");
    }
    expect(lost).toBeGreaterThan(50);
  });
});

describe("the removal of a shared Ask rule names the agent that loses the query approval (M2)", () => {
  it.each(MESSAGES)("%s", (name, all, target, service) => {
    const allow: Rule = ["codex", all, "allow"];
    for (const resource of [all, target, LABEL]) {
      const rules: Rule[] = [["*", resource, "ask"], allow];
      expect(dropped(name, rules, [allow])).toBe(true);
      expect(warned(rules), resource).toBe(general(service));
    }
    expect(warned([["*", all, "ask", "read"], allow])).toBe(general(service, "Without a question: reading."));
    expect(warned([["*", all, "ask"], ["codex", all, "allow", "read"]])).toContain("Without a question: reading.");
  });

  it.each(MESSAGES)("%s: stays quiet when another rule keeps the approval", (_, all, target) => {
    const allow: Rule = ["codex", all, "allow"];
    for (const rules of [
      [["*", all, "ask"], allow, ["codex", target, "ask"]],
      [["*", all, "ask"], allow, ["*", target, "ask"]],
      [["*", all, "ask", "read"], allow, ["*", all, "ask"]],
      [["*", all, "ask", "read"], ["codex", all, "allow", "digest"]],
      [["*", all, "ask", "read"], allow, ["codex", all, "deny", "read"]],
    ] as Rule[][]) expect(warned(rules), JSON.stringify(rules)).toBe("");
  });

  it.each(MESSAGES)("%s: never stays silent when the real policy drops the query approval", (name, all, target) => {
    const pick = picker(59);
    const targets = [all, all, ...(name === "gmail" ? [ACCOUNT, DOMAIN] : []), target, LABEL];
    let lost = 0;
    for (let round = 0; round < 3000; round++) {
      const rules = unique(Array.from({ length: 4 }, (): Rule => [pick(["codex", "*"]), pick(targets), pick(["allow", "ask", "deny"] as const), pick(["*", "*", "read"] as const)]));
      if (rules[0]![2] !== "ask" || !dropped(name, rules, rules.slice(1))) continue;
      lost++;
      expect(warned(rules), JSON.stringify(rules)).toContain("without your approval");
    }
    expect(lost).toBeGreaterThan(50);
  });
});

/** The address and the chat have both labels. */
const labels = { labelsOf: () => ["legal", "family"], chatsOf: () => [ADDRESS, CHAT] };
const passed = (rules: Rule[]) => OPERATIONS.flatMap((operation) => [
  ...(new EmailPolicy(store(rows(rules)), labels, 0).correspondent({ agent: "codex", operation, account: "work", address: "sam@bank.example", purposeFit: 1 }).kind === "allow" ? [`gmail ${operation}`] : []),
  ...(new MessagePolicy(store(rows(rules)), labels, 0).decide({ agent: "codex", operation, purpose: "", taskId: null, need: "", purposeFit: 1, chats: [CHAT] })[0]!.kind === "allow" ? [`whatsapp ${operation}`] : []),
]);
const LABEL_TARGETS = [LABEL, LABEL, OTHER_LABEL, "email:*", ACCOUNT, DOMAIN, ADDRESS, "whatsapp:*", CHAT];
const labelRules = (pick: ReturnType<typeof picker>): Rule[] => unique([[pick(["codex", "*"]), LABEL, pick(["deny", "ask"] as const), pick(["*", "read"] as const)], ...Array.from({ length: 4 }, (): Rule =>
  pick([0, 0, 0, 1]) ? ["codex", pick([ADDRESS, CHAT]), "allow", pick(["read", "digest"] as const), "grant"] : [pick(["codex", "*"]), pick(LABEL_TARGETS), pick(["allow", "allow", "ask", "deny"] as const), pick(["*", "*", "read"] as const)])]);

describe("a label rule warns about the Allow rules that it hides (M3)", () => {
  const OTHER = `This can let 1 Allow rule take effect for Codex without your approval: 1 label rule. ${ALL_KINDS}`;

  it.each(["deny", "ask"] as const)("another label on the same address and chat, after a %s", (decision) => {
    const rules: Rule[] = [["codex", LABEL, decision], ["codex", OTHER_LABEL, "allow"]];
    expect([passed(rules), passed(rules.slice(1)).length]).toEqual([[], 6]);
    expect(warned(rules)).toBe(OTHER);
    for (const change of [{ decision: decision === "deny" ? "ask" : "allow" }, { operation: "read" }, { agent: "claude-code" }]) expect(edit(rules, change), JSON.stringify(change)).toBe(`Change this rule? ${OTHER}`);
    expect(edit(rules, {})).toBe("");
  });

  it("names the Allow rules of both integrations, and each label rule one time", () => {
    const rules: Rule[] = [["codex", LABEL, "deny"], ["codex", OTHER_LABEL, "allow"], ["codex", "email:*", "allow"], ["codex", "whatsapp:*", "allow", "read"]];
    const text = "This can let 2 Allow rules take effect for Codex without your approval: 1 label rule and 1 general rule for all of Gmail. Without a question: searching, reading and getting a digest. "
      + "This can let 1 Allow rule take effect for Codex without your approval: 1 operation rule for all of WhatsApp. Without a question: reading.";
    expect(warned(rules)).toBe(text);
    expect(edit(rules, { decision: "ask" })).toBe(`Change this rule? ${text}`);
  });

  it("stays quiet when no other Allow rule can apply", () => {
    for (const rules of [
      [["codex", LABEL, "deny"]],
      [["codex", LABEL, "allow"], ["codex", OTHER_LABEL, "allow"]],
      [["codex", LABEL, "deny"], ["claude-code", OTHER_LABEL, "allow"]],
      [["codex", LABEL, "deny", "read"], ["codex", OTHER_LABEL, "allow", "digest"]],
      [["codex", LABEL, "deny"], ["codex", FOLDER, "allow"]],
      // The agent's own rule on the address or the chat decides before its label rule.
      [["codex", LABEL, "deny"], ["codex", ADDRESS, "allow"], ["codex", DOMAIN, "allow"], ["codex", CHAT, "allow"]],
    ] as Rule[][]) expect(warned(rules), JSON.stringify(rules)).toBe("");
  });

  it("never stays silent about a request that the real policies let pass after the removal or the edit", () => {
    const pick = picker(61);
    let opened = 0;
    for (let round = 0; round < 3000; round++) {
      const rules = labelRules(pick);
      if (rules[0]![2] === "allow") continue;
      const before = passed(rules);
      if (passed(rules.slice(1)).some((x) => !before.includes(x))) {
        opened++;
        expect(warned(rules), JSON.stringify(rules)).toContain("without your approval");
      }
      const asked: Rule[] = [[rules[0]![0], LABEL, "ask", rules[0]![3]!], ...rules.slice(1)];
      if (rules[0]![2] === "deny" && passed(asked).some((x) => !before.includes(x))) expect(edit(rules, { decision: "ask" }), JSON.stringify(rules)).toContain("without your approval");
    }
    expect(opened).toBeGreaterThan(50);
  });
});

describe("the add form warns when a new label rule activates an older permission (M4)", () => {
  it.each([["Gmail", ADDRESS, "email address rule"], ["WhatsApp", CHAT, "WhatsApp chat rule"]])("%s", (_, target, noun) => {
    const old: Rule[] = [["codex", LABEL, "deny"], ["codex", target, "allow", "read", "grant"]];
    expect([passed(old).length, passed([...old, ["codex", LABEL, "ask", "read"]]).length]).toEqual([0, 1]);
    const form = open(page(rows(old)));
    const text = `This can let 1 Allow rule take effect for Codex without your approval: 1 ${noun}. Without a question: reading.`;
    for (const decision of ["ask", "allow"]) expect(form({ kind: "label", decision, operation: "read" })).toBe(text);
    for (const change of [{ decision: "deny", operation: "read" }, { operation: "digest" }, { operation: "*" }, { operation: "read", agent: "claude-code" }] as Array<Record<string, string>>) expect(form({ kind: "label", ...change }), JSON.stringify(change)).toBe("");
  });

  it("names the older permissions of both integrations", () => {
    const text = open(page(rows([["*", LABEL, "deny"], ["codex", ADDRESS, "allow", "read", "grant"], ["codex", CHAT, "allow", "read", "grant"]])))({ kind: "label", agent: "*", operation: "read" });
    expect(text).toContain("1 email address rule.");
    expect(text).toContain("1 WhatsApp chat rule.");
  });

  it("stays quiet when a shared label Deny still blocks the older permission", () => {
    const old: Rule[] = [["*", LABEL, "deny"], ["codex", ADDRESS, "allow", "read", "grant"]];
    expect(passed([...old, ["codex", LABEL, "ask", "read"]])).toEqual([]);
    expect(open(page(rows(old)))({ kind: "label", operation: "read" })).toBe("");
  });

  it("never stays silent about a request that the real policies let pass", () => {
    const pick = picker(67);
    let opened = 0;
    for (let round = 0; round < 6000; round++) {
      const added: Rule = [pick(["codex", "*"]), LABEL, "ask", pick(["*", "read", "digest"] as const)];
      const old = labelRules(pick).filter((r) => keyOf(r) !== keyOf(added));
      const before = passed(old);
      if (!passed([...old, added]).some((x) => !before.includes(x))) continue;
      opened++;
      expect(open(page(rows(old), ["codex"]))({ kind: "label", agent: added[0], operation: added[3]! }), JSON.stringify([added, ...old])).toContain("without your approval");
    }
    expect(opened).toBeGreaterThan(20);
  });
});

describe("a label warning names only the integrations that can lose the query approval (m1)", () => {
  it("one integration, or both", () => {
    const text = (...rules: Rule[]) => open(page(rows([["codex", LABEL, "ask"], ...rules])))({ kind: "label", decision: "allow", operation: "read" });
    expect(text(["codex", "email:*", "allow"])).toMatch(/Then Gmail requests that need your approval now/);
    expect(text(["*", ACCOUNT, "allow"])).toMatch(/Then Gmail requests that need your approval now/);
    expect(text(["codex", "whatsapp:*", "allow"])).toMatch(/Then WhatsApp requests that need your approval now/);
    expect(text(["codex", "whatsapp:*", "allow", "digest"], ["codex", "email:*", "allow"])).toMatch(/Then Gmail requests that need your approval now/);
    expect(text(["codex", "whatsapp:*", "allow"], ["codex", "email:*", "allow"])).toMatch(/Then Gmail and WhatsApp requests that need your approval now/);
  });
});

describe("a warning about a Granola read includes the private notes (m2)", () => {
  const NOTES = "This can let 1 Allow rule take effect for Codex without your approval: 1 operation rule for all of Granola. Without a question: reading private notes.";
  const notes: Rule = ["codex", "granola:*", "allow", "private_notes"];
  const read: Rule = ["codex", "granola:*", "allow"];
  /** granola_get_meeting returns the private notes without a question (GranolaFlow). */
  const leaves = (rules: Rule[]) => { const policy = new GranolaPolicy(store(rows(rules))); return policy.meeting("codex", "read", "m1", ["team"]).kind === "allow" && policy.privateNotesAllowed("codex", "m1", ["team"]); };

  it.each([["folder", FOLDER], ["meeting", MEETING], ["default", "granola:*"]])("the removal of a read rule on one %s", (_, target) => {
    for (const agent of target === "granola:*" ? ["codex"] : ["codex", "*"]) for (const decision of ["deny", "ask"] as const) {
      const rules: Rule[] = [[agent, target, decision, "read"], read, notes];
      expect([leaves(rules), leaves(rules.slice(1))]).toEqual([false, true]);
      expect(warned(rules)).toBe(`This can let 1 Allow rule take effect for Codex without your approval: 1 general rule for all of Granola. Without a question: reading. ${NOTES}`);
    }
  });

  it("does not name them when they stay closed", () => {
    for (const rules of [
      [["codex", FOLDER, "deny", "read"], notes],
      [["codex", FOLDER, "deny", "search"], read, notes],
      [["codex", FOLDER, "deny", "read"], read, ["claude-code", "granola:*", "allow", "private_notes"]],
      [["codex", FOLDER, "deny", "read"], read, ["codex", FOLDER, "deny", "private_notes"], notes],
      [["codex", FOLDER, "deny", "read"], read, ["codex", "granola:*", "deny", "private_notes"], ["codex", MEETING, "allow", "private_notes"]],
    ] as Rule[][]) expect(warned(rules), JSON.stringify(rules)).not.toContain("private notes");
  });

  it("the add form does not say that a new Ask rule can hide a Granola Deny", () => {
    const old: Rule[] = [["*", "granola:*", "deny", "read"], ["codex", MEETING, "allow"], notes];
    expect(leaves(old)).toBe(false);
    for (const operation of ["read", "*", "search"] as const) {
      // GranolaPolicy keeps the Deny for all agents.
      expect(leaves([...old, ["codex", "granola:*", "ask", operation]])).toBe(false);
      expect(open(page(rows(old)))({ kind: "granola-all", operation }), operation).toBe("");
    }
    // A Deny for any kind of request still blocks the notes.
    expect(open(page(rows([["*", "granola:*", "deny"], ["codex", MEETING, "allow"], ["codex", MEETING, "allow", "private_notes"]])))({ kind: "granola-all", operation: "read" })).not.toContain("private notes");
  });

  it("never stays silent about the notes when the real policy lets them leave after the removal", () => {
    const pick = picker(71);
    let opened = 0;
    for (let round = 0; round < 4000; round++) {
      const rules = unique([[pick(["codex", "*"]), pick([FOLDER, MEETING, "granola:*"]), pick(["deny", "ask"] as const), pick(["*", "read", "read"] as const)], ...Array.from({ length: 4 }, (): Rule =>
        [pick(["codex", "*"]), pick([FOLDER, MEETING, "granola:*", "granola:*"]), pick(["allow", "allow", "ask", "deny"] as const), pick(["*", "read", "private_notes", "private_notes"] as const)])]);
      if (rules[0]![2] === "allow" || leaves(rules) || !leaves(rules.slice(1))) continue;
      opened++;
      expect(warned(rules), JSON.stringify(rules)).toContain("reading private notes");
    }
    expect(opened).toBeGreaterThan(50);
  });
});

/** Sends the form of one default through app.js. The answer is the question, or "" when there is none. */
function saveDefault(rules: Rule[], service: string, decision: string, agents = ["codex"]): { question: string; note: string } {
  const label = `aria-label="${service} for ${agents.length ? "Codex" : "Any agent"}"`;
  const html = page(rows(rules), agents);
  const cell = html.split("<td>").find((part) => part.includes(label))!.split("</td>")[0]!;
  const attributes = new Map([...cell.matchAll(/ (data-confirm[a-z-]*)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
  let submit!: (e: object) => void;
  const confirm = vi.fn((_: string) => false);
  const preventDefault = vi.fn();
  const document = { addEventListener: (type: string, run: (e: object) => void) => { if (type === "submit") submit = run; }, getElementById: (id: string) => id === "confirmation" ? confirmationDialog(confirm) : null, querySelectorAll: () => [], querySelector: () => null };
  runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener: () => undefined }, location: { pathname: "/rules", search: "" }, URLSearchParams });
  submit({ preventDefault, target: { elements: { namedItem: () => ({ value: decision }) }, getAttribute: (name: string) => attributes.get(name) ?? null } });
  expect(preventDefault).toHaveBeenCalledTimes(confirm.mock.calls.length);
  return { question: confirm.mock.calls[0]?.[0] ?? "", note: new RegExp(`<b>${service} for ${agents.length ? "Codex" : "Any agent"}\\.</b> If you choose Deny: ([^<]*)</p>`).exec(html)?.[1] ?? "" };
}

describe("a default asks before Ask becomes Deny (round 10, M1)", () => {
  it("Gmail: an Allow rule on one account loses the query approval", () => {
    const account: Rule = ["codex", ACCOUNT, "allow"];
    const rules: Rule[] = [["codex", "email:*", "ask"], account];
    expect(dropped("gmail", rules, [["codex", "email:*", "deny"], account])).toBe(true);
    const text = `This can let 1 Allow rule take effect for Codex without your approval: 1 email account rule. ${ALL_KINDS}`;
    expect(saveDefault(rules, "Gmail", "deny")).toEqual({ question: `Change this default to Deny? ${text}`, note: text });
  });

  it.each(MESSAGES)("%s: the default for any agent", (name, all, _, service) => {
    const own: Rule = ["codex", all, "allow"];
    const rules: Rule[] = [["*", all, "ask"], own];
    expect(dropped(name, rules, [["*", all, "deny"], own])).toBe(true);
    expect(saveDefault(rules, service, "deny", [])).toEqual({ question: `Change this default to Deny? ${general(service)}`, note: general(service) });
  });

  it("asks nothing when a query keeps its approval, or needs none now", () => {
    const quiet: Rule[][] = [
      [],
      [["codex", ACCOUNT, "allow"]],
      [["codex", "email:*", "ask"]],
      [["codex", "email:*", "allow"], ["codex", ACCOUNT, "allow"]],
      [["codex", "email:*", "ask"], ["codex", ACCOUNT, "allow"], ["codex", ADDRESS, "ask"]],
      [["*", "email:*", "ask"], ["codex", ACCOUNT, "allow"]],
    ];
    for (const rules of quiet) expect(saveDefault(rules, "Gmail", "deny"), JSON.stringify(rules)).toEqual({ question: "", note: "" });
  });
});

describe("the edit form asks before a Deny replaces the Ask rule of another agent (round 10, M2)", () => {
  it.each(MESSAGES)("%s", (name, all, target, service) => {
    for (const resource of [target, LABEL]) for (const agent of ["codex", "*"]) for (const operation of ["search", "read"] as const) for (const decision of ["allow", "ask", "deny"] as const) {
      const rest: Rule[] = [[agent, resource, "ask"], ["codex", all, "allow"]];
      const rules: Rule[] = [["claude-code", resource, decision, operation], ...rest];
      expect(dropped(name, rules, [[agent, resource, "deny", operation], ...rest])).toBe(true);
      expect(edit(rules, { agent, decision: "deny" }), JSON.stringify([agent, ...rules])).toBe(`Change this rule? ${general(service, `Without a question: ${operation === "read" ? "reading" : "searching"}.`)}`);
    }
    // The form can change the kind of request at the same time.
    const rules: Rule[] = [["claude-code", target, "deny", "search"], ["codex", target, "ask"], ["codex", all, "allow"]];
    expect(edit(rules, { agent: "codex", operation: "read", decision: "deny" })).toBe(`Change this rule? ${general(service, "Without a question: reading.")}`);
  });

  it.each(MESSAGES)("%s: names the Allow rules of the old agent too", (_, all, target, service) => {
    const question = edit([["claude-code", target, "ask", "read"], ["claude-code", all, "allow"], ["codex", target, "ask"], ["codex", all, "allow"]], { agent: "codex", decision: "deny" });
    expect(question).toContain("take effect for Claude Code without your approval");
    expect(question).toContain(general(service, "Without a question: reading."));
  });

  it.each(MESSAGES)("%s: asks nothing when the new agent keeps its approval", (_, all, target) => {
    const moved: Rule = ["claude-code", target, "allow", "read"];
    const quiet: Rule[][] = [
      [moved, ["codex", all, "allow"]],
      [moved, ["codex", target, "ask"]],
      [moved, ["codex", target, "ask"], ["codex", all, "allow", "digest"]],
      [moved, ["codex", target, "ask"], ["codex", all, "allow"], ["*", target, "ask"]],
      [moved, ["codex", target, "ask", "search"], ["codex", all, "allow"]],
    ];
    for (const rules of quiet) expect(edit(rules, { agent: "codex", decision: "deny" }), JSON.stringify(rules)).toBe("");
  });

  it.each(MESSAGES)("%s: never stays silent when the real policy drops the query approval", (name, all, target) => {
    const pick = picker(73);
    const targets = [all, ...(name === "gmail" ? [ACCOUNT, DOMAIN] : []), target, LABEL];
    let lost = 0;
    for (let round = 0; round < 8000; round++) {
      const resource = pick(targets);
      const [first, ...rest] = unique([[pick(["claude-code", "codex", "*"]), resource, pick(["allow", "ask", "deny"] as const), pick(["search", "read"] as const)],
        [pick(["codex", "*"]), resource, "ask"], ...Array.from({ length: 2 }, (): Rule => [pick(["codex", "*"]), pick(targets), pick(["allow", "allow", "ask", "deny"] as const), pick(["*", "*", "read"] as const)])]) as [Rule, ...Rule[]];
      const denied: Rule = [pick(["codex", "*"]), resource, "deny", pick(["search", "read"] as const)];
      if (denied[0] === first[0] || rest.some((r) => keyOf(r) === keyOf(denied)) || !dropped(name, [first, ...rest], [denied, ...rest])) continue;
      lost++;
      expect(edit([first, ...rest], { agent: denied[0], operation: denied[3]!, decision: "deny" }), JSON.stringify([denied, first, ...rest])).toContain("without your approval");
    }
    expect(lost).toBeGreaterThan(50);
  });
});

describe("a calendar query never loses its approval without a question (round 11, M1)", () => {
  const FAMILY = "gcal:calendar:family@group.calendar.google.com";
  const WORK = "gcal:calendar:work@group.calendar.google.com";
  const EVENT = "gcal:event:family@group.calendar.google.com:dentist";
  const EVENT_2 = "gcal:event:family@group.calendar.google.com:school";
  const WORK_EVENT = "gcal:event:work@group.calendar.google.com:review";
  const CALENDAR_OPERATIONS = ["search", "read", "create"] as const;
  /** The queries that need an approval, by agent, calendar and kind of request. "cursor" has no rule of its own. */
  const approvals = (rules: Rule[]) => {
    const policy = new CalendarPolicy(store(rows(rules)), 0);
    return ["codex", "claude-code", "cursor"].flatMap((agent) => [FAMILY, WORK].flatMap((uri) => CALENDAR_OPERATIONS
      .filter((operation) => policy.requiresApproval({ agent, operation, calendar: uri.slice("gcal:calendar:".length), purposeFit: 1 })).map((operation) => `${agent} ${uri} ${operation}`)));
  };
  const loses = (before: Rule[], after: Rule[]) => { const left = approvals(after); return approvals(before).some((x) => !left.includes(x)); };
  const text = (ops: string, rule = "Google calendar rule", who = "Codex") => `This can let 1 Allow rule take effect for ${who} without your approval: 1 ${rule}. Without a question: ${ops}.`;

  it("Ask becomes Deny on one event", () => {
    for (const agent of ["codex", "*"]) {
      const allow: Rule = ["codex", FAMILY, "allow"];
      expect(loses([[agent, EVENT, "ask"], allow], [[agent, EVENT, "deny"], allow])).toBe(true);
      expect(edit([[agent, EVENT, "ask"], allow], { decision: "deny" })).toBe(`Change this rule? ${text("searching and reading")}`);
    }
    expect(edit([["codex", EVENT, "ask"], ["*", "gcal:*", "allow", "read"]], { decision: "deny" })).toBe(`Change this rule? ${text("reading", "operation rule for all of Google Calendar")}`);
    expect(edit([["codex", EVENT, "ask"], ["codex", FAMILY, "allow", "create"]], { decision: "deny" })).toBe(`Change this rule? ${text("adding")}`);
    expect(edit([["*", EVENT, "ask"], ["*", FAMILY, "allow"]], { decision: "deny" })).toBe(`Change this rule? ${text("searching and reading", "Google calendar rule", "any agent")}`);
  });

  it("a Deny for one kind of request replaces the Ask rule of another agent", () => {
    for (const agent of ["codex", "*"]) for (const operation of ["search", "read"] as const) {
      const rest: Rule[] = [[agent, EVENT, "ask"], ["codex", FAMILY, "allow"]];
      const rules: Rule[] = [["claude-code", EVENT, "deny", operation], ...rest];
      expect(loses(rules, [[agent, EVENT, "deny", operation], ...rest])).toBe(true);
      expect(edit(rules, { agent })).toBe(`Change this rule? ${text(operation === "read" ? "reading" : "searching")}`);
    }
  });

  it("asks nothing when each query keeps its approval", () => {
    const allow: Rule = ["codex", FAMILY, "allow"];
    for (const rules of [
      [["codex", EVENT, "ask"]],
      [["codex", EVENT, "ask"], ["codex", WORK, "allow"]],
      [["codex", EVENT, "ask"], ["claude-code", FAMILY, "allow"]],
      [["codex", EVENT, "ask"], allow, ["codex", EVENT_2, "ask"]],
      [["codex", EVENT, "ask"], allow, ["*", EVENT, "ask"]],
      [["codex", EVENT, "ask"], ["codex", "gcal:*", "allow"], ["codex", FAMILY, "ask"]],
      [["codex", EVENT, "ask"], allow, ["*", "gcal:*", "deny"]],
    ] as Rule[][]) {
      expect(loses(rules, [["codex", EVENT, "deny"], ...rules.slice(1)]), JSON.stringify(rules)).toBe(false);
      expect(edit(rules, { decision: "deny" }), JSON.stringify(rules)).toBe("");
    }
  });

  it("never stays silent when CalendarPolicy drops an approval after an edit, a transfer, a removal or a new default", () => {
    const pick = picker(79);
    const targets = ["gcal:*", FAMILY, FAMILY, WORK, EVENT, EVENT, EVENT_2, WORK_EVENT];
    const lost = { edit: 0, transfer: 0, removal: 0, fallback: 0 };
    for (let round = 0; round < 12000; round++) {
      const rules = unique([[pick(["codex", "claude-code", "*"]), pick(targets), pick(["ask", "ask", "allow", "deny"] as const), pick(["*", "*", "read", "create"] as const)],
        ...Array.from({ length: 4 }, (): Rule => [pick(["codex", "codex", "claude-code", "*"]), pick(targets), pick(["allow", "allow", "ask", "deny"] as const), pick(["*", "*", "read", "create"] as const)])]);
      const [first, ...rest] = rules as [Rule, ...Rule[]];
      if (loses(rules, rest)) { lost.removal++; expect(warned(rules), JSON.stringify(rules)).toContain("without your approval"); }
      // A change to Allow opens the target of the rule itself, and the form shows that.
      const next: Rule = [pick(["codex", "claude-code", "*"]), first[1], pick(["deny", "deny", "ask"] as const), pick(["*", "read", "create"] as const)];
      if (!rest.some((r) => keyOf(r) === keyOf(next)) && loses(rules, [next, ...rest])) {
        lost[next[0] === first[0] ? "edit" : "transfer"]++;
        expect(edit(rules, { agent: next[0], operation: next[3]!, decision: next[2] }), JSON.stringify([next, ...rules])).toContain("without your approval");
      }
      // A Deny default closes each calendar, so it never drops an approval of an open one.
      const others = rules.filter((r) => keyOf(r) !== "codex gcal:* * owner");
      if (loses([...others, ["codex", "gcal:*", "ask"]], [...others, ["codex", "gcal:*", "deny"]])) lost.fallback++;
    }
    expect(lost.fallback).toBe(0);
    for (const n of [lost.edit, lost.transfer, lost.removal]) expect(n).toBeGreaterThan(50);
  });
});

describe("a default without a rule is not a saved Ask (round 11, M2)", () => {
  const cellOf = (rules: Rule[], service: string, agents = ["codex"]) => page(rows(rules), agents).split("<td>").find((part) => part.includes(`aria-label="${service} for `))!.split("</td>")[0]!;
  const chosen = (cell: string) => /<option value="([a-z]*)" selected/.exec(cell)?.[1];

  it.each<[string, string, string]>([["Gmail", ACCOUNT, "email:*"], ["WhatsApp", CHAT, "whatsapp:*"], ["Google Calendar", "gcal:calendar:a@b.example", "gcal:*"], ["Notion", "notion:page:0123456789abcdef0123456789abcdef", "notion:*"], ["Granola", FOLDER, "granola:*"]])("%s", (service, narrow, all) => {
    for (const agents of [["codex"], []]) {
      const agent = agents[0] ?? "*";
      const none = cellOf([[agent, narrow, "allow"]], service, agents);
      expect(none).toContain('<option value="" selected disabled>No default</option><option value="ask">Ask me</option>');
      expect(none).toContain('class="decision ask"');
      const saved = cellOf([[agent, narrow, "allow"], [agent, all, "ask"]], service, agents);
      expect(chosen(saved)).toBe("ask");
      expect(saved).not.toContain("No default");
    }
    // The default for any agent is a saved rule too, but not a rule of this agent (round 12, M2).
    expect(chosen(cellOf([["*", all, "ask"]], service))).toBe("inherited");
  });

  it("the saved Ask restores the approval of a Gmail query", () => {
    const account: Rule = ["codex", ACCOUNT, "allow"];
    expect(queryPolicy.gmail!(rows([account]), "search")).toBe(false);
    expect(queryPolicy.gmail!(rows([account, ["codex", "email:*", "ask"]]), "search")).toBe(true);
  });

  it("app.js shows Save when the owner chooses Ask, and keeps the first color without a choice", () => {
    const field = { value: "", className: "decision ask", selectedOptions: [{ defaultSelected: true }], getAttribute: () => null };
    let change = () => undefined as void;
    const toggle = vi.fn();
    const form = { elements: { namedItem: () => field }, classList: { toggle }, addEventListener: (_: string, run: () => void) => { change = run; } };
    const document = { addEventListener: () => undefined, getElementById: () => null, querySelectorAll: (query: string) => (query === ".default-cell" ? [form] : []), querySelector: () => null };
    runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener: () => undefined }, location: { pathname: "/rules", search: "" }, URLSearchParams });
    change();
    expect(toggle).toHaveBeenLastCalledWith("changed", false);
    expect(field.className).toBe("decision ask");
    Object.assign(field, { value: "ask", selectedOptions: [{ defaultSelected: false }] });
    change();
    expect(toggle).toHaveBeenLastCalledWith("changed", true);
  });
});

describe("two agents with the same name show their agent ID (round 11, M3)", () => {
  const agents = ["work-bot", "work_bot", "codex"];

  it("in the headers, the labels, the lists and the questions of the Rules page", () => {
    const html = page(rows([["work-bot", "email:*", "deny"], ["work-bot", ACCOUNT, "allow"], ["work_bot", "email:*", "ask"], ["work_bot", ACCOUNT, "allow"]]), agents);
    const headers = [.../<thead>(.*?)<\/thead>/s.exec(html)![1]!.matchAll(/<\/span>([^<]+)<\/span><\/th>/g)].map((m) => m[1]);
    expect(headers).toEqual(["Work Bot (work-bot)", "Work Bot (work_bot)", "Codex"]);
    for (const id of ["work-bot", "work_bot"]) {
      expect(html).toContain(`aria-label="Gmail for Work Bot (${id})"`);
      expect(html).toContain(`Let Work Bot (${id}) use all of Gmail without a question to you?`);
      expect(html).toContain(`<option value="${id}">Work Bot (${id})</option>`);
      expect(html).toContain(`Delete this rule? Always allow Work Bot (${id}) to read email in your work account.`);
    }
    expect(html).toContain("take effect for Work Bot (work-bot) without your approval");
    expect(html).toContain("take effect for Work Bot (work_bot) without your approval");
    expect(html).not.toMatch(/Work Bot(?! \(work[-_]bot\))/);
    expect(html).not.toContain("(codex)");
  });

  it("on the edit page, and for an agent that only a rule names", () => {
    const list = rows([["work-bot", ADDRESS, "ask"], ["work-bot", "email:*", "allow"]]);
    const html = editRulePage(list[0]!, agents, CSRF, undefined, undefined, list).html;
    expect(html).toContain("Now: Always ask before Work Bot (work-bot) reads");
    expect(html).not.toMatch(/Work Bot(?! \(work[-_]bot\))/);
    expect(page(list, ["work_bot"])).toContain('aria-label="Gmail for Work Bot (work_bot)"');
  });

  it("not for a name that one agent has, and not mixed up with any agent", () => {
    expect(page([], ["work-bot"])).not.toContain("(work-bot)");
    expect(page([], ["any-agent"])).toContain("Any Agent (any-agent)");
  });
});

describe("another WhatsApp label Ask rule keeps the query approval (round 11, m1)", () => {
  const all: Rule = ["codex", "whatsapp:*", "allow"];
  it("asks nothing in WhatsApp", () => {
    for (const target of [CHAT, LABEL]) for (const other of ["codex", "*"]) {
      const rest: Rule[] = [[other, OTHER_LABEL, "ask"], all];
      expect(dropped("whatsapp", [["codex", target, "ask"], ...rest], [["codex", target, "deny"], ...rest])).toBe(false);
      expect(edit([["codex", target, "ask"], ...rest], { decision: "deny" })).toBe("");
    }
    expect(saveDefault([["*", "whatsapp:*", "ask"], all, ["codex", LABEL, "ask"]], "WhatsApp", "deny", [])).toEqual({ question: "", note: "" });
  });

  it("still asks when the other label rule is for another kind of request or another agent", () => {
    expect(edit([["codex", CHAT, "ask"], ["codex", LABEL, "ask", "read"], all], { decision: "deny" })).toBe(`Change this rule? ${general("WhatsApp", "Without a question: searching and getting a digest.")}`);
    expect(edit([["codex", CHAT, "ask"], ["claude-code", LABEL, "ask"], all], { decision: "deny" })).toBe(`Change this rule? ${general("WhatsApp")}`);
  });

  it("still asks in Gmail, where the label can have no email address", () => {
    expect(edit([["codex", ADDRESS, "ask"], ["codex", LABEL, "ask"], ["codex", "email:*", "allow"]], { decision: "deny" })).toBe(`Change this rule? ${general("Gmail")}`);
  });
});

describe("an inherited default has an option of its own (round 12, M2)", () => {
  const cellOf = (rules: Rule[], service: string) => page(rows(rules), ["codex"]).split("<td>").find((part) => part.includes(`aria-label="${service} for `))!.split("</td>")[0]!;
  const options = (cell: string) => [...cell.matchAll(/<option value="([a-z]*)"( selected)?[^>]*>([^<]*)</g)].map((m) => ({ value: m[1]!, defaultSelected: Boolean(m[2]), text: m[3]! }));
  const describedBy = (cell: string) => {
    const attributes = new Map([...cell.matchAll(/ (aria-describedby)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
    return { getAttribute: (name: string) => attributes.get(name) ?? null, setAttribute: (name: string, value: string) => { attributes.set(name, value); }, removeAttribute: (name: string) => { attributes.delete(name); } };
  };
  /** Runs app.js on the select of a cell. The answer tells if Save shows after this choice. */
  const saves = (cell: string, value: string): boolean => {
    const all = options(cell);
    const field = { value: all.find((o) => o.defaultSelected)!.value, className: /class="(decision [a-z]+)"/.exec(cell)![1]!, ...describedBy(cell), get selectedOptions(): typeof all { return [all.find((o) => o.value === this.value)!]; } };
    const first = field.className;
    const from = field.getAttribute("aria-describedby");
    expect(from !== null).toBe(all.some((o) => o.value === "inherited"));
    let change!: () => void;
    let changed = false;
    const form = { elements: { namedItem: () => field }, classList: { toggle: (_: string, on: boolean) => { changed = on; } }, addEventListener: (_: string, run: () => void) => { change = run; } };
    const document = { addEventListener: () => undefined, getElementById: () => null, querySelectorAll: (query: string) => (query === ".default-cell" ? [form] : []), querySelector: () => null };
    runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener: () => undefined }, location: { pathname: "/rules", search: "" }, URLSearchParams });
    field.value = value;
    change();
    expect(field.className).toBe(value === "inherited" ? first : `decision ${value}`);
    // Only the inherited option comes from any agent.
    expect(field.getAttribute("aria-describedby")).toBe(value === "inherited" ? from : null);
    if (from) {
      field.value = "inherited";
      change();
      expect(field.getAttribute("aria-describedby")).toBe(from);
      field.value = value;
      change();
    }
    return changed;
  };

  it.each([["ask", "Ask me"], ["allow", "Allow"], ["deny", "Deny"]] as const)("a shared %s default: each explicit decision shows Save", (decision, label) => {
    const cell = cellOf([["*", "email:*", decision]], "Gmail");
    expect(options(cell).filter((o) => o.defaultSelected)).toEqual([{ value: "inherited", defaultSelected: true, text: `Inherited (${label})` }]);
    expect(cell).toContain(`class="decision ${decision}"`);
    for (const choice of ["ask", "allow", "deny"]) expect(saves(cell, choice), choice).toBe(true);
    expect(saves(cell, "inherited")).toBe(false);
  });

  it("a shared Deny that wins over the agent's own rule is inherited too", () => {
    const cell = cellOf([["*", "gcal:*", "deny"], ["codex", "gcal:*", "allow"]], "Google Calendar");
    expect(cell).toContain('<option value="inherited" selected>Inherited (Deny)</option>');
    for (const choice of ["ask", "allow", "deny"]) expect(saves(cell, choice), choice).toBe(true);
  });

  it("the agent's own rule is not inherited", () => {
    const cell = cellOf([["*", "email:*", "ask"], ["codex", "email:*", "ask"]], "Gmail");
    expect(cell).not.toContain("Inherited");
    expect(saves(cell, "ask")).toBe(false);
    expect(saves(cell, "deny")).toBe(true);
  });
});

describe("a vault rule warns about the Allow rule that it hides (round 12, M3)", () => {
  const ITEM = "vault://person/dob";
  const text = "This can let 1 Allow rule take effect for Codex without your approval: 1 Vault item rule.";
  const decide = (rules: Rule[], agent = "codex") => new SqlitePolicy(store(rows(rules)), { low: "ask", medium: "ask", high: "ask" }, 0)
    .decide({ agent, purpose: "", taskId: null, resources: [{ resource: { uri: ITEM, sensitivity: "high" }, purposeFit: 1 }] } as unknown as Parameters<SqlitePolicy["decide"]>[0])[0]!.kind;

  it.each(["deny", "ask"] as const)("the removal and the transfer of the agent's own %s rule", (decision) => {
    const shared: Rule = ["*", ITEM, "allow"];
    const rules: Rule[] = [["codex", ITEM, decision], shared];
    expect([decide(rules), decide([shared])]).toEqual([decision, "allow"]);
    expect(warned(rules)).toBe(text);
    for (const next of ["allow", "ask", "deny"]) expect(edit(rules, { agent: "claude-code", decision: next }), next).toBe(`Change this rule? ${text}`);
    const list = rows(rules);
    expect(editRulePage(list[0]!, ["codex", "claude-code"], CSRF, undefined, undefined, list).html).toContain(`<p class="hint">If you change the agent: ${text}</p>`);
  });

  it("stays quiet when no Allow rule can decide for the agent", () => {
    // With the same agent, the changed rule still decides.
    for (const decision of ["ask", "allow"]) expect(edit([["codex", ITEM, "deny"], ["*", ITEM, "allow"]], { decision })).toBe("");
    const quiet: Rule[][] = [
      [["codex", ITEM, "deny"]],
      [["codex", ITEM, "deny"], ["*", ITEM, "ask"]],
      [["codex", ITEM, "deny"], ["*", "vault://home/address", "allow"]],
      [["codex", ITEM, "deny"], ["claude-code", ITEM, "allow"]],
      [["*", ITEM, "deny"], ["codex", ITEM, "allow"]],
      [["codex", ITEM, "allow"], ["*", ITEM, "allow"]],
    ];
    for (const rules of quiet) {
      expect(warned(rules), JSON.stringify(rules)).toBe("");
      expect(edit(rules, { agent: "grok" }), JSON.stringify(rules)).toBe("");
    }
  });

  it("warns exactly when the real policy opens the item after the removal", () => {
    const pick = picker(17);
    let opened = 0;
    for (let round = 0; round < 1500; round++) {
      const rules = unique(Array.from({ length: 4 }, (): Rule => {
        const grant = pick([false, false, true]);
        return [grant ? "codex" : pick(["codex", "*"]), pick([ITEM, "vault://home/address"]), grant ? "allow" : pick(["allow", "ask", "deny"] as const), "*", grant ? "grant" : "owner"];
      }));
      if (rules[0]![0] !== "codex" || rules[0]![1] !== ITEM || rules[0]![4] !== "owner") continue;
      const opens = decide(rules) !== "allow" && decide(rules.slice(1)) === "allow";
      if (opens) opened++;
      expect(warned(rules), JSON.stringify(rules)).toBe(opens ? text : "");
    }
    expect(opened).toBeGreaterThan(20);
  });
});

describe("the add form counts the other WhatsApp Ask rules (round 12, m1)", () => {
  const all: Rule = ["codex", "whatsapp:*", "allow"];
  const add = (rules: Rule[], added: Rule) => open(page(rows(rules), ["codex"]))({ kind: added[1] === CHAT ? "whatsapp-chat" : "label", agent: added[0], decision: added[2], operation: added[3]! });

  it("asks nothing while another label Ask rule keeps the approval", () => {
    for (const decision of ["allow", "deny"] as const) for (const other of ["codex", "*"]) {
      const rules: Rule[] = [["codex", CHAT, "ask"], [other, OTHER_LABEL, "ask"], all];
      const added: Rule = ["codex", CHAT, decision, "read"];
      expect(dropped("whatsapp", rules, [...rules, added])).toBe(false);
      expect(add(rules, added)).toBe("");
    }
  });

  it("still asks when the other label rule is for another kind of request or another agent", () => {
    for (const other of [["codex", OTHER_LABEL, "ask", "search"], ["claude-code", OTHER_LABEL, "ask"]] as Rule[]) {
      const rules: Rule[] = [["codex", CHAT, "ask"], other, all];
      const added: Rule = ["codex", CHAT, "deny", "read"];
      expect(dropped("whatsapp", rules, [...rules, added])).toBe(true);
      expect(add(rules, added)).toContain("Then WhatsApp requests that need your approval now can pass without it.");
    }
    // The other Ask rule of one agent does not keep the approval of every agent.
    expect(add([["*", CHAT, "ask"], ["codex", OTHER_LABEL, "ask"], ["*", "whatsapp:*", "allow"]], ["*", CHAT, "deny", "read"])).toContain("replaces the Ask rule for reading");
  });

  it("a label rule names only Gmail then", () => {
    const text = add([["codex", LABEL, "ask"], ["codex", OTHER_LABEL, "ask"], all, ["codex", "email:*", "allow"]], ["codex", LABEL, "deny", "read"]);
    expect(text).toContain("Then Gmail requests that need your approval now");
  });

  it("never stays silent when the real policy drops the approval", () => {
    const pick = picker(71);
    let lost = 0;
    for (let round = 0; round < 3000; round++) {
      const added: Rule = [pick(["codex", "*"]), pick([CHAT, LABEL]), pick(["allow", "deny"] as const), pick(["search", "read", "digest"] as const)];
      const rules = unique([[pick(["codex", "*"]), "whatsapp:*", "allow"], ...Array.from({ length: 3 }, (): Rule => [pick(["codex", "*"]), pick([CHAT, LABEL, OTHER_LABEL]), pick(["ask", "ask", "deny"] as const), pick(["*", "*", "read"] as const)])]).filter((r) => keyOf(r) !== keyOf(added));
      if (!dropped("whatsapp", rules, [...rules, added])) continue;
      lost++;
      expect(add(rules, added), JSON.stringify([added, ...rules])).toContain("replaces the Ask rule");
    }
    expect(lost).toBeGreaterThan(20);
  });
});

describe("a vault rule warns when the default of the item is Allow (round 13, M1)", () => {
  const WINES = "vault://preferences/wines";
  const DOB = "vault://person/dob";
  const defaults = { low: "allow", medium: "ask", high: "ask" } as const;
  const levels: Record<string, "low" | "high"> = { [WINES]: "low", [DOB]: "high" };
  const vaultDefault = (uri: string) => { const sensitivity = levels[uri]; return sensitivity && { sensitivity, decision: defaults[sensitivity] }; };
  const text = (who: string) => `This can let the default for low sensitivity details take effect for ${who} without your approval: Allow.`;
  const decide = (rules: Rule[], agent: string, uri = WINES) => new SqlitePolicy(store(rows(rules)), defaults, 0)
    .decide({ agent, purpose: "", taskId: null, resources: [{ resource: { uri, sensitivity: levels[uri] }, purposeFit: 1 }] } as unknown as Parameters<SqlitePolicy["decide"]>[0])[0]!.kind;

  it.each([["deny", "codex"], ["ask", "codex"], ["deny", "*"], ["ask", "*"]] as const)("the removal and the transfer of the %s rule for %s", (decision, agent) => {
    const rules: Rule[] = [[agent, WINES, decision]];
    const expected = text(agent === "*" ? "any agent without its own rule" : "Codex");
    expect([decide(rules, "codex"), decide([], "codex")]).toEqual([decision, "allow"]);
    expect(warned(rules, vaultDefault)).toBe(expected);
    for (const next of ["allow", "ask", "deny"]) expect(edit(rules, { agent: "claude-code", decision: next }, vaultDefault), next).toBe(`Change this rule? ${expected}`);
    const list = rows(rules);
    expect(editRulePage(list[0]!, ["codex", "claude-code"], CSRF, undefined, undefined, list, vaultDefault).html).toContain(`<p class="hint">If you change the agent: ${expected}</p>`);
  });

  it("stays quiet when the default does not decide, or asks", () => {
    const quiet: Rule[][] = [
      [["codex", DOB, "deny"]],
      [["*", DOB, "ask"]],
      [["codex", "vault://unknown/item", "deny"]],
      [["codex", WINES, "deny"], ["*", WINES, "ask"]],
      [["codex", WINES, "ask"], ["*", WINES, "deny"]],
      [["codex", WINES, "allow"]],
      [["*", WINES, "allow"]],
    ];
    for (const rules of quiet) {
      expect(warned(rules, vaultDefault), JSON.stringify(rules)).toBe("");
      expect(edit(rules, { agent: "grok" }, vaultDefault), JSON.stringify(rules)).toBe("");
    }
    // The same agent keeps the rule. A rule for any agent still decides for the old agent.
    for (const change of [{ decision: "allow" }, { agent: "*" }]) expect(edit([["codex", WINES, "deny"]], change, vaultDefault), JSON.stringify(change)).toBe("");
  });

  it("names the rule that decides before the default", () => {
    expect(warned([["codex", WINES, "deny"], ["*", WINES, "allow"]], vaultDefault)).toBe("This can let 1 Allow rule take effect for Codex without your approval: 1 Vault item rule.");
  });

  it("warns exactly when the real policy opens the item after the removal", () => {
    const pick = picker(29);
    let opened = 0;
    for (let round = 0; round < 1500; round++) {
      const rules = unique(Array.from({ length: 3 }, (): Rule => {
        const grant = pick([false, false, true]);
        return [grant ? "codex" : pick(["codex", "*"]), pick([WINES, DOB]), grant ? "allow" : pick(["allow", "ask", "deny"] as const), "*", grant ? "grant" : "owner"];
      }));
      const [who, uri, , , source] = rules[0]!;
      if (source !== "owner") continue;
      // An agent without a rule shows what a rule for any agent does.
      const agent = who === "*" ? "grok" : who;
      const opens = decide(rules, agent, uri) !== "allow" && decide(rules.slice(1), agent, uri) === "allow";
      if (opens) opened++;
      expect(warned(rules, vaultDefault) !== "", JSON.stringify(rules)).toBe(opens);
    }
    expect(opened).toBeGreaterThan(50);
  });
});

describe("the add form counts the WhatsApp Ask rules of each agent with broad access (round 13, m2)", () => {
  const add = (rules: Rule[]) => open(page(rows(rules)))({ kind: "whatsapp-chat", agent: "*", decision: "deny", operation: "read" });
  const shared: Rule = ["*", CHAT, "ask"];
  const own: Rule = ["codex", LABEL, "ask"];
  const all: Rule = ["codex", "whatsapp:*", "allow"];

  it("asks nothing while each agent with broad access keeps an Ask rule", () => {
    expect(dropped("whatsapp", [shared, own, all], [shared, own, all, ["*", CHAT, "deny", "read"]])).toBe(false);
    expect(add([shared, own, all])).toBe("");
    expect(add([shared, own, all, ["claude-code", "whatsapp:*", "allow"], ["claude-code", OTHER_LABEL, "ask"]])).toBe("");
  });

  it("still asks when one agent with broad access has no other Ask rule", () => {
    for (const rest of [[all], [own, all, ["claude-code", "whatsapp:*", "allow"]], [own, ["*", "whatsapp:*", "allow"]], [["codex", LABEL, "ask", "search"], all]] as Rule[][]) {
      expect(add([shared, ...rest]), JSON.stringify(rest)).toContain("replaces the Ask rule for reading");
    }
  });
});

describe("the add form names the private notes for a new meeting rule (round 13, m3)", () => {
  const NOTES = "take effect for Codex without your approval: 1 operation rule for all of Granola. Without a question: reading private notes.";
  const notes: Rule = ["codex", "granola:*", "allow", "private_notes"];
  const leaves = (rules: Rule[]) => { const policy = new GranolaPolicy(store(rows(rules))); return policy.meeting("codex", "read", "m1", []).kind === "allow" && policy.privateNotesAllowed("codex", "m1", []); };
  const add = (rules: Rule[], change: Record<string, string>) => open(page(rows(rules)))({ kind: "granola-meeting", decision: "allow", operation: "read", ...change });

  it("asks when the new rule lets the notes leave", () => {
    for (const operation of ["read", "*"] as const) for (const agent of ["codex", "*"]) {
      expect([leaves([notes]), leaves([notes, [agent, MEETING, "allow", operation]])]).toEqual([false, true]);
      expect(add([notes], { operation, agent })).toBe(`This can let 1 Allow rule ${NOTES}`);
    }
  });

  it("does not name the new rule as the cause when reading is allowed already", () => {
    expect(add([notes, ["codex", "granola:*", "allow"]], {})).toBe(`1 Allow rule can ${NOTES}`);
  });

  it("stays quiet when the notes stay closed", () => {
    for (const change of [{ decision: "ask" }, { decision: "deny" }, { operation: "search" }, { operation: "transcript" }, { agent: "claude-code" }] as Array<Record<string, string>>) expect(add([notes], change), JSON.stringify(change)).toBe("");
    expect(add([["codex", "granola:*", "deny", "private_notes"], ["codex", MEETING, "allow", "private_notes"]], {})).toBe("");
    expect(add([["codex", "granola:*", "allow"]], {})).toBe("");
  });
});

describe("a broad WhatsApp Allow under an exact Deny loses no approval (round 14, m1)", () => {
  const all: Rule = ["codex", "whatsapp:*", "allow"];
  const add = (rules: Rule[], agent: string, operation = "read") => open(page(rows(rules)))({ kind: "whatsapp-chat", agent, decision: "deny", operation });

  it.each<[string, Rule[], string]>([
    ["an agent's own exact Deny", [["*", CHAT, "ask"], all, ["codex", "whatsapp:*", "deny", "read"]], "*"],
    ["a shared exact Deny", [["*", CHAT, "ask"], ["*", "whatsapp:*", "allow"], ["*", "whatsapp:*", "deny", "read"]], "*"],
    ["the exact Deny of the agent in the form", [["codex", CHAT, "ask"], all, ["codex", "whatsapp:*", "deny", "read"]], "codex"],
    ["the agent's own Deny over a shared Allow", [["codex", CHAT, "ask"], ["*", "whatsapp:*", "allow"], ["codex", "whatsapp:*", "deny"]], "codex"],
  ])("%s", (_, rules, agent) => {
    expect(dropped("whatsapp", rules, [...rules, [agent, CHAT, "deny", "read"]])).toBe(false);
    expect(add(rules, agent)).toBe("");
  });

  it("still asks for the other kinds of request, for an exact Allow, and for another agent", () => {
    const shared: Rule = ["*", CHAT, "ask"];
    const denied: Rule = ["codex", "whatsapp:*", "deny", "read"];
    expect(add([shared, all, denied], "*", "search")).toContain("replaces the Ask rule for searching");
    expect(add([shared, ["codex", "whatsapp:*", "deny"], ["codex", "whatsapp:*", "allow", "read"]], "*")).toContain("replaces the Ask rule for reading");
    expect(add([shared, all, denied, ["claude-code", "whatsapp:*", "allow"]], "*")).toContain("replaces the Ask rule for reading");
  });
});

describe("the add form names the private notes for a folder and for all of Granola (round 14, m2)", () => {
  const ONE = "take effect for Codex without your approval: 1 operation rule for all of Granola. Without a question: reading private notes.";
  const notes: Rule = ["codex", "granola:*", "allow", "private_notes"];
  const leaves = (rules: Rule[]) => { const policy = new GranolaPolicy(store(rows(rules))); return policy.meeting("codex", "read", "m1", ["team"]).kind === "allow" && policy.privateNotesAllowed("codex", "m1", ["team"]); };
  const add = (rules: Rule[], change: Record<string, string>) => open(page(rows(rules)))({ decision: "allow", operation: "read", ...change });
  const SCOPES: Array<[kind: string, resource: string]> = [["granola-meeting", MEETING], ["granola-folder", FOLDER], ["granola-all", "granola:*"]];

  it.each(SCOPES)("%s: asks when the new rule lets the notes leave", (kind, resource) => {
    for (const agent of ["codex", "*"]) {
      expect([leaves([notes]), leaves([notes, [agent, resource, "allow", "read"]])]).toEqual([false, true]);
      expect(add([notes], { kind, agent })).toBe(`This can let 1 Allow rule ${ONE}`);
      expect(leaves([notes, [agent, resource, "allow"]])).toBe(true);
      expect(add([notes], { kind, agent, operation: "*" })).toContain(`1 Allow rule`);
      expect(add([notes], { kind, agent, operation: "*" })).toContain("Without a question: reading private notes.");
    }
    // A rule for the notes of one meeting counts too.
    expect(add([["codex", MEETING, "allow", "private_notes"]], { kind })).toContain("1 Granola meeting rule. Without a question: reading private notes.");
  });

  it.each(SCOPES)("%s: stays quiet when the notes stay closed", (kind) => {
    for (const change of [{ decision: "ask" }, { decision: "deny" }, { operation: "search" }, { operation: "transcript" }, { agent: "claude-code" }] as Array<Record<string, string>>) expect(add([notes], { kind, ...change }), JSON.stringify(change)).toBe("");
    expect(add([["codex", "granola:*", "deny", "private_notes"], ["codex", MEETING, "allow", "private_notes"]], { kind })).toBe("");
  });

  it("granola-folder: names the notes one time, and not the rules under a Deny", () => {
    const text = add([["*", FOLDER, "deny", "read"], ["codex", MEETING, "allow", "read"], notes], { kind: "granola-folder" });
    expect(text).not.toContain("1 Granola meeting rule");
    expect(text.split("reading private notes")).toHaveLength(2);
  });

  // Codex R10 m1.
  it.each(SCOPES.slice(1))("%s: stays quiet when a Deny for reading on all of Granola stays in effect", (kind, resource) => {
    for (const denied of [["*", "granola:*", "deny", "read"], ["*", "granola:*", "deny"], ["codex", "granola:*", "deny", kind === "granola-all" ? "*" : "read"]] as Rule[]) {
      const rules = [denied, ["codex", MEETING, "allow", "read"], notes] as Rule[];
      expect(leaves([...rules, ["codex", resource, "allow", "read"]]), JSON.stringify(denied)).toBe(false);
      expect(add(rules, { kind }), JSON.stringify(denied)).toBe("");
    }
  });

  // Codex R11 m1.
  it("granola-all: the rule for any kind of request does not name the notes under a Deny for reading", () => {
    for (const denied of [["*", "granola:*", "deny", "read"], ["codex", "granola:*", "deny", "read"]] as Rule[]) {
      expect(leaves([denied, notes, ["codex", "granola:*", "allow"]])).toBe(false);
      expect(add([denied, notes], { kind: "granola-all", operation: "*" }), JSON.stringify(denied)).toBe("");
      // The other kinds of request stay in the warning.
      const text = add([denied, notes, ["codex", MEETING, "allow", "search"]], { kind: "granola-all", operation: "*" });
      expect(text).toContain("Without a question: searching.");
      expect(text).not.toContain("private notes");
    }
    // The new rule takes the place of the agent's own Deny for any kind of request.
    expect(leaves([notes, ["codex", "granola:*", "allow"]])).toBe(true);
    expect(add([["codex", "granola:*", "deny"], notes], { kind: "granola-all", operation: "*" })).toContain("Without a question: reading private notes.");
  });

  // Codex R12 m1.
  it("granola-all: a meeting rule for reading gives no warning under a Deny for reading that stays in effect", () => {
    const reads = (rules: Rule[]) => new GranolaPolicy(store(rows(rules))).meeting("codex", "read", "m1", []).kind;
    for (const denied of [["*", "granola:*", "deny", "read"], ["*", "granola:*", "deny"], ["codex", "granola:*", "deny", "read"]] as Rule[]) {
      for (const operation of ["read", "*"] as const) {
        const rules: Rule[] = [denied, ["codex", MEETING, "allow", operation]];
        expect(reads([...rules, ["codex", "granola:*", "allow"]]), JSON.stringify(rules)).toBe("deny");
        expect(add(rules, { kind: "granola-all", operation: "*" }), JSON.stringify(rules)).not.toMatch(/reading(?! transcripts)/);
      }
    }
    expect(add([["*", "granola:*", "deny", "read"], ["codex", MEETING, "allow", "read"]], { kind: "granola-all", operation: "*" })).toBe("");
    // Without the Deny, the warning stays.
    expect(add([["codex", MEETING, "allow", "read"]], { kind: "granola-all", operation: "*" })).toContain("1 Granola meeting rule. Without a question: reading.");
  });

  // Codex R13 m1.
  describe.each([["search", "searching"], ["read", "reading"], ["transcript", "reading transcripts"], ["*", "searching, reading and reading transcripts"]] as const)("a meeting rule under a Deny for %s on all of Granola", (operation, words) => {
    const allowed: Rule = ["codex", MEETING, "allow", operation];
    const passes = (rules: Rule[]) => (operation === "*" ? ["search", "read", "transcript"] as const : [operation]).some((op) => new GranolaPolicy(store(rows(rules))).meeting("codex", op, "m1", []).kind === "allow");
    const cellOf = (rules: Rule[]) => page(rows(rules), ["codex"]).split("<td>").find((part) => part.includes('aria-label="Granola for Codex"'))!.split("</td>")[0]!;

    it("gives no warning in the add form", () => {
      for (const who of operation === "*" ? ["*"] : ["*", "codex"]) {
        const rules: Rule[] = [[who, "granola:*", "deny", operation], allowed];
        expect(passes([...rules, ["codex", "granola:*", "allow"]])).toBe(false);
        expect(add(rules, { kind: "granola-all", operation: "*" }), who).toBe("");
      }
      expect(add([allowed], { kind: "granola-all", operation: "*" })).toContain(`Without a question: ${words}.`);
    });

    it("gives no warning in the table of the default rules", () => {
      const shared: Rule = ["*", "granola:*", "deny", operation];
      for (const own of [[], [["codex", "granola:*", "ask"]], [["codex", "granola:*", "deny"]]] as Rule[][]) {
        expect(passes([shared, allowed, ["codex", "granola:*", "allow"]])).toBe(false);
        expect(cellOf([shared, allowed, ...own]), JSON.stringify(own)).not.toContain("without your approval");
        // Without the shared Deny, the warning stays.
        expect(cellOf([allowed, ...own]), JSON.stringify(own)).toContain(`Without a question: ${words}.`);
      }
    });
  });

  it("granola-all: still asks when the new rule replaces the Deny for reading", () => {
    // A rule of the same agent for the same kind of request takes the place of the Deny.
    expect(leaves([notes, ["codex", "granola:*", "allow", "read"]])).toBe(true);
    expect(add([["codex", "granola:*", "deny", "read"], notes], { kind: "granola-all" })).toContain("Without a question: reading private notes.");
  });

  it("names the notes, and not a rule for searching under a Deny", () => {
    const text = add([["*", FOLDER, "deny", "search"], ["codex", MEETING, "allow", "search"], notes], { kind: "granola-folder", operation: "*" });
    expect(text).not.toContain("Without a question: searching.");
    expect(text).toContain("Without a question: reading private notes.");
  });
});

describe("the Rules page takes linear time with shared Ask rules, labels and private notes", () => {
  it.each<[string, (n: number) => Rule]>([
    ["one shared Ask default, many agents", (n) => (n === 0 ? ["*", "email:*", "ask"] : n % 2 ? [`agent-${n}`, "email:*", "allow"] : ["*", `email://addr/p${n}@bank.example`, "ask", "read"])],
    ["many label Deny rules", (n) => (n % 2 ? [`agent-${n}`, LABEL, "allow"] : ["*", `label:l${n}`, n % 4 ? "deny" : "ask", "read"])],
    ["many private notes", (n) => (n % 2 ? [`agent-${n}`, "granola:*", "allow", n % 4 === 1 ? "private_notes" : "read"] : ["*", `granola:meeting:m${n}`, "deny", "read"])],
  ])("%s", (_, make) => {
    const best = (count: number) => {
      const rules = rows(Array.from({ length: count }, (_x, n) => make(n)));
      return Math.min(...Array.from({ length: 8 }, () => { const start = performance.now(); page(rules, ["codex", "claude-code"]); return performance.now() - start; }));
    };
    best(800);
    // Eight times the rules: about 8 in linear time, 64 in quadratic time.
    expect(best(6400) / best(800)).toBeLessThan(24);
  });
});
