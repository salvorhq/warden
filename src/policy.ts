import type { RuleStore } from "./rules.js";
import type { Decision, Policy, PolicyInput, ResourceDecision, RuleDecision, Sensitivity } from "./types.js";

const STRICTNESS = { allow: 0, ask: 1, deny: 2 } as const;
/**
 * The recheck at delivery can only make a decision stricter. `earlier` is the decision from before the provider call,
 * `current` is the decision by the rules now. A current decision that is equal or looser changes nothing:
 * an allow rule that arrives during a read never opens a deny or an open question.
 */
export function tightenOnly<D extends Pick<Decision, "kind">>(earlier: D, current: D): { decision: D; raised: boolean } {
  return STRICTNESS[current.kind] > STRICTNESS[earlier.kind] ? { decision: current, raised: true } : { decision: earlier, raised: false };
}

/**
 * The reason of a new draft that no rule covers. It sends nothing and nobody else sees it, so it passes without a question.
 * Its rule source stays "default", so the audit log tells it from an Allow rule of the owner.
 */
export const NEW_DRAFT_REASON = "rule: allow (default, a new draft needs no approval)";

/** the purpose check can only make a decision stricter. Shared by the vault and message policies. */
export function applyPurpose(base: ResourceDecision, purposeFit: number | null, purposeFitMin: number): ResourceDecision {
  if (base.kind === "deny") return base;
  if (purposeFit === null || !Number.isFinite(purposeFit) || purposeFit < 0 || purposeFit > 1) {
    return { ...base, kind: "ask", reason: `${base.reason}; purpose check unavailable` };
  }
  if (purposeFit < purposeFitMin) {
    return { ...base, kind: "ask", reason: `${base.reason}; purpose does not fit (${purposeFit.toFixed(2)})` };
  }
  return { ...base, reason: `${base.reason}; purpose fits (${purposeFit.toFixed(2)})` };
}

export class SqlitePolicy implements Policy {
  constructor(
    private readonly rules: RuleStore,
    private readonly defaults: Record<Sensitivity, RuleDecision>,
    private readonly purposeFitMin: number,
  ) {}

  decide(input: PolicyInput): ResourceDecision[] {
    return input.resources.map(({ resource, purposeFit }) => {
      const owner = this.rules.find(input.agent, resource.uri, "owner");
      const grant = this.rules.find(input.agent, resource.uri, "grant");
      const all = this.rules.find("*", resource.uri, "owner");
      const ruleSource = owner ? "owner-agent" : grant ? "grant" : all ? "owner-all" : "default";
      const kind = owner?.decision ?? grant?.decision ?? all?.decision ?? this.defaults[resource.sensitivity] ?? "deny";
      const base = { resource: resource.uri, kind, ruleSource, reason: `rule: ${kind} (${ruleSource})` } as ResourceDecision;
      return applyPurpose(base, purposeFit, this.purposeFitMin);
    });
  }
}
