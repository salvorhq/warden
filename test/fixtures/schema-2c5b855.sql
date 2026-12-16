-- Schema from src/db.ts at 2c5b855. Keep this fixture independent of migrations.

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

CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  resource TEXT NOT NULL,
  operation TEXT NOT NULL DEFAULT '*' CHECK (operation IN ('*','search','read','digest','transcript','private_notes','create','update','move','comment','delete')),
  decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')),
  source TEXT NOT NULL CHECK (source IN ('owner','grant')),
  created_at TEXT NOT NULL,
  created_by_request TEXT,
  note TEXT,
  UNIQUE (agent, resource, source, operation)
);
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

CREATE TABLE IF NOT EXISTS memory_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine TEXT NOT NULL,
  path TEXT NOT NULL,
  tool TEXT NOT NULL CHECK (tool IN ('claude-code','codex','grok-build')),
  kind TEXT NOT NULL CHECK (kind IN ('rules','notes','session')),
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
);

CREATE TABLE IF NOT EXISTS memory_versions (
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
  capture_method TEXT NOT NULL CHECK (capture_method IN ('file','sqlite','session')),
  category TEXT NOT NULL DEFAULT 'memory' CHECK (category IN ('memory')),
  redactions TEXT NOT NULL DEFAULT '[]',
  audit_seq INTEGER NOT NULL,
  -- set by "warden memory forget". Forget also sets content_hmac and size_bytes to NULL.
  forgotten_at TEXT,
  CHECK ((event = 'delete') = (content IS NULL)),
  UNIQUE (file_id, version)
);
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

