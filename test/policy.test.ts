import { describe, expect, it } from "vitest";
import { SqlitePolicy } from "../src/policy.js";
import { RuleStore } from "../src/rules.js";
import type { ResourceMeta } from "../src/types.js";
import { tempDb } from "./helpers.js";
import { legacyGrant } from "./legacy-grant.js";

const dob: ResourceMeta = { key: "person_dob", uri: "vault://person/dob", description: "DOB", sensitivity: "high" };
const wines: ResourceMeta = { key: "pref_wines", uri: "vault://preferences/wines", description: "Wines", sensitivity: "low" };
const DEFAULTS = { low: "allow", medium: "ask", high: "ask" } as const;

function setup() {
  const rules = new RuleStore(tempDb());
  return { rules, policy: new SqlitePolicy(rules, { ...DEFAULTS }, 0.7) };
}

describe("rule order", () => {
  it("uses the sensitivity default when no rule matches", () => {
    const { policy } = setup();
    expect(policy.decide({ agent: "codex", question: null, purpose: "Test task", taskId: null, resources: [{ resource: wines, purposeFit: 0.9 }] })[0]!).toMatchObject({ kind: "allow", ruleSource: "default" });
    expect(policy.decide({ agent: "codex", question: null, purpose: "Test task", taskId: null, resources: [{ resource: dob, purposeFit: 0.9 }] })[0]!).toMatchObject({ kind: "ask", ruleSource: "default" });
  });

  it("owner rule for all agents beats the default", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("*", dob.uri, "deny");
    expect(policy.decide({ agent: "codex", question: null, purpose: "Test task", taskId: null, resources: [{ resource: dob, purposeFit: 0.9 }] })[0]!).toMatchObject({ kind: "deny", ruleSource: "owner-all" });
  });

  it("grant beats the owner rule for all agents", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("*", dob.uri, "ask");
    legacyGrant(rules, "codex", dob.uri, "req_1");
    expect(policy.decide({ agent: "codex", question: null, purpose: "Test task", taskId: null, resources: [{ resource: dob, purposeFit: 0.9 }] })[0]!).toMatchObject({ kind: "allow", ruleSource: "grant" });
    expect(policy.decide({ agent: "grok-bot", question: null, purpose: "Test task", taskId: null, resources: [{ resource: dob, purposeFit: 0.9 }] })[0]!).toMatchObject({ kind: "ask", ruleSource: "owner-all" });
  });

  it("owner rule for the agent beats a grant", () => {
    const { rules, policy } = setup();
    legacyGrant(rules, "codex", dob.uri, "req_1");
    rules.setOwnerRule("codex", dob.uri, "deny");
    expect(policy.decide({ agent: "codex", question: null, purpose: "Test task", taskId: null, resources: [{ resource: dob, purposeFit: 0.9 }] })[0]!).toMatchObject({ kind: "deny", ruleSource: "owner-agent" });
  });
});

describe("rule + purpose check", () => {
  it("retains separate decisions for a batch", () => {
    const { policy } = setup();
    expect(policy.decide({ agent: "a", question: "q", purpose: "p", taskId: "task_1", resources: [
      { resource: wines, purposeFit: 0.9 }, { resource: dob, purposeFit: 0.9 },
    ] })).toMatchObject([{ resource: wines.uri, kind: "allow" }, { resource: dob.uri, kind: "ask" }]);
  });

  it.each([NaN, Infinity, -1, 2])("escalates an invalid purpose fit %s", (purposeFit) => {
    const { policy } = setup();
    expect(policy.decide({ agent: "a", question: "q", purpose: "p", taskId: null,
      resources: [{ resource: wines, purposeFit }] })[0]?.kind).toBe("ask");
  });

  it("allow + fits = allow", () => {
    const { policy } = setup();
    expect(policy.decide({ agent: "a", question: null, purpose: "Test task", taskId: null, resources: [{ resource: wines, purposeFit: 0.7 }] })[0]!.kind).toBe("allow");
  });

  it("allow + does not fit = ask, with the score in the reason", () => {
    const { policy } = setup();
    const d = policy.decide({ agent: "a", question: null, purpose: "Test task", taskId: null, resources: [{ resource: wines, purposeFit: 0.31 }] })[0]!;
    expect(d.kind).toBe("ask");
    expect(d.reason).toContain("purpose does not fit (0.31)");
  });

  it("null purpose fit escalates an allow rule", () => {
    const { policy } = setup();
    const d = policy.decide({ agent: "a", question: null, purpose: "Test task", taskId: null, resources: [{ resource: wines, purposeFit: null }] })[0]!;
    expect(d.kind).toBe("ask");
    expect(d.reason).toContain("purpose check unavailable");
  });

  it("ask stays ask even when the purpose fits", () => {
    const { policy } = setup();
    expect(policy.decide({ agent: "a", question: null, purpose: "Test task", taskId: null, resources: [{ resource: dob, purposeFit: 0.99 }] })[0]!.kind).toBe("ask");
  });

  it("deny stays deny even when the purpose fits", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("*", wines.uri, "deny");
    expect(policy.decide({ agent: "a", question: null, purpose: "Test task", taskId: null, resources: [{ resource: wines, purposeFit: 0.99 }] })[0]!.kind).toBe("deny");
  });
});

describe("RuleStore", () => {
  it("setOwnerRule updates in place", () => {
    const { rules } = setup();
    rules.setOwnerRule("codex", dob.uri, "deny");
    rules.setOwnerRule("codex", dob.uri, "allow");
    expect(rules.list().filter((r) => r.source === "owner")).toHaveLength(1);
    expect(rules.find("codex", dob.uri, "owner")?.decision).toBe("allow");
  });

  it("grants record the request and can be removed", () => {
    const { rules } = setup();
    const g = legacyGrant(rules, "codex", dob.uri, "req_9");
    expect(g).toMatchObject({ source: "grant", decision: "allow", created_by_request: "req_9" });
    expect(rules.remove(g.id)).toBe(true);
    expect(rules.find("codex", dob.uri, "grant")).toBeUndefined();
  });
});
