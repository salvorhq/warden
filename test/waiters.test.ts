import { describe, expect, it, vi } from "vitest";
import { DecisionWatch, RequestWaiters, untilAborted } from "../src/application/waiters.js";

describe("RequestWaiters", () => {
  it("wakes only the calls of one request, and a failed waiter does not stop the others", () => {
    const waiters = new RequestWaiters();
    const calls: string[] = [];
    const stops = [waiters.add("a", () => { throw new Error("broken"); }), waiters.add("a", () => { calls.push("a"); }), waiters.add("b", () => { calls.push("b"); })];
    waiters.notify("a");
    expect(calls).toEqual(["a"]);
    waiters.notify("unknown");
    expect(waiters.size).toBe(2);
    for (const stop of stops) { stop(); stop(); }
    expect(waiters.size).toBe(0);
    waiters.notify("a");
    expect(calls).toEqual(["a"]);
  });

  it("two registries share nothing", () => {
    const one = new RequestWaiters(), two = new RequestWaiters();
    const wake = vi.fn();
    one.add("a", wake);
    two.notify("a");
    expect(wake).not.toHaveBeenCalled();
  });
});

describe("DecisionWatch", () => {
  it("aborts when an item that waited has an answer, and not for a wake with no change", () => {
    const waiters = new RequestWaiters();
    let items = ["x", "y"];
    const watch = new DecisionWatch(waiters, "a", () => items, undefined);
    waiters.notify("a");
    expect(watch.signal.aborted).toBe(false);
    items = ["y"];
    waiters.notify("a");
    expect(watch.signal.aborted).toBe(true);
    watch.close();
    expect(waiters.size).toBe(0);
  });

  it("finds an answer that came between the caller's read and the start of the watch", () => {
    const watch = new DecisionWatch(new RequestWaiters(), "a", () => ["y"], undefined, ["x", "y"]);
    expect(watch.check()).toBe(true);
    expect(watch.signal.aborted).toBe(true);
    watch.close();
  });

  it("finds an answer of another process with its timer, survives a failed check, and stops the timer", async () => {
    vi.useFakeTimers();
    try {
      let items: string[] | null = ["x"];
      const watch = new DecisionWatch(new RequestWaiters(), "a", () => { if (!items) throw new Error("busy"); return items; }, 50);
      items = null;
      vi.advanceTimersByTime(60);
      expect(watch.signal.aborted).toBe(false);
      items = [];
      vi.advanceTimersByTime(60);
      expect(watch.signal.aborted).toBe(true);
      watch.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe("untilAborted", () => {
  it("returns the value of the work, or undefined after an abort or the time", async () => {
    expect(await untilAborted([undefined], { work: Promise.resolve(1) })).toEqual({ value: 1 });
    expect(await untilAborted([AbortSignal.abort()], { work: new Promise(() => undefined) })).toBeUndefined();
    expect(await untilAborted([], { ms: 5 })).toBeUndefined();
    const abort = new AbortController();
    const wait = untilAborted([abort.signal], { ms: 60_000 });
    abort.abort();
    expect(await wait).toBeUndefined();
    await expect(untilAborted([], { work: Promise.reject(new Error("failed")) })).rejects.toThrow("failed");
  });
});
