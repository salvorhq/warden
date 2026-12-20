import type { SqlDatabase, SqlStatement } from "../../ports/sql.js";

// A connection owns its statements. Bound the cache because some stores build variable SQL.
const caches = new WeakMap<SqlDatabase, Map<string, SqlStatement>>(); // module-state-ok: keyed by the database connection of one context; no other context holds that key.
const MAX_STATEMENTS = 256;

/** Return a reusable statement. Callers must not change its bind or result mode. */
export function statement(db: SqlDatabase, sql: string): SqlStatement {
  let cache = caches.get(db);
  if (!cache) { cache = new Map(); caches.set(db, cache); }
  let stmt = cache.get(sql);
  if (stmt) cache.delete(sql);
  else stmt = db.prepare(sql);
  cache.set(sql, stmt);
  if (cache.size > MAX_STATEMENTS) cache.delete(cache.keys().next().value!);
  return stmt;
}
