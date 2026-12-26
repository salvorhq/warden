import { afterEach, describe, expect, it, vi } from "vitest";
import { FullDriveUnconfirmedError, RuleChangedError, RuleChanges, RuleConflictError, RuleInputError, vaultDefaultOf, type RuleInput } from "../src/hosted-entry.js";
import { removalVersions } from "../src/web/pages/rules.js";
import { hostedApp, NOW } from "./helpers/hosted-app.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const input = (over: Partial<RuleInput> = {}): RuleInput => ({ agent: "agent-one", decision: "allow", operation: "*", note: "", ...over });
function open() {
  const { app, global } = hostedApp();
  return { app, global, changes: new RuleChanges(app.db, app.rules, app.audit, () => NOW, vaultDefaultOf(app)) };
}

describe("RuleChanges from the hosted entry, on a hosted context", () => {
  it("creates, updates and removes a Granola rule, with one audit entry for each change", () => {
    const { app, changes, global } = open();
    const rule = changes.create("granola:*", input());
    expect(changes.update(rule.id, input({ decision: "deny" }))).toMatchObject({ id: rule.id, decision: "deny" });
    expect(changes.remove(rule.id)).toBe(true);
    expect(app.rules.get(rule.id)).toBeUndefined();
    expect(app.audit.tail(3).map(({ entry }) => [entry.agent, entry.tool, entry.status, entry.ts]).sort())
      .toEqual(["rule_created", "rule_deleted", "rule_updated"].map((status) => ["owner", "rule_change", status, NOW.toISOString()]));
    expect(global).not.toHaveBeenCalled();
  });

  it("throws the exported error classes and changes nothing", () => {
    const { app, changes } = open();
    const rule = changes.create("granola:*", input());
    const before = [app.rules.list(), app.audit.tail(10).length];
    const version = removalVersions(app.rules.list(), vaultDefaultOf(app))(rule);
    expect(() => changes.create("granola:*", input({ decision: "maybe" }))).toThrow(RuleInputError);
    expect(() => changes.create("granola:*", input({ decision: "deny" }))).toThrow(RuleConflictError);
    expect(() => changes.remove(rule.id, `${version}0`)).toThrow(RuleChangedError);
    expect([app.rules.list(), app.audit.tail(10).length]).toEqual(before);
    expect(changes.remove(rule.id, version)).toBe(true);
  });

  it("an update turns on full Drive access only with confirmedDrive, and compares the rule as it is in the commit", () => {
    const { app, changes } = open();
    const { id } = changes.create("gdrive:*", input({ decision: "ask" }));
    const refused = (over: Partial<RuleInput>) => {
      const before = [app.rules.list(), app.audit.tail(20).length];
      expect(() => changes.update(id, input(over)), JSON.stringify(over)).toThrow(FullDriveUnconfirmedError);
      expect([app.rules.list(), app.audit.tail(20).length]).toEqual(before);
    };
    refused({});
    // An empty kind of request is any kind.
    refused({ operation: "", confirmedDrive: false });
    expect(changes.update(id, input({ confirmedDrive: true }))).toMatchObject({ decision: "allow" });
    // The access is on for this agent: a note opens nothing. Another agent gets new access.
    expect(changes.update(id, input({ note: "Trial" }))).toMatchObject({ note: "Trial" });
    refused({ agent: "agent-two" });
    refused({ agent: "" });
    // Narrower than full access.
    expect(changes.update(id, input({ operation: "read" }))).toMatchObject({ operation: "read" });
    refused({});
    expect(changes.update(id, input({ decision: "deny" }))).toMatchObject({ decision: "deny" });
    refused({ note: "Trial" });
  });
});
