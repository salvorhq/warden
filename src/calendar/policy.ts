import { applyPurpose } from "../policy.js";
import type { RuleRow, RuleStore } from "../rules.js";
import type { CalendarOperationName } from "../messages/types.js";
import type { ResourceDecision, RuleSource } from "../types.js";
import { ALL_CALENDARS, calendarUri, eventUri, EVENT_URI } from "./uri.js";

/** One rule level: the agent ID or '*', the resource, and the rule source that a match reports. */
type Step = [string, string, RuleSource];

export interface CalendarDecisionInput { agent: string; operation: CalendarOperationName; purposeFit: number | null }

/**
 * calendar rules use the existing rule table. A deny at any level wins, as for Drive and Granola: on the event, the calendar
 * or all calendars, for the agent or for all agents, for the operation or for '*'. Without a deny, the first match wins:
 * the agent's rules, then rules for all agents. For each agent: the event, the calendar, then all calendars. No rule means "ask".
 * 'create' is stricter: only an allow rule with the operation 'create' on one calendar can allow it.
 * A '*' allow and an allow on all calendars do not count for 'create'. Deny and ask still apply.
 */
export class CalendarPolicy {
  constructor(private readonly rules: Pick<RuleStore, "find" | "findFor" | "list">, private readonly purposeFitMin: number) {}

  private find(who: string, resource: string, op: CalendarOperationName): RuleRow | undefined {
    const row = this.rules.findFor(who, resource, "owner", op);
    if (op === "create" && row?.decision === "allow" && (row.operation !== "create" || resource === ALL_CALENDARS)) return undefined;
    return row;
  }

  private run(resource: string, steps: Step[], op: CalendarOperationName, purposeFit: number | null): ResourceDecision {
    const decide = (row: RuleRow, ruleSource: RuleSource): ResourceDecision => {
      const via = row.resource === resource ? "" : ` ${row.resource}`;
      const ops = row.operation === "*" ? "" : ` ${row.operation}`;
      return applyPurpose({ resource, kind: row.decision, ruleSource, reason: `rule: ${row.decision} (${ruleSource}${via}${ops})` }, purposeFit, this.purposeFitMin);
    };
    // 1. A deny wins at every level. An allow for the exact operation must not hide a deny for '*' on the same resource.
    for (const [who, res, ruleSource] of steps) {
      const deny = [this.rules.find(who, res, "owner", op), this.rules.find(who, res, "owner", "*")].find((r) => r?.decision === "deny");
      if (deny) return decide(deny, ruleSource);
    }
    // 2. The first match decides.
    for (const [who, res, ruleSource] of steps) {
      const row = this.find(who, res, op);
      if (row) return decide(row, ruleSource);
    }
    return applyPurpose({ resource, kind: "ask", ruleSource: "default", reason: "rule: ask (default)" }, purposeFit, this.purposeFitMin);
  }

  /** `calendar` null means the calendar list, which only the rules on all calendars cover. */
  calendar(i: CalendarDecisionInput & { calendar: string | null }): ResourceDecision {
    const { agent, operation: op } = i;
    if (i.calendar === null) {
      return this.run(ALL_CALENDARS, [
        [agent, ALL_CALENDARS, "owner-agent-source"],
        ["*", ALL_CALENDARS, "owner-all-source"],
      ], op, i.purposeFit);
    }
    const cal = calendarUri(i.calendar);
    return this.run(cal, [
      [agent, cal, "owner-agent"],
      [agent, ALL_CALENDARS, "owner-agent-source"],
      ["*", cal, "owner-all"],
      ["*", ALL_CALENDARS, "owner-all-source"],
    ], op, i.purposeFit);
  }

  event(i: CalendarDecisionInput & { calendar: string; event: string }): ResourceDecision {
    const { agent, operation: op } = i;
    const ev = eventUri(i.calendar, i.event);
    const cal = calendarUri(i.calendar);
    return this.run(ev, [
      [agent, ev, "owner-agent"],
      [agent, cal, "owner-agent"],
      [agent, ALL_CALENDARS, "owner-agent-source"],
      ["*", ev, "owner-all"],
      ["*", cal, "owner-all"],
      ["*", ALL_CALENDARS, "owner-all-source"],
    ], op, i.purposeFit);
  }

  /** An "ask" rule on one event of the calendar also needs the approval, so the response shape never depends on matches. */
  requiresApproval(i: CalendarDecisionInput & { calendar: string | null }): boolean {
    if (this.calendar(i).kind !== "allow") return true;
    if (i.calendar === null) return false;
    return this.rules.list().some((row) => row.source === "owner" && (row.agent === i.agent || row.agent === "*") &&
      EVENT_URI.exec(row.resource)?.[1] === i.calendar && this.find(row.agent, row.resource, i.operation)?.decision === "ask");
  }
}
