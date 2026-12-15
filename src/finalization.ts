/**
 * one queue per request. A caller reserves its place when an answer arrives,
 * reads values outside SQLite, and commits in queue order. Call the release function in all cases.
 */
export class FinalizationQueues {
  private readonly queues = new Map<string, Promise<void>>();

  reserve(id: string): Promise<() => void> {
    const previous = this.queues.get(id) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => held);
    this.queues.set(id, queued);
    return previous.then(() => () => {
      release();
      if (this.queues.get(id) === queued) this.queues.delete(id);
    });
  }
}
