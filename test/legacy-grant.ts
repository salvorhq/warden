import type { RuleRow, RuleStore } from "../src/rules.js";

/**
 * Old databases hold grant rows from the removed "Always allow" answer.
 * Policy still honors them. No product code creates them now, so tests insert them directly.
 */
export function legacyGrant(rules: RuleStore, agent: string, resource: string, requestId: string, operation = "*"): RuleRow {
  const db = (rules as unknown as { db: import("better-sqlite3").Database }).db;
  db.prepare(
    `INSERT INTO rules (agent, resource, operation, decision, source, created_at, created_by_request) VALUES (?, ?, ?, 'allow', 'grant', ?, ?)
     ON CONFLICT (agent, resource, source, operation) DO UPDATE SET created_at = excluded.created_at, created_by_request = excluded.created_by_request`,
  ).run(agent, resource, operation, new Date().toISOString(), requestId);
  return rules.find(agent, resource, "grant", operation as never)!;
}
