import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync, closeSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { RULE_OPERATIONS } from "./rules.js";
import { assertLiveDbAllowed, type LiveDbGuard } from "./live-db-guard.js";

/** A rule applies to one operation, or to all ('*'). Vault rules use '*'. `extra` keeps operations that stored rules use. */
const rulesTable = (name: string, extra: readonly string[] = []) => `
CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  resource TEXT NOT NULL,
  operation TEXT NOT NULL DEFAULT '*' CHECK (operation IN (${[...RULE_OPERATIONS, ...extra].map((op) => `'${op}'`).join(",")})),
  decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')),
  source TEXT NOT NULL CHECK (source IN ('owner','grant')),
  created_at TEXT NOT NULL,
  created_by_request TEXT,
  note TEXT,
  UNIQUE (agent, resource, source, operation)
);`;

/** the tools, kinds and capture methods of GAIA. A database with an older CHECK list is rebuilt once. */
export const MEMORY_TOOLS = ["claude-code", "codex", "grok-build"] as const;
export const MEMORY_KINDS = ["rules", "notes", "session"] as const;
export const MEMORY_CAPTURE_METHODS = ["file", "sqlite", "session"] as const;
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(",");

/** memory items. One row for each file (or each record of a database source) on each machine. machine is the stable machine id. */
const memoryFilesTable = (name: string) => `
CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine TEXT NOT NULL,
  path TEXT NOT NULL,
  tool TEXT NOT NULL CHECK (tool IN (${list(MEMORY_TOOLS)})),
  kind TEXT NOT NULL CHECK (kind IN (${list(MEMORY_KINDS)})),
  is_index INTEGER NOT NULL DEFAULT 0 CHECK (is_index IN (0,1)),
  root TEXT NOT NULL,
  project TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0,1)),
  stat_key TEXT,
  -- The highest version number ever given. A forget --delete never makes a version number come back.
  last_version INTEGER NOT NULL DEFAULT 0,
  UNIQUE (machine, path)
);`;

