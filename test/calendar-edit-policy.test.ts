import { describe, expect, it } from "vitest";
import { CalendarEditPolicy, type EditDecisionInput } from "../src/calendar/edit-policy.js";
import { makeApp } from "./helpers.js";
import { ME, uri } from "./helpers/fake-calendar-edit.js";

const make = () => {
  const app = makeApp({});
  const policy = new CalendarEditPolicy(app.rules, app.labels, 0.6);
  const decide = (more: Partial<EditDecisionInput> = {}) => policy.decide({ agent: "bot", tool: "gcal_update_event", account: "work", calendar: ME, event: "solo", people: [ME], mustAsk: false, purposeFit: 1, ...more });
  return { app, decide, rule: (resource: string, decision: "allow" | "ask" | "deny", op: Parameters<typeof app.rules.setOwnerRule>[3], who = "bot") => app.rules.setOwnerRule(who, resource, decision, op) };
};
const CAL = `gcal:calendar:${ME}`;

describe("CalendarEditPolicy", () => {
  it("asks with no rule, and allows only with an exact update rule on the calendar", () => {
    const { decide, rule } = make();
    expect(decide().kind).toBe("ask");
    rule(CAL, "allow", "update");
    expect(decide()).toMatchObject({ kind: "allow", ruleSource: "owner-agent" });
    expect(decide({ mustAsk: true }).kind).toBe("ask");
    expect(decide({ tool: "gcal_respond_event" }).kind).toBe("ask");
    expect(decide({ tool: "gcal_delete_event" }).kind).toBe("ask");
    // Warden did not read the event yet.
    expect(decide({ event: null }).kind).toBe("ask");
  });
  it("asks when the purpose does not fit or is not known", () => {
    const { decide, rule } = make();
    rule(CAL, "allow", "update");
    expect(decide({ purposeFit: 0.1 }).kind).toBe("ask");
    expect(decide({ purposeFit: null }).kind).toBe("ask");
  });
  it("the agent's own rule comes first, and a deny for any agent wins over it", () => {
    const { decide, rule } = make();
    rule(CAL, "allow", "update", "*");
    rule(CAL, "ask", "*");
    expect(decide().kind).toBe("ask");
    rule(CAL, "allow", "update");
    expect(decide().kind).toBe("allow");
    rule("gcal:*", "deny", "*", "*");
    expect(decide()).toMatchObject({ kind: "deny", ruleSource: "owner-all-source" });
  });
  it("a deny on a person names the rule by its number and not the person", () => {
    const { app, decide, rule } = make();
    app.labels.add("email://domain/partner.example", "vip");
    rule("label:vip", "deny", "read");
    const d = decide({ people: ["sam@partner.example"] });
    expect(d.kind).toBe("deny");
    expect(d.reason).toMatch(/rule \d+ on a person of the event read/);
    expect(d.reason).not.toContain("partner");
    expect(d.resource).toBe(uri("solo"));
  });
  it("a deny for another operation does not count", () => {
    const { decide, rule } = make();
    rule(CAL, "deny", "delete"); rule(CAL, "deny", "create"); rule("email:other:*", "deny", "*");
    expect(decide().kind).toBe("ask");
    expect(decide({ tool: "gcal_delete_event" }).kind).toBe("deny");
  });
});
