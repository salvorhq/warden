import { confirmationDialog } from "./web-confirmation.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { GranolaPolicy } from "../src/granola/policy.js";
import { EmailPolicy } from "../src/messages/email/policy.js";
import { MessagePolicy } from "../src/messages/policy.js";
import type { RuleRow, RuleStore } from "../src/rules.js";
import { rulesPage } from "../src/web/pages/rules.js";
import { kindOf } from "../src/web/targets.js";

/** Review round 8 of the Option 10 v2 pages. Fictional data only. */

const CSRF = "c".repeat(43);
const FOLDER = "granola:folder:team";
const MEETING = "granola:meeting:m1";
const ADDRESS = "email://addr/sam@bank.example";
const DOMAIN = "email://domain/bank.example";
const OTHER_DOMAIN = "email://domain/shop.example";
const CHAT = "whatsapp://chat/marta@s.whatsapp.net";
const LABEL = "label:legal";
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

describe("the add form warns when a new rule replaces an Ask rule (M1)", () => {
  describe.each([
    ["gmail", "email:*", ADDRESS, "email-address", "emails from sam@bank.example", "Gmail"],
    ["whatsapp", "whatsapp:*", CHAT, "whatsapp-chat", "", "WhatsApp"],
  ])("%s", (name, all, target, kind, phrase, service) => {
    const old: Rule[] = [["codex", all, "allow"], ["codex", target, "ask"]];

    it.each(["allow", "deny"] as const)("a new %s rule for reading removes the query approval, and the form says so", (decision) => {
      expect(queryPolicy[name]!(rows(old), "read")).toBe(true);
      expect(queryPolicy[name]!(rows([...old, ["codex", target, decision, "read"]]), "read")).toBe(false);
      const html = page(rows(old));
      // open() also checks that the question before the save has the same text.
      const text = open(html)({ kind, decision, operation: "read" });
      expect(text).toContain("You have 1 Ask rule for Codex: ");
      expect(text).toContain(phrase);
      expect(text).toContain(`On the same target, this rule replaces the Ask rule for reading. Then ${service} requests that need your approval now can pass without it.`);
      expect(html).toContain("A new Allow or Deny rule for one kind of request can replace an Ask rule on the same target");
    });

    it("stays quiet when the new rule replaces no Ask rule, or no Allow rule is wide enough", () => {
      const form = open(page(rows(old)));
      expect(form({ kind, decision: "ask", operation: "read" })).toBe("");
      expect(form({ kind, decision: "allow", operation: "*" })).toBe("");
      expect(form({ kind, decision: "allow", operation: "read", agent: "claude-code" })).toBe("");
      for (const rules of [[["codex", target, "ask"]], [["codex", all, "allow", "digest"], ["codex", target, "ask"]], [...old, ["codex", target, "ask", "read"]], [["codex", all, "allow"], ["codex", target, "ask", "digest"]]] as Rule[][]) {
        expect(open(page(rows(rules)))({ kind, decision: "allow", operation: "read" }), JSON.stringify(rules)).toBe("");
      }
    });

    it("warns for an Ask rule for any agent, and for a label", () => {
      expect(open(page(rows([["codex", all, "allow"], ["*", target, "ask"]])))({ kind, agent: "*", decision: "deny", operation: "read" })).toContain("You have 1 Ask rule for any agent: ");
      const text = open(page(rows([["*", all, "allow"], ["codex", LABEL, "ask"]])))({ kind: "label", decision: "allow", operation: "search" });
      expect(text).toContain("You have 1 Ask rule for Codex: anything labelled legal.");
      expect(text).toContain(`Then ${service} requests`);
    });

    it("keeps the other warning of the form in front of this one", () => {
      const rules: Rule[] = [["*", all, "allow"], ["codex", target, "ask"], ["*", target, "deny"], ["codex", target, "allow", "digest", "grant"]];
      const text = open(page(rows(rules)))({ kind, decision: "allow", operation: "digest" });
      expect(text).toMatch(/^This can let 1 Allow rule take effect for Codex .* You have 1 Ask rule for Codex: /);
    });

    it("never stays silent when the real policy drops the query approval", () => {
      const pick = picker(31);
      const targets = name === "gmail" ? [all, "email:work:*", DOMAIN, ADDRESS, LABEL] : [all, CHAT, LABEL];
      let dropped = 0;
      for (let round = 0; round < 6000; round++) {
        const added: Rule = [pick(["codex", "*"]), pick(targets.filter((t) => !/^email:.*\*$|^whatsapp:\*$/.test(t))), pick(["allow", "deny"] as const), pick(["*", "read", "digest"] as const)];
        const list = unique([[pick(["codex", "*"]), all, "allow"], ...Array.from({ length: 3 }, (): Rule => [pick(["codex", "*"]), pick(targets), pick(["allow", "ask", "deny"] as const), pick(["*", "*", "read"] as const)])]).filter((r) => keyOf(r) !== keyOf(added));
        if (!(["search", "read", "digest"] as const).some((op) => queryPolicy[name]!(rows(list), op) && !queryPolicy[name]!(rows([...list, added]), op))) continue;
        dropped++;
        expect(open(page(rows(list), ["codex"]))({ kind: kindOf(added[1]), agent: added[0], decision: added[2], operation: added[3]! }), JSON.stringify([added, ...list])).toContain("replaces the Ask rule");
      }
      expect(dropped).toBeGreaterThan(20);
    });
  });

  it("names three targets at most", () => {
    const many: Rule[] = Array.from({ length: 9 }, (_, n): Rule => ["codex", `email://addr/p${n}@bank.example`, "ask"]);
    const text = open(page(rows([["codex", "email:*", "allow"], ...many])))({ kind: "email-address", decision: "allow", operation: "read" });
    expect(text).toContain("You have 9 Ask rules for Codex, such as emails from p0@bank.example, emails from p1@bank.example and emails from p2@bank.example.");
  });
});

