import { describe, expect, it } from "vitest";
import { LabelStore } from "../src/messages/labels.js";
import { MessagePolicy } from "../src/messages/policy.js";
import type { Operation } from "../src/messages/types.js";
import { RuleStore } from "../src/rules.js";
import { tempDb } from "./helpers.js";
import { legacyGrant } from "./legacy-grant.js";

const CHAT = "whatsapp://chat/447700900001@s.whatsapp.net";
const OTHER = "whatsapp://chat/447700900002@s.whatsapp.net";

function setup() {
  const db = tempDb();
  const rules = new RuleStore(db);
  const labels = new LabelStore(db);
  const policy = new MessagePolicy(rules, labels, 0.7);
  const decide = (agent = "codex", operation: Operation = "search", purposeFit: number | null = 0.9, chat = CHAT) =>
    policy.decide({ agent, operation, purpose: "Fictional task", taskId: null, need: "house", purposeFit, chats: [chat] })[0]!;
  const requiresQuery = (agent = "codex", operation: Operation = "search", purposeFit: number | null = 0.9) =>
    policy.requiresQueryApproval({ agent, operation, purpose: "Fictional task", taskId: null, need: "house", purposeFit });
  return { rules, labels, decide, requiresQuery };
}

describe("rule order §7.2", () => {
  it("defaults to ask for every agent, public clients included", () => {
    const { decide } = setup();
    expect(decide("codex")).toMatchObject({ kind: "ask", ruleSource: "default", reason: "rule: ask (default); purpose fits (0.90)" });
    expect(decide("grok-bot")).toMatchObject({ kind: "ask", ruleSource: "default" });
  });

  it("walks the steps in order", () => {
    const { rules, labels, decide } = setup();
    labels.add(CHAT, "family");
    rules.setOwnerRule("*", "whatsapp:*", "deny");
    expect(decide()).toMatchObject({ kind: "deny", ruleSource: "owner-all-source" });
    rules.setOwnerRule("*", "label:family", "ask");
    expect(decide()).toMatchObject({ kind: "ask", ruleSource: "owner-all-label" });
    rules.setOwnerRule("*", CHAT, "allow");
    expect(decide()).toMatchObject({ kind: "allow", ruleSource: "owner-all" });
    rules.setOwnerRule("codex", "whatsapp:*", "deny");
    expect(decide()).toMatchObject({ kind: "deny", ruleSource: "owner-agent-source" });
    rules.setOwnerRule("codex", "label:family", "allow");
    expect(decide()).toMatchObject({ kind: "allow", ruleSource: "owner-agent-label", reason: expect.stringContaining("label:family") });
    legacyGrant(rules, "codex", CHAT, "req_1", "search");
    // The all-agents deny on whatsapp:* applies, so the grant does not. The agent label rule decides.
    expect(decide()).toMatchObject({ kind: "allow", ruleSource: "owner-agent-label" });
    rules.setOwnerRule("codex", CHAT, "deny");
    expect(decide()).toMatchObject({ kind: "deny", ruleSource: "owner-agent" });
    expect(decide("grok-bot")).toMatchObject({ kind: "allow", ruleSource: "owner-all" });
  });

  it("uses the strictest label rule when several labels match", () => {
    const { rules, labels, decide } = setup();
    labels.add(CHAT, "family");
    labels.add(CHAT, "legal");
    labels.add(CHAT, "work");
    rules.setOwnerRule("*", "label:family", "allow");
    rules.setOwnerRule("*", "label:work", "ask");
    expect(decide()).toMatchObject({ kind: "ask", ruleSource: "owner-all-label", reason: expect.stringContaining("label:work") });
    rules.setOwnerRule("*", "label:legal", "deny");
    expect(decide()).toMatchObject({ kind: "deny", reason: expect.stringContaining("label:legal") });
    expect(decide("codex", "search", 0.9, OTHER)).toMatchObject({ kind: "ask", ruleSource: "default" });
  });

  it("matches rules and grants by operation", () => {
    const { rules, decide } = setup();
    rules.setOwnerRule("codex", CHAT, "deny");
    rules.setOwnerRule("codex", CHAT, "allow", "digest");
    expect(decide("codex", "digest")).toMatchObject({ kind: "allow", reason: expect.stringContaining("digest") });
    expect(decide("codex", "read")).toMatchObject({ kind: "deny" });
    legacyGrant(rules, "grok-bot", CHAT, "req_2", "digest");
    expect(decide("grok-bot", "digest")).toMatchObject({ kind: "allow", ruleSource: "grant" });
    expect(decide("grok-bot", "search")).toMatchObject({ kind: "ask", ruleSource: "default" });
  });

  it("does not let a grant override an owner rule for the same agent", () => {
    const { rules, decide } = setup();
    legacyGrant(rules, "codex", CHAT, "req_3", "read");
    rules.setOwnerRule("codex", CHAT, "ask", "read");
    expect(decide("codex", "read")).toMatchObject({ kind: "ask", ruleSource: "owner-agent" });
  });
});

