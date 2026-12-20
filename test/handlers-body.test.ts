import { afterEach, describe, expect, it, vi } from "vitest";
import { BodyError, MAX_EMPTY_CHUNKS, maxReads, readBodyLimited, TURN_EVERY } from "../src/handlers/body.js";

const WORDS = { tooLarge: "too large", failed: "failed", timedOut: "timed out" };
const enc = (text: string) => new TextEncoder().encode(text);

afterEach(() => { vi.restoreAllMocks(); });

/** A stream that gives these chunks, then ends. `cancelled` turns true on a cancel. */
function streamOf(chunks: Uint8Array[], extra: { cancel?: () => Promise<void> } = {}) {
  const state = { cancelled: false, pulls: 0 };
  let n = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulls += 1;
      if (n < chunks.length) controller.enqueue(chunks[n++]!);
      else controller.close();
    },
    cancel() { state.cancelled = true; return extra.cancel?.(); },
  }, { highWaterMark: 0 });
  return { stream, state };
}

/** A stream that never gives a chunk. */
function stalled(cancel?: () => Promise<void>) {
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull() { return new Promise<void>(() => undefined); },
    cancel() { state.cancelled = true; return cancel?.(); },
  }, { highWaterMark: 0 });
  return { stream, state };
}

const refusal = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error instanceof BodyError ? [error.status, error.message] : ["other", String(error)]; }
  return ["no refusal"];
};

/** Resolves with "late" when the promise takes longer than `ms`. The timer is cleared when the promise settles first. */
const within = <T>(promise: Promise<T>, ms: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), ms); });
  return Promise.race([promise.then((value) => ({ value }), (error: unknown) => ({ error })), late])
    .finally(() => clearTimeout(timer));
};

describe("readBodyLimited: bounded memory (review M5)", () => {
  it("reads many one-byte chunks into one buffer that never grows past the limit", async () => {
    const chunks = Array.from({ length: 5000 }, (_, i) => enc(String.fromCharCode(97 + (i % 26))));
    const { stream } = streamOf(chunks);
    const out = await readBodyLimited(stream, null, 5000, WORDS);
    expect(out.byteLength).toBe(5000);
    expect(new TextDecoder().decode(out.subarray(0, 3))).toBe("abc");
    expect(out.buffer.byteLength).toBeLessThanOrEqual(5000);
  });

  it("copies a small view of a large buffer: the result keeps no reference to the large buffer", async () => {
    const big = new ArrayBuffer(4 * 1024 * 1024);
    new Uint8Array(big).set(enc("hello world"), 1000);
    const views = [new Uint8Array(big, 1000, 5), new Uint8Array(big, 1005, 6)];
    const { stream } = streamOf(views);
    const out = await readBodyLimited(stream, null, 1024, WORDS);
    expect(new TextDecoder().decode(out)).toBe("hello world");
    expect(out.buffer).not.toBe(big);
    expect(out.buffer.byteLength).toBeLessThanOrEqual(1024);
  });

  it("copies each chunk when it arrives: a later change of the source buffer does not reach the result", async () => {
    const big = new Uint8Array(1024 * 1024);
    big.set(enc("first"), 0);
    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        step += 1;
        if (step === 1) return controller.enqueue(big.subarray(0, 5));
        // The producer uses its buffer again for the next chunk, as a socket pool does.
        big.fill(0);
        big.set(enc("-next"), 0);
        if (step === 2) return controller.enqueue(big.subarray(0, 5));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const out = await readBodyLimited(stream, null, 100, WORDS);
    expect(new TextDecoder().decode(out)).toBe("first-next");
  });

  it("drops empty chunks: they add no byte and stay nowhere, up to the bound of empty chunks in a row", async () => {
    const empty = new Uint8Array(0);
    const run = (n: number) => Array.from({ length: n }, () => empty);
    // A byte between two runs starts the count again.
    const chunks = [empty, enc("ab"), ...run(MAX_EMPTY_CHUNKS), enc("c"), ...run(MAX_EMPTY_CHUNKS), enc("d"), empty];
    const { stream } = streamOf(chunks);
    // The limit leaves room for the cap on read calls (maxReads): 2006 read calls for these chunks.
    const out = await readBodyLimited(stream, null, 2048, WORDS);
    expect(new TextDecoder().decode(out)).toBe("abcd");
  });

  it("keeps the exact limit: limit bytes pass, one more byte is 413, also with a declared length", async () => {
    expect((await readBodyLimited(streamOf([enc("x".repeat(10))]).stream, null, 10, WORDS)).byteLength).toBe(10);
    expect(await refusal(readBodyLimited(streamOf([enc("x".repeat(6)), enc("x".repeat(5))]).stream, null, 10, WORDS))).toEqual([413, "too large"]);
    const declared = streamOf([enc("x")]);
    expect(await refusal(readBodyLimited(declared.stream, "11", 10, WORDS))).toEqual([413, "too large"]);
    expect(declared.state.cancelled).toBe(true);
    // A declared length that is smaller than the body does not hide the real size.
    expect(await refusal(readBodyLimited(streamOf([enc("x".repeat(11))]).stream, "3", 10, WORDS))).toEqual([413, "too large"]);
    expect((await readBodyLimited(null, null, 10, WORDS)).byteLength).toBe(0);
  });
});

