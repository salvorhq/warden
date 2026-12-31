import { RuleSnapshot, type RuleReader } from "../rule-snapshot.js";
import type { Decision, RuleDecision } from "../types.js";
import { ALL_NOTION, databaseUri, pageUri, type Chain, type NotionOp } from "./types.js";

type Hit = { decision: RuleDecision; source: Decision["ruleSource"]; where: string };
const RANK: Record<RuleDecision, number> = { deny: 0, ask: 1, allow: 2 };
const strictest = (hits: Array<Hit | null>): Hit | null =>
  hits.filter((h): h is Hit => h !== null).sort((a, b) => RANK[a.decision] - RANK[b.decision])[0] ?? null;

/**
 * rules for Notion pages and databases.
 *
 * - A rule on `notion:page:<id>` or `notion:database:<id>` covers that object and every page below it, through the
 *   full parent chain that Notion reports. The page and database forms of one ID are the same object for a rule.
 * - A deny wins at any level: the object, any parent, or `notion:*`.
 * - Otherwise the nearest level with a rule decides: the object, then its parent, then the grandparent, then `notion:*`.
 * - An unknown parent chain allows nothing. Any page or database deny of the agent or of all agents denies it; else it asks.
 * - Writes: only an allow rule with the exact write operation on the exact target can skip the question.
 *   A `*` rule, a parent rule or `notion:*` can deny a write, but never allow it.
 * - No rule allows a deletion, or another change that can remove what is there (isDestructive in ./types.ts). The owner answers each one.
 */
export class NotionPolicy {
  /** The rules that a decision reads: the live ones, or the ones of a snapshot while a method of it runs. */
  private rules: RuleReader;
  constructor(private readonly live: RuleReader) { this.rules = live; }

  /**
   * This policy with the rules of now, read once. Use it for one synchronous phase, never across an await.
   * Each method runs on this instance, so a method that hosted Warden replaced on it decides here too.
   */
  snapshot(): NotionRules {
    const rules = new RuleSnapshot(this.live);
    const by = <T>(decide: () => T): T => {
      const before = this.rules;
      this.rules = rules;
      try { return decide(); } finally { this.rules = before; }
    };
    return {
      read: (...args) => by(() => this.read(...args)), people: (...args) => by(() => this.people(...args)),
      denies: (...args) => by(() => this.denies(...args)), needsChain: (...args) => by(() => this.needsChain(...args)),
      write: (...args) => by(() => this.write(...args)), placeDecides: (...args) => by(() => this.placeDecides(...args)),
    };
  }

  private static readonly STEPS: Array<[string | null, "owner" | "grant", Decision["ruleSource"]]> = [
    [null, "owner", "owner-agent"], [null, "grant", "grant"], ["*", "owner", "owner-all"],
  ];

  /**
   * The rules of one step for one object. Both the rule for the operation and the `*` rule are read: a `*` deny wins over
   * an exact allow for the same agent and object (review of PR #14). Otherwise a rule for the operation wins over `*`.
   */
  private stepHits(agent: string, id: string | null, op: NotionOp, exactOnly: boolean): Array<Hit | null> {
    const resources = id === null ? [ALL_NOTION] : [pageUri(id), databaseUri(id)];
    return NotionPolicy.STEPS.map(([who, kind, source]) => strictest(resources.map((resource) => {
      const exact = this.rules.find(who ?? agent, resource, kind, op as never);
      const any = this.rules.find(who ?? agent, resource, kind, "*");
      if (any?.decision === "deny") return { decision: "deny", source, where: resource };
      if (exact) return { decision: exact.decision, source, where: resource };
      if (any && !exactOnly) return { decision: any.decision, source, where: resource };
      return null;
    })));
  }

  /**
   * Review of PR #14: when Notion gives no parent chain, a denied page could be above the object. If the agent, or all agents,
   * has any page or database deny for this operation (or for `*`), Warden denies. Without such a rule the object asks.
   */
  private unknownChainDeny(agent: string, op: NotionOp): Hit | null {
    const rule = this.rules.list().find((r) => (r.agent === agent || r.agent === "*") && r.decision === "deny" &&
      (r.operation === op || r.operation === "*") && /^notion:(?:page|database):/.test(r.resource));
    if (!rule) return null;
    const source: Decision["ruleSource"] = rule.agent === "*" ? "owner-all" : rule.source === "grant" ? "grant" : "owner-agent";
    return { decision: "deny", source, where: rule.resource };
  }

  /** The rule that decides one level: the agent's own rule first, then a grant, then a rule for all agents. */
  private lookup(agent: string, id: string | null, op: NotionOp, exactOnly: boolean): Hit | null {
    return this.stepHits(agent, id, op, exactOnly).find((h) => h !== null) ?? null;
  }

  /** a deny wins at any level and for any agent scope. An agent's own allow does not beat a deny for all agents. */
  private denyIn(agent: string, op: NotionOp, chain: Chain, exactOnly: boolean): Hit | null {
    const ids: Array<string | null> = [chain.id, ...(chain.ancestors ?? []), null];
    for (const id of ids) {
      const deny = this.stepHits(agent, id, op, exactOnly).find((h) => h?.decision === "deny");
      if (deny) return deny;
    }
    return null;
  }

