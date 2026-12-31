import { randomBytes } from "node:crypto";
import type { SqlDatabase } from "./ports/sql.js";
import { statement } from "./store/sqlite/statements.js";

/**
 * The outbox of the request outcomes (HAR-144). Each decision of the owner that changes what an agent can collect, and each end of a
 * request, makes one event in the transaction of that decision. Another part of the MCP server sends the events later, so a slow or
 * broken receiver never delays an approval. An event names the request, the agent, the status and the time. It has no content.
 * This file uses the database only: no timer, no socket and no key.
 */
export type OutcomeStatus = "approved" | "denied" | "expired";

/** What PendingStore calls in the transaction of the change. */
export interface OutcomeSink {
  /** It throws only when the event cannot be kept at all. The change then rolls back, as for each other write of the request row. */
  record(request: { id: string; agent: string; created_at: string }, status: OutcomeStatus, resolvedAt: string): void;
}

/** The exact keys of the webhook body, in this order. */
export interface OutcomeBody { event_id: string; request_id: string; agent_id: string; status: OutcomeStatus; resolved_at: string }

/** One event as the dispatcher reads it. `agent`: the ID now. The body keeps the ID from the time of the event. */
export interface OutcomeEvent { seq: number; event_id: string; request_id: string; agent: string; status: OutcomeStatus; body: string; webhook_id: string | null; attempts: number }
/** The claim of one attempt. `lease` identifies it, so a late result of an older attempt changes nothing. */
export interface ClaimedOutcome extends OutcomeEvent { webhook_id: string; lease: string }

interface BacklogEvent { event_id: string; status: OutcomeStatus; body: string; recorded_at: string }

const EVENT = "seq, event_id, request_id, agent, status, body, webhook_id, attempts";
/** The number of attempts for one event, and the wait after each failed one. */
export const MAX_ATTEMPTS = 5;
export const RETRY_AFTER_MS: readonly number[] = Object.freeze([5_000, 30_000, 120_000, 600_000]);
const LEASE_MS = 30_000;

export class RequestOutcomes implements OutcomeSink {
  constructor(private readonly db: SqlDatabase, private readonly now: () => Date = () => new Date(),
    /** Fixed text only. */
    private readonly log: (line: string) => void = (line) => { try { console.error(line); } catch { /* Diagnostics must not change a decision. */ } }) {}

  record(request: { id: string; agent: string; created_at: string }, status: OutcomeStatus, resolvedAt: string): void {
    const agent = statement(this.db, "SELECT created_at FROM agents WHERE id = ?").get(request.agent) as { created_at: string } | undefined;
    // A removed agent, or another agent that got its ID later. It must not learn of the request.
    if (!agent || request.created_at < agent.created_at) return;
    const event_id = `evt_${randomBytes(18).toString("base64url")}`;
    const body: OutcomeBody = { event_id, request_id: request.id, agent_id: request.agent, status, resolved_at: resolvedAt };
    const event: BacklogEvent = { event_id, status, body: JSON.stringify(body), recorded_at: this.now().toISOString() };
    // A nested transaction: a failure of the outbox takes back its own write only, and the decision still commits.
    try { this.db.transaction(() => this.insert(request.id, request.agent, event, false))(); }
    catch {
      const row = statement(this.db, "SELECT outcome_backlog FROM pending_requests WHERE id = ?").get(request.id) as { outcome_backlog: string | null } | undefined;
      const kept = [...readBacklog(row?.outcome_backlog ?? null), event];
      if (statement(this.db, "UPDATE pending_requests SET outcome_backlog = ? WHERE id = ?").run(JSON.stringify(kept), request.id).changes !== 1) throw new Error("The outcome of the request is not stored.");
      this.log("[warden] request outcome: the outbox failed, and the event waits on its request");
    }
  }

