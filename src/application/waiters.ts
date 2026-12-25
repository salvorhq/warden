/**
 * The calls that wait for an answer to a stored request. One registry for each Lifecycle, so for each context: no module
 * keeps it. It holds request IDs and callbacks, and nothing about the request.
 */
export class RequestWaiters {
  private readonly waiting = new Map<string, Set<() => void>>();

  /** Calls `wake` after each change of the request in this process. Returns the function that stops it. */
  add(requestId: string, wake: () => void): () => void {
    const calls = this.waiting.get(requestId) ?? new Set();
    calls.add(wake);
    this.waiting.set(requestId, calls);
    return () => {
      calls.delete(wake);
      if (!calls.size && this.waiting.get(requestId) === calls) this.waiting.delete(requestId);
    };
  }

  /** Call it after the commit. A waiter that throws cannot stop the others, and it cannot change the saved answer. */
  notify(requestId: string): void {
    for (const wake of [...this.waiting.get(requestId) ?? []]) {
      try { wake(); } catch { /* The answer is saved. The call finds it at its next check. */ }
    }
  }

  /** The number of requests with a waiting call. */
  get size(): number { return this.waiting.size; }
}

/** The text of the notifications/cancelled that closes an open form. It says nothing about the answer. */
const ANSWERED = "The request has an answer.";

/**
 * Watches one request for an answer that this call did not give: from the web page, the local command or another call.
 * `signal` aborts when an item that waited at the start does not wait any more.
 * `start`: the items that waited when the caller read the request. An answer between that read and this watch is then not lost:
 * the first check() finds it. Undefined: the items that wait now.
 * `pollMs`: the web service and the local command are other processes, so a check of the database finds their answers.
 * Undefined: no timer (the hosted profile). The registry then reports the answers of this process only.
 */
export class DecisionWatch {
  private readonly controller = new AbortController();
  private readonly start: readonly string[];
  private readonly stops: Array<() => void> = [];

  constructor(waiters: RequestWaiters, requestId: string, private readonly waitingItems: () => string[], pollMs: number | undefined, start?: readonly string[]) {
    this.start = start ?? waitingItems();
    this.stops.push(waiters.add(requestId, () => { this.check(); }));
    if (pollMs !== undefined) {
      const timer = setInterval(() => {
        try { this.check(); } catch { /* A busy or closed database. The next check, or the end of the wait, decides. */ }
      }, pollMs);
      this.stops.push(() => clearInterval(timer));
    }
  }

  get signal(): AbortSignal { return this.controller.signal; }

  /** Reads the items now. True when the request has an answer that this call did not give. */
  check(): boolean {
    if (!this.controller.signal.aborted) {
      const now = new Set(this.waitingItems());
      if (this.start.some((item) => !now.has(item))) this.controller.abort(ANSWERED);
    }
    return this.controller.signal.aborted;
  }

  close(): void { for (const stop of this.stops.splice(0)) stop(); }
}

/** Resolves when one of the signals aborts, or after `ms`. It removes its timer and its listeners when `work` ends or it resolves. */
export async function untilAborted<T = never>(signals: ReadonlyArray<AbortSignal | undefined>, options: { ms?: number; work?: Promise<T> } = {}): Promise<{ value: T } | undefined> {
  const live = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (live.some((signal) => signal.aborted)) return undefined;
  let stop = (): void => undefined;
  const ended = new Promise<undefined>((resolve) => {
    const done = () => resolve(undefined);
    const timer = options.ms === undefined ? undefined : setTimeout(done, options.ms);
    for (const signal of live) signal.addEventListener("abort", done, { once: true });
    stop = () => {
      clearTimeout(timer);
      for (const signal of live) signal.removeEventListener("abort", done);
    };
  });
  try {
    return await (options.work ? Promise.race([ended, options.work.then((value) => ({ value }))]) : ended);
  } finally { stop(); }
}