/** The text in the row and the question before the removal of the first rule. */
const warned = (rules: Rule[]): string => {
  const html = page(rows(rules));
  const [question] = removals(html);
  const row = html.split('<li class="rule-row">').find((part) => part.includes('action="/rules/1/delete"'))!;
  const note = /<span class="muted">If you remove this rule: ([^<]*)<\/span>/.exec(row)?.[1] ?? "";
  if (note) expect(question).toContain(note);
  else expect(question).not.toContain("without your approval");
  return note;
};

describe("the delete warning counts the label Allow rules (M2)", () => {
  it.each([["Gmail address", ADDRESS], ["Gmail domain", DOMAIN], ["Gmail default", "email:*"], ["WhatsApp chat", CHAT], ["WhatsApp default", "whatsapp:*"]])("%s", (_, target) => {
    for (const agent of ["codex", "*"]) for (const decision of ["deny", "ask"] as const) {
      expect(warned([["codex", target, decision], [agent, LABEL, "allow"]])).toBe("This can let 1 Allow rule take effect for Codex without your approval: 1 label rule. Without a question: searching, reading and getting a digest.");
    }
    expect(warned([["codex", target, "deny"], ["codex", LABEL, "allow", "read"]])).toContain("1 label rule. Without a question: reading.");
    // Another agent, another kind of request, a kind that messages do not have, and an older permission.
    expect(warned([["codex", target, "deny"], ["claude-code", LABEL, "allow"]])).toBe("");
    expect(warned([["codex", target, "deny", "read"], ["codex", LABEL, "allow", "digest"]])).toBe("");
    expect(warned([["codex", target, "deny"], ["codex", LABEL, "allow", "transcript"]])).toBe("");
    expect(warned([["codex", target, "deny"], ["codex", LABEL, "allow", "read", "grant"]])).toBe("");
  });

  it("the real policies let the labelled target pass after the removal", () => {
    const labels = { labelsOf: () => ["legal"], chatsOf: () => [ADDRESS, CHAT] };
    const email = (rules: Rule[]) => new EmailPolicy(store(rows(rules)), labels, 0).correspondent({ agent: "codex", operation: "read", account: "work", address: "sam@bank.example", purposeFit: 1 }).kind;
    const chat = (rules: Rule[]) => new MessagePolicy(store(rows(rules)), labels, 0).decide({ agent: "codex", operation: "read", purpose: "", taskId: null, need: "", purposeFit: 1, chats: [CHAT] })[0]!.kind;
    const allow: Rule = ["codex", LABEL, "allow"];
    expect([email([["codex", ADDRESS, "deny"], allow]), email([allow])]).toEqual(["deny", "allow"]);
    expect([chat([["codex", CHAT, "deny"], allow]), chat([allow])]).toEqual(["deny", "allow"]);
  });

  it("does not count a label rule in another integration", () => {
    for (const target of [FOLDER, "granola:*", "gcal:calendar:sam@home.example", "gdrive:folder:fldFinance"]) expect(warned([["codex", target, "deny"], ["codex", LABEL, "allow"]]), target).toBe("");
  });
});

