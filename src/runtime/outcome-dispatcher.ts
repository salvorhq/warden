import type { AuditLog, WebhookDelivery } from "../audit.js";
import { MAX_OPEN, type ClaimedOutcome, type OutcomeEvent, type RequestOutcomes } from "../request-outcomes.js";
import { addressesOf, permitted, postOnce, type PostResult, type ResolveHost } from "./webhook-target.js";
import { signatureOf, type WebhookStore } from "./webhooks.js";

/**
 * Tells the agents that a request has an answer (HAR-144). It runs only in the MCP server process, which holds the sessions. The web app and the
 * local command write their outcomes into the outbox, and this loop finds them there. No approval waits for it.
 */
export interface DispatcherOptions {
  pollMs?: number;
  expireMs?: number;
  attemptMs?: number;
  /** Only a test gives these three. No config and no environment variable can. */
  resolve?: ResolveHost;
  ca?: string;
  now?: () => Date;
}
export interface DispatcherDeps {
  outcomes: RequestOutcomes;
  webhooks: WebhookStore;
  audit: Pick<AuditLog, "append">;
  transaction: <T>(work: () => T) => T;
  /** Sends the MCP notification to the open sessions of the agent. It must not throw. */
  notify: (event: Pick<OutcomeEvent, "agent" | "request_id" | "status">) => void;
  /** Applies each due expiry, so an agent hears of it. */
  expire: () => void;
}

const PRUNE_MS = 60 * 60 * 1000;
/** A fixed line. An error text can hold a URL. */
const report = (what: string): void => { try { console.error(`[warden] request outcome: ${what}`); } catch { /* Diagnostics must not stop the server. */ } };

export class OutcomeDispatcher {
  private readonly stop = new AbortController();
  private readonly open = new Map<string, Promise<void>>();
  private readonly timers: NodeJS.Timeout[] = [];
  private cursor: number;

  constructor(private readonly deps: DispatcherDeps, private readonly options: DispatcherOptions = {}) {
    this.cursor = deps.outcomes.lastSeq();
  }

  start(): this {
    const every = (ms: number, what: string, work: () => void) => {
      const timer = setInterval(() => this.guard(what, work), ms);
      timer.unref();
      this.timers.push(timer);
    };
    every(this.options.pollMs ?? 1_000, "", () => this.tick());
    every(this.options.expireMs ?? 30_000, "the expiry check failed", this.deps.expire);
    every(PRUNE_MS, "the cleanup failed", () => { this.deps.outcomes.prune(); });
    return this;
  }

  private guard(what: string, work: () => void): void {
    try { work(); } catch { report(what); }
  }

  /** One round. Each part has its own guard: a problem of the webhooks does not stop the notifications. */
  tick(): void {
    if (this.stop.signal.aborted) return;
    this.guard("the backlog is not moved yet", () => { this.deps.outcomes.recover(); });
    this.guard("the notifications failed", () => {
      for (const event of this.deps.outcomes.after(this.cursor)) {
        // Before the cursor moves: after a failed read, the next round tries this event again.
        const known = this.deps.outcomes.hasAgent(event);
        this.cursor = event.seq;
        if (known) this.deps.notify(event);
      }
    });
    this.guard("the webhooks failed", () => {
      for (const { seq, agent } of this.deps.outcomes.due()) {
        if (this.open.size >= MAX_OPEN) break;
        if (this.open.has(agent)) continue;
        const attempt = this.attempt(seq).catch(() => report("the result of an attempt is not stored")).finally(() => { this.open.delete(agent); });
        this.open.set(agent, attempt);
      }
    });
  }

  private async attempt(seq: number): Promise<void> {
    // The entry of a lost attempt and the claim of the next one are one transaction.
    const event = this.deps.transaction(() => this.deps.outcomes.claim(seq, (lost) => this.log(lost, { outcome: "abandoned", retry: true })));
    if (!event) return;
    const result = await this.deliver(event);
    // Nothing left: the owner changed or removed the webhook, or the server stops. There was no attempt.
    if (!result) return this.deps.outcomes.release(event);
    this.deps.transaction(() => {
      // One outcome for each attempt: a result after the end of the lease has no entry, because the claim after it writes "abandoned".
      if (this.deps.outcomes.finish(event, result.outcome === "delivered" ? "delivered" : result.retry ? "retry" : "failed", { soon: result.outcome === "interrupted" })) this.log(event, result);
    });
  }

  private log(event: OutcomeEvent, result: PostResult): void {
    const webhook: WebhookDelivery = { event_id: event.event_id, attempt: event.attempts, outcome: result.outcome, ...(result.http_status !== undefined ? { http_status: result.http_status } : {}) };
    this.deps.audit.append({ ts: this.now().toISOString(), agent: this.deps.outcomes.agentOf(event.seq) ?? event.agent, tool: "webhook_delivery", question: null, purpose: null, task_id: null, jev: null, items: [],
      approval_path: "none", weak: false, status: result.outcome === "delivered" ? "ok" : "failed", request_id: event.request_id, webhook });
  }

  private now(): Date { return this.options.now?.() ?? new Date(); }

  /** undefined: nothing was sent, because the webhook of the event is gone or the server stops. A rename of the agent keeps the webhook. */
  private async deliver(event: ClaimedOutcome): Promise<PostResult | undefined> {
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), this.options.attemptMs ?? 5_000);
    const signal = AbortSignal.any([limit.signal, this.stop.signal]);
    const ended = new Promise<never>((_, reject) => { signal.addEventListener("abort", () => reject(new Error("The attempt is over.")), { once: true }); });
    ended.catch(() => undefined);
    const unreadable: PostResult = { outcome: "config_unreadable", retry: false };
    try {
      const first = this.deps.webhooks.target(event.webhook_id);
      if (first === undefined) return undefined;
      if (first === null) return unreadable;
      let addresses: string[];
      try { addresses = await Promise.race([addressesOf(first.url, this.options.resolve), ended]); }
      catch { return this.stop.signal.aborted ? undefined : { outcome: limit.signal.aborted ? "timeout" : "network_error", retry: true }; }
      // The settings of now, after the lookup. From here to the connection there is no wait.
      if (!this.deps.outcomes.live(event)) return undefined;
      const target = this.deps.webhooks.target(event.webhook_id);
      if (target === undefined) return undefined;
      if (target === null) return unreadable;
      if (!permitted(addresses, target.allowPrivate)) return { outcome: "blocked_address", retry: false };
      const body = Buffer.from(event.body, "utf8");
      const timestamp = String(Math.floor(this.now().getTime() / 1000));
      const signature = signatureOf(target.secret, timestamp, body);
      const result = await postOnce(target.url, addresses[(event.attempts - 1) % addresses.length]!, body, {
        "Content-Type": "application/json", "User-Agent": "Warden-Webhook/1", "X-Warden-Event-Id": event.event_id,
        "X-Warden-Timestamp": timestamp, "X-Warden-Signature": signature,
        // The same signature for a receiver that checks only the Stripe form: the time and the signature in one header.
        "X-Warden-Signature-Stripe": `t=${timestamp},${signature}`,
      }, { signal, ca: this.options.ca });
      if (!this.stop.signal.aborted || result.outcome !== "timeout") return result;
      return result.unsent ? undefined : { outcome: "interrupted", retry: true };
    } finally { clearTimeout(timer); }
  }

  /** Resolves when no attempt is open. */
  async idle(): Promise<void> { await Promise.all(this.open.values()); }

  /** Ends the open attempts and stores them as interrupted, so they run again after a restart. */
  async close(): Promise<void> {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
    this.stop.abort();
    await this.idle();
  }
}
