import { applyPurpose, NEW_DRAFT_REASON } from "../policy.js";
import type { RuleRow, RuleStore } from "../rules.js";
import type { ResourceDecision, RuleSource } from "../types.js";
import { ALL_BEEPER, beeperAccountUri, beeperChatUri, parseBeeperAccount, parseBeeperChat } from "./uri.js";

/** "create" is a draft. A send is not a rule operation: no rule can allow it (BeeperPolicy.send). */
export type BeeperOp = "search" | "read" | "create";
export interface BeeperInput { agent: string; operation: BeeperOp; account: string | null; chat: string | null; purposeFit: number | null }
type Step = [who: string, resource: string, source: RuleSource];

/**
 * Beeper rules use the existing rule table. A deny at any level wins: on the chat, the account or all of Beeper, for the
 * agent or for all agents, for the operation or for '*'. Without a deny, the first match wins: the agent's rules, then the
 * rules for all agents, each from the chat to all of Beeper. No rule means "ask".
 * A draft has other rules. A deny for reading also blocks it. Without a rule, a new draft in one chat passes, because Warden
 * sends nothing. An ask rule for 'create' or '*' at any level still asks, and then only an allow rule with the operation
 * 'create' on that one chat can come before it.
 */
export class BeeperPolicy {
  constructor(private readonly rules: Pick<RuleStore, "find" | "findFor" | "findByResourcePrefix">, private readonly purposeFitMin: number) {}

  private steps(agent: string, account: string | null, chat: string | null): Step[] {
    return [agent, "*"].flatMap((who): Step[] => {
      const own = who === agent;
      return [
        ...(account !== null && chat !== null ? [[who, beeperChatUri(account, chat), own ? "owner-agent" : "owner-all"] as Step] : []),
        ...(account !== null ? [[who, beeperAccountUri(account), own ? "owner-agent-account" : "owner-all-account"] as Step] : []),
        [who, ALL_BEEPER, own ? "owner-agent-source" : "owner-all-source"],
      ];
    });
  }

  /** The first rule with this decision for one of the operations or for '*'. */
  private first(decision: "deny" | "ask", steps: Step[], ops: readonly BeeperOp[]): [RuleRow, RuleSource] | undefined {
    for (const [who, resource, source] of steps) {
      const row = (["*", ...ops] as const).map((op) => this.rules.find(who, resource, "owner", op)).find((r) => r?.decision === decision);
      if (row) return [row, source];
    }
    return undefined;
  }

  private match(who: string, resource: string, op: BeeperOp): RuleRow | undefined {
    const row = this.rules.findFor(who, resource, "owner", op);
    if (op === "create" && row?.decision === "allow" && (row.operation !== "create" || parseBeeperChat(resource) === null)) return undefined;
    return row;
  }

  /** decide() with the rules of this moment. A later change of the rules does not change its answers. */
  fixed(): (input: BeeperInput) => ResourceDecision {
    const rows = this.rules.findByResourcePrefix("beeper:");
    const find: RuleStore["find"] = (agent, resource, source, operation = "*") =>
      rows.find((r) => r.agent === agent && r.resource === resource && r.source === source && r.operation === operation);
    const then = new BeeperPolicy({ find, findFor: (agent, resource, source, operation) => find(agent, resource, source, operation) ?? find(agent, resource, source),
      findByResourcePrefix: () => rows }, this.purposeFitMin);
    return (input) => then.decide(input);
  }

  /** The targets in these accounts that a Deny rule closes for the agent now. A target of an account or of all of Beeper closes its chats too. */
  deniedTargets(agent: string, operation: BeeperOp, accounts: readonly string[]): string[] {
    const inside = (resource: string): boolean => {
      const account = parseBeeperChat(resource)?.account ?? parseBeeperAccount(resource);
      return resource === ALL_BEEPER || account !== null && accounts.includes(account);
    };
    return [...new Set(this.rules.findByResourcePrefix("beeper:", { source: "owner", decision: "deny", operation, agent }).map((r) => r.resource).filter(inside))];
  }

  /** `chat` null: the whole account. `account` null: all of Beeper. */
  decide(i: BeeperInput): ResourceDecision {
    const steps = this.steps(i.agent, i.account, i.chat);
    const resource = steps[0]![1];
    const result = (row: RuleRow, source: RuleSource): ResourceDecision => applyPurpose({ resource, kind: row.decision, ruleSource: source,
      reason: `rule: ${row.decision} (${source}${row.resource === resource ? "" : ` ${row.resource}`}${row.operation === "*" ? "" : ` ${row.operation}`})` }, i.purposeFit, this.purposeFitMin);
    const deny = this.first("deny", steps, i.operation === "create" ? ["read", "create"] : [i.operation]);
    if (deny) return result(...deny);
    for (const [who, target, source] of steps) {
      const row = this.match(who, target, i.operation);
      if (row) return result(row, source);
    }
    if (i.operation === "create" && i.chat !== null) {
      // match() skips an allow that is too wide for a draft, and that allow can stand before an ask rule on the same target.
      const ask = this.first("ask", steps, ["create"]);
      return ask ? result(...ask) : applyPurpose({ resource, kind: "allow", ruleSource: "default", reason: NEW_DRAFT_REASON }, i.purposeFit, this.purposeFitMin);
    }
    return applyPurpose({ resource, kind: "ask", ruleSource: "default", reason: "rule: ask (default)" }, i.purposeFit, this.purposeFitMin);
  }

  /** A send always asks. A deny for reading or for drafts in the chat, the account or all of Beeper also blocks it. */
  send(agent: string, account: string, chat: string): ResourceDecision {
    const steps = this.steps(agent, account, chat);
    const deny = this.first("deny", steps, ["read", "create"]);
    return deny ? { resource: steps[0]![1], kind: "deny", ruleSource: deny[1], reason: `rule: deny (${deny[1]})` }
      : { resource: steps[0]![1], kind: "ask", ruleSource: "default", reason: "every send asks" };
  }

  /**
   * A list or a search over whole accounts. It needs an approval when one account is not allowed, and also when an "ask" rule
   * names one chat in them, so the shape of the answer never depends on what matched.
   */
  wideNeedsApproval(agent: string, operation: BeeperOp, accounts: readonly string[], purposeFit: number | null): boolean {
    if (accounts.some((account) => this.decide({ agent, operation, account, chat: null, purposeFit }).kind !== "allow")) return true;
    return this.rules.findByResourcePrefix("beeper:chat:", { source: "owner", decision: "ask", operation, agent })
      .some((row) => { const chat = parseBeeperChat(row.resource); return chat !== null && accounts.includes(chat.account); });
  }
}
