import { createHash } from "node:crypto";
import { statement } from "./store/sqlite/statements.js";
import type { SqlDatabase } from "./ports/sql.js";
import type { RuleOperation } from "./messages/types.js";
import type { RuleDecision } from "./types.js";

export interface RuleRow {
  id: number;
  agent: string;
  resource: string;
  operation: RuleOperation;
  decision: RuleDecision;
  source: "owner" | "grant";
  created_at: string;
  created_by_request: string | null;
  /** an optional owner note, such as "Bank". Never a private value. */
  note: string | null;
}

export class RuleConflictError extends Error {
  constructor() {
    super("A rule for this agent, target and operation already exists. Edit that rule.");
    this.name = "RuleConflictError";
  }
}

/** The rule, or the effect of its removal, is not the one that the owner confirmed. Nothing changed. */
export class RuleChangedError extends Error {
  constructor() {
    super("The rule or the effect of its removal changed after the confirmation.");
    this.name = "RuleChangedError";
  }
}

/**
 * The version of a rule for a confirmation: a hash of what the rule does and of its note. The time is not in it, so a
 * save without a change keeps the version. The ID can come back for a new rule, so the other fields are in it too.
 */
export const ruleVersion = (r: RuleRow): string =>
  createHash("sha256").update(JSON.stringify([r.id, r.agent, r.resource, r.operation, r.decision, r.source, r.note])).digest("hex");

/**
 * What one rule does, as a number. The sum of these numbers stands for a set of rules in any order, and a rule can leave the
 * sum again. So the version of a removal covers each rule that it affects, without a list of them for each question.
 */
export const ruleDigest = (r: RuleRow): bigint =>
  BigInt(`0x${createHash("sha256").update(JSON.stringify([r.agent, r.resource, r.operation, r.decision, r.source])).digest("hex")}`);

/** The version of a removal: the rule, and what its removal does next to the other rules. Another rule can change the effect alone. */
export const removalVersion = (r: RuleRow, effect: string): string => `${ruleVersion(r)}.${createHash("sha256").update(effect).digest("hex")}`;
/** The rule is still the one of this removal version. Then only the effect can be different. */
export const isRuleOf = (version: string, r: RuleRow): boolean => version.startsWith(`${ruleVersion(r)}.`);

/**
 * The shared connector prep: the one list of rule operations. The rules table CHECK list and its rebuild in db.ts
 * use it too, so a connector branch never keeps its own list. `transcript` and `private_notes` are Granola's.
 * The writes serve Notion, Google Calendar, Google Drive and self-hosted Gmail; src/web/rule-changes.ts limits each write to its sources.
 * `copy` and `restore` are the opt-ins for Google Drive in self-hosted Warden.
 */
export const RULE_OPERATIONS: readonly RuleOperation[] = [
  "*", "search", "read", "digest", "transcript", "private_notes", "create", "update", "move", "comment", "delete",
  "copy", "restore",
];
const OPERATIONS = new Set<string>(RULE_OPERATIONS);

function checkOperation(operation: string): void {
  if (!OPERATIONS.has(operation)) throw new Error(`The operation must be one of: ${RULE_OPERATIONS.join(", ")}.`);
}

export interface RuleFilter {
  source?: "owner" | "grant";
  decision?: RuleDecision;
  /** Includes rules for this operation and for '*'. */
  operation?: RuleOperation;
}

export class RuleStore {
  constructor(private readonly db: SqlDatabase) {}

  /** An upsert for tests and fixtures. The web app uses createOwnerRule and updateOwnerRule. */
  setOwnerRule(agent: string, resource: string, decision: RuleDecision, operation: RuleOperation = "*"): RuleRow {
    checkOperation(operation);
    statement(this.db,
        `INSERT INTO rules (agent, resource, operation, decision, source, created_at) VALUES (?, ?, ?, ?, 'owner', ?)
         ON CONFLICT (agent, resource, source, operation) DO UPDATE SET decision = excluded.decision, created_at = excluded.created_at`,
      )
      .run(agent, resource, operation, decision, new Date().toISOString());
    return this.find(agent, resource, "owner", operation)!;
  }

  /** Exact match on the operation. */
  find(agent: string, resource: string, source: "owner" | "grant", operation: RuleOperation = "*"): RuleRow | undefined {
    return statement(this.db, "SELECT * FROM rules WHERE agent = ? AND resource = ? AND source = ? AND operation = ?")
      .get(agent, resource, source, operation) as RuleRow | undefined;
  }

