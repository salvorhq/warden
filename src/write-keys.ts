import { createHash } from "node:crypto";
import { canonicalJson } from "./audit.js";
import { INTENT_RECONCILE_AGE_MS, type WriteExecution } from "./executions.js";
import type { SqlDatabase } from "./ports/sql.js";
import { statement } from "./store/sqlite/statements.js";

/**
 * How long a change that ran counts for a repeated call. It is longer than any provider call and any retry of a transport.
 * After it, the same call is a new change that somebody wants.
 */
export const REPEAT_WINDOW_MS = INTENT_RECONCILE_AGE_MS;

/** What a connector says about one change, so that a repeated call finds the first one. It must come from the stored payload alone (Connector.change). */
export interface WriteChange {
  tool: string;
  /** The connected account with its created_at. An account that takes the place of another one is not the same account. */
  account: { id: string; created_at: string } | string | null;
  /** The event, file, message, page or folder that the change is about. */
  target: string;
  /** What the change does: a content hash or the fields. It must be the same for a retry, also after the first call changed the target. */
  change: unknown;
  /** The state of the target that the owner sees and approves. A waiting request counts only for the same state. */
  state?: unknown;
  /**
   * The value of the target that this change replaces as a whole, such as "labels". When the same agent then sets another value, the
   * first change is over. So an agent can set a value, set another one, and set the first one again. Absent: the change adds
   * something, or nothing can undo it. A later change of the target then never permits it again.
   */
  replaces?: string;
}

/** The hashes of a change. The agent is not in the hash, because a rename of the agent changes its ID. */
export interface WriteKey { agent: string; key: string; target: string | null; state: string }

const hash = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");

export function writeKeyOf(agent: { id: string; created_at: string }, c: WriteChange): WriteKey {
  return { agent: agent.id, key: hash(["warden-write-1", agent.created_at, c.tool, c.account, c.target, c.change]),
    target: c.replaces === undefined ? null : hash(["warden-target-1", c.account, c.target, c.replaces]), state: hash(c.state ?? null) };
}

/** Finds the first request and the first command of a repeated change. The caller runs a lookup and its insert in one immediate transaction. */
export class WriteKeyStore {
  constructor(private readonly db: SqlDatabase, private readonly now: () => Date = () => new Date()) {}

  /**
   * The newest command that made this change, that can still make it, or whose result is unknown.
   *  - A command with no known result always counts, until the owner reconciles it.
   *  - A command that made the change counts inside the repeat window, and also when it ran after `since`: the creation of a request
   *    for the same change. It is over when the same agent set another value after it (WriteChange.replaces).
   */
  ran({ agent, key }: WriteKey, since?: string): WriteExecution | undefined {
    const window = new Date(this.now().getTime() - REPEAT_WINDOW_MS).toISOString();
    return statement(this.db, `SELECT e.* FROM write_keys k JOIN write_executions e ON e.command_id = k.command_id
      WHERE k.key = ? AND k.agent = ? AND e.state <> 'failed_before_send' AND e.resolution IS NOT 'not_applied'
        AND (e.state IN ('intent','outcome_unknown') OR e.updated_at >= ? AND NOT EXISTS (
          SELECT 1 FROM write_keys l JOIN write_executions f ON f.command_id = l.command_id
          WHERE l.target = k.target AND l.agent = k.agent AND f.intent_seq > e.intent_seq AND (f.state = 'succeeded' OR f.resolution = 'applied')))
      ORDER BY e.intent_seq DESC LIMIT 1`).get(key, agent, since !== undefined && since < window ? since : window) as WriteExecution | undefined;
  }

  /**
   * The requests with no key that can still matter: an item is open, a result is unknown, or the change ran inside the repeat window.
   * They are from a Warden before this table. A read has no key either.
   */
  unnamed(): string[] {
    const now = this.now();
    return (statement(this.db, `SELECT r.id FROM pending_requests r WHERE r.operation IS NOT NULL AND NOT EXISTS (SELECT 1 FROM write_keys k WHERE k.request_id = r.id)
      AND (r.expires_at > ? AND EXISTS (SELECT 1 FROM pending_items i WHERE i.request_id = r.id AND i.state IN ('pending','approved_once','approved_always'))
        OR EXISTS (SELECT 1 FROM write_executions e WHERE e.request_id = r.id AND (e.state IN ('intent','outcome_unknown') OR e.updated_at > ?)))
      ORDER BY r.created_at, r.id`).all(now.toISOString(), new Date(now.getTime() - REPEAT_WINDOW_MS).toISOString()) as Array<{ id: string }>).map((row) => row.id);
  }

  /** The requests for this change on the same state that did not expire, the oldest first. The caller checks that nobody denied or used them. */
  requests({ agent, key, state }: WriteKey): string[] {
    return (statement(this.db, `SELECT k.request_id AS id FROM write_keys k JOIN pending_requests r ON r.id = k.request_id
      WHERE k.key = ? AND k.agent = ? AND k.state = ? AND r.expires_at > ? ORDER BY k.id`).all(key, agent, state, this.now().toISOString()) as Array<{ id: string }>).map((row) => row.id);
  }

  ofRequest(requestId: string): WriteKey | undefined {
    return statement(this.db, "SELECT agent, key, target, state FROM write_keys WHERE request_id = ?").get(requestId) as WriteKey | undefined;
  }

  asked(key: WriteKey, requestId: string): void { this.insert(key, requestId, null); }

  /** The command starts. Call it in the transaction that stores the command. */
  started(key: WriteKey, commandId: string, requestId: string | null): void {
    if (requestId !== null && statement(this.db, "UPDATE write_keys SET command_id = ? WHERE request_id = ?").run(commandId, requestId).changes) return;
    this.insert(key, requestId, commandId);
  }

  private insert({ agent, key, target, state }: WriteKey, requestId: string | null, commandId: string | null): void {
    statement(this.db, "INSERT INTO write_keys (agent, key, target, state, request_id, command_id) VALUES (?, ?, ?, ?, ?, ?)").run(agent, key, target, state, requestId, commandId);
  }
}
