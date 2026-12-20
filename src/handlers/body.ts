/**
 * Request body reads for the Web Standard handlers (hosted plan v3, item S4). The limit holds while the stream is
 * read, not only by the Content-Length header: a body that grows past the limit stops the read at once, and the
 * rest of the stream is cancelled. Nothing here keeps state between calls.
 *
 * Memory: the bytes are copied into one buffer that starts small and doubles, and never grows past the limit. No
 * chunk object and no view of a caller's buffer is kept. Each read awaits reader.read() directly: no promise is
 * raced or kept for each chunk, so a body of many small chunks keeps no reaction for each one. An empty chunk adds
 * no byte, so at most MAX_EMPTY_CHUNKS of them may follow each other; one more gives 400.
 *
 * Time: an AbortSignal and an optional deadline stop the read. One abort listener and one deadline timer record the
 * refusal and cancel the reader; the cancel ends a read that waits. The cancel of the stream is never awaited, so a
 * stream whose cancel hangs cannot delay the refusal. The deadline is also checked against the clock after each
 * read and after the last one, so a stream that is always ready, and never gives the timer a turn, still stops
 * with 408. The read gives the event loop one turn (a setTimeout of 0) after at most TURN_EVERY reads that
 * completed at once, whatever the clock says, so the deadline timer, an abort or another request can run. It can
 * give the turn earlier: every YIELD_EVERY reads, when YIELD_AFTER_MS or more passed since the last turn. The
 * deadline is checked again after each turn. The number of read calls has a cap too: maxReads(limit). Each
 * read that is not empty adds one byte or more, and at most MAX_EMPTY_CHUNKS empty reads may follow each other,
 * so a stream that gives one byte after each run of empty chunks stops with 400 at the cap, not after a billion
 * reads. So any body with more than limit + MAX_EMPTY_CHUNKS chunks (empty or not) gets 400. The reader lock, the abort listener, the
 * deadline timer and the turn timer are released in a finally block.
 *
 * A used body (Request.bodyUsed, for example a caller read one chunk and released the lock) is refused with 400
 * when the caller passes `used: true`. A locked stream is refused in the same way.
 */

/** A refusal with an HTTP status. The handler turns it into its own error body. */
export class BodyError extends Error {
  constructor(readonly status: 400 | 408 | 413, message: string) {
    super(message);
    this.name = "BodyError";
  }
}

export interface BodyReadOptions {
  /** A client abort. An aborted signal stops the read with 400 (`failed`). */
  signal?: AbortSignal;
  /**
   * The longest time the whole read may take, in milliseconds. Absent: no deadline (the default of the library).
   * A read past the deadline stops with 408 (`timedOut`, or `failed` when it is absent).
   */
  deadlineMs?: number;
  /**
   * The body was read before, in part or in full (Request.bodyUsed). A used body gets 400 before any read: the rest
   * of a stream is not a complete request. A stream from the Node bridge passes nothing.
   */
  used?: boolean;
}

export interface BodyWords {
  tooLarge: string;
  failed: string;
  timedOut?: string;
}

/** The first size of the buffer when the length is not declared. */
const FIRST_BUFFER = 4096;
/** The most empty chunks in a row. A stream that sends more makes no progress: 400. */
export const MAX_EMPTY_CHUNKS = 1000;
/** After this many reads, the read may give the event loop a turn. */
const YIELD_EVERY = 64;
/** ...but only when this many milliseconds or more passed since the last turn, so a fast body stays fast. */
const YIELD_AFTER_MS = 4;
/** After this many reads with no turn, the read always gives the event loop a turn. It does not depend on the clock. */
export const TURN_EVERY = 256;
/**
 * The most read calls for one body of at most `maxBytes` bytes: one byte for each read that is not empty, the
 * empty chunks of one run, and the last read that says done. One more read call gives 400.
 */
export const maxReads = (maxBytes: number): number => maxBytes + MAX_EMPTY_CHUNKS + 1;

/** Cancel a stream or a reader without waiting for it: a cancel that hangs must not delay the answer. */
function cancelQuietly(target: { cancel(reason?: unknown): Promise<void> } | null | undefined): void {
  try { void target?.cancel().catch(() => undefined); } catch { /* A cancel that throws changes nothing. */ }
}

/**
 * Reads a request body up to `maxBytes`. A Content-Length over the limit is refused before the read.
 * 413: the body is larger than the limit. 400: the stream failed, was locked or used, or the signal aborted.
 * 408: the deadline passed. `words` gives the messages of the caller, so each handler keeps the words that it used before.
 */