describe("the removal of a Granola Deny warns about the digest (M3)", () => {
  const DIGEST = "1 operation rule for all of Granola. Without a question: getting a digest.";
  const digest: Rule = ["codex", "granola:*", "allow", "digest"];
  /** granola_ask passes without a question for Codex (GranolaFlow). */
  const asks = (rules: Rule[]) => { const policy = new GranolaPolicy(store(rows(rules))); return policy.digest("codex").kind === "allow" && !policy.hasDenyRule("codex"); };

  it.each([["folder", FOLDER], ["meeting", MEETING]])("one %s", (_, target) => {
    for (const agent of ["codex", "*"]) for (const operation of ["read", "*", "digest", "transcript"] as const) {
      const rules: Rule[] = [[agent, target, "deny", operation], digest];
      expect([asks(rules), asks([digest])]).toEqual([false, true]);
      expect(warned(rules)).toBe(`This can let 1 Allow rule take effect for Codex without your approval: ${DIGEST}`);
    }
  });

  it("shows the digest next to the other Allow rules", () => {
    const text = warned([["codex", FOLDER, "deny", "read"], ["codex", "granola:*", "allow"], digest]);
    expect(text).toContain("1 general rule for all of Granola. Without a question: reading.");
    expect(text).toContain(DIGEST);
  });

  it("stays quiet when the digest stays closed", () => {
    const quiet: Rule[][] = [
      [["codex", FOLDER, "deny", "read"], digest, ["*", MEETING, "deny", "read"]],
      [["codex", FOLDER, "deny", "read"], ["claude-code", "granola:*", "allow", "digest"]],
      [["codex", FOLDER, "deny", "read"], ["codex", "granola:*", "ask", "digest"], ["*", "granola:*", "allow", "digest"]],
      [["codex", FOLDER, "deny", "read"], ["codex", MEETING, "allow", "digest"]],
      [["codex", FOLDER, "ask", "read"], digest],
    ];
    for (const rules of quiet) expect(warned(rules), JSON.stringify(rules)).toBe("");
  });

  it("warns exactly when the real policy opens the digest", () => {
    const pick = picker(41);
    let opened = 0;
    for (let round = 0; round < 3000; round++) {
      const rules = unique([[pick(["codex", "*"]), pick([FOLDER, MEETING]), "deny", pick(["*", "read"] as const)], ...Array.from({ length: 4 }, (): Rule =>
        [pick(["codex", "*"]), pick([FOLDER, MEETING, "granola:*", "granola:*"]), pick(["allow", "allow", "ask", "deny"] as const), pick(["*", "read", "digest", "digest"] as const)])]);
      if (rules[0]![2] !== "deny") continue;
      const opens = !asks(rules) && asks(rules.slice(1));
      if (opens) opened++;
      // A rule for any agent can also open the digest for an agent without rules.
      if (opens || rules[0]![0] === "codex") expect(warned(rules).includes("getting a digest"), JSON.stringify(rules)).toBe(opens);
    }
    expect(opened).toBeGreaterThan(50);
  });
});

describe("the removal of a Gmail address rule counts only its own domain (m1)", () => {
  it("leaves out an unrelated domain", () => {
    for (const agent of ["codex", "*"]) {
      expect(warned([[agent, ADDRESS, "deny"], ["codex", OTHER_DOMAIN, "allow"]])).toBe("");
      expect(warned([[agent, ADDRESS, "deny"], ["codex", "email://domain/mail.bank.example", "allow"]])).toBe("");
      expect(warned([[agent, ADDRESS, "deny"], ["codex", OTHER_DOMAIN, "allow"], ["*", DOMAIN, "allow", "read"]])).toMatch(/: 1 email domain rule\. Without a question: reading\.$/);
    }
    expect(warned([["codex", ADDRESS, "deny"], ["claude-code", DOMAIN, "allow"]])).toBe("");
  });
});

describe("the Rules page takes linear time with labels, Ask rules, domains and digests", () => {
  it.each<[string, (n: number) => Rule]>([
    ["one domain, many agents", (n) => (n % 2 ? ["*", `email://addr/p${n}@bank.example`, "deny"] : [`agent-${n}`, DOMAIN, "allow"])],
    ["many labels", (n) => (n % 2 ? [`agent-${n}`, CHAT, "deny"] : ["*", `label:l${n}`, n % 4 ? "allow" : "ask"])],
    ["many Granola digests", (n) => (n === 0 ? ["*", FOLDER, "deny"] : n % 2 ? [`agent-${n}`, "granola:*", "allow", "digest"] : [`agent-${n}`, `granola:meeting:m${n}`, "deny", "read"])],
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
