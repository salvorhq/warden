import type { RuleStore } from "./rules.js";
import type { Policy, PolicyInput, ResourceDecision, RuleDecision, Sensitivity } from "./types.js";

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