  /** `late`: the event comes from the backlog. It goes only to a webhook that the agent had at the time of the event. */
  private insert(requestId: string, agent: string, event: BacklogEvent, late: boolean): void {
    const webhook = statement(this.db, "SELECT id, created_at FROM agent_webhooks WHERE agent = ?").get(agent) as { id: string; created_at: string } | undefined;
    const target = webhook && (!late || webhook.created_at <= event.recorded_at) ? webhook.id : null;
    statement(this.db, "INSERT INTO request_outcomes (event_id, request_id, agent, status, body, recorded_at, webhook_id, webhook_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(event.event_id, requestId, agent, event.status, event.body, event.recorded_at, target, target === null ? "none" : "waiting");
  }

  /** Moves the events that the outbox did not take. Each request is one transaction, so an event moves one time. The first error goes up after the last request. */
  recover(): number {
    const rows = statement(this.db, "SELECT id FROM pending_requests WHERE outcome_backlog IS NOT NULL").all() as Array<{ id: string }>;
    const errors: unknown[] = [];
    let moved = 0;
    for (const { id } of rows) {
      try {
        moved += this.db.transaction(() => {
          const row = statement(this.db, "SELECT agent, created_at, outcome_backlog FROM pending_requests WHERE id = ?").get(id) as { agent: string; created_at: string; outcome_backlog: string | null };
          const events = readBacklog(row.outcome_backlog);
          const agent = statement(this.db, "SELECT created_at FROM agents WHERE id = ?").get(row.agent) as { created_at: string } | undefined;
          const known = agent !== undefined && row.created_at >= agent.created_at;
          if (known) for (const event of events) this.insert(id, row.agent, event, true);
          statement(this.db, "UPDATE pending_requests SET outcome_backlog = NULL WHERE id = ?").run(id);
          return known ? events.length : 0;
        }).immediate();
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors[0];
    return moved;
  }

  /** The last event now. A new dispatcher starts after it, so a restart sends no old notification. */
  lastSeq(): number {
    return (statement(this.db, "SELECT max(seq) AS seq FROM request_outcomes").get() as { seq: number | null }).seq ?? 0;
  }
  after(seq: number, limit = 100): OutcomeEvent[] {
    return statement(this.db, `SELECT ${EVENT} FROM request_outcomes WHERE seq > ? ORDER BY seq LIMIT ?`).all(seq, limit) as OutcomeEvent[];
  }

  /** The agents with an event whose next attempt is due, the oldest event first. Read only, so an idle server takes no write lock. */
  due(): Array<{ seq: number; agent: string }> {
    const now = this.now().toISOString();
    return statement(this.db, `SELECT seq, agent FROM request_outcomes WHERE webhook_state = 'waiting' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
      AND (lease_until IS NULL OR lease_until <= ?) ORDER BY seq`).all(now, now) as Array<{ seq: number; agent: string }>;
  }

  /**
   * Takes one attempt. The guarded update lets one process win. undefined: another process has it, it is over, or its webhook is not the
   * webhook of the agent any more. A last attempt with no result, such as after a crash, ends the event as failed.
   */
  claim(seq: number): ClaimedOutcome | undefined {
    return this.db.transaction(() => {
      const time = this.now().getTime();
      const now = new Date(time).toISOString();
      const event = statement(this.db, `SELECT ${EVENT} FROM request_outcomes WHERE seq = ? AND webhook_state = 'waiting' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        AND (lease_until IS NULL OR lease_until <= ?)`).get(seq, now, now) as OutcomeEvent | undefined;
      if (!event) return undefined;
      const end = (state: "cancelled" | "failed") => { statement(this.db, "UPDATE request_outcomes SET webhook_state = ?, lease_until = NULL, next_attempt_at = NULL WHERE seq = ?").run(state, seq); return undefined; };
      if (event.webhook_id === null || !this.current(event.agent, event.webhook_id)) return end("cancelled");
      if (event.attempts >= MAX_ATTEMPTS) return end("failed");
      const lease = new Date(time + LEASE_MS).toISOString();
      statement(this.db, "UPDATE request_outcomes SET attempts = attempts + 1, lease_until = ?, next_attempt_at = NULL WHERE seq = ?").run(lease, seq);
      return { ...event, webhook_id: event.webhook_id, attempts: event.attempts + 1, lease };
    }).immediate();
  }

  /** True while this webhook is the one of the agent. */
  current(agent: string, webhookId: string): boolean {
    return statement(this.db, "SELECT 1 FROM agent_webhooks WHERE agent = ? AND id = ?").get(agent, webhookId) !== undefined;
  }
  /** True while the event still waits for the result of this attempt. A change of the settings ends it. */
  live(claimed: ClaimedOutcome): boolean {
    return statement(this.db, `SELECT 1 FROM request_outcomes o JOIN agent_webhooks w ON w.agent = o.agent AND w.id = o.webhook_id
      WHERE o.seq = ? AND o.webhook_state = 'waiting' AND o.attempts = ? AND o.lease_until = ?`).get(claimed.seq, claimed.attempts, claimed.lease) !== undefined;
  }

  /** Stores the result of an attempt. `retry`: another attempt can help. It changes nothing when the event is over or another attempt has it. */
  finish(claimed: ClaimedOutcome, result: "delivered" | "retry" | "failed", options: { soon?: boolean } = {}): void {
    const again = result === "retry" && claimed.attempts < MAX_ATTEMPTS;
    const state = again ? "waiting" : result === "delivered" ? "delivered" : "failed";
    const next = again ? new Date(this.now().getTime() + (options.soon ? 0 : RETRY_AFTER_MS[claimed.attempts - 1]!)).toISOString() : null;
    statement(this.db, `UPDATE request_outcomes SET webhook_state = ?, next_attempt_at = ?, lease_until = NULL
      WHERE seq = ? AND webhook_state = 'waiting' AND attempts = ? AND lease_until = ?`).run(state, next, claimed.seq, claimed.attempts, claimed.lease);
  }

  /** The owner removed the webhook, or gave it another URL. Call it in the transaction of that change. */
  cancel(webhookId: string): void {
    statement(this.db, "UPDATE request_outcomes SET webhook_state = 'cancelled', next_attempt_at = NULL, lease_until = NULL WHERE webhook_id = ? AND webhook_state = 'waiting'").run(webhookId);
  }

  /** Deletes the events that are over and older than `days`. */
  prune(days = 7): number {
    return statement(this.db, "DELETE FROM request_outcomes WHERE webhook_state <> 'waiting' AND recorded_at < ?").run(new Date(this.now().getTime() - days * 86_400_000).toISOString()).changes;
  }
}

function readBacklog(json: string | null): BacklogEvent[] {
  return json === null ? [] : JSON.parse(json) as BacklogEvent[];
}