  /** A read or a search result. */
  read(agent: string, op: "search" | "read", chain: Chain): Decision {
    const deny = this.denyIn(agent, op, chain, false);
    if (deny) return { kind: "deny", ruleSource: deny.source, reason: `rule: deny (${deny.source})` };
    if (chain.ancestors === null) {
      const unknown = this.unknownChainDeny(agent, op);
      if (unknown) return { kind: "deny", ruleSource: unknown.source, reason: `rule: deny (${unknown.source}, the parent pages are unknown)` };
      return { kind: "ask", ruleSource: "default", reason: "rule: ask (the parent pages are unknown)" };
    }
    const levels: Array<[string | null, string]> = [[chain.id, "this page"], ...chain.ancestors.map((id): [string, string] => [id, "a parent page"]), [null, "all of Notion"]];
    for (const [id, name] of levels) {
      const hit = this.lookup(agent, id, op, false);
      if (hit) return { kind: hit.decision, ruleSource: hit.source, reason: `rule: ${hit.decision} (${hit.source}, ${name})` };
    }
    return { kind: "ask", ruleSource: "default", reason: "rule: ask (default)" };
  }

  /**
   * A write. `targets` must each have an exact allow for `op`. `chains` are every object that the write touches,
   * and a deny on any of them, on a parent of them, or on `notion:*` wins. No target (a new top-level page) never allows.
   * `destructive`: the change can remove what is there, so it asks also with an exact allow.
   */
  write(agent: string, op: NotionOp, targets: Chain[], chains: Chain[], destructive: boolean): Decision {
    // `notion:*` applies even to a new page at the top level, which has no chain.
    const root = this.stepHits(agent, null, op, true).find((h) => h?.decision === "deny");
    if (root) return { kind: "deny", ruleSource: root.source, reason: `rule: deny (${root.source})` };
    for (const chain of chains) {
      const deny = this.denyIn(agent, op, chain, true);
      if (deny) return { kind: "deny", ruleSource: deny.source, reason: `rule: deny (${deny.source})` };
    }
    if (chains.some((c) => c.ancestors === null)) {
      const unknown = this.unknownChainDeny(agent, op);
      if (unknown) return { kind: "deny", ruleSource: unknown.source, reason: `rule: deny (${unknown.source}, the parent pages are unknown)` };
    }
    if (op === "delete") return { kind: "ask", ruleSource: "default", reason: "rule: ask (a deletion always asks)" };
    if (destructive) return { kind: "ask", ruleSource: "default", reason: "rule: ask (a change that can remove content always asks)" };
    if (!targets.length || chains.some((c) => c.ancestors === null)) return { kind: "ask", ruleSource: "default", reason: "rule: ask (every change asks)" };
    const hits = targets.map((t) => this.lookup(agent, t.id, op, true));
    if (hits.every((h) => h?.decision === "allow")) {
      const source = hits[0]!.source;
      return { kind: "allow", ruleSource: source, reason: `rule: allow (${source}, exact ${op} rule)` };
    }
    return { kind: "ask", ruleSource: "default", reason: "rule: ask (every change asks)" };
  }

  /** The people and teams of the workspace. Only `notion:*` rules apply. */
  people(agent: string): Decision {
    const deny = this.stepHits(agent, null, "search", false).find((h) => h?.decision === "deny");
    if (deny) return { kind: "deny", ruleSource: deny.source, reason: `rule: deny (${deny.source})` };
    const hit = this.lookup(agent, null, "search", false);
    if (!hit) return { kind: "ask", ruleSource: "default", reason: "rule: ask (default)" };
    return { kind: hit.decision, ruleSource: hit.source, reason: `rule: ${hit.decision} (${hit.source})` };
  }

  /** True when a deny rule now covers any chain. The owner queue checks this before it records an approval. */
  denies(agent: string, op: NotionOp, chains: Chain[], write: boolean): boolean {
    if (this.stepHits(agent, null, op, write).some((h) => h?.decision === "deny")) return true;
    if (chains.some((chain) => chain.ancestors === null) && this.unknownChainDeny(agent, op)) return true;
    return chains.some((chain) => this.denyIn(agent, op, chain, write) !== null);
  }

  /** True when a page or database rule can allow or deny this write. The place of the object must then be read now, because it can move. */
  placeDecides(agent: string, op: NotionOp): boolean {
    return this.rules.list().some((r) => (r.agent === agent || r.agent === "*") && /^notion:(?:page|database):/.test(r.resource) &&
      (r.operation === op ? r.decision !== "ask" : r.operation === "*" && r.decision === "deny"));
  }

  /** True when a page or database rule exists for this agent. Only then do search results need their parent chain. */
  needsChain(agent: string): boolean {
    return this.rules.list().some((r) => (r.agent === agent || r.agent === "*") && /^notion:(?:page|database):/.test(r.resource));
  }
}

/** The decisions of the policy by the rules of one moment. */
export type NotionRules = Pick<NotionPolicy, "read" | "people" | "denies" | "needsChain" | "write" | "placeDecides">;
