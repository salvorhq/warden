import { createHash } from "node:crypto";
import { canonicalJson } from "./audit.js";
import { INTENT_RECONCILE_AGE_MS, isUnsettled, type WriteExecution } from "./executions.js";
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
  /** Every tool that can make this same change. `tool` is then the name for all of them. Absent: only `tool`. */
  tools?: readonly string[];
  /** The connected account with its created_at. An account that takes the place of another one is not the same account. */
  account: { id: string; created_at: string } | string | null;
  /** The event, file, message, page or folder that the change is about. */
  target: string;
  /** What the change does: a content hash or the fields. It must be the same for a retry, also after the first call changed the target. */
  change: unknown;
  /** The state of the target that the owner sees and approves. A waiting request counts only for the same state. */
  state?: unknown;
  /**
   * The fields of the target that this change sets, each with its whole new value, such as "property:Status" or "label:STARRED".
   * When the same agent then sets one of these fields to another value, the first change is over. So an agent can set a value, set
   * another one, and set the first one again. A later change of other fields does not count.
   */
  sets?: Record<string, unknown>;
  /** The change also does something that a later one does not undo, such as an invitation. No later change permits it again. */
  adds?: boolean;
}

/**
 * What a stored payload says about its change. null: it is a read. "unknown": it is from an older Warden, and the payload does not
 * say which change it is, or in which workspace the change or the read runs. Such a request never runs and never stands for another call (Lifecycle.nameStored).
 */
export type StoredChange = WriteChange | "unknown" | null;

/** The hashes of a change. `agent`: the uid of the agent, which a rename keeps. `sets`: JSON, from the hash of a field to the hash of its value. */
export interface WriteKey { agent: string; key: string; target: string | null; sets: string | null; adds: 0 | 1; state: string }

const hash = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");

export function writeKeyOf(agent: string, c: WriteChange): WriteKey {
  return { agent, key: hash(["warden-write-2", agent, c.tool, c.account, c.target, c.change]),
    target: c.sets ? hash(["warden-target-2", c.account, c.target]) : null,
    sets: c.sets ? JSON.stringify(Object.fromEntries(Object.entries(c.sets).map(([field, value]) => [hash(field), hash(value ?? null)]))) : null,
    adds: c.adds ? 1 : 0, state: hash(c.state ?? null) };
}

/** "gcal:event:", "gdrive:file:", "notion:page:" or "email://<account>/msg/". Another form is a kind of its own. */
const kindOf = (uri: string): string => /^(?:[a-z]+:[a-z]+:|email:\/\/[^/]+\/msg\/)/.exec(uri)?.[0] ?? uri;
/** False only when both name one thing of the same kind, and not the same one. A new file has its own ID, and its change names the folder. */
const canBeSame = (target: string, resource: string): boolean => target === resource || kindOf(target) !== kindOf(resource);

/** Finds the first request and the first command of a repeated change. The caller runs a lookup and its insert in one immediate transaction. */
export class WriteKeyStore {
  constructor(private readonly db: SqlDatabase, private readonly now: () => Date = () => new Date()) {}

  /**
   * The newest command that made this change, that can still make it, or whose result is unknown.
   *  - A command with no known result always counts, until the owner reconciles it.
   *  - A command that made the change counts inside the repeat window, and also when it ran after `since`: the creation of a request
   *    for the same change. It is over when the same agent set one of its fields to another value after it (WriteChange.sets).
   */
  ran({ agent, key }: WriteKey, since?: string): WriteExecution | undefined {
    const window = this.windowStart();
    const found = statement(this.db, `SELECT e.*, k.target AS k_target, k.sets AS k_sets, k.adds AS k_adds FROM write_keys k JOIN write_executions e ON e.command_id = k.command_id
      WHERE k.key = ? AND k.agent = ? AND e.state <> 'failed_before_send' AND e.resolution IS NOT 'not_applied'
        AND (e.state IN ('intent','outcome_unknown') OR e.updated_at >= ?)
      ORDER BY e.intent_seq DESC`).all(key, agent, since !== undefined && since < window ? since : window) as Array<WriteExecution & { k_target: string | null; k_sets: string | null; k_adds: number }>;
    for (const { k_target, k_sets, k_adds, ...execution } of found) {
      const over = !isUnsettled(execution) && !k_adds && k_target !== null && k_sets !== null && this.replaced(agent, k_target, k_sets, execution.intent_seq);
      if (!over) return execution;
    }
    return undefined;
  }