describe("deny beats grants", () => {
  it.each([
    ["this agent, a label", (r: RuleStore) => r.setOwnerRule("codex", "label:legal", "deny")],
    ["this agent, all chats", (r: RuleStore) => r.setOwnerRule("codex", "whatsapp:*", "deny")],
    ["all agents, the chat", (r: RuleStore) => r.setOwnerRule("*", CHAT, "deny")],
    ["all agents, a label", (r: RuleStore) => r.setOwnerRule("*", "label:legal", "deny", "search")],
    ["all agents, all chats", (r: RuleStore) => r.setOwnerRule("*", "whatsapp:*", "deny")],
  ])("a later owner deny for %s blocks an Always allow grant", (_name, addDeny) => {
    const { rules, labels, decide } = setup();
    labels.add(CHAT, "legal");
    legacyGrant(rules, "codex", CHAT, "req_1", "search");
    expect(decide()).toMatchObject({ kind: "allow", ruleSource: "grant" });
    addDeny(rules);
    expect(decide()).toMatchObject({ kind: "deny" });
  });

  it("keeps the grant when the other owner rules only ask or allow", () => {
    const { rules, labels, decide } = setup();
    labels.add(CHAT, "family");
    legacyGrant(rules, "codex", CHAT, "req_1", "read");
    rules.setOwnerRule("*", "label:family", "ask");
    rules.setOwnerRule("*", "whatsapp:*", "ask");
    expect(decide("codex", "read")).toMatchObject({ kind: "allow", ruleSource: "grant" });
  });

  it("ignores a deny for another operation", () => {
    const { rules, decide } = setup();
    legacyGrant(rules, "codex", CHAT, "req_1", "digest");
    rules.setOwnerRule("*", "whatsapp:*", "deny", "search");
    expect(decide("codex", "digest")).toMatchObject({ kind: "allow", ruleSource: "grant" });
  });
});

describe("purpose check §7.3", () => {
  it("turns allow into ask on a bad fit or when Jev is down, and never relaxes ask or deny", () => {
    const { rules, decide } = setup();
    rules.setOwnerRule("codex", CHAT, "allow");
    expect(decide("codex", "search", 0.9)).toMatchObject({ kind: "allow" });
    expect(decide("codex", "search", 0.3)).toMatchObject({ kind: "ask", reason: expect.stringContaining("does not fit") });
    expect(decide("codex", "search", null)).toMatchObject({ kind: "ask", reason: expect.stringContaining("unavailable") });
    rules.setOwnerRule("codex", CHAT, "deny");
    expect(decide("codex", "search", 1)).toMatchObject({ kind: "deny" });
    rules.setOwnerRule("codex", CHAT, "ask");
    expect(decide("codex", "search", 1)).toMatchObject({ kind: "ask" });
  });
});

describe("query approval authority", () => {
  it("requires query approval when only individual chats have grants", () => {
    const { rules, decide, requiresQuery } = setup();
    expect(requiresQuery()).toBe(true);
    legacyGrant(rules, "codex", CHAT, "old-request", "read");
    expect(decide("codex", "read").kind).toBe("allow");
    expect(requiresQuery("codex", "read")).toBe(true);
  });

  it("uses source authority only for its agent and operation", () => {
    const { rules, requiresQuery } = setup();
    rules.setOwnerRule("codex", "whatsapp:*", "allow", "read");
    expect(requiresQuery("codex", "read")).toBe(false);
    expect(requiresQuery("codex", "search")).toBe(true);
    expect(requiresQuery("grok-bot", "read")).toBe(true);
    rules.setOwnerRule("*", "whatsapp:*", "allow", "digest");
    expect(requiresQuery("codex", "digest")).toBe(false);
    expect(requiresQuery("grok-bot", "digest")).toBe(false);
  });

  it("requires a suitable purpose at the exact configured boundary", () => {
    const { rules, requiresQuery } = setup();
    rules.setOwnerRule("codex", "whatsapp:*", "allow");
    expect(requiresQuery("codex", "search", 0.7)).toBe(false);
    expect(requiresQuery("codex", "search", 0.6999)).toBe(true);
    expect(requiresQuery("codex", "search", null)).toBe(true);
  });

  it.each([
    ["codex", CHAT], ["*", CHAT], ["codex", "label:private"], ["*", "label:private"],
  ])("keeps an ask exception for %s %s even without a matching current chat", (agent, resource) => {
    const { rules, labels, requiresQuery } = setup();
    rules.setOwnerRule("codex", "whatsapp:*", "allow");
    expect(requiresQuery()).toBe(false);
    rules.setOwnerRule(agent, resource, "ask", "search");
    expect(requiresQuery()).toBe(true);
    // No chat inventory enters this decision. Label membership cannot reveal whether its scope is empty.
    labels.add(OTHER, "private");
    expect(requiresQuery()).toBe(true);
    expect(requiresQuery("codex", "read")).toBe(false);
  });

  it("ignores ask rules for another agent, operation, or source", () => {
    const { rules, requiresQuery } = setup();
    rules.setOwnerRule("codex", "whatsapp:*", "allow");
    rules.setOwnerRule("grok-bot", CHAT, "ask");
    rules.setOwnerRule("codex", OTHER, "ask", "digest");
    rules.setOwnerRule("codex", "vault://person/dob", "ask");
    expect(requiresQuery()).toBe(false);
    expect(requiresQuery("codex", "digest")).toBe(true);
  });

  it("uses the operation override when a wildcard exception asks", () => {
    const { rules, requiresQuery } = setup();
    rules.setOwnerRule("codex", "whatsapp:*", "allow");
    rules.setOwnerRule("codex", CHAT, "ask");
    rules.setOwnerRule("codex", CHAT, "allow", "read");
    expect(requiresQuery("codex", "read")).toBe(false);
    expect(requiresQuery("codex", "search")).toBe(true);
    rules.setOwnerRule("codex", CHAT, "deny", "read");
    expect(requiresQuery("codex", "read")).toBe(false);
  });

  it("keeps deny exceptions effective without asking for forbidden scope", () => {
    const { rules, labels, decide, requiresQuery } = setup();
    rules.setOwnerRule("codex", "whatsapp:*", "allow");
    labels.add(CHAT, "private");
    rules.setOwnerRule("codex", "label:private", "deny");
    expect(requiresQuery()).toBe(false);
    expect(decide().kind).toBe("deny");
    rules.setOwnerRule("codex", "whatsapp:*", "deny");
    expect(requiresQuery()).toBe(true);
  });
});
