import type { RuleOperation } from "./messages/types.js";
import type { RuleRow, RuleStore } from "./rules.js";

/** The rule reads that a connector policy needs. The store reads the database for each call. A snapshot reads memory. */
export type RuleReader = Pick<RuleStore, "find" | "list" | "findByResourcePrefix">;

const keyOf = (agent: string, resource: string, source: string, operation: string) => JSON.stringify([agent, resource, source, operation]);

/**
 * All rules of one moment, from one query. It serves the decisions of one synchronous phase only: take a new one after an
 * await and inside each delivery transaction, because a rule can change in between.
 */
export class RuleSnapshot implements RuleReader {
  private readonly rows: RuleRow[];
  private readonly byKey: Map<string, RuleRow>;

  constructor(rules: Pick<RuleStore, "list">) {
    this.rows = rules.list();
    this.byKey = new Map(this.rows.map((r) => [keyOf(r.agent, r.resource, r.source, r.operation), r]));
  }

  find(agent: string, resource: string, source: "owner" | "grant", operation: RuleOperation = "*"): RuleRow | undefined {
    return this.byKey.get(keyOf(agent, resource, source, operation));
  }

  list(): RuleRow[] { return this.rows; }

  /** The same filter as RuleStore.findByResourcePrefix. */
  findByResourcePrefix(prefix: string, filter: Parameters<RuleStore["findByResourcePrefix"]>[1] = {}): RuleRow[] {
    return this.rows.filter((r) => r.resource.startsWith(prefix)
      && (filter.agent === undefined || r.agent === filter.agent || (filter.includeWildcard !== false && r.agent === "*"))
      && (filter.source === undefined || r.source === filter.source) && (filter.decision === undefined || r.decision === filter.decision)
      && (filter.operation === undefined || r.operation === filter.operation || r.operation === "*"));
  }
}