  /** True when a later change of the same agent succeeded and gave one of these fields another value. */
  private replaced(agent: string, target: string, sets: string, after: number): boolean {
    const mine = JSON.parse(sets) as Record<string, string>;
    const later = statement(this.db, `SELECT l.sets FROM write_keys l JOIN write_executions f ON f.command_id = l.command_id
      WHERE l.target = ? AND l.agent = ? AND l.sets IS NOT NULL AND f.intent_seq > ? AND (f.state = 'succeeded' OR f.resolution = 'applied')`).all(target, agent, after) as Array<{ sets: string }>;
    return later.some((row) => Object.entries(JSON.parse(row.sets) as Record<string, string>).some(([field, value]) => Object.hasOwn(mine, field) && mine[field] !== value));
  }

  private windowStart(): string { return new Date(this.now().getTime() - REPEAT_WINDOW_MS).toISOString(); }

  /**
   * The requests with no key that can still matter: an item is open, a result is unknown, or the change ran inside the repeat window
   * or after the creation of the oldest open request, as for ran(). They are from a Warden before this table. A read has no key either.
   */
  unnamed(): string[] {
    const now = this.now().toISOString();
    const oldest = (statement(this.db, `SELECT MIN(r.created_at) AS at FROM pending_requests r WHERE r.operation IS NOT NULL AND r.expires_at > ?
      AND EXISTS (SELECT 1 FROM pending_items i WHERE i.request_id = r.id AND i.state IN ('pending','approved_once','approved_always'))`).get(now) as { at: string | null }).at;
    const window = this.windowStart();
    return (statement(this.db, `SELECT r.id FROM pending_requests r WHERE r.operation IS NOT NULL AND NOT EXISTS (SELECT 1 FROM write_keys k WHERE k.request_id = r.id)
      AND (r.expires_at > ? AND EXISTS (SELECT 1 FROM pending_items i WHERE i.request_id = r.id AND i.state IN ('pending','approved_once','approved_always'))
        OR EXISTS (SELECT 1 FROM write_executions e WHERE e.request_id = r.id AND (e.state IN ('intent','outcome_unknown') OR e.updated_at >= ?)))
      ORDER BY r.created_at, r.id`).all(now, oldest !== null && oldest < window ? oldest : window) as Array<{ id: string }>).map((row) => row.id);
  }

  /**
   * True when a command of an older Warden ran after the creation of a request, and it can have made the same change. Warden cannot
   * tell, because the command has no key: a rule allowed it, or its content is cleared.
   * A command keeps the agent ID of its time. A rename frees that ID, and another agent can have it now, also an older one. So the
   * ID never proves that another agent ran the command. Only its request does, because a rename moves the request.
   */
  mayHaveRun(request: { agent_uid?: string | null; created_at: string }, change: Pick<WriteChange, "tool" | "tools" | "target">): boolean {
    return (change.tools ?? [change.tool]).some((tool) => (statement(this.db, `SELECT e.resource FROM write_executions e WHERE e.tool = ? AND e.updated_at >= ? AND e.state <> 'failed_before_send' AND e.resolution IS NOT 'not_applied'
      AND NOT EXISTS (SELECT 1 FROM pending_requests r WHERE r.id = e.request_id AND r.agent_uid <> ?) AND NOT EXISTS (SELECT 1 FROM write_keys k WHERE k.command_id = e.command_id)`)
      .all(tool, request.created_at, request.agent_uid ?? "") as Array<{ resource: string }>).some(({ resource }) => canBeSame(change.target, resource)));
  }

  /** The requests for this change on the same state that did not expire, the oldest first. The caller checks that nobody denied or used them. */
  requests({ agent, key, state }: WriteKey): string[] {
    return (statement(this.db, `SELECT k.request_id AS id FROM write_keys k JOIN pending_requests r ON r.id = k.request_id
      WHERE k.key = ? AND k.agent = ? AND k.state = ? AND r.expires_at > ? ORDER BY k.id`).all(key, agent, state, this.now().toISOString()) as Array<{ id: string }>).map((row) => row.id);
  }

  ofRequest(requestId: string): WriteKey | undefined {
    return statement(this.db, "SELECT agent, key, target, sets, adds, state FROM write_keys WHERE request_id = ?").get(requestId) as WriteKey | undefined;
  }

  asked(key: WriteKey, requestId: string): void { this.insert(key, requestId, null); }

  /** The command starts. Call it in the transaction that stores the command. */
  started(key: WriteKey, commandId: string, requestId: string | null): void {
    if (requestId !== null && statement(this.db, "UPDATE write_keys SET command_id = ? WHERE request_id = ?").run(commandId, requestId).changes) return;
    this.insert(key, requestId, commandId);
  }

  private insert({ agent, key, target, sets, adds, state }: WriteKey, requestId: string | null, commandId: string | null): void {
    statement(this.db, "INSERT INTO write_keys (agent, key, target, sets, adds, state, request_id, command_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(agent, key, target, sets, adds, state, requestId, commandId);
  }
}
