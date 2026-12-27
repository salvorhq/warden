import { accountScope, addrUri, domainOf, domainUri } from "../messages/email/uri.js";
import type { LabelStore } from "../messages/labels.js";
import type { RuleOperation } from "../messages/types.js";
import { applyPurpose } from "../policy.js";
import type { RuleRow, RuleStore } from "../rules.js";
import type { ResourceDecision, RuleSource } from "../types.js";
import type { EditTool } from "./edit-event.js";
import { ALL_CALENDARS, calendarUri, eventUri } from "./uri.js";

export interface EditDecisionInput {
  agent: string; tool: EditTool; account: string; calendar: string;
  /** null: Warden did not read the event yet, so only the rules on the calendar and the account count. */
  event: string | null;
  /** The organizer, the guests now and the new guests. */
  people: string[];
  /** The owner must answer: the event has a guest before or after the change, or the change has no effect that a rule can judge. */
  mustAsk: boolean;
  purposeFit: number | null;
}

/**
 * The rules for a change of an existing event. One order for all three tools:
 * 1. A deny wins at every level, for the agent or for all agents: the event, the calendar, all calendars, the Google account, and
 *    each person of the event (address, domain and label). A deny for the operation, for reads or for '*' counts.
 * 2. The floor: a delete, an answer to an invitation and a change of an event with guests always ask. No rule can allow them.
 * 3. Only an allow for 'update' on this one calendar (or this one event) can allow. A '*' allow, a read allow and an allow on all
 *    calendars never do. The first match decides: the agent's rules, then the rules for all agents. No rule means "ask".
 */
export class CalendarEditPolicy {
  constructor(private readonly rules: Pick<RuleStore, "find" | "findFor">, private readonly labels: Pick<LabelStore, "labelsOf">, private readonly purposeFitMin: number) {}

  decide(i: EditDecisionInput): ResourceDecision {
    const op = i.tool === "gcal_delete_event" ? "delete" : "update";
    const calendar = calendarUri(i.calendar);
    const event = i.event === null ? null : eventUri(i.calendar, i.event);
    const resource = event ?? calendar;
    const result = (kind: ResourceDecision["kind"], ruleSource: RuleSource, why: string): ResourceDecision =>
      applyPurpose({ resource, kind, ruleSource, reason: `rule: ${kind} (${why})` }, i.purposeFit, this.purposeFitMin);
    const words = (row: RuleRow, target: string) => `${target}${row.operation === "*" ? "" : ` ${row.operation}`}`;

    const domains = [...new Set(i.people.map((p) => domainUri(domainOf(p))))];
    const labels = [...new Set([...i.people.map(addrUri), ...domains].flatMap((uri) => this.labels.labelsOf(uri)))];
    // The audit keeps the reason, and it holds no address of a guest. The number names the rule.
    const levels: Array<{ resource: string; own: RuleSource; all: RuleSource; person?: true }> = [
      ...(event ? [{ resource: event, own: "owner-agent" as const, all: "owner-all" as const }] : []),
      { resource: calendar, own: "owner-agent", all: "owner-all" },
      { resource: ALL_CALENDARS, own: "owner-agent-source", all: "owner-all-source" },
      { resource: accountScope(i.account), own: "owner-agent-account", all: "owner-all-account" },
      ...i.people.map((p) => ({ resource: addrUri(p), own: "owner-agent" as const, all: "owner-all" as const, person: true as const })),
      ...domains.map((uri) => ({ resource: uri, own: "owner-agent-domain" as const, all: "owner-all-domain" as const, person: true as const })),
      ...labels.map((label) => ({ resource: `label:${label}`, own: "owner-agent-label" as const, all: "owner-all-label" as const, person: true as const })),
    ];
    const denies: RuleOperation[] = [op, "read", "*"];
    for (const who of [i.agent, "*"]) for (const level of levels) for (const operation of denies) {
      const row = this.rules.find(who, level.resource, "owner", operation);
      if (row?.decision !== "deny") continue;
      const source = who === "*" ? level.all : level.own;
      return result("deny", source, `${source} ${words(row, level.person ? `rule ${row.id} on a person of the event` : level.resource)}`);
    }

    if (i.tool !== "gcal_update_event" || i.mustAsk || !event) return result("ask", "default", "this change of an event always asks");

    for (const who of [i.agent, "*"]) for (const target of [event, calendar, ALL_CALENDARS]) {
      const row = this.rules.findFor(who, target, "owner", op);
      if (!row || (row.decision === "allow" && (row.operation !== op || target === ALL_CALENDARS))) continue;
      const source: RuleSource = target === ALL_CALENDARS ? (who === "*" ? "owner-all-source" : "owner-agent-source") : who === "*" ? "owner-all" : "owner-agent";
      return result(row.decision, source, `${source} ${words(row, target)}`);
    }
    return result("ask", "default", "default");
  }
}
