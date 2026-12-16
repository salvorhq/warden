import type Database from "better-sqlite3";

// A connection owns its statements. Bound the cache because some stores build variable SQL.
const caches = new WeakMap<Database.Database, Map<string, Database.Statement>>();
const MAX_STATEMENTS = 256;

/** Return a reusable statement. Callers must not change its bind or result mode. */
export function statement(db: Database.Database, sql: string): Database.Statement {
  let cache = caches.get(db);
  if (!cache) { cache = new Map(); caches.set(db, cache); }
  let stmt = cache.get(sql);
  if (stmt) cache.delete(sql);
  else stmt = db.prepare(sql);
  cache.set(sql, stmt);
  if (cache.size > MAX_STATEMENTS) cache.delete(cache.keys().next().value!);
  return stmt;
}
