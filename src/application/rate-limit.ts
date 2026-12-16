/** Cap the calls of each agent in a sliding minute. */
export class RateLimit {
  private readonly calls = new Map<string, number[]>();
  constructor(private readonly limit: number, private readonly now: () => number) {}
  /** Seconds to wait, or 0 when the call may go on. */
  take(agent: string): number {
    const now = this.now();
    const recent = (this.calls.get(agent) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= this.limit) { this.calls.set(agent, recent); return Math.max(1, Math.ceil((recent[0]! + 60_000 - now) / 1000)); }
    recent.push(now);
    this.calls.set(agent, recent);
    return 0;
  }
}
