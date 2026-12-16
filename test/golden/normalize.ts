/**
 * The golden files hold real responses and real audit entries. Only three things change from run to run,
 * and only these are replaced:
 *   1. random ids: request ids (req_...), attachment handles (att_...) and write command ids (cmd_..., Phase 3).
 *      Each becomes <req-1>, <req-2>, ... in the order of first use, so "the same id again" stays visible.
 *   2. the port of a fake provider on 127.0.0.1.
 *   3. the "ts" field of an audit entry. The clock of these tests is fixed, so "ts" is in fact stable.
 *      It is replaced because a later phase can read the clock at another moment. No other time is replaced:
 *      expires_at, event times and message times are data.
 * One list is sorted: the Gmail provider calls of one step (worlds.ts). Gmail reads accounts and bodies in parallel.
 * Nothing else is changed, removed or sorted.
 */
export function normalizer(): (value: unknown) => unknown {
  const ids = new Map<string, string>();
  const counts: Record<string, number> = {};
  const idFor = (raw: string, kind: string): string => {
    let name = ids.get(raw);
    if (!name) { counts[kind] = (counts[kind] ?? 0) + 1; name = `<${kind}-${counts[kind]}>`; ids.set(raw, name); }
    return name;
  };
  const text = (value: string): string => value
    .replace(/\b(req|att|cmd)_[A-Za-z0-9_-]{12,}/g, (raw, kind: string) => idFor(raw, kind))
    .replace(/(127\.0\.0\.1|localhost):\d{2,5}/g, "$1:<port>");
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") return key === "ts" ? "<ts>" : text(value);
    if (Array.isArray(value)) return value.map((item) => walk(item));
    if (Buffer.isBuffer(value)) return `<bytes:${value.length}>`;
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [text(k), walk(v, k)]));
    return value;
  };
  return (value) => walk(value);
}
