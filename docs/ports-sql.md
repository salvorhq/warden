# The SqlDatabase port

Hosted plan v3, section 4.3, item S1. The type is in `src/ports/sql.ts`.

Warden's stores, migrations and request lifecycle use a small part of the `better-sqlite3` API. The `SqlDatabase` port names that part and nothing more. Self-hosted Warden passes a `better-sqlite3` Database. A hosted tenant passes an adapter over Durable Object SQLite.

## Who opens the database

- `openDb(path)` in `src/db.ts` opens a local file. It is the only module that imports `better-sqlite3` as a value. It sets the file mode, `busy_timeout`, `journal_mode = WAL` and, for a foreign copy, `query_only`. Then it applies the schema.
- `initSchema(db)` in `src/store/sqlite/migrations/index.ts` applies the schema to a database that is already open. It runs the same migrations as `openDb`. It does no file work and sets no `journal_mode`, `busy_timeout` or `user_version`. It is safe to call again.
- `src/db.ts` holds a compile-time check: `tsc` fails when the `better-sqlite3` Database or Statement types stop matching the port.

## Schema version

The schema version is a row in the `schema_version` table. Warden does not use `PRAGMA user_version`. So a driver that refuses `user_version`, `journal_mode` and `busy_timeout` can run `initSchema` and the stores. No extra seam is necessary.

Version 7 adds the table `write_keys`. It changes no existing table or row. Only self-hosted Warden uses it, for the check of repeated changes.
No call of the hosted profile reads or writes this table, so its calls also work on a version 6 database.

Version 8 adds three columns, and it starts `write_keys` again as an empty table:

- `agents.uid`: a random identity of the agent. A rename keeps it.
- `pending_requests.agent_uid`: the identity of the agent that asked. The migration fills it only when the agent is older than the request.
- `pending_requests.satisfied_by`: the command of another request that made the same change.

The hosted profile works with and without these columns. `AgentStore` stores a `uid` when the column exists. No hosted call compares it.
A hosted caller must still run `initSchema` when it takes a new core, as for each earlier version. Later versions can need the table.

## The contract

| Member | Rule |
|---|---|
| All members | Synchronous. A call returns its result, never a promise. |
| `prepare(source)` | One statement, with positional `?` parameters. An adapter may compile the statement at its first use. |
| `run(...params)` | Returns `{ changes, lastInsertRowid }`. `changes` counts the rows that the statement inserted, updated or deleted. It does not count index rows or trigger rows. It is 0 for a statement that writes nothing, such as a `SELECT` or a `CREATE`. `lastInsertRowid` is the rowid of the last insert on this connection. |
| `get(...params)` | The first row as a plain object, or `undefined`. |
| `all(...params)` | Every row. |
| `iterate(...params)` | The rows, one at a time. After an early exit from the loop, the database must stay usable. |
| `pluck(toggle?)` | The statement returns only the first column. `pluck(false)` turns it off. |
| `exec(source)` | One or more statements with no parameters. It must not hold `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` or `RELEASE`. |
| `transaction(fn)` | Returns a function that runs `fn` in a transaction. A throw rolls back every write of `fn` and passes the error on. `deferred`, `immediate` and `exclusive` run the same function. An adapter with one writer may treat them as the default. |
| Nested `transaction(fn)` | Must work inside a running transaction. When the inner function throws and the outer function catches the error, only the inner writes roll back. An uncaught error rolls back everything. `audit.append` relies on this: it opens a transaction inside the lifecycle transaction. |
| `inTransaction` | True while a transaction function runs. |
| `pragma(source, { simple? })` | Code outside `src/db.ts` uses only these pragmas: `table_info`, `table_xinfo`, `table_list`, `index_list`, `index_info`, `index_xinfo`, `foreign_keys`, `foreign_key_list` and `foreign_key_check` (`PORTABLE_PRAGMAS`). |
| `open`, `close()` | `close()` ends the connection, and `open` becomes false. An adapter without a handle may keep `open` true. |

Parameters are strings, numbers, `bigint`, `null` and buffers. Warden code uses no named parameters.

## The contract suite

`test/contracts/sql-database.contract.ts` exports `runSqlDatabaseContract(name, makeDb)`. It tests the rules above, then runs `initSchema` and the main store paths (agents, rules, pending requests, the audit log with its chain check, write executions) on the database that `makeDb()` returns. It imports only `vitest`, the port and core modules that the hosted entry reaches.

- Self-hosted runs it on `better-sqlite3` in memory: `test/contracts/sql-database.test.ts`.
- The hosted repository imports the same file and runs it in workerd on its adapter.

What a driver refuses is not part of the contract. The hosted adapter has its own tests for that.

## Related checks

- `npm run check:hosted-imports` fails when the hosted entry (`src/hosted-entry.ts`) reaches `better-sqlite3` or another module that a Worker cannot load.
- `npm run check:module-state` fails on mutable module-level state in the modules that the hosted entry reaches.
