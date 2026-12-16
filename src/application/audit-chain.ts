/**
 * The check of the audit hash chain for the owner pages (refactor plan, sections 2.5 and 5.5).
 *
 * Before: each view of the Activity page verified the whole chain. That blocks the process for a time that grows with
 * the log (about 230 ms at 100,000 entries).
 * Now:
 *  - A short chain (at most `inlineMax` entries) is verified in full at each call, as before.
 *  - A long chain: each call verifies the newest `slice` entries, which is bounded work. The full chain is verified
 *    in slices between requests. A new full pass starts when the last one is older than `recheckMs`.
 * A break that any pass or any call finds stays reported until a later full pass finds the chain whole.
 * At startup the web app runs one full check before it serves (checkNow). Its result is kept in the same way.
 */
import type { AuditLog } from "../audit.js";

export interface ChainStatus {
  ok: boolean;
  brokenAt?: number;
  /** The head sequence at this call. */
  head: number;
  /** The entries 1 to this sequence passed a full check: the last complete pass, or the running pass when none is complete. */
  verifiedThrough: number;
  /** false for a long chain while no full pass finished in the last `recheckMs`. A short chain is always complete. */
  complete: boolean;
  /**
   * The last check that gave a result for the page: its time (ms) and its result. For a short chain that is this call.
   * For a long chain it is the last full pass, the check at startup, or the check that found a break.
   * Absent while a long chain has no such check yet.
   */
  lastCheck?: { at: number; ok: boolean };
}

export interface ChainOptions {
  inlineMax?: number;
  slice?: number;
  recheckMs?: number;
  now?: () => number;
  /** Tests run the slices themselves. Default: a timer that does not keep the process alive. */
  schedule?: (run: () => void) => void;
}

export class AuditChainMonitor {
  private readonly inlineMax: number;
  private readonly slice: number;
  private readonly recheckMs: number;
  private readonly now: () => number;
  private readonly schedule: (run: () => void) => void;
  private timers = new Set<NodeJS.Timeout>();
  private closed = false;
  /** The running pass: the last sequence that it verified. null: no pass runs. */
  private cursor: number | null = null;
  private lastPass: { ok: boolean; brokenAt?: number; through: number; at: number } | null = null;

  constructor(private readonly audit: Pick<AuditLog, "verify" | "head">, options: ChainOptions = {}) {
    this.inlineMax = options.inlineMax ?? 5000;
    this.slice = options.slice ?? 2000;
    this.recheckMs = options.recheckMs ?? 60 * 1000;
    this.now = options.now ?? Date.now;
    this.schedule = options.schedule ?? ((run) => {
      const timer = setTimeout(() => { this.timers.delete(timer); run(); }, 5);
      timer.unref();
      this.timers.add(timer);
    });
  }

  status(): ChainStatus {
    const head = this.audit.head().seq;
    if (head <= this.inlineMax) {
      const result = this.audit.verify({ fromSeq: 1 });
      return { ok: result.ok, ...(result.ok ? {} : { brokenAt: result.brokenAt }), head, verifiedThrough: result.lastVerifiedSeq, complete: true,
        lastCheck: { at: this.now(), ok: result.ok } };
    }
    if (this.lastPass && !this.lastPass.ok) {
      this.start();
      return { ok: false, brokenAt: this.lastPass.brokenAt, head, verifiedThrough: this.lastPass.through, complete: true, ...this.last() };
    }
    // The newest entries, now. The anchor is the stored hash of the entry before them; the full pass covers that entry.
    const recent = this.audit.verify({ fromSeq: Math.max(1, head - this.slice + 1) });
    if (!recent.ok) {
      // Keep the break: it stays reported after newer entries move it out of the newest slice.
      this.lastPass = { ok: false, brokenAt: recent.brokenAt, through: recent.lastVerifiedSeq, at: this.now() };
      return { ok: false, brokenAt: recent.brokenAt, head, verifiedThrough: recent.lastVerifiedSeq, complete: true, ...this.last() };
    }
    // A full pass that is older than `recheckMs` proves nothing about now: start a new pass, and say that the check runs.
    const fresh = this.lastPass !== null && this.now() - this.lastPass.at < this.recheckMs;
    if (!fresh) this.start();
    return { ok: true, head, verifiedThrough: this.lastPass?.through ?? this.cursor ?? 0, complete: fresh, ...this.last() };
  }

  private last(): Pick<ChainStatus, "lastCheck"> {
    return this.lastPass ? { lastCheck: { at: this.lastPass.at, ok: this.lastPass.ok } } : {};
  }

  /**
   * One full check of the chain, now, in this call. The web app runs it one time at startup, before it serves.
   * The result is kept as a full pass: a break stays reported until a later full pass finds the chain whole, as for
   * every other check here. An error of the read goes up to the caller, and the caller does not start.
   */
  checkNow(): ChainStatus {
    const result = this.audit.verify({ fromSeq: 1 });
    this.lastPass = { ok: result.ok, ...(result.ok ? {} : { brokenAt: result.brokenAt }), through: result.lastVerifiedSeq, at: this.now() };
    // A running background pass started before this check. This check replaces it.
    this.cursor = null;
    return this.status();
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  /** Start a full pass, unless one runs. */
  private start(): void {
    if (this.cursor !== null || this.closed) return;
    this.cursor = 0;
    this.schedule(() => this.step());
  }

  /** One slice of the running pass. */
  private step(): void {
    if (this.closed || this.cursor === null) return;
    let result;
    try { result = this.audit.verify({ fromSeq: this.cursor + 1, toSeq: this.cursor + this.slice }); }
    catch { this.cursor = null; return; }
    if (!result.ok) {
      this.lastPass = { ok: false, brokenAt: result.brokenAt, through: result.lastVerifiedSeq, at: this.now() };
      this.cursor = null;
      return;
    }
    const before = this.cursor;
    this.cursor = result.lastVerifiedSeq;
    // No progress means the pass reached the head.
    if (this.cursor === before || this.cursor >= this.audit.head().seq) {
      this.lastPass = { ok: true, through: this.cursor, at: this.now() };
      this.cursor = null;
      return;
    }
    this.schedule(() => this.step());
  }
}
