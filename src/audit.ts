import { statement } from "./store/sqlite/statements.js";
import { OWNER_DECISION_REQUEST } from "./store/sqlite/migrations/005-owner-decision-index.js";
import type { SqlDatabase } from "./ports/sql.js";
import { createHash } from "node:crypto";
import type { WriteAudit } from "./executions.js";
import type { ItemAnswer, RuleSource, ToolName } from "./types.js";

/** Tool arguments in the audit entry. Never message text or sender names (spec §10). */
export type AuditArgs = Record<string, string | number | boolean | null>;

export interface AuditItem {
  resource: string;
  rule: string;
  decision: "allow" | "ask" | "deny";
  /** What happened to the item: returned, pending, denied, expired, borderline, not_relevant... */
  outcome: string;
  rule_source?: RuleSource;
  account?: string;
  approval?: ItemAnswer;
  ignored_answer?: ItemAnswer;
  count?: number;
  delivered_count?: number;
  approved_count?: number | null;
  new_since_request?: number;
  /** SHA-256 of the content that Warden returned or wrote. The content itself is never stored. */
  content_sha256?: string;
}

/** Spec §10. Never put a value in an entry. */
export interface AuditEntry {
  ts: string;
  agent: string;
  tool: ToolName;
  question: string | null;
  purpose: string | null;
  task_id: string | null;
  /** Relevance and purpose fit per scored resource, plus the model id. null when Jev was not called. */
  jev: unknown;
  items: AuditItem[];
  approval_path: "none" | "elicitation" | "chat" | "owner";
  weak: boolean;
  status: string;
  request_id: string | null;
  note?: string;
  /**
   * the time the request expired (its expires_at). ts stays the write time, because the hash chain binds it.
   * Set on "request_expired" entries only.
   */
  expired_at?: string;
  feedback?: { id: string; attachment_count: number; total_bytes: number };

  source?: string;
  /** Message text and chat names are excluded. The explicit from filter is kept. */
  args?: AuditArgs;
  /** a rule change from the web app. `before` is absent for a new rule. */
  rule?: { action: "create" | "update" | "delete"; id: number; before?: RuleSnapshot; after?: RuleSnapshot };
  // The memory, forget, memory_note, memory_recall and memory_dedup fields belong to historical GAIA entries.
  // Warden no longer writes them. They stay so that old entries still display and the hash chain still verifies.
  /** one memory capture. Never the content, never a redacted secret. */
  memory?: MemoryCapture;
  /** one "warden memory forget" run. Never the content, never the match text, not even its hash. */
  forget?: MemoryForget;
  /** an owner correction note. The ids and the length only, never the note. */
  memory_note?: { file_id: number; version_id: number | null; chars: number };
  /** one memory_recall call. The filters and the ids that Warden returned, never the content. */
  memory_recall?: MemoryRecallAudit;
  /** one duplicate proposal run. Counts and the model, never the text. */
  memory_dedup?: { model: string | null; items: number; pairs: number; same: number; conflict: number; unrelated: number; failed: number };
  /** a trusted upstream changed an allowlisted tool, and Warden accepted it. or the owner accepted it with check --accept. Names and schema hashes only. */
  tool_change?: ToolChange;
  /** the owner granted or revoked trust for an upstream. */
  trust?: TrustChange;
  /**
   * one external write (Drive, Calendar, Notion): the intent entry before the provider call, the result entry after it,
   * a receipt on a retry, or the owner's reconcile answer. Absent on reads and on every entry from before the write protocol.
   */
  write?: WriteAudit;
  /**
   * Who gave an owner answer on the web approval page or on a paired iPhone ("device", with the device ID as the user).
   * Only on an "owner_decision" entry from one of these two.
   * Absent on an answer of the local command and on every entry from before the web approval page.
   */
  approved_by?: { surface: "web" | "device"; user: string; device_name?: string };
  /**
   * The owner withdrew an approval before the delivery. Only on an "owner_decision" entry with the status
   * "approval_withdrawn". `items`: how many approved items changed to denied. Absent on every other entry and on old rows.
   */
  withdrawal?: { items: number };
  /** One attempt to send a request outcome. Each attempt has one entry. Only on a "webhook_delivery" entry. Never the URL, the host or the secret. */
  webhook?: WebhookDelivery;
}

/** "interrupted": the server stopped during the attempt. "abandoned": the attempt gave no result in its time, such as after a crash. */
export type WebhookOutcome = "delivered" | "http_error" | "timeout" | "network_error" | "tls_error" | "blocked_address" | "redirect_refused" | "config_unreadable" | "interrupted" | "abandoned";
export interface WebhookDelivery { event_id: string; attempt: number; outcome: WebhookOutcome; http_status?: number }

