/** A failed source must not get a new request on every Rules visit. Other pages keep their usual retry policy. */
const RULE_RETRY_MS = 10_000;

export function nameCache<T>(load: () => Promise<T>, empty: (value: T) => boolean, now: () => number, ttl: number, emptyTtl: number) {
  let pending: Promise<T> | undefined;
  let answer: { value: T; until: number; rulesUntil: number } | undefined;

  function read(rules: boolean): Promise<T> {
    if (pending) return pending;
    const at = now();
    if (answer && at < (rules ? answer.rulesUntil : answer.until)) return Promise.resolve(answer.value);
    answer = undefined;
    pending = load().then((value) => {
      const blank = empty(value);
      const until = at + (blank ? emptyTtl : ttl);
      // A host that opts out of caching names still shares pending requests and backs off on empty answers.
      if (blank || ttl) answer = { value, until, rulesUntil: blank ? Math.max(until, now() + RULE_RETRY_MS) : until };
      return value;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  return Object.assign(() => read(false), {
    forRules: () => read(true),
    peek: () => answer && now() < answer.rulesUntil ? answer.value : undefined,
  });
}
