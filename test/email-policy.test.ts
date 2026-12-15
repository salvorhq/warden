import { describe, expect, it } from "vitest";
import { LabelStore } from "../src/messages/labels.js";
import { EmailPolicy } from "../src/messages/email/policy.js";
import { RuleStore } from "../src/rules.js";
import { tempDb } from "./helpers.js";
import { legacyGrant } from "./legacy-grant.js";

function setup() {
  const db = tempDb();
  const rules = new RuleStore(db);
  const labels = new LabelStore(db);
  return { rules, labels, policy: new EmailPolicy(rules, labels, 0.7) };
}
const base = { agent: "claude-code", operation: "search" as const, account: "salvor", purposeFit: 0.9 };
const MARTA = "marta@lawfirm.example";

describe("EmailPolicy.correspondent (spec §7.2)", () => {
  it("defaults to ask", () => {
    expect(setup().policy.correspondent({ ...base, address: MARTA })).toMatchObject({ kind: "ask", ruleSource: "default" });
  });

  it("follows the rule order", () => {
    const { rules, labels, policy } = setup();
    rules.setOwnerRule("*", "email:*", "allow");
    expect(policy.correspondent({ ...base, address: MARTA }).ruleSource).toBe("owner-all-source");
    rules.setOwnerRule("*", "email:salvor:*", "ask");
    expect(policy.correspondent({ ...base, address: MARTA }).ruleSource).toBe("owner-all-account");
    labels.add("email://domain/lawfirm.example", "legal");
    rules.setOwnerRule("*", "label:legal", "allow");
    expect(policy.correspondent({ ...base, address: MARTA }).ruleSource).toBe("owner-all-label");
    rules.setOwnerRule("*", "email://domain/lawfirm.example", "ask");
    expect(policy.correspondent({ ...base, address: MARTA }).ruleSource).toBe("owner-all-domain");
    rules.setOwnerRule("*", `email://addr/${MARTA}`, "allow");
    expect(policy.correspondent({ ...base, address: MARTA })).toMatchObject({ kind: "allow", ruleSource: "owner-all" });
    rules.setOwnerRule("claude-code", "email:*", "deny");
    expect(policy.correspondent({ ...base, address: MARTA })).toMatchObject({ kind: "deny", ruleSource: "owner-agent-source" });
    rules.setOwnerRule("claude-code", `email://addr/${MARTA}`, "allow");
    expect(policy.correspondent({ ...base, address: MARTA })).toMatchObject({ kind: "allow", ruleSource: "owner-agent" });
  });

  it("an owner deny beats an existing grant", () => {
    const { rules, policy } = setup();
    legacyGrant(rules, "claude-code", `email://addr/${MARTA}`, "req_old", "search");
    expect(policy.correspondent({ ...base, address: MARTA }).ruleSource).toBe("grant");
    rules.setOwnerRule("*", "email://domain/lawfirm.example", "deny");
    expect(policy.correspondent({ ...base, address: MARTA })).toMatchObject({ kind: "deny", ruleSource: "owner-all-domain" });
  });

  it("the purpose check only makes a decision stricter", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("*", "email:*", "allow");
    expect(policy.correspondent({ ...base, address: MARTA, purposeFit: 0.2 }).kind).toBe("ask");
    expect(policy.correspondent({ ...base, address: MARTA, purposeFit: null }).kind).toBe("ask");
  });

  it("an account rule applies only to its account", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("*", "email:personal:*", "deny");
    expect(policy.correspondent({ ...base, address: MARTA, account: "personal" }).kind).toBe("deny");
    expect(policy.correspondent({ ...base, address: MARTA }).kind).toBe("ask");
  });
});

describe("EmailPolicy.message (spec §7.3)", () => {
  it("a denied Cc removes the message", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("*", "email:*", "allow");
    rules.setOwnerRule("*", "email://domain/denied.example", "deny");
    const r = policy.message({ ...base, participants: ["sam@school.example", "lawyer@denied.example"], approved: true });
    expect(r.verdict).toBe("deny");
  });

  it("ask participants need the approval", () => {
    const { policy } = setup();
    expect(policy.message({ ...base, participants: [MARTA], approved: false }).verdict).toBe("ask");
    expect(policy.message({ ...base, participants: [MARTA], approved: true }).verdict).toBe("deliver");
  });

  it("a message without participants uses the account rule", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("*", "email:salvor:*", "allow");
    expect(policy.message({ ...base, participants: [], approved: false }).verdict).toBe("deliver");
  });
});

describe("EmailPolicy.requiresQueryApproval (spec §7.4)", () => {
  it("needs approval unless every account is allowed and no ask exception exists", () => {
    const { rules, labels, policy } = setup();
    const input = { agent: "claude-code", operation: "search" as const, accounts: ["salvor", "personal"], purposeFit: 0.9 };
    expect(policy.requiresQueryApproval(input)).toBe(true);
    rules.setOwnerRule("claude-code", "email:salvor:*", "allow");
    expect(policy.requiresQueryApproval(input)).toBe(true);
    rules.setOwnerRule("claude-code", "email:personal:*", "allow");
    expect(policy.requiresQueryApproval(input)).toBe(false);
    rules.setOwnerRule("*", `email://addr/${MARTA}`, "ask");
    expect(policy.requiresQueryApproval(input)).toBe(true);
    rules.remove(rules.find("*", `email://addr/${MARTA}`, "owner")!.id);
    labels.add("whatsapp://chat/1@s.whatsapp.net", "family");
    rules.setOwnerRule("*", "label:family", "ask");
    expect(policy.requiresQueryApproval(input)).toBe(false);  // a WhatsApp-only label does not affect email
    expect(policy.requiresQueryApproval({ ...input, purposeFit: 0.1 })).toBe(true);
  });
});

describe("EmailPolicy.deniedTargets", () => {
  it("lists denied addresses and domains, but keeps a domain when an address in it has its own rule", () => {
    const { rules, labels, policy } = setup();
    rules.setOwnerRule("*", "email://domain/denied.example", "deny");
    rules.setOwnerRule("*", "email://addr/spy@other.example", "deny");
    labels.add("email://addr/bad@third.example", "blocked");
    rules.setOwnerRule("*", "label:blocked", "deny");
    expect(policy.deniedTargets("claude-code", "search", "salvor").sort()).toEqual(["bad@third.example", "denied.example", "spy@other.example"]);
    rules.setOwnerRule("claude-code", "email://addr/ok@denied.example", "allow");
    expect(policy.deniedTargets("claude-code", "search", "salvor")).not.toContain("denied.example");
  });
});

it("does not exclude a denied domain with an address that an agent label allows", () => {
  const { rules, labels, policy } = setup();
  rules.setOwnerRule("*", "email://domain/denied.example", "deny");
  labels.add("email://addr/ok@denied.example", "permitted");
  rules.setOwnerRule("claude-code", "label:permitted", "allow");
  expect(policy.correspondent({ ...base, address: "ok@denied.example" }).kind).toBe("allow");
  expect(policy.deniedTargets("claude-code", "search", "salvor")).not.toContain("denied.example");
});
