import { describe, expect, it } from "vitest";
import { GranolaPolicy } from "../src/granola/policy.js";
import { RuleStore } from "../src/rules.js";
import { tempDb } from "./helpers.js";
import { legacyGrant } from "./legacy-grant.js";

function setup() {
  const rules = new RuleStore(tempDb());
  return { rules, policy: new GranolaPolicy(rules) };
}

describe("GranolaPolicy", () => {
  it("asks by default, also for a meeting outside any folder", () => {
    const { policy } = setup();
    expect(policy.meeting("bot", "read", "m1", ["f1"])).toMatchObject({ kind: "ask", ruleSource: "default" });
    expect(policy.meeting("bot", "read", "m1", [])).toMatchObject({ kind: "ask", ruleSource: "default" });
    expect(policy.meeting("bot", "search", "m1", [])).toMatchObject({ kind: "ask" });
  });

  it("applies a folder rule to the meetings in the folder only", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:folder:f1", "allow");
    expect(policy.meeting("bot", "read", "m1", ["f1"]).kind).toBe("allow");
    expect(policy.meeting("bot", "read", "m2", ["f2"]).kind).toBe("ask");
    expect(policy.meeting("bot", "read", "m3", []).kind).toBe("ask");
    expect(policy.meeting("other", "read", "m1", ["f1"]).kind).toBe("ask");
  });

  it("lets a rule for any agent apply, and an agent rule win over it", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("*", "granola:*", "allow");
    expect(policy.meeting("bot", "read", "m1", []).kind).toBe("allow");
    rules.setOwnerRule("bot", "granola:*", "ask");
    expect(policy.meeting("bot", "read", "m1", []).kind).toBe("ask");
  });

  it("lets a meeting rule beat a folder allow, and a deny win at every level", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:folder:f1", "allow");
    rules.setOwnerRule("bot", "granola:meeting:m1", "ask");
    expect(policy.meeting("bot", "read", "m1", ["f1"]).kind).toBe("ask");
    rules.setOwnerRule("bot", "granola:folder:f2", "deny");
    expect(policy.meeting("bot", "read", "m4", ["f1", "f2"]).kind).toBe("deny");
    rules.setOwnerRule("bot", "granola:meeting:m5", "allow");
    expect(policy.meeting("bot", "read", "m5", ["f2"]).kind).toBe("deny");
  });

  it("uses the strictest folder rule when a meeting is in several folders", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:folder:f1", "allow");
    rules.setOwnerRule("bot", "granola:folder:f2", "ask");
    expect(policy.meeting("bot", "read", "m1", ["f1", "f2"]).kind).toBe("ask");
  });

  it("lets an owner rule for any operation cover the transcript", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:*", "allow", "*");
    expect(policy.meeting("bot", "transcript", "m1", ["f1"])).toEqual({ kind: "allow", ruleSource: "owner-agent", reason: "rule: allow (owner-agent, all)" });
    expect(policy.meeting("other", "transcript", "m1", []).kind).toBe("ask");
    rules.setOwnerRule("*", "granola:folder:f1", "allow", "*");
    expect(policy.meeting("other", "transcript", "m1", ["f1"])).toEqual({ kind: "allow", ruleSource: "owner-all", reason: "rule: allow (owner-all, folder)" });
    rules.setOwnerRule("other", "granola:meeting:m2", "allow", "*");
    expect(policy.meeting("other", "transcript", "m2", [])).toMatchObject({ kind: "allow", reason: "rule: allow (owner-agent, meeting)" });
  });

  it("lets an owner ask for any operation on a meeting beat a folder allow for the transcript", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:folder:f1", "allow", "*");
    rules.setOwnerRule("bot", "granola:meeting:m1", "ask", "*");
    expect(policy.meeting("bot", "transcript", "m1", ["f1"]).kind).toBe("ask");
    expect(policy.meeting("bot", "transcript", "m2", ["f1"]).kind).toBe("allow");
  });

  it("does not let a grant for any operation allow the transcript", () => {
    const { rules, policy } = setup();
    legacyGrant(rules, "bot", "granola:*", "req-1");
    legacyGrant(rules, "bot", "granola:folder:f1", "req-2");
    expect(policy.meeting("bot", "read", "m1", ["f1"]).kind).toBe("allow");
    expect(policy.meeting("bot", "transcript", "m1", ["f1"])).toMatchObject({ kind: "ask", ruleSource: "default" });
    legacyGrant(rules, "bot", "granola:folder:f1", "req-3", "transcript");
    expect(policy.meeting("bot", "transcript", "m1", ["f1"])).toMatchObject({ kind: "allow", ruleSource: "grant" });
  });

  it("lets an exact transcript rule beat an owner rule for any operation", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:*", "allow", "*");
    rules.setOwnerRule("bot", "granola:*", "ask", "transcript");
    expect(policy.meeting("bot", "transcript", "m1", []).kind).toBe("ask");
    expect(policy.meeting("bot", "read", "m1", []).kind).toBe("allow");
    rules.setOwnerRule("bot", "granola:*", "deny", "transcript");
    expect(policy.meeting("bot", "transcript", "m1", []).kind).toBe("deny");
    rules.setOwnerRule("bot", "granola:folder:f1", "allow", "*");
    expect(policy.meeting("bot", "transcript", "m1", ["f1"]).kind).toBe("deny");
  });

  it("lets a folder or meeting deny win over an owner allow for any operation", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:*", "allow", "*");
    rules.setOwnerRule("bot", "granola:folder:f1", "deny", "transcript");
    rules.setOwnerRule("*", "granola:meeting:m2", "deny", "*");
    expect(policy.meeting("bot", "transcript", "m1", ["f1"])).toMatchObject({ kind: "deny", reason: "rule: deny (owner-agent, folder)" });
    expect(policy.meeting("bot", "transcript", "m2", [])).toMatchObject({ kind: "deny", reason: "rule: deny (owner-all, meeting)" });
    expect(policy.meeting("bot", "transcript", "m3", ["f2"]).kind).toBe("allow");
  });

  it("still needs an exact rule for the transcript when only read is allowed", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:folder:f1", "allow", "read");
    expect(policy.meeting("bot", "transcript", "m1", ["f1"]).kind).toBe("ask");
    rules.setOwnerRule("bot", "granola:folder:f1", "allow", "transcript");
    expect(policy.meeting("bot", "transcript", "m1", ["f1"]).kind).toBe("allow");
    expect(policy.meeting("bot", "transcript", "m2", ["f2"]).kind).toBe("ask");
  });

  it("lets a deny for any operation block the transcript", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:folder:f1", "deny", "*");
    expect(policy.meeting("bot", "transcript", "m1", ["f1"]).kind).toBe("deny");
  });

  it("strips private notes unless an exact rule allows them", () => {
    const { rules, policy } = setup();
    expect(policy.privateNotesAllowed("bot", "m1", ["f1"])).toBe(false);
    rules.setOwnerRule("bot", "granola:*", "allow", "*");
    rules.setOwnerRule("*", "granola:folder:f1", "allow", "*");
    legacyGrant(rules, "bot", "granola:meeting:m1", "req-1");
    rules.setOwnerRule("bot", "granola:folder:f1", "allow", "read");
    expect(policy.privateNotesAllowed("bot", "m1", ["f1"])).toBe(false);
    rules.setOwnerRule("bot", "granola:folder:f1", "ask", "private_notes");
    expect(policy.privateNotesAllowed("bot", "m1", ["f1"])).toBe(false);
    rules.setOwnerRule("bot", "granola:folder:f1", "allow", "private_notes");
    expect(policy.privateNotesAllowed("bot", "m1", ["f1"])).toBe(true);
    expect(policy.privateNotesAllowed("bot", "m2", ["f2"])).toBe(false);
  });

  it("keeps the digest off until an exact rule exists", () => {
    const { rules, policy } = setup();
    expect(policy.digest("bot")).toMatchObject({ kind: "deny", ruleSource: "default" });
    rules.setOwnerRule("bot", "granola:*", "allow", "*");
    rules.setOwnerRule("*", "granola:*", "allow", "*");
    legacyGrant(rules, "bot", "granola:*", "req-1");
    expect(policy.digest("bot").kind).toBe("deny");
    rules.setOwnerRule("bot", "granola:*", "ask", "digest");
    expect(policy.digest("bot").kind).toBe("ask");
    rules.setOwnerRule("bot", "granola:*", "allow", "digest");
    expect(policy.digest("bot").kind).toBe("allow");
  });

  it("finds a deny rule on a folder or meeting, but not on all of Granola", () => {
    const { rules, policy } = setup();
    expect(policy.hasDenyRule("bot")).toBe(false);
    rules.setOwnerRule("bot", "granola:*", "deny");
    expect(policy.hasDenyRule("bot")).toBe(false);
    rules.setOwnerRule("*", "granola:folder:f1", "deny");
    expect(policy.hasDenyRule("bot")).toBe(true);
  });

  it("decides folder listings by the rules of the folder", () => {
    const { rules, policy } = setup();
    expect(policy.folder("bot", "f1").kind).toBe("ask");
    rules.setOwnerRule("bot", "granola:folder:f1", "allow");
    expect(policy.folder("bot", "f1").kind).toBe("allow");
    rules.setOwnerRule("bot", "granola:*", "deny");
    expect(policy.folder("bot", "f1").kind).toBe("deny");
  });
});
