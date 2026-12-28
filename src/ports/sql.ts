/**
 * The SqlDatabase port (hosted plan v3, section 4.3, item S1): the part of the better-sqlite3 API that Warden's
 * stores, migrations and lifecycle use. Nothing more. The full contract is in docs/ports-sql.md.
 *
 * Self-hosted Warden passes a better-sqlite3 Database (src/db.ts opens it). A hosted tenant passes an adapter over
 * Durable Object SQLite. Both must keep this contract:
 *
 * - Synchronous only. Every call returns its result, never a promise. A transaction function must not return a
 *   promise either.
 * - prepare(source) takes one SQL statement with positional parameters (?). An adapter may compile it later, at the
 *   first run, get, all or iterate.
 * - run() returns { changes, lastInsertRowid }. `changes` counts the rows that the statement itself inserted,
 *   updated or deleted (not index rows, not trigger rows), and 0 for a statement that writes nothing.
 *   `lastInsertRowid` is the rowid of the last insert on this connection.
 * - get() returns the first row as a plain object, or undefined. all() returns every row. iterate() yields the
 *   rows one at a time. pluck() makes the statement return the first column only.
 * - exec(source) runs one or more statements with no parameters (schema SQL). It must not hold BEGIN, COMMIT,
 *   ROLLBACK, SAVEPOINT or RELEASE: transactions go through transaction().
 * - transaction(fn) returns a function that runs fn in a transaction. A throw rolls back every write of fn and
 *   passes the error on. A nested transaction() call inside a running transaction must work: when the inner
 *   function throws and the outer function catches the error, only the inner writes roll back. The deferred,
 *   immediate and exclusive variants run the same function; an adapter with one writer may treat them as the
 *   default.
 * - inTransaction is true while a transaction function runs.
 * - pragma(source) is used only for these pragmas: table_info, table_xinfo, table_list, index_list, index_info,
 *   index_xinfo, foreign_keys, foreign_key_list and foreign_key_check. The code that a hosted context runs
 *   (initSchema and the stores) uses no other pragma. journal_mode, busy_timeout, secure_delete and query_only are set only by
 *   openDb() in src/db.ts, which opens a local file.
 * - close() ends the connection. `open` is false after it. An adapter without a handle may keep `open` true.
 *
 * This file imports nothing. Its one value is the frozen PORTABLE_PRAGMAS list.
 */

/** The result of SqlStatement.run(). */
export interface SqlRunResult {
  /** The rows that the statement inserted, updated or deleted. 0 for a statement that writes nothing. */
  changes: number;
  /** The rowid of the last insert on this connection. */
  lastInsertRowid: number | bigint;
}

/** One prepared statement. Parameters are positional. */
export interface SqlStatement {
  run(...params: unknown[]): SqlRunResult;
  /** The first row, or undefined. With pluck(), the first column of the first row. */
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate(...params: unknown[]): IterableIterator<unknown>;
  /** Return only the first column of each row. pluck(false) turns it off. */
  pluck(toggle?: boolean): this;
}

/** The function that transaction() returns. Each variant runs the same function in one transaction. */
export interface SqlTransaction<A extends unknown[], R> {
  (...args: A): R;
  deferred(...args: A): R;
  immediate(...args: A): R;
  exclusive(...args: A): R;
}

export interface SqlPragmaOptions {
  /** Return the first column of the first row, not a list of rows. */
  simple?: boolean;
}

/** The pragmas that Warden code outside src/db.ts may run. A hosted adapter allows exactly these. */
export const PORTABLE_PRAGMAS = Object.freeze([
  "table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo",
  "foreign_keys", "foreign_key_list", "foreign_key_check",
] as const);

/** One open SQLite database. See the contract at the top of this file. */
export interface SqlDatabase {
  prepare(source: string): SqlStatement;
  exec(source: string): this;
  pragma(source: string, options?: SqlPragmaOptions): unknown;
  transaction<A extends unknown[], R>(fn: (...args: A) => R): SqlTransaction<A, R>;
  readonly inTransaction: boolean;
  readonly open: boolean;
  close(): this;
}