describe("readBodyLimited: abort, deadline, cancel and lock (review M4)", () => {
  it("an aborted signal before the read gives 400 and reads nothing", async () => {
    const controller = new AbortController();
    controller.abort();
    const { stream, state } = streamOf([enc("abc")]);
    expect(await refusal(readBodyLimited(stream, null, 10, WORDS, { signal: controller.signal }))).toEqual([400, "failed"]);
    expect(state.pulls).toBe(0);
  });

  it("an abort while a stalled stream waits gives 400 at once, cancels the stream and removes the listener", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const { stream, state } = stalled();
    const read = readBodyLimited(stream, null, 10, WORDS, { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    const result = await within(refusal(read), 2000);
    expect(result).toEqual({ value: [400, "failed"] });
    expect(state.cancelled).toBe(true);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    // The lock is released: the stream can be locked again.
    expect(stream.locked).toBe(false);
  });

  it("a deadline stops a stalled stream with 408, and its timer is cleared", async () => {
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const { stream, state } = stalled();
    const result = await within(refusal(readBodyLimited(stream, null, 10, WORDS, { deadlineMs: 20 })), 2000);
    expect(result).toEqual({ value: [408, "timed out"] });
    expect(state.cancelled).toBe(true);
    expect(clear).toHaveBeenCalled();
    // A read that ends in time clears its timer too: nothing fires later.
    clear.mockClear();
    const ok = await readBodyLimited(streamOf([enc("ab")]).stream, null, 10, WORDS, { deadlineMs: 60_000 });
    expect(ok.byteLength).toBe(2);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("no deadline by default: the library starts no timer", async () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    await readBodyLimited(streamOf([enc("ab")]).stream, null, 10, WORDS);
    expect(set).not.toHaveBeenCalled();
  });

  it("a cancel that never settles does not delay the 413, nor the 400 of an abort", async () => {
    const hang = () => new Promise<void>(() => undefined);
    const big = streamOf([enc("x".repeat(8)), enc("x".repeat(8))], { cancel: hang });
    expect(await within(refusal(readBodyLimited(big.stream, null, 10, WORDS)), 2000)).toEqual({ value: [413, "too large"] });
    expect(big.state.cancelled).toBe(true);
    const declared = streamOf([enc("x")], { cancel: hang });
    expect(await within(refusal(readBodyLimited(declared.stream, "99", 10, WORDS)), 2000)).toEqual({ value: [413, "too large"] });
    const controller = new AbortController();
    const waiting = stalled(hang);
    const read = readBodyLimited(waiting.stream, null, 10, WORDS, { signal: controller.signal });
    controller.abort();
    expect(await within(refusal(read), 2000)).toEqual({ value: [400, "failed"] });
  });

  it("a locked or used body is a controlled 400, not an internal error", async () => {
    const { stream } = streamOf([enc("abc")]);
    const reader = stream.getReader();
    expect(await refusal(readBodyLimited(stream, null, 10, WORDS))).toEqual([400, "failed"]);
    reader.releaseLock();
    const request = new Request("http://localhost/", { method: "POST", body: "abc" });
    await request.text();
    expect(await refusal(readBodyLimited(request.body, null, 10, WORDS))).toEqual([400, "failed"]);
  });

  it("a stream error is 400", async () => {
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error("socket reset")); } });
    expect(await refusal(readBodyLimited(stream, null, 10, WORDS))).toEqual([400, "failed"]);
  });
});

