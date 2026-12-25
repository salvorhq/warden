import type { RuleOperation } from "./messages/types.js";
import type { RuleRow, RuleStore } from "./rules.js";

/** The rule reads that a connector policy needs. The store reads the database for each call. A snapshot reads memory. */
export type RuleReader = Pick<RuleStore, "find" | "list">;

const keyOf = (...key: [agent: string, resource: string, source: string, operation: string]): string => JSON.stringify(key);

/**
 * All rules of one moment, from one query. It serves the decisions of one synchronous phase only. Take a new one after an await and inside each
 * delivery transaction, because a rule can change in between.
 */
export class RuleSnapshot implements RuleReader {
  private readonly rows: RuleRow[];
  private readonly byKey: ReadonlyMap<string, RuleRow>;

  constructor(rules: Pick<RuleStore, "list">) {
    this.rows = rules.list();
    this.byKey = new Map(this.rows.map((r) => [keyOf(r.agent, r.resource, r.source, r.operation), r]));
  }

  find(agent: string, resource: string, source: "owner" | "grant", operation: RuleOperation = "*"): RuleRow | undefined {
    return this.byKey.get(keyOf(agent, resource, source, operation));
  }

  list(): RuleRow[] { return this.rows; }
}
