import Database from "better-sqlite3";
import { runSqlDatabaseContract } from "./sql-database.contract.js";

// The self-hosted driver, on an in-memory database. The hosted repository runs the same suite on its adapter.
runSqlDatabaseContract("better-sqlite3 (in memory)", () => new Database(":memory:"));