/** every version of a memory item, append-only. A tombstone has event 'delete' and no content. */
const memoryVersionsTable = (name: string) => `
CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES memory_files(id),
  version INTEGER NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('add','edit','delete')),
  content TEXT,
  -- HMAC-SHA256 of the stored content under the local key (memory-hmac.key), not a plain hash.
  content_hmac TEXT,
  size_bytes INTEGER,
  file_mtime TEXT,
  captured_at TEXT NOT NULL,
  capture_method TEXT NOT NULL CHECK (capture_method IN (${list(MEMORY_CAPTURE_METHODS)})),
  category TEXT NOT NULL DEFAULT 'memory' CHECK (category IN ('memory')),
  redactions TEXT NOT NULL DEFAULT '[]',
  audit_seq INTEGER NOT NULL,
  -- set by "warden memory forget". Forget also sets content_hmac and size_bytes to NULL.
  forgotten_at TEXT,
  CHECK ((event = 'delete') = (content IS NULL)),
  UNIQUE (file_id, version)
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS resources (
  key TEXT PRIMARY KEY,
  uri TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  sensitivity TEXT NOT NULL CHECK (sensitivity IN ('low','medium','high')),
  value TEXT
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  approval_mode TEXT NOT NULL DEFAULT 'client' CHECK (approval_mode IN ('client','owner')),
  native_approval INTEGER NOT NULL DEFAULT 0 CHECK (native_approval IN (0,1)),
  chat_approval INTEGER NOT NULL DEFAULT 0 CHECK (chat_approval IN (0,1)),
  prompt_wait_s REAL CHECK (prompt_wait_s > 0),
  created_at TEXT NOT NULL
);
${rulesTable("rules")}
CREATE TABLE IF NOT EXISTS pending_requests (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  approval_mode TEXT NOT NULL DEFAULT 'client' CHECK (approval_mode IN ('client','owner')),
  native_approval INTEGER NOT NULL DEFAULT 0 CHECK (native_approval IN (0,1)),
  question TEXT,
  purpose TEXT NOT NULL,
  task_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  operation TEXT
);
CREATE TABLE IF NOT EXISTS pending_items (
  request_id TEXT NOT NULL REFERENCES pending_requests(id),
  resource TEXT NOT NULL,
  description TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','approved_once','approved_always','denied','expired','delivered')),
  count INTEGER,
  PRIMARY KEY (request_id, resource)
);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  entry TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS feedback_attachments (
  id TEXT PRIMARY KEY,
  feedback_id TEXT NOT NULL REFERENCES feedback(id),
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_attachments_parent ON feedback_attachments(feedback_id);

CREATE TABLE IF NOT EXISTS labels (
  name TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_labels (
  label TEXT NOT NULL REFERENCES labels(name) ON DELETE CASCADE,
  chat TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (label, chat)
);
CREATE INDEX IF NOT EXISTS chat_labels_chat ON chat_labels(chat);
CREATE TABLE IF NOT EXISTS email_accounts (
  id TEXT PRIMARY KEY,
  address TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL CHECK (path IN ('mcp','api')),
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','needs_reconnect','unavailable')),
  status_detail TEXT,
  tool_fingerprint TEXT,
  tool_blocked INTEGER NOT NULL DEFAULT 0 CHECK (tool_blocked IN (0,1)),
  created_at TEXT NOT NULL,
  checked_at TEXT
);
CREATE TABLE IF NOT EXISTS attachment_handles (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  request_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('whatsapp','email')),
  operation TEXT NOT NULL CHECK (operation IN ('search','read','digest')),
  via TEXT NOT NULL CHECK (via IN ('approval','rule')),
  type TEXT NOT NULL,
  size INTEGER,
  locator TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attachment_handles_expiry ON attachment_handles(expires_at);
CREATE TABLE IF NOT EXISTS oauth_sessions (
  state TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  address TEXT NOT NULL,
  path TEXT NOT NULL CHECK (path IN ('mcp','api')),
  redirect_uri TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  created_at TEXT NOT NULL,
  code TEXT,
  error TEXT,
  used INTEGER NOT NULL DEFAULT 0
);
${memoryFilesTable("memory_files")}
${memoryVersionsTable("memory_versions")}
-- the one way past the append-only triggers. Only "warden memory forget" opens it, inside its own
-- transaction, and closes it before the commit. Every open of the database closes it too.
CREATE TABLE IF NOT EXISTS memory_forget_gate (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  open INTEGER NOT NULL DEFAULT 0 CHECK (open IN (0,1))
);
INSERT OR IGNORE INTO memory_forget_gate (id, open) VALUES (1, 0);
DROP TRIGGER IF EXISTS memory_versions_no_update;
DROP TRIGGER IF EXISTS memory_versions_no_delete;
CREATE TRIGGER IF NOT EXISTS memory_versions_append_only_update BEFORE UPDATE ON memory_versions
  WHEN (SELECT open FROM memory_forget_gate WHERE id = 1) IS NOT 1
  BEGIN SELECT RAISE(ABORT, 'memory_versions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS memory_versions_append_only_delete BEFORE DELETE ON memory_versions
  WHEN (SELECT open FROM memory_forget_gate WHERE id = 1) IS NOT 1
  BEGIN SELECT RAISE(ABORT, 'memory_versions is append-only'); END;
-- Even with the gate open, forget can change only the content and the redaction counts, set forgotten_at,
-- and set content_hmac and size_bytes to NULL.
DROP TRIGGER IF EXISTS memory_versions_fixed_columns;
CREATE TRIGGER IF NOT EXISTS memory_versions_forget_columns BEFORE UPDATE ON memory_versions
  WHEN (SELECT open FROM memory_forget_gate WHERE id = 1) IS 1 AND (NEW.id IS NOT OLD.id OR NEW.file_id IS NOT OLD.file_id OR NEW.version IS NOT OLD.version OR NEW.event IS NOT OLD.event
    OR (NEW.content_hmac IS NOT OLD.content_hmac AND NEW.content_hmac IS NOT NULL) OR (NEW.size_bytes IS NOT OLD.size_bytes AND NEW.size_bytes IS NOT NULL)
    OR NEW.file_mtime IS NOT OLD.file_mtime OR NEW.captured_at IS NOT OLD.captured_at OR NEW.capture_method IS NOT OLD.capture_method OR NEW.category IS NOT OLD.category
    OR NEW.audit_seq IS NOT OLD.audit_seq OR NEW.forgotten_at IS NULL)
  BEGIN SELECT RAISE(ABORT, 'forget can change only the content of a memory version'); END;
-- the stable machine identity. The id is random and lives in <WARDEN_HOME>/memory-machine-id. The label is the host name.
CREATE TABLE IF NOT EXISTS memory_machines (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
-- every host name that a machine had, also the names of rows from before the stable id.
CREATE TABLE IF NOT EXISTS memory_machine_labels (
  machine_id TEXT NOT NULL REFERENCES memory_machines(id),
  label TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY (machine_id, label)
);
-- the health of the last scan of each source on each machine. Counts, reasons and home-relative paths only, never content.
CREATE TABLE IF NOT EXISTS memory_source_health (
  machine TEXT NOT NULL,
  source TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ok','empty','unsupported','inaccessible','off')),
  last_scan_at TEXT,
  last_success_at TEXT,
  counts TEXT NOT NULL DEFAULT '{}',
  skips TEXT NOT NULL DEFAULT '[]',
  errors TEXT NOT NULL DEFAULT '[]',
  detail TEXT,
  PRIMARY KEY (machine, source)
);
-- what "warden memory forget" keeps out of later captures. A path rule skips the item. A content rule skips the
-- exact forgotten content (keyed HMAC). A match rule removes the text from each later capture: the text is encrypted
-- with a key that is derived from memory-hmac.key, so the database alone does not hold it.
CREATE TABLE IF NOT EXISTS memory_suppressions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('path','content','match')),
  path TEXT,
  content_hmac TEXT,
  pattern_enc TEXT,
  regex INTEGER NOT NULL DEFAULT 0 CHECK (regex IN (0,1)),
  ignore_case INTEGER NOT NULL DEFAULT 0 CHECK (ignore_case IN (0,1)),
  created_at TEXT NOT NULL,
  audit_seq INTEGER,
  lifted_at TEXT
);
-- owner-written corrections. A note sits next to the captured item. It never changes the captured text or the source file.
CREATE TABLE IF NOT EXISTS memory_annotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES memory_files(id),
  version_id INTEGER,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  audit_seq INTEGER NOT NULL
);
-- duplicate and conflict proposals. Warden never merges or deletes an item because of a proposal.
CREATE TABLE IF NOT EXISTS memory_dedup_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  relation TEXT NOT NULL CHECK (relation IN ('same','conflict')),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','dismissed','confirmed')),
  score REAL,
  model TEXT,
  created_at TEXT NOT NULL,
  audit_seq INTEGER
);
CREATE TABLE IF NOT EXISTS memory_dedup_members (
  group_id INTEGER NOT NULL REFERENCES memory_dedup_groups(id),
  file_id INTEGER NOT NULL REFERENCES memory_files(id),
  version_id INTEGER NOT NULL,
  claim TEXT NOT NULL,
  PRIMARY KEY (group_id, file_id, version_id, claim)
);
`;

