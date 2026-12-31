import { describe, expect, it, vi } from "vitest";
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

  it("lets a deny for all agents or for any operation win over an allow or ask on the same resource", () => {
    for (const resource of ["granola:*", "granola:folder:f1", "granola:meeting:m1"]) for (const own of ["allow", "ask"] as const) {
      const a = setup();
      a.rules.setOwnerRule("bot", resource, own, "read");
      a.rules.setOwnerRule("*", resource, "deny", "*");
      expect(a.policy.meeting("bot", "read", "m1", ["f1"])).toMatchObject({ kind: "deny", ruleSource: "owner-all" });
      const b = setup();
      b.rules.setOwnerRule("bot", resource, own, "read");
      b.rules.setOwnerRule("bot", resource, "deny", "*");
      expect(b.policy.meeting("bot", "read", "m1", ["f1"])).toMatchObject({ kind: "deny", ruleSource: "owner-agent" });
      const c = setup();
      legacyGrant(c.rules, "bot", resource, "req-1");
      c.rules.setOwnerRule("*", resource, "deny", "read");
      expect(c.policy.meeting("bot", "read", "m1", ["f1"]).kind).toBe("deny");
      expect(c.policy.meeting("bot", "search", "m1", ["f1"]).kind).toBe("allow");
    }
  });

  it("lets a deny win for the folder list and the digest too", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:folder:f1", "allow", "search");
    rules.setOwnerRule("*", "granola:folder:f1", "deny");
    expect(policy.folder("bot", "f1").kind).toBe("deny");
    rules.setOwnerRule("bot", "granola:*", "allow", "digest");
    rules.setOwnerRule("*", "granola:*", "deny");
    expect(policy.digest("bot").kind).toBe("deny");
  });
});

describe("GranolaPolicy with unknown folders", () => {
  it("denies when a folder deny could apply to the agent and the operation", () => {
    for (const [who, op] of [["bot", "*"], ["*", "*"], ["bot", "read"], ["*", "read"]] as const) {
      const { rules, policy } = setup();
      rules.setOwnerRule("bot", "granola:*", "allow");
      rules.setOwnerRule("bot", "granola:meeting:m1", "allow", "read");
      rules.setOwnerRule(who, "granola:folder:f1", "deny", op);
      expect(policy.meeting("bot", "read", "m1", null)).toMatchObject({ kind: "deny", reason: expect.stringContaining("the folders are unknown") });
      expect(policy.meeting("bot", "read", "m1", []).kind).toBe("allow");
    }
  });

  it("ignores a folder deny for another agent or another operation", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:*", "allow");
    rules.setOwnerRule("other", "granola:folder:f1", "deny");
    rules.setOwnerRule("bot", "granola:folder:f1", "deny", "transcript");
    expect(policy.meeting("bot", "read", "m1", null).kind).toBe("allow");
    expect(policy.meeting("bot", "transcript", "m1", null).kind).toBe("deny");
  });

  it("asks when a folder ask could apply, also with an allow on the meeting or on all of Granola", () => {
    for (const target of ["granola:*", "granola:meeting:m1"]) {
      const { rules, policy } = setup();
      rules.setOwnerRule("bot", target, "allow");
      rules.setOwnerRule("*", "granola:folder:f1", "ask");
      expect(policy.meeting("bot", "read", "m1", null)).toMatchObject({ kind: "ask", ruleSource: "owner-all", reason: expect.stringContaining("the folders are unknown") });
    }
  });

  it("never uses a folder allow, and never makes a deny looser", () => {
    const { rules, policy } = setup();
    rules.setOwnerRule("bot", "granola:folder:f1", "allow");
    rules.setOwnerRule("bot", "granola:folder:f1", "allow", "private_notes");
    expect(policy.meeting("bot", "read", "m1", null)).toMatchObject({ kind: "ask", ruleSource: "default" });
    expect(policy.privateNotesAllowed("bot", "m1", null)).toBe(false);
    rules.setOwnerRule("bot", "granola:folder:f2", "ask", "private_notes");
    expect(policy.meeting("bot", "private_notes", "m1", null).kind).toBe("deny");
    rules.setOwnerRule("bot", "granola:meeting:m1", "allow", "private_notes");
    expect(policy.privateNotesAllowed("bot", "m1", null)).toBe(false);
    expect(policy.privateNotesAllowed("bot", "m1", [])).toBe(true);
  });

  it("uses the meeting rule, the rule for all and the default when no folder rule exists", () => {
    const { rules, policy } = setup();
    expect(policy.meeting("bot", "read", "m1", null)).toEqual({ kind: "ask", ruleSource: "default", reason: "rule: ask (default)" });
    rules.setOwnerRule("bot", "granola:*", "allow");
    expect(policy.meeting("bot", "read", "m1", null)).toEqual({ kind: "allow", ruleSource: "owner-agent", reason: "rule: allow (owner-agent, all)" });
    rules.setOwnerRule("bot", "granola:meeting:m1", "deny");
    expect(policy.meeting("bot", "read", "m1", null)).toEqual({ kind: "deny", ruleSource: "owner-agent", reason: "rule: deny (owner-agent, meeting)" });
  });
});

it("a snapshot decides as the live rules do, reads them once, and does not see a later change", () => {
  const { rules, policy } = setup();
  rules.setOwnerRule("bot", "granola:*", "allow");
  rules.setOwnerRule("*", "granola:folder:f1", "ask", "read");
  rules.setOwnerRule("bot", "granola:folder:f2", "deny", "transcript");
  rules.setOwnerRule("other", "granola:folder:f3", "deny");
  legacyGrant(rules, "bot", "granola:meeting:m2", "req-1");
  const cases = (p: Pick<GranolaPolicy, "meeting">) => (["search", "read", "transcript", "private_notes"] as const).flatMap((op) => ["bot", "other", "third"].flatMap((agent) =>
    ["m1", "m2"].flatMap((id) => [null, [], ["f1"], ["f2", "f3"]].map((folders) => p.meeting(agent, op, id, folders)))));
  const live = cases(policy);
  const list = vi.spyOn(rules, "list"), find = vi.spyOn(rules, "find");
  const snapshot = policy.snapshot();
  expect(cases(snapshot)).toEqual(live);
  expect([list.mock.calls.length, find.mock.calls.length]).toEqual([1, 0]);
  rules.setOwnerRule("bot", "granola:folder:f1", "deny");
  expect(snapshot.meeting("bot", "search", "m1", null).kind).toBe("allow");
  expect(policy.snapshot().meeting("bot", "search", "m1", null).kind).toBe("deny");
});