  /** A rule for this operation wins over a rule for '*'. */
  findFor(agent: string, resource: string, source: "owner" | "grant", operation: Exclude<RuleOperation, "*">): RuleRow | undefined {
    return statement(this.db, "SELECT * FROM rules WHERE agent = ? AND resource = ? AND source = ? AND operation IN (?, '*') ORDER BY operation = '*' LIMIT 1")
      .get(agent, resource, source, operation) as RuleRow | undefined;
  }

  /** Every rule on one resource for one agent ID, for any operation. Drive uses it to see a folder rule that names other operations. */
  allFor(agent: string, resource: string, source: "owner" | "grant"): RuleRow[] {
    return statement(this.db, "SELECT * FROM rules WHERE agent = ? AND resource = ? AND source = ?").all(agent, resource, source) as RuleRow[];
  }

  /** the web app creates a rule only when no rule has the same key. */
  createOwnerRule(agent: string, resource: string, decision: RuleDecision, operation: RuleOperation, note: string | null): RuleRow {
    checkOperation(operation);
    try {
      const { lastInsertRowid } = statement(this.db, "INSERT INTO rules (agent, resource, operation, decision, source, created_at, note) VALUES (?, ?, ?, ?, 'owner', ?, ?)")
        .run(agent, resource, operation, decision, new Date().toISOString(), note);
      return this.get(Number(lastInsertRowid))!;
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") throw new RuleConflictError();
      throw error;
    }
  }

  /** Change an owner rule. The target stays fixed. Grants cannot change. */
  updateOwnerRule(id: number, change: { agent: string; decision: RuleDecision; operation: RuleOperation; note: string | null }): RuleRow | undefined {
    checkOperation(change.operation);
    try {
      const updated = statement(this.db, "UPDATE rules SET agent = ?, decision = ?, operation = ?, note = ?, created_at = ? WHERE id = ? AND source = 'owner'")
        .run(change.agent, change.decision, change.operation, change.note, new Date().toISOString(), id);
      return updated.changes ? this.get(id) : undefined;
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") throw new RuleConflictError();
      throw error;
    }
  }

  get(id: number): RuleRow | undefined {
    return statement(this.db, "SELECT * FROM rules WHERE id = ?").get(id) as RuleRow | undefined;
  }

  list(): RuleRow[] {
    return statement(this.db, "SELECT * FROM rules ORDER BY resource, agent, source, operation").all() as RuleRow[];
  }

  /** Include the wildcard agent unless the caller requests only the exact agent. */
  findByAgent(agent: string, filter: RuleFilter = {}, includeWildcard = true): RuleRow[] {
    return this.findIndexed({ agent, includeWildcard, ...filter });
  }

  /** A literal, case-sensitive prefix. SQL wildcard characters have no special meaning. */
  findByResourcePrefix(prefix: string, filter: RuleFilter & { agent?: string; includeWildcard?: boolean } = {}): RuleRow[] {
    return this.findIndexed({ ...filter, prefix });
  }

  private findIndexed(filter: RuleFilter & { agent?: string; includeWildcard?: boolean; prefix?: string }): RuleRow[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.agent !== undefined) {
      where.push(filter.includeWildcard === false ? "agent = ?" : "agent IN (?, '*')");
      params.push(filter.agent);
    }
    if (filter.prefix !== undefined && filter.prefix !== "") {
      where.push("resource >= ?"); params.push(filter.prefix);
      const upper = prefixEnd(filter.prefix);
      if (upper !== undefined) { where.push("resource < ?"); params.push(upper); }
    }
    for (const key of ["source", "decision"] as const) {
      if (filter[key] !== undefined) { where.push(`${key} = ?`); params.push(filter[key]); }
    }
    if (filter.operation !== undefined) { where.push("operation IN (?, '*')"); params.push(filter.operation); }
    return statement(this.db, `SELECT * FROM rules ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY resource, agent, source, operation`).all(...params) as RuleRow[];
  }

  remove(id: number): boolean {
    return statement(this.db, "DELETE FROM rules WHERE id = ?").run(id).changes > 0;
  }
}

/** The exclusive end of a UTF-8 prefix range under SQLite's BINARY collation. */
function prefixEnd(prefix: string): string | undefined {
  const chars = Array.from(prefix);
  while (chars.length) {
    const cp = chars.pop()!.codePointAt(0)!;
    if (cp < 0x10ffff) return chars.join("") + String.fromCodePoint(cp === 0xd7ff ? 0xe000 : cp + 1);
  }
  return undefined;
}