const columnsOf = (db: Database.Database, table: string) =>
  new Set((db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((column) => column.name));

const rulesSql = (db: Database.Database): string =>
  (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rules'").get() as { sql: string }).sql;

/** Copy every rule into a table with the current CHECK list. Rule IDs and the AUTOINCREMENT history stay. */
function rebuildRules(db: Database.Database, temp: string): void {
  const previousSequence = (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'rules'").get() as { seq: number } | undefined)?.seq ?? 0;
  // a rule from another branch (such as 'transcript') must survive the copy, or the rebuild would fail its CHECK.
  const kept = (db.prepare("SELECT DISTINCT operation FROM rules").all() as Array<{ operation: string }>).map((r) => r.operation)
    .filter((op) => !(RULE_OPERATIONS as readonly string[]).includes(op) && /^[a-z_]{1,32}$/.test(op));
  db.exec(`${rulesTable(temp, kept)}
    INSERT INTO ${temp} (id, agent, resource, operation, decision, source, created_at, created_by_request, note)
      SELECT id, agent, resource, operation, decision, source, created_at, created_by_request, note FROM rules;
    DROP TABLE rules;
    ALTER TABLE ${temp} RENAME TO rules;`);
  const updated = db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'rules'").run(previousSequence);
  if (!updated.changes) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('rules', ?)").run(previousSequence);
}

/** true when a stored memory table has an older CHECK list (no grok-build tool, session kind or sqlite method). */
function memoryTablesOutdated(db: Database.Database): boolean {
  const sql = (name: string) => (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string } | undefined)?.sql;
  const files = sql("memory_files");
  const versions = sql("memory_versions");
  return (!!files && [...MEMORY_TOOLS, ...MEMORY_KINDS].some((v) => !files.includes(`'${v}'`)))
    || (!!versions && MEMORY_CAPTURE_METHODS.some((v) => !versions.includes(`'${v}'`)));
}

/**
 * copy memory_files and memory_versions into tables with the current CHECK lists. Ids, version numbers and the
 * AUTOINCREMENT history stay, so a version id that forget --delete removed never comes back. The caller turns
 * foreign keys off first. DROP TABLE drops the append-only triggers; SCHEMA creates them again.
 */
function rebuildMemoryTables(db: Database.Database): void {
  const seq = (name: string) => (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").get(name) as { seq: number } | undefined)?.seq ?? 0;
  const copy = (name: string, ddl: string) => {
    const previous = seq(name);
    const columns = [...columnsOf(db, name)].join(", ");
    db.exec(`${ddl}
      INSERT INTO ${name}_next (${columns}) SELECT ${columns} FROM ${name};
      DROP TABLE ${name};
      ALTER TABLE ${name}_next RENAME TO ${name};`);
    const updated = db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?").run(previous, name);
    if (!updated.changes) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(name, previous);
  };
  copy("memory_files", memoryFilesTable("memory_files_next"));
  copy("memory_versions", memoryVersionsTable("memory_versions_next"));
  db.exec(SCHEMA);
}

export interface OpenOptions {
  /**
   * open a private copy of another tool's SQLite file (such as the Codex memory store). Warden applies no schema
   * and no migration to it. The guard still runs first.
   */
  foreign?: boolean;
}

export function openDb(path: string, guard?: LiveDbGuard, options: OpenOptions = {}): Database.Database {
  // Check before any file operation, so a refusal leaves the live database untouched.
  assertLiveDbAllowed(path, guard);
  if (options.foreign) {
    if (!existsSync(path)) throw new Error("The database copy does not exist.");
  } else if (path !== ":memory:") {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Set permissions before SQLite creates journal files or writes data.
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
  }
  const db = new Database(path);
  if (options.foreign) {
    db.pragma("query_only = ON");
    return db;
  }
  try {
    db.pragma("journal_mode = WAL");
    // a rebuild of the memory tables needs foreign keys off. The pragma has no effect inside a transaction.
    const rebuild = memoryTablesOutdated(db);
    db.pragma(`foreign_keys = ${rebuild ? "OFF" : "ON"}`);
    db.transaction(() => {
      // a database from an earlier build of this branch holds a plain SHA-256 of the content. Rename the column
      // and drop the old values: a plain hash of a short secret can be brute-forced. The triggers come back from SCHEMA.
      if (columnsOf(db, "memory_versions").has("content_sha256")) {
        db.exec(`DROP TRIGGER IF EXISTS memory_versions_no_update;
          DROP TRIGGER IF EXISTS memory_versions_append_only_update;
          DROP TRIGGER IF EXISTS memory_versions_fixed_columns;
          DROP TRIGGER IF EXISTS memory_versions_forget_columns;
          ALTER TABLE memory_versions RENAME COLUMN content_sha256 TO content_hmac;
          UPDATE memory_versions SET content_hmac = NULL;`);
      }
      db.exec(SCHEMA);
      if (!columnsOf(db, "email_accounts").has("tool_blocked")) {
        db.exec("ALTER TABLE email_accounts ADD COLUMN tool_blocked INTEGER NOT NULL DEFAULT 0 CHECK (tool_blocked IN (0,1))");
      }
      for (const table of ["agents", "pending_requests"]) {
        if (!columnsOf(db, table).has("approval_mode")) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN approval_mode TEXT NOT NULL DEFAULT 'client' CHECK (approval_mode IN ('client','owner'))`);
        }
        if (!columnsOf(db, table).has("native_approval")) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN native_approval INTEGER NOT NULL DEFAULT 0 CHECK (native_approval IN (0,1))`);
        }
      }
      if (!columnsOf(db, "pending_requests").has("operation")) db.exec("ALTER TABLE pending_requests ADD COLUMN operation TEXT");
      // the message count that the owner approved. Vault items keep NULL.
      if (!columnsOf(db, "pending_items").has("count")) db.exec("ALTER TABLE pending_items ADD COLUMN count INTEGER");
      // SQLite cannot change a UNIQUE constraint in place. Rebuild the table once and keep rule IDs.
      if (!columnsOf(db, "rules").has("operation")) {
        const previousSequence = (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'rules'").get() as { seq: number } | undefined)?.seq ?? 0;
        db.exec(`${rulesTable("rules_v2")}
          INSERT INTO rules_v2 (id, agent, resource, operation, decision, source, created_at, created_by_request)
            SELECT id, agent, resource, '*', decision, source, created_at, created_by_request FROM rules;
          DROP TABLE rules;
          ALTER TABLE rules_v2 RENAME TO rules;`);
        // Preserve AUTOINCREMENT history, including IDs of removed rules.
        const updated = db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'rules'").run(previousSequence);
        if (!updated.changes) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('rules', ?)").run(previousSequence);
      }
      // an optional owner note on a rule. Old rows keep NULL.
      if (!columnsOf(db, "rules").has("note")) db.exec("ALTER TABLE rules ADD COLUMN note TEXT");
      // rebuild once when the stored CHECK list lacks any current operation (transcript and private_notes;
      // the shared connector prep: the Notion, Calendar and Drive writes). Every branch adds operations to RULE_OPERATIONS
      // only, so this one "any missing" check covers them all. Rule IDs, notes and the sequence stay.
      const stored = rulesSql(db);
      if (RULE_OPERATIONS.some((op) => !stored.includes(`'${op}'`))) rebuildRules(db, "rules_next");
      // a database from an earlier build of this branch. SQLite adds a column without a rebuild.
      if (!columnsOf(db, "memory_versions").has("forgotten_at")) db.exec("ALTER TABLE memory_versions ADD COLUMN forgotten_at TEXT");
      if (!columnsOf(db, "memory_files").has("last_version")) {
        db.exec(`ALTER TABLE memory_files ADD COLUMN last_version INTEGER NOT NULL DEFAULT 0;
          UPDATE memory_files SET last_version = (SELECT COALESCE(MAX(version), 0) FROM memory_versions WHERE file_id = memory_files.id);`);
      }
      if (rebuild) {
        rebuildMemoryTables(db);
        // Only the rebuilt tables: an old problem in another table must not stop the open.
        if ((db.pragma("foreign_key_check(memory_versions)") as unknown[]).length) throw new Error("The memory table rebuild broke a foreign key. Nothing changed.");
      }
      // A gate that a crash left open is closed. A transaction cannot commit it open, but a manual edit could.
      db.exec("UPDATE memory_forget_gate SET open = 0 WHERE open != 0");
    }).immediate();
    if (rebuild) db.pragma("foreign_keys = ON");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
