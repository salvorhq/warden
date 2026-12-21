/**
 * Cancellation for the Google API classes (review round 2, finding 8). The hosted approval page stops its reads at a
 * deadline: the token wait and a retry wait stop with the HTTP request. Without a signal both behave as before.
 */

/** The options of one display read: the deadline signal, and readOnly for a token with no maintenance (GoogleTokenSource.peek). */
export interface ReadOptions { signal?: AbortSignal; readOnly?: boolean }

const stopped = () => new DOMException("The read was stopped.", "AbortError");

/** The result of `work`, or an AbortError as soon as `signal` aborts. */
export function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) { work.catch(() => {}); return Promise.reject(stopped()); }
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(stopped());
    signal.addEventListener("abort", stop, { once: true });
    work.then((value) => { signal.removeEventListener("abort", stop); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", stop); reject(error); });
  });
}

/** A wait of `ms` milliseconds that ends early with an AbortError when `signal` aborts. */
export function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(stopped());
  return new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(stopped()); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}