export interface TrustChange {
  upstream: ToolChange["upstream"];
  trusted: boolean;
  /** config: Warden saw the change in config.yaml. cli: warden trust revoke. */
  by: "config" | "cli" | "web";
}

export interface ToolChange {
  upstream: "granola" | "notion" | "gmail" | "superlist";
  /** the publisher origin that Warden called. Trust applies only to this origin. a manual accept holds the origin of the configured URL. */
  origin: string;
  /** The Gmail account name. Gmail pins each account on its own. */
  account?: string;
  /** Allowlisted tools whose schema changed. */
  changed: string[];
  /** SHA-256 of the name and schemas, before and after. null: the tool was not there. */
  hashes: Record<string, { before: string | null; after: string | null }>;
  /** New tools outside the allowlist. They stay hidden. */
  hidden_new: string[];
  /** Set when there were more than 50 new hidden tools. hidden_new then holds the first 50. */
  hidden_new_total?: number;
  /** Empty on an automatic accept, except for Granola: a missing tool then fails closed for the Warden tools that need it. a manual accept lists them. */
  missing: string[];
  /** false for a manual accept (`check --accept`). */
  auto_accepted: boolean;
}

export interface MemoryRecallAudit {
  project: string | null;
  source: string | null;
  /** The length of the query text. The text can hold a private fact, so the entry does not keep it. */
  query_chars: number;
  include_history: boolean;
  include_deleted: boolean;
  limit: number;
  /** How many items Warden returned, and their item and version ids. */
  returned: number;
  item_ids: number[];
  version_ids: number[];
  /** Other items whose claim a duplicate or conflict proposal showed. */
  linked_item_ids?: number[];
  /** Set when the permission hook refused the call. */
  denied?: string;
}

export interface MemoryForget {
  /** resume: the owner lifted a path rule. */
  action: "redact" | "delete" | "resume";
  /** The owner's reason. Required. */
  reason: string;
  by: Array<"id" | "path" | "literal" | "regex">;
  path: string | null;
  version_ids: number[];
  file_ids: number[];
  versions: number;
  matches: number;
  /** the kinds of the suppression rules that the run added. */
  suppressions?: Array<"path" | "content" | "match">;
  /** B2: the owner notes that the run redacted or deleted. Ids only, never the note text. */
  note_ids?: number[];
}

export interface MemoryCapture {
  event: "add" | "edit" | "delete";
  /** everything that a tool wrote about the owner is "memory". */
  category: "memory";
  /** The agent that owns the memory. Always present. */
  tool: "claude-code" | "codex" | "grok-build";
  kind: "rules" | "notes" | "session";
  index: boolean;
  root: string;
  /** Home-relative. */
  path: string;
  project: string | null;
  /** the stable machine id. Entries from before this fix hold the host name. */
  machine: string;
  /** the host name at capture time. */
  machine_label?: string;
  version: number;
  capture_method: "file" | "sqlite" | "session";
  /** HMAC-SHA256 of the stored content under the local memory key. No size: see MemoryStore.append. */
  content_hmac: string | null;
  file_mtime: string | null;
  redactions: Array<{ type: string; count: number }>;
}

export interface RuleSnapshot {
  agent: string;
  resource: string;
  operation: string;
  decision: "allow" | "ask" | "deny";
  source: "owner" | "grant";
  note: string | null;
}

export interface AuditRow { seq: number; hash: string; entry: AuditEntry }
export interface AuditFilter {
  agent?: string;
  tool?: string;
  status?: string;
  source?: string;
  requestId?: string;
  fromTs?: string;
  toTs?: string;
}
export interface AuditPageOptions {
  beforeSeq?: number;
  /** A lower bound: only entries with a sequence above it. With beforeSeq, it bounds the rows that a filtered page reads. */
  afterSeq?: number;
  limit: number;
  filter?: AuditFilter;
}
export interface AuditVerifyOptions {
  fromSeq?: number;
  batch?: number;
  /** The last sequence to verify. Default: the head. A caller verifies a long chain in slices with it. */
  toSeq?: number;
}
export interface AuditVerification { ok: boolean; brokenAt?: number; lastVerifiedSeq: number }

export interface AuditLog {
  append(entry: AuditEntry): { seq: number; hash: string };
  verify(): { ok: boolean; brokenAt?: number };
  verify(options: AuditVerifyOptions): AuditVerification;
  head(): { seq: number; hash: string };
  get(seq: number): AuditRow | undefined;
  page(options: AuditPageOptions): AuditRow[];
  /** The agent names of the entries in a bounded sequence window, sorted. It reads no entry outside the window. */
  agents(window: { afterSeq: number; beforeSeq?: number }): string[];
  tail(n: number): Array<{ seq: number; hash: string; entry: AuditEntry }>;
  /**
   * True when the log has an owner answer for the request. `since`: the earliest time of the answer, or "" for each time.
   * Optional: without it, an entry keeps the path of its own call.
   */
  ownerDecided?(requestId: string, since: string): boolean;
}

