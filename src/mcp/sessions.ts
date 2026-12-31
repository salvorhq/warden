/**
 * The MCP sessions of one listener, with limits (refactor plan, sections 2.8 and 5.4: "Session cap").
 * - idleMs: a session that no request touched for this long is closed. One hour, as before.
 * - maxPerAgent and maxSessions: a new session over a limit closes the session that was idle the longest. It is the
 *   agent's own oldest session for the agent limit, and the oldest session of all for the total limit.
 * No limit refuses a new session, so no client flow of today gets an error. A client whose session was closed gets
 * 404 "unknown session" and starts a new one. That is the answer after an idle close today.
 */
export interface SessionLimits {
  maxSessions: number;
  maxPerAgent: number;
  idleMs: number;
}

export const DEFAULT_SESSION_LIMITS: SessionLimits = { maxSessions: 1024, maxPerAgent: 256, idleMs: 60 * 60 * 1000 };

export type CloseReason = "idle" | "agent_limit" | "total_limit";

export interface TrackedSession {
  agentId: string;
  lastSeen: number;
}

export class SessionRegistry<S extends TrackedSession> {
  private readonly sessions = new Map<string, S>();

  constructor(
    private readonly limits: SessionLimits,
    /** Close the session: end its streams and its server. The registry already forgot it. */
    private readonly close: (id: string, session: S, reason: CloseReason) => void,
    private readonly now: () => number = Date.now,
  ) {
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error(`The session limit ${name} must be a positive integer.`);
    }
  }

  get size(): number { return this.sessions.size; }

  get(id: string): S | undefined { return this.sessions.get(id); }

  countFor(agentId: string): number {
    let count = 0;
    for (const session of this.sessions.values()) if (session.agentId === agentId) count += 1;
    return count;
  }

  /** The sessions of one agent. It does not count as use of them. */
  forAgent(agentId: string): S[] { return [...this.sessions.values()].filter((session) => session.agentId === agentId); }

  touch(session: S): void { session.lastSeen = this.now(); }

  /** Add a session. It first makes room, so the limits hold after the call. */
  add(id: string, session: S): void {
    while (this.countFor(session.agentId) >= this.limits.maxPerAgent) this.evict("agent_limit", session.agentId);
    // The total limit closes a session of the agent that holds the most. One busy agent cannot close the sessions of the others.
    while (this.sessions.size >= this.limits.maxSessions) this.evict("total_limit", this.largestAgent());
    this.sessions.set(id, session);
  }

  /** Forget a session that closed by itself. */
  delete(id: string): boolean { return this.sessions.delete(id); }

  /** Close each session that was idle for longer than the limit. Returns the number of sessions closed. */
  sweep(): number {
    const cutoff = this.now() - this.limits.idleMs;
    let closed = 0;
    for (const [id, session] of [...this.sessions]) {
      if (session.lastSeen < cutoff) { this.sessions.delete(id); this.close(id, session, "idle"); closed += 1; }
    }
    return closed;
  }

  /** Forget every session and return them. The caller closes them. */
  drain(): S[] {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    return all;
  }

  /** The agent with the most sessions. With a tie, the agent whose oldest session was idle the longest. */
  private largestAgent(): string | undefined {
    const groups = new Map<string, { count: number; oldest: number }>();
    for (const session of this.sessions.values()) {
      const group = groups.get(session.agentId);
      if (group) { group.count += 1; group.oldest = Math.min(group.oldest, session.lastSeen); }
      else groups.set(session.agentId, { count: 1, oldest: session.lastSeen });
    }
    let best: [string, { count: number; oldest: number }] | undefined;
    for (const entry of groups) {
      if (!best || entry[1].count > best[1].count || (entry[1].count === best[1].count && entry[1].oldest < best[1].oldest)) best = entry;
    }
    return best?.[0];
  }

  private evict(reason: CloseReason, agentId?: string): void {
    let oldest: [string, S] | undefined;
    for (const entry of this.sessions) {
      if (agentId !== undefined && entry[1].agentId !== agentId) continue;
      if (!oldest || entry[1].lastSeen < oldest[1].lastSeen) oldest = entry;
    }
    if (!oldest) throw new Error("No session to close.");
    this.sessions.delete(oldest[0]);
    this.close(oldest[0], oldest[1], reason);
  }
}