export async function readBodyLimited(
  body: ReadableStream<Uint8Array> | null,
  contentLength: string | null,
  maxBytes: number,
  words: BodyWords,
  options: BodyReadOptions = {},
): Promise<Uint8Array> {
  const declared = contentLength !== null && /^\d+$/.test(contentLength.trim()) ? Number(contentLength.trim()) : undefined;
  if (declared !== undefined && declared > maxBytes) {
    cancelQuietly(body);
    throw new BodyError(413, words.tooLarge);
  }
  const { signal, deadlineMs } = options;
  if (deadlineMs !== undefined && (!Number.isFinite(deadlineMs) || deadlineMs <= 0)) throw new Error("The body deadline must be a positive number.");
  if (signal?.aborted) {
    cancelQuietly(body);
    throw new BodyError(400, words.failed);
  }
  if (!body) return new Uint8Array(0);
  // A locked or used stream cannot be read. That is a refusal, not an internal error.
  if (body.locked || options.used === true) throw new BodyError(400, words.failed);
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try { reader = body.getReader(); }
  catch { throw new BodyError(400, words.failed); }

  const timedOut = () => new BodyError(408, words.timedOut ?? words.failed);
  // The first refusal wins. An abort or the deadline records it and cancels the reader: a read that waits then ends.
  let refusal: BodyError | undefined;
  const refuse = (error: BodyError) => {
    if (refusal) return;
    refusal = error;
    cancelQuietly(reader);
  };
  const onAbort = () => refuse(new BodyError(400, words.failed));
  const started = Date.now();
  const late = () => deadlineMs !== undefined && Date.now() - started >= deadlineMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let turn: ReturnType<typeof setTimeout> | undefined;
  let buffer = new Uint8Array(0);
  let size = 0;
  try {
    signal?.addEventListener("abort", onAbort, { once: true });
    // An abort between the first check and the listener.
    if (signal?.aborted) onAbort();
    if (deadlineMs !== undefined) timer = setTimeout(() => refuse(timedOut()), deadlineMs);
    buffer = new Uint8Array(Math.min(maxBytes, declared !== undefined && declared > 0 ? declared : FIRST_BUFFER));
    const readCap = maxReads(maxBytes);
    let reads = 0;
    let sinceTurn = 0;
    let lastTurn = started;
    let empty = 0;
    for (;;) {
      // The check before every read, also after each turn of the event loop.
      if (refusal) throw refusal;
      if (late()) refuse(timedOut());
      if (refusal) throw refusal;
      if (++reads > readCap) { cancelQuietly(reader); throw new BodyError(400, words.failed); }
      let step: ReadableStreamReadResult<Uint8Array>;
      try { step = await reader.read(); }
      catch { throw refusal ?? new BodyError(400, words.failed); }
      // The check after every read, also after the last one: a cancel by an abort or the deadline ends the read as done.
      if (!refusal && late()) refuse(timedOut());
      if (refusal) throw refusal;
      if (step.done) break;
      const chunk = step.value;
      if (!(chunk instanceof Uint8Array)) { cancelQuietly(reader); throw new BodyError(400, words.failed); }
      if (chunk.byteLength === 0) {
        if (++empty > MAX_EMPTY_CHUNKS) { cancelQuietly(reader); throw new BodyError(400, words.failed); }
      } else {
        empty = 0;
        if (size + chunk.byteLength > maxBytes) {
          cancelQuietly(reader);
          throw new BodyError(413, words.tooLarge);
        }
        if (size + chunk.byteLength > buffer.byteLength) {
          // Double, but never past the limit. The limit check above holds the new size.
          let capacity = Math.max(buffer.byteLength, 1);
          while (capacity < size + chunk.byteLength) capacity *= 2;
          const next = new Uint8Array(Math.min(capacity, maxBytes));
          next.set(buffer.subarray(0, size));
          buffer = next;
        }
        // A copy: the chunk and its underlying buffer are not kept.
        buffer.set(chunk, size);
        size += chunk.byteLength;
      }
      // A stream that is always ready runs on promise jobs only. Give the event loop a turn now and then: always
      // after TURN_EVERY reads, and earlier when the clock says that YIELD_AFTER_MS passed.
      sinceTurn++;
      if (sinceTurn >= TURN_EVERY || (sinceTurn % YIELD_EVERY === 0 && Date.now() - lastTurn >= YIELD_AFTER_MS)) {
        await new Promise<void>((resolve) => { turn = setTimeout(() => { turn = undefined; resolve(); }, 0); });
        sinceTurn = 0;
        lastTurn = Date.now();
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (turn !== undefined) clearTimeout(turn);
    signal?.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch { /* A read that waits can keep the lock in an older runtime. */ }
  }
  return size === buffer.byteLength ? buffer : buffer.slice(0, size);
}

/** UTF-8 text of a body. The byte order mark stays, as Buffer.toString("utf8") keeps it. */
export function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}