/**
 * What the checkpoint check (src/application/audit-chain.ts) reads from an audit log (review R-MIN-4). It is apart from
 * AuditLog, so an AuditLog implementation for another consumer needs no hashAt(). SqliteAuditLog implements both.
 */
export interface AuditCheckpointReader {
  verify(options: AuditVerifyOptions): AuditVerification;
  /** The stored hash of the row at `seq`, or undefined when the row is absent. It does not decode the entry. */
  hashAt(seq: number): string | undefined;
}

const GENESIS = "0".repeat(64);

export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = Object.create(null);
      for (const k of Object.keys(v as object).sort()) {
        const x = (v as Record<string, unknown>)[k];
        if (x !== undefined) out[k] = norm(x);
      }
      return out;
    }
    return v;
  };
  const json = JSON.stringify(norm(value));
  if (json === undefined) throw new Error("The audit entry must be JSON data");
  return json;
}

/** It runs inside the closing transaction of a call, so it must use the index audit_owner_decision (migration 005). */
export const OWNER_DECIDED_SQL = `SELECT 1 FROM audit WHERE ${OWNER_DECISION_REQUEST} = ? AND ts >= ? LIMIT 1`;

const hashOf = (prevHash: string, entryJson: string) =>
  createHash("sha256").update(prevHash).update(entryJson).digest("hex");

export class SqliteAuditLog implements AuditLog, AuditCheckpointReader {
  constructor(private readonly db: SqlDatabase) {}

  append(entry: AuditEntry): { seq: number; hash: string } {
    return this.db.transaction(() => {
      const last = statement(this.db, "SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1").get() as
        | { seq: number; hash: string }
        | undefined;
      const prev = last?.hash ?? GENESIS;
      const json = canonicalJson(entry);
      const hash = hashOf(prev, json);
      const seq = (last?.seq ?? 0) + 1;
      statement(this.db, "INSERT INTO audit (seq, ts, entry, prev_hash, hash) VALUES (?, ?, ?, ?, ?)").run(seq, entry.ts, json, prev, hash);
      return { seq, hash };
    }).immediate();
  }

  /** The empty chain has sequence zero and the genesis hash. */
  head(): { seq: number; hash: string } {
    return statement(this.db, "SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1").get() as
      { seq: number; hash: string } | undefined ?? { seq: 0, hash: GENESIS };
  }

  get(seq: number): AuditRow | undefined {
    positiveInteger(seq, "sequence");
    const row = statement(this.db, "SELECT seq, hash, entry FROM audit WHERE seq = ?").get(seq) as StoredAuditRow | undefined;
    return row && decodeRow(row);
  }

  hashAt(seq: number): string | undefined {
    positiveInteger(seq, "sequence");
    return (statement(this.db, "SELECT hash FROM audit WHERE seq = ?").get(seq) as { hash: string } | undefined)?.hash;
  }

  ownerDecided(requestId: string, since: string): boolean {
    return statement(this.db, OWNER_DECIDED_SQL).get(requestId, since) !== undefined;
  }

  /** Newest first. Pass the last sequence as beforeSeq for the next page. Time bounds are inclusive. */
  page({ beforeSeq, afterSeq, limit, filter = {} }: AuditPageOptions): AuditRow[] {
    positiveInteger(limit, "page limit", 10_000);
    if (beforeSeq !== undefined) positiveInteger(beforeSeq, "cursor");
    if (afterSeq !== undefined) nonNegativeInteger(afterSeq, "lower bound");
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (beforeSeq !== undefined) { where.push("seq < ?"); params.push(beforeSeq); }
    if (afterSeq !== undefined) { where.push("seq > ?"); params.push(afterSeq); }
    for (const [key, path] of [["agent", "agent"], ["tool", "tool"], ["status", "status"],
      ["source", "source"], ["requestId", "request_id"]] as const) {
      if (filter[key] !== undefined) {
        where.push(`json_extract(entry, '$.${path}') = ?`);
        params.push(filter[key]);
      }
    }
    if (filter.fromTs !== undefined) { where.push("ts >= ?"); params.push(filter.fromTs); }
    if (filter.toTs !== undefined) { where.push("ts <= ?"); params.push(filter.toTs); }
    const rows = statement(this.db, `SELECT seq, hash, entry FROM audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY seq DESC LIMIT ?`).all(...params, limit) as StoredAuditRow[];
    return rows.map(decodeRow);
  }

