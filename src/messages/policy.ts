import { applyPurpose } from "../policy.js";
import type { RuleRow, RuleStore } from "../rules.js";
import type { ResourceDecision, RuleDecision, RuleSource } from "../types.js";
import type { LabelStore } from "./labels.js";
import { ALL_CHATS, isWhatsAppResource, type Operation } from "./types.js";

export interface MessagePolicyInput {
  agent: string;
  operation: Operation;
  purpose: string;
  taskId: string | null;
  /** The query or window text that Jev saw (the policy gets the full request). */
  need: string;
  /** One purpose fit for the whole request (spec §7.3). null: Jev gave no answer. */
  purposeFit: number | null;
  chats: string[];
}

const STRICTNESS: Record<RuleDecision, number> = { deny: 0, ask: 1, allow: 2 };

/**
 * Spec §7.2: the first match wins. A rule for '*' matches every operation.
 * a grant applies only when no owner deny rule (steps 3–7) applies to this agent and chat.
 */
export class MessagePolicy {
  constructor(
    private readonly rules: Pick<RuleStore, "find" | "findFor" | "list">,
    private readonly labels: Pick<LabelStore, "labelsOf">,
    private readonly purposeFitMin: number,
  ) {}

  decide(input: MessagePolicyInput): ResourceDecision[] {
    return input.chats.map((chat) => applyPurpose(this.rule(input.agent, chat, input.operation), input.purposeFit, this.purposeFitMin));
  }

  /** Query approval depends on policy, never on whether a private scope has current matches. */
  requiresQueryApproval(input: Omit<MessagePolicyInput, "chats">): boolean {
    if (this.decide({ ...input, chats: [ALL_CHATS] })[0]?.kind !== "allow") return true;
    // An ask exception may cover chats that are absent now. Keep the same approval shape in either case.
    return this.rules.list().some((row) => row.source === "owner" &&
      (row.agent === input.agent || row.agent === "*") && isWhatsAppResource(row.resource) &&
      this.rules.findFor(row.agent, row.resource, "owner", input.operation)?.decision === "ask");
  }

  private rule(agent: string, chat: string, operation: Operation): ResourceDecision {
    const hit = (row: RuleRow, ruleSource: RuleSource): ResourceDecision => {
      const via = row.resource === chat ? "" : ` ${row.resource}`;
      const op = row.operation === "*" ? "" : ` ${row.operation}`;
      return { resource: chat, kind: row.decision, ruleSource, reason: `rule: ${row.decision} (${ruleSource}${via}${op})` };
    };
    const labels = this.labels.labelsOf(chat);
    const strictest = (who: string) => labels
      .map((label) => this.rules.findFor(who, `label:${label}`, "owner", operation))
      .filter((row): row is RuleRow => row !== undefined)
      .sort((a, b) => STRICTNESS[a.decision] - STRICTNESS[b.decision])[0];

    const ownerSteps: Array<[() => RuleRow | undefined, RuleSource]> = [
      [() => strictest(agent), "owner-agent-label"],
      [() => this.rules.findFor(agent, ALL_CHATS, "owner", operation), "owner-agent-source"],
      [() => this.rules.findFor("*", chat, "owner", operation), "owner-all"],
      [() => strictest("*"), "owner-all-label"],
      [() => this.rules.findFor("*", ALL_CHATS, "owner", operation), "owner-all-source"],
    ];
    const deniedByOwner = ownerSteps.some(([find]) => find()?.decision === "deny");
    const steps: Array<[() => RuleRow | undefined, RuleSource]> = [
      [() => this.rules.findFor(agent, chat, "owner", operation), "owner-agent"],
      [() => (deniedByOwner ? undefined : this.rules.find(agent, chat, "grant", operation)), "grant"],
      ...ownerSteps,
    ];
    for (const [find, ruleSource] of steps) {
      const row = find();
      if (row) return hit(row, ruleSource);
    }
    // no rule means "ask", for local and public clients alike.
    return { resource: chat, kind: "ask", ruleSource: "default", reason: "rule: ask (default)" };
  }
}