/** A stream that is always ready: each pull enqueues at once. `make(n)` gives the n-th chunk, or null to end. */
function ready(make: (n: number) => Uint8Array | null, extra: { spin?: number } = {}) {
  const state = { pulls: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const n = state.pulls++;
      // A busy pull: time passes, but no timer can run, because the reads go on promise jobs only.
      if (extra.spin) { const until = Date.now() + extra.spin; while (Date.now() < until) { /* spin */ } }
      const chunk = make(n);
      if (chunk) controller.enqueue(chunk); else controller.close();
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, state };
}

describe("readBodyLimited: a long body keeps no reaction for each chunk (review V1)", () => {
  it("reads 200 000 one-byte chunks with no Promise.race, one abort listener, and in a bounded time", async () => {
    const total = 200_000;
    const one = enc("x");
    const { stream } = ready((n) => n < total ? one : null);
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const race = vi.spyOn(Promise, "race");
    const set = vi.spyOn(globalThis, "setTimeout");
    const begin = Date.now();
    const out = await readBodyLimited(stream, null, total, WORDS, { signal: controller.signal, deadlineMs: 120_000 });
    const took = Date.now() - begin;
    expect(out.byteLength).toBe(total);
    // The old loop raced every read against one long-lived promise: one race and one kept reaction for each chunk.
    expect(race).not.toHaveBeenCalled();
    expect(add.mock.calls.filter((call) => call[0] === "abort")).toHaveLength(1);
    // One deadline timer, and a few turns of the event loop: far fewer timers than chunks.
    expect(set.mock.calls.length).toBeLessThan(total / 64 + 2);
    // A generous bound: the read is linear. A loop that kept a reaction for each chunk would grow with them.
    expect(took).toBeLessThan(20_000);
  }, 30_000);

  // The heap sample is a coarse check, and it runs only with a forced collection (node --expose-gc, which gives
  // globalThis.gc) and a measurable heap. Without them a late collection can move the sample, so the test is
  // skipped. The structural checks above (no Promise.race for each chunk, one abort listener) always run.
  const gc = (globalThis as { gc?: () => void }).gc;
  const measurable = typeof process !== "undefined" && typeof process.memoryUsage === "function";
  it.skipIf(typeof gc !== "function" || !measurable)("the heap after a read of 1 MiB in one-byte chunks stays near the size of the result (skipped without node --expose-gc: no forced collection)", async () => {
    const total = 1024 * 1024;
    const one = enc("y");
    gc!();
    const before = process.memoryUsage().heapUsed;
    let peak = 0;
    const { stream } = ready((n) => {
      if (n % 65_536 === 0) {
        gc!();
        peak = Math.max(peak, process.memoryUsage().heapUsed - before);
      }
      return n < total ? one : null;
    });
    const out = await readBodyLimited(stream, null, total, WORDS, { deadlineMs: 120_000 });
    expect(out.byteLength).toBe(total);
    // One kept reaction for each chunk would hold about 100 bytes or more for each of the 1 048 576 chunks.
    expect(peak).toBeLessThan(80 * 1024 * 1024);
  }, 60_000);
});

describe("readBodyLimited: the deadline holds for a stream that is always ready (review V2)", () => {
  it("an endless ready stream stops with 408 near the deadline and is cancelled", async () => {
    const { stream, state } = ready(() => enc("z"));
    const result = await within(refusal(readBodyLimited(stream, null, 1024 * 1024 * 1024, WORDS, { deadlineMs: 30 })), 5000);
    expect(result).toEqual({ value: [408, "timed out"] });
    expect(state.cancelled).toBe(true);
  });

  it("an endless ready stream stops on an abort from a timer, also with no deadline", async () => {
    const { stream, state } = ready(() => enc("z"));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const result = await within(refusal(readBodyLimited(stream, null, 1024 * 1024 * 1024, WORDS, { signal: controller.signal })), 5000);
    expect(result).toEqual({ value: [400, "failed"] });
    expect(state.cancelled).toBe(true);
  });

  it("a finite ready stream that ends after the deadline gets 408, not its bytes", async () => {
    // 20 busy pulls of 3 ms: about 60 ms with no turn of the event loop, against a deadline of 20 ms.
    const { stream } = ready((n) => n < 20 ? enc("a") : null, { spin: 3 });
    expect(await refusal(readBodyLimited(stream, null, 100, WORDS, { deadlineMs: 20 }))).toEqual([408, "timed out"]);
  });

  it("an endless run of empty chunks gets 400 after the bound, with or without a deadline", async () => {
    const empty = new Uint8Array(0);
    const a = ready(() => empty);
    expect(await within(refusal(readBodyLimited(a.stream, null, 10, WORDS)), 5000)).toEqual({ value: [400, "failed"] });
    expect(a.state.pulls).toBeLessThanOrEqual(MAX_EMPTY_CHUNKS + 2);
    expect(a.state.cancelled).toBe(true);
    const b = ready(() => empty);
    expect(await within(refusal(readBodyLimited(b.stream, null, 10, WORDS, { deadlineMs: 60_000 })), 5000)).toEqual({ value: [400, "failed"] });
  });
});