  agents({ afterSeq, beforeSeq }: { afterSeq: number; beforeSeq?: number }): string[] {
    nonNegativeInteger(afterSeq, "lower bound");
    if (beforeSeq !== undefined) positiveInteger(beforeSeq, "cursor");
    const rows = statement(this.db, `SELECT DISTINCT json_extract(entry, '$.agent') AS agent FROM audit
      WHERE seq > ? AND seq < ? ORDER BY agent`).all(afterSeq, beforeSeq ?? Number.MAX_SAFE_INTEGER) as Array<{ agent: unknown }>;
    return rows.map((row) => row.agent).filter((agent): agent is string => typeof agent === "string");
  }

  verify(): { ok: boolean; brokenAt?: number };
  verify(options: AuditVerifyOptions): AuditVerification;
  verify(options?: AuditVerifyOptions): { ok: boolean; brokenAt?: number } | AuditVerification {
    const from = options?.fromSeq ?? 1;
    const batch = options?.batch ?? 1000;
    positiveInteger(from, "start sequence");
    positiveInteger(batch, "verification batch", 10_000);
    if (options?.toSeq !== undefined) positiveInteger(options.toSeq, "end sequence");
    // One read snapshot keeps the head and all batches consistent across connections.
    const result = this.db.transaction((): AuditVerification => {
      let prev = GENESIS;
      let lastVerifiedSeq = from - 1;
      if (from > 1) {
        // Suffix verification trusts the prefix. It does not authenticate an external checkpoint.
        const anchor = statement(this.db, "SELECT hash FROM audit WHERE seq = ?").get(from - 1) as { hash: string } | undefined;
        if (!anchor) return { ok: false, brokenAt: from - 1, lastVerifiedSeq: 0 };
        prev = anchor.hash;
      }
      const head = Math.min(this.head().seq, options?.toSeq ?? Number.MAX_SAFE_INTEGER);
      while (lastVerifiedSeq < head) {
        const rows = statement(this.db, `SELECT seq, ts, entry, prev_hash, hash FROM audit
          WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?`).all(lastVerifiedSeq, head, batch) as VerifyRow[];
        // No row in the range: the entries up to the end are gone. That is a break, and the loop must stop.
        if (!rows.length) return { ok: false, brokenAt: lastVerifiedSeq + 1, lastVerifiedSeq };
        for (const r of rows) {
          const broken = (): AuditVerification => ({ ok: false, brokenAt: r.seq, lastVerifiedSeq });
          if (r.seq !== lastVerifiedSeq + 1 || r.prev_hash !== prev || hashOf(prev, r.entry) !== r.hash) return broken();
          try { if ((JSON.parse(r.entry) as AuditEntry).ts !== r.ts) return broken(); }
          catch { return broken(); }
          prev = r.hash;
          lastVerifiedSeq = r.seq;
        }
      }
      return { ok: true, lastVerifiedSeq };
    })();
    if (options !== undefined) return result;
    return result.ok ? { ok: true } : { ok: false, brokenAt: result.brokenAt };
  }

  /** Oldest first so a busy writer cannot push unread entries out of the next batch. */
  after(seq: number, limit: number): AuditRow[] {
    nonNegativeInteger(seq, "lower bound");
    positiveInteger(limit, "page limit", 10_000);
    const rows = statement(this.db, "SELECT seq, hash, entry FROM audit WHERE seq > ? ORDER BY seq LIMIT ?")
      .all(seq, limit) as StoredAuditRow[];
    return rows.map(decodeRow);
  }

  tail(n: number): Array<{ seq: number; hash: string; entry: AuditEntry }> {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("The audit count must be a non-negative integer");
    const rows = statement(this.db, "SELECT seq, hash, entry FROM audit ORDER BY seq DESC LIMIT ?").all(n) as Array<{
      seq: number;
      hash: string;
      entry: string;
    }>;
    return rows.reverse().map((r) => ({ seq: r.seq, hash: r.hash, entry: JSON.parse(r.entry) as AuditEntry }));
  }
}

interface StoredAuditRow { seq: number; hash: string; entry: string }
interface VerifyRow extends StoredAuditRow { ts: string; prev_hash: string }
const decodeRow = (r: StoredAuditRow): AuditRow => ({ seq: r.seq, hash: r.hash, entry: JSON.parse(r.entry) as AuditEntry });

function nonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`The audit ${name} must be a non-negative integer`);
}

function positiveInteger(value: number, name: string, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`The audit ${name} must be an integer from 1 to ${max}`);
}
