/**
 * The Clock port (refactor plan, section 3.5). One clock shape for the whole context.
 * Both members are plain functions, so a caller can pass `clock.now` or `clock.ms` to a store that takes a function.
 * Never trust a client clock for an expiry: the clock comes from the composition root.
 */
export interface Clock {
  now(): Date;
  /** The same instant as now(), in milliseconds since the epoch. */
  ms(): number;
}

export const systemClock: Clock = { now: () => new Date(), ms: () => Date.now() };

/** A Clock from the `now` function that buildApp takes. No function means the system clock. */
export function clockFrom(now?: () => Date): Clock {
  return now ? { now, ms: () => now().getTime() } : systemClock;
}