describe("readBodyLimited: the turn of the event loop does not depend on the clock (review V12)", () => {
  /** A clock that never moves: Date.now() gives one value. The timers are real. */
  const freezeClock = () => vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

  it("with a constant Date.now, the deadline timer still stops an endless ready stream before the byte limit", async () => {
    freezeClock();
    const limit = 2_000_000;
    const { stream, state } = ready(() => enc("z"));
    const result = await within(refusal(readBodyLimited(stream, null, limit, WORDS, { deadlineMs: 40 })), 10_000);
    expect(result).toEqual({ value: [408, "timed out"] });
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThan(limit);
  }, 20_000);

  it("with a constant Date.now, an abort from a timer still stops an endless ready stream before the byte limit", async () => {
    freezeClock();
    const limit = 2_000_000;
    const { stream, state } = ready(() => enc("z"));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const result = await within(refusal(readBodyLimited(stream, null, limit, WORDS, { signal: controller.signal })), 10_000);
    expect(result).toEqual({ value: [400, "failed"] });
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThan(limit);
  }, 20_000);

  it("gives one turn after each TURN_EVERY reads that completed at once, whatever the clock says", async () => {
    freezeClock();
    const runs = 10;
    const { stream } = ready((n) => n < TURN_EVERY * runs ? enc("q") : null);
    const set = vi.spyOn(globalThis, "setTimeout");
    const out = await readBodyLimited(stream, null, TURN_EVERY * runs, WORDS);
    expect(out.byteLength).toBe(TURN_EVERY * runs);
    // No deadline: each setTimeout is one turn. The clock never moved, so only the clock-free rule gave them.
    expect(set.mock.calls.filter((call) => call[1] === 0)).toHaveLength(runs);
  });

  it("only the final read crosses the deadline: 408, not the bytes", async () => {
    let clock = 5_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    let n = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        n += 1;
        if (n <= 3) return controller.enqueue(enc("b"));
        // The last read, the one that says done, arrives after the deadline.
        clock += 100;
        controller.close();
      },
    }, { highWaterMark: 0 });
    expect(await refusal(readBodyLimited(stream, null, 10, WORDS, { deadlineMs: 50 }))).toEqual([408, "timed out"]);
    // The same stream with the clock in time gives the bytes.
    clock = 5_000; n = 0;
    const again = new ReadableStream<Uint8Array>({
      pull(controller) { n += 1; if (n <= 3) controller.enqueue(enc("b")); else controller.close(); },
    }, { highWaterMark: 0 });
    expect((await readBodyLimited(again, null, 10, WORDS, { deadlineMs: 50 })).byteLength).toBe(3);
  });

  it("caps the read calls: one byte after each run of empty chunks stops with 400 at maxReads, not at the byte limit", async () => {
    const limit = 100;
    const empty = new Uint8Array(0);
    // 1000 empty chunks, then one byte, again and again: the run rule alone never stops it before 100 bytes.
    const { stream, state } = ready((n) => (n % (MAX_EMPTY_CHUNKS + 1) === MAX_EMPTY_CHUNKS ? enc("e") : empty));
    expect(await within(refusal(readBodyLimited(stream, null, limit, WORDS)), 10_000)).toEqual({ value: [400, "failed"] });
    expect(state.pulls).toBeLessThanOrEqual(maxReads(limit));
    expect(state.cancelled).toBe(true);
    // A body of exactly `limit` one-byte chunks and one run of empty chunks stays under the cap.
    const fits = ready((n) => (n < MAX_EMPTY_CHUNKS ? empty : n < MAX_EMPTY_CHUNKS + limit ? enc("f") : null));
    expect((await readBodyLimited(fits.stream, null, limit, WORDS)).byteLength).toBe(limit);
  });
});
