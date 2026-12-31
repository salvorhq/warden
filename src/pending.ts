import { statement } from "./store/sqlite/statements.js";
import type { SqlDatabase } from "./ports/sql.js";
import { randomBytes } from "node:crypto";
import type { ApprovalMode } from "./agents.js";
import type { AuditLog } from "./audit.js";
import { INTENT_RECONCILE_AGE_MS } from "./executions.js";
import type { ApprovalItem, ItemAnswer } from "./types.js";

/** "approved_always" stays valid for old rows. No code writes it. */
export type ItemState = "pending" | "approved_once" | "approved_always" | "denied" | "expired" | "delivered";

export interface PendingItemRow {
  resource: string;
  description: string;
  reason: string;
  state: ItemState;
  /** Legacy message requests retain the request-time count. V2 query and vault items use null. */
  count: number | null;
}

export interface PendingRequest {
  id: string;
  agent: string;
  approval_mode: ApprovalMode;
  question: string | null;
  purpose: string;
  task_id: string | null;
  created_at: string;
  expires_at: string;
  /**
   * What the connector stored with the request. The store does not read it. A row from before the envelope has `connector: null`
   * and the old JSON as its payload. A vault request has no payload.
   */
  payload: PendingPayload | null;
  /** The connection counter at the start of the call that made this request (self-hosted: connectionMark). Absent: an old row, hosted Warden or a vault request. */
  connections?: string;
  items: PendingItemRow[];
}

/** The pending payload as the store keeps it. `connector` is null for a row from before the envelope. */
export interface PendingPayload {
  connector: string | null;
  version: number | null;
  payload: unknown;
  /** true: the row holds content that must not stay (PayloadCodec.finished). The row says it, so it needs no registered connector. */
  temporary?: true;
  /** Minutes from the approval to the expiry. Absent: an approval keeps the expiry of the request. */
  approvedMinutes?: number;
}

/** New rows keep the payload in this envelope, in the `operation` column. Old rows hold the connector's JSON with no envelope. */
const ENVELOPE = "warden_payload";
/**
 * The payload that replaces the stored one when the request is finished: no content, only what the audit log and the
 * protection against a second execution need. The connector writes it with the request (PayloadCodec.finished). A row that has this
 * field still holds content. The order of the fields has no meaning: a host can store the JSON again, with a field of its own.
 */
const DONE = "done";
/** The connector of a row whose stored text is not valid JSON. No connector has this ID, so nobody can run the request, and the owner can only deny it. */
export const UNREADABLE = "unreadable";
/** The stored fields. undefined: the text is not valid JSON. */
function parseStored(json: string): Record<string, unknown> | null | undefined {
  try { return JSON.parse(json) as Record<string, unknown> | null; } catch { return undefined; }
}
/** SQL: the rows with the mark, and the rows that are not valid JSON. PendingStore.holding also finds a row that lost its mark. */
const HOLDS_CONTENT = `CASE WHEN json_valid(operation) THEN json_extract(operation, '$.${ENVELOPE}') = 1 AND json_type(operation, '$.${DONE}') IS NOT NULL ELSE operation <> '' END`;
const marksContent = (value: Record<string, unknown> | null): boolean => value?.[ENVELOPE] === 1 && Object.hasOwn(value, DONE);
/** The caller is in the transaction that closes the request, so this error also takes the change of the state back. */
const contentStays = () => new Error("Warden could not remove the content of a finished request.");

function readPayload(json: string | null): PendingPayload | null {
  if (!json) return null;
  const value = parseStored(json);
  // Not null and not a row without a connector: a vault request or an old row would then take it.
  if (value === undefined) return { connector: UNREADABLE, version: null, payload: null, temporary: true };
  if (value && typeof value === "object" && value[ENVELOPE] === 1 && typeof value.connector === "string") {
    return { connector: value.connector, version: typeof value.version === "number" ? value.version : null, payload: value.payload ?? null,
      ...(marksContent(value) ? { temporary: true as const } : {}),
      ...(typeof value.approved_minutes === "number" ? { approvedMinutes: value.approved_minutes } : {}) };
  }
  return { connector: null, version: null, payload: value };
}

/**
 * A connector's rule for the content of its finished requests (PayloadCodec.clear). The store does not read a payload, so it asks
 * the connector. One rule and one meaning of "finished" serve all connectors. Only what stays is different.
 */
export interface ClearRule {
  /**
   * What stays of the payload. The answer has `cleared: true`, so the store does not clear it again and no give-back opens it.
   * It must not throw, also for a payload that the connector cannot read.
   */
  clear(payload: unknown): { cleared: true };
  /** False for a request whose content stays, such as a read. Absent: each request of the connector is covered, but no row from before the envelope. */
  covers?(stored: PendingPayload): boolean;
  /** The question that takes the place of the stored one. Absent: the stored question has no content, so it stays. */
  question?(payload: unknown): string;
  /**
   * The purpose and the task ID, which the agent writes. "clear": they go with the content, and no audit entry of this connector
   * ever has them. "keep": they stay in the request and in the audit log.
   */
  agentText: "clear" | "keep";
}
const isCleared = (stored: PendingPayload | null): boolean => (stored?.payload as { cleared?: unknown } | null | undefined)?.cleared === true;

/** The counter sits next to the payload in the envelope, so the connector never sees it. */
function readConnections(json: string | null): string | undefined {
  const value = json ? parseStored(json) : null;
  return value?.[ENVELOPE] === 1 && typeof value.connections === "string" ? value.connections : undefined;
}

/** `native_approval` is a column of an old release. It has no effect. */
type StoredRequest = Omit<PendingRequest, "items" | "payload" | "connections"> & { native_approval: number; operation: string | null };

/** what a request is now, for the web pages. Read only: it never applies expiry. */
export type RequestWaitState = "waiting" | "expired" | "settled";

const OPEN_STATES = ["pending", "approved_once", "approved_always"] as const;

/** `connections` is no content, so it stays when the content goes. */
const envelopeOf = (p: { connector: string; version: number | null; payload: unknown; finished?: unknown; approvedMinutes?: number | undefined }, connections?: string): string =>
  JSON.stringify({ [ENVELOPE]: 1, ...(p.finished === undefined ? {} : { [DONE]: p.finished }), connector: p.connector, version: p.version, payload: p.payload,
    ...(connections !== undefined ? { connections } : {}), ...(p.approvedMinutes !== undefined ? { approved_minutes: p.approvedMinutes } : {}) });

const STATE_FOR: Record<ItemAnswer, ItemState> = {
  allow_once: "approved_once",
  deny: "denied",
};

/** The columns that say if a row holds content. */
type ContentRow = Pick<StoredRequest, "operation" | "purpose" | "task_id">;

/** The content-free form of a payload, for a request that is over. null: the connector cannot read the payload, so all of it goes. */
export type PayloadCleaner = (version: number | null, payload: unknown) => unknown;

export class PendingStore {
  /** The connectors whose content must not stay after the end of a request, by their ID. */
  private readonly clears = new Map<string, { connector: string; version: number; rule: ClearRule }>();
  /** By connector. The lifecycle registers one for a connector whose content goes when its last item closes (PayloadCodec.clean). */
  private readonly cleaners = new Map<string, PayloadCleaner>();
  /** By connector: the finished payload of a row that lost its mark (DONE). */
  private readonly finishers = new Map<string, PayloadCleaner>();

  constructor(
    private readonly db: SqlDatabase,
    private readonly now: () => Date = () => new Date(),
    /** when set, each expiry that this store applies writes one audit entry in the same transaction. */
    private readonly audit: Pick<AuditLog, "append"> | null = null,
  ) {}

  /** The lifecycle calls it for each connector that has PayloadCodec.clear. The store itself knows no connector. */
  clearWith(connector: string, version: number, rule: ClearRule): void { this.clears.set(connector, { connector, version, rule }); }

  /**
   * For a connector whose rows all have the mark (DONE): a row without the mark still loses its content. The answer for a finished
   * payload must be the same payload, and it must not throw. It needs no registered connector.
   */
  finishWith(connector: string, finisher: PayloadCleaner): void { this.finishers.set(connector, finisher); }

  /** The JSON that must replace the stored one when the request is finished. null: the row holds no content of this kind. */
  private finishedForm(row: ContentRow): string | null {
    if (!row.operation) return null;
    const value = parseStored(row.operation);
    // Text that is not valid JSON counts as content: nobody can say what it holds. Nothing of it stays.
    if (value === undefined) return envelopeOf({ connector: UNREADABLE, version: null, payload: null });
    if (marksContent(value)) {
      const { [DONE]: done, ...envelope } = value!;
      return JSON.stringify({ ...envelope, payload: done });
    }
    const finisher = value?.[ENVELOPE] === 1 && typeof value.connector === "string" ? this.finishers.get(value.connector) : undefined;
    if (!finisher) return null;
    const finished = JSON.stringify({ ...value, payload: finisher(typeof value!.version === "number" ? value!.version : null, value!.payload ?? null) });
    return finished === JSON.stringify(value) && row.purpose === "" && row.task_id === null ? null : finished;
  }

  /** The requests that hold content of this kind. `prefix`: only those with an item of this scheme. */
  private holding(prefix?: string): Array<{ id: string }> {
    const ids = [...this.finishers.keys()];
    const rows = statement(this.db, `SELECT id, operation, purpose, task_id FROM pending_requests
      WHERE (${HOLDS_CONTENT} OR CASE WHEN json_valid(operation) THEN json_extract(operation, '$.connector') IN (${ids.map(() => "?").join(",")}) END)
      ${prefix === undefined ? "" : "AND EXISTS (SELECT 1 FROM pending_items WHERE request_id = pending_requests.id AND substr(resource, 1, ?) = ?)"}`)
      .all(...ids, ...(prefix === undefined ? [] : [prefix.length, prefix])) as Array<ContentRow & { id: string }>;
    return rows.filter((row) => this.finishedForm(row) !== null);
  }

  /** The rule for a stored payload, or undefined: its content stays. A row from before the envelope names no connector, so only a rule with `covers` can take it. */
  private clearRuleOf(stored: PendingPayload | null): { connector: string; version: number; rule: ClearRule } | undefined {
    if (!stored) return undefined;
    if (stored.connector === null) return [...this.clears.values()].find(({ rule }) => rule.covers?.(stored));
    const found = this.clears.get(stored.connector);
    return found && (found.rule.covers?.(stored) ?? true) ? found : undefined;
  }

  /**
   * Clears the content of a finished request. A connector has one of two ways to say what stays:
   * PayloadCodec.finished gave the metadata with the request, and it replaces the payload. The purpose and the task ID go too (clearContent).
   * PayloadCodec.clear makes it from the stored payload now, and its rule says what becomes of the question, the purpose and the task ID.
   * A request is finished when no item is open and no provider call of it can be in progress. An approved request that did not
   * run yet keeps its payload, and so does one that got its approval back (failed_before_send). An intent without a result counts
   * as in progress for 10 minutes, as for the reconcile command.
   * With PayloadCodec.clear, a claimed item with no record of its call, such as one from an older version, keeps its payload until
   * the request expires. With PayloadCodec.finished it does not: a read has no such record, and its content goes with the delivery.
   * Every change of a state calls it in the same transaction. Returns true when it changed the row, and false when the content may
   * stay for now or is gone already. It throws when the content must go and is still there, also when the database reports no error.
   */
  clearFinished(id: string): boolean {
    return this.db.transaction(() => {
      const row = statement(this.db, "SELECT operation, purpose, task_id, expires_at FROM pending_requests WHERE id = ?").get(id) as (ContentRow & { expires_at: string }) | undefined;
      const stored = readPayload(row?.operation ?? null);
      if (!row || !stored) return false;
      // The mark comes first: a payload that says it is cleared can still have content next to it.
      const held = this.finishedForm(row) !== null;
      if (!held && isCleared(stored)) return false;
      const found = held ? undefined : this.clearRuleOf(stored);
      if (!held && !found) return false;
      const states = (statement(this.db, "SELECT state FROM pending_items WHERE request_id = ?").all(id) as Array<{ state: ItemState }>).map((item) => item.state);
      if (states.some((state) => (OPEN_STATES as readonly string[]).includes(state))) return false;
      const running = new Date(this.now().getTime() - INTENT_RECONCILE_AGE_MS).toISOString();
      if (statement(this.db, "SELECT 1 FROM write_executions WHERE request_id = ? AND state = 'intent' AND updated_at > ?").get(id, running)) return false;
      if (!found) return this.clearContent(id);
      if (states.includes("delivered") && this.now().toISOString() < row.expires_at &&
        !statement(this.db, "SELECT 1 FROM write_executions WHERE request_id = ? AND state <> 'failed_before_send'").get(id)) return false;
      const { rule } = found;
      const operation = envelopeOf({ connector: found.connector, version: stored.version ?? found.version, payload: rule.clear(stored.payload) }, readConnections(row.operation));
      if (statement(this.db, "UPDATE pending_requests SET operation = ? WHERE id = ?").run(operation, id).changes !== 1) throw contentStays();
      if (rule.question) statement(this.db, "UPDATE pending_requests SET question = ? WHERE id = ?").run(rule.question(stored.payload), id);
      if (rule.agentText === "clear") statement(this.db, "UPDATE pending_requests SET purpose = '', task_id = NULL WHERE id = ?").run(id);
      return true;
    }).immediate();
  }

  /**
   * Applies each due expiry and clears each finished request, for the connectors with PayloadCodec.clear. So the content of an
   * expired request does not wait for somebody to read it. The server calls it at its start and every few minutes.
   */
  sweepFinished(): number {
    if (!this.clears.size) return 0;
    let cleared = 0;
    const rows = statement(this.db, `SELECT id FROM pending_requests WHERE CASE WHEN json_valid(operation) THEN json_extract(operation, '$.payload.cleared') IS NULL END
      AND (expires_at <= ? OR id NOT IN (SELECT request_id FROM pending_items WHERE state IN ('pending','approved_once','approved_always')))`)
      .all(this.now().toISOString()) as Array<{ id: string }>;
    this.each(rows, (id) => {
      const row = statement(this.db, "SELECT operation, expires_at FROM pending_requests WHERE id = ?").get(id) as { operation: string; expires_at: string };
      // A request whose content stays, such as one of another connector, needs no write lock.
      if (!this.clearRuleOf(readPayload(row.operation))) return;
      // The expiry clears the row too. A finished row from before this rule, or after a crash, has no open item.
      if (this.now().toISOString() >= row.expires_at) this.get(id);
      this.clearFinished(id);
      if (isCleared(this.peek(id)?.payload ?? null)) cleared++;
    });
    return cleared;
  }

  /** One request that fails must not keep the content of the others. The first error goes up after the last request. */
  private each(rows: ReadonlyArray<{ id: string }>, work: (id: string) => void): void {
    const errors: unknown[] = [];
    for (const { id } of rows) try { work(id); } catch (error) { errors.push(error); }
    if (errors.length) throw errors[0];
  }

  create(
    input: {
      approvalMode?: ApprovalMode; agent: string; question: string | null; purpose: string; taskId: string | null;
      items: ApprovalItem[];
      /** The connector's payload. The store keeps it as JSON and never reads it. A vault request has none. */
      payload?: { connector: string; version: number; payload: unknown; finished?: unknown; approvedMinutes?: number | undefined } | null;
      connections?: string;
      /** The request is not older than this time, also when the clock is behind it. The expiry still counts from the clock. */
      notBefore?: string;
    },
    ttlHours: number,
  ): PendingRequest {
    if (!Number.isFinite(ttlHours) || ttlHours <= 0) throw new Error("The approval TTL must be positive");
    if (input.approvalMode && !["client", "owner"].includes(input.approvalMode)) throw new Error("Invalid approval mode");
    const id = `req_${randomBytes(9).toString("base64url")}`;
    const now = this.now();
    const created = new Date(Math.max(now.getTime(), input.notBefore === undefined ? 0 : Date.parse(input.notBefore) || 0));
    const expires = new Date(now.getTime() + ttlHours * 3_600_000);
    this.db.transaction(() => {
      statement(this.db, "INSERT INTO pending_requests (id, agent, approval_mode, question, purpose, task_id, created_at, expires_at, operation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, input.agent, input.approvalMode ?? "client",
          input.question, input.purpose, input.taskId, created.toISOString(), expires.toISOString(),
          input.payload ? envelopeOf(input.payload, input.connections) : null);
      const stmt = statement(this.db,
        "INSERT INTO pending_items (request_id, resource, description, reason, state, count) VALUES (?, ?, ?, ?, 'pending', ?)",
      );
      for (const item of input.items) stmt.run(id, item.uri, item.description, item.reason, item.count ?? null);
    })();
    return this.get(id)!;
  }

  /** Clears the content of each request of this connector when no item of it can be used any more, in the transaction of that change. */
  cleanWith(connector: string, cleaner: PayloadCleaner): void { this.cleaners.set(connector, cleaner); }

  /** Call it in the transaction that changed an item. */
  private clean(id: string): void {
    if (!this.cleaners.size) return;
    const row = statement(this.db, "SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string | null } | undefined;
    const stored = readPayload(row?.operation ?? null);
    const cleaner = stored?.connector ? this.cleaners.get(stored.connector) : undefined;
    if (!cleaner || statement(this.db, "SELECT 1 FROM pending_items WHERE request_id = ? AND state IN ('pending','approved_once','approved_always')").get(id)) return;
    const payload = cleaner(stored!.version, stored!.payload);
    const operation = envelopeOf({ connector: stored!.connector!, version: stored!.version, payload }, readConnections(row!.operation));
    if (statement(this.db, "UPDATE pending_requests SET operation = ? WHERE id = ?").run(operation, id).changes !== 1) throw contentStays();
  }

  /** Applies each due expiry of one connector now. Expiry is lazy, so without this call the content of a forgotten request stays. */
  expireDue(connector: string): number {
    const rows = statement(this.db, `SELECT r.* FROM pending_requests r WHERE r.expires_at <= ? AND r.operation IS NOT NULL
      AND r.id IN (SELECT request_id FROM pending_items WHERE state IN ('pending','approved_once','approved_always'))`).all(this.now().toISOString()) as StoredRequest[];
    const due = rows.filter((row) => readPayload(row.operation)?.connector === connector);
    return due.filter((row) => this.expire(row.id)).length;
  }

  /** The requests of this connector with an item that waits or that is approved and not delivered. It applies no expiry. */
  listOpen(connector: string): PendingRequest[] {
    const rows = statement(this.db, `SELECT r.* FROM pending_requests r WHERE r.operation IS NOT NULL
      AND r.id IN (SELECT request_id FROM pending_items WHERE state IN ('pending','approved_once','approved_always')) ORDER BY r.created_at, r.rowid`).all() as StoredRequest[];
    return rows.filter((row) => readPayload(row.operation)?.connector === connector).map((row) => this.readRequest(row, false));
  }
  /** true: a request of this connector is still open, or its expiry is not applied yet. */
  hasOpen(connector: string): boolean { return this.listOpen(connector).length > 0; }

  /** The items that wait for an answer, as stored. Read only: it applies no expiry. A waiting call reads it often. */
  waitingItems(id: string): string[] {
    return (statement(this.db, "SELECT resource FROM pending_items WHERE request_id = ? AND state = 'pending'").all(id) as Array<{ resource: string }>)
      .map((row) => row.resource);
  }

  /** Every request with an item that waits, whatever the approval mode of its agent was. */
  listOwner({ readOnly = false }: { readOnly?: boolean } = {}): PendingRequest[] {
    // Include approved items too: this method has always applied their expiry.
    const rows = statement(this.db, `SELECT r.* FROM pending_requests r
      WHERE r.id IN (SELECT request_id FROM pending_items WHERE state IN ('pending','approved_once','approved_always'))
      ORDER BY r.created_at, r.id`).all() as StoredRequest[];
    const now = readOnly ? this.now().toISOString() : null;
    return rows.filter((r) => !now || r.expires_at > now)
      .map((r) => this.readRequest(r, !readOnly)).filter((r) => r.items.some((i) => i.state === "pending"));
  }

  /** The requests of one agent and one connector that nobody answered yet, the oldest first. Read only: it leaves out a due request. */
  listWaiting(agent: string, connector: string): PendingRequest[] {
    const rows = statement(this.db, `SELECT * FROM pending_requests WHERE agent = ? AND expires_at > ?
      AND id IN (SELECT request_id FROM pending_items WHERE state = 'pending') ORDER BY created_at, rowid`).all(agent, this.now().toISOString()) as StoredRequest[];
    return rows.map((row) => this.readRequest(row, false))
      .filter((request) => request.payload?.connector === connector && request.items.every((item) => item.state === "pending"));
  }

  /**
   * The requests with an approved item that was not delivered yet, and no item that still waits.
   * The owner can withdraw such an approval. It applies a due expiry, as listOwner does.
   */
  listOwnerApproved(): PendingRequest[] {
    const rows = statement(this.db, `SELECT r.* FROM pending_requests r
      WHERE r.id IN (SELECT request_id FROM pending_items WHERE state IN ('approved_once','approved_always'))
      ORDER BY r.created_at, r.id`).all() as StoredRequest[];
    return rows.map((r) => this.readRequest(r))
      .filter((r) => r.items.some((i) => i.state === "approved_once" || i.state === "approved_always") && !r.items.some((i) => i.state === "pending"));
  }

  /** Applies expiry before it returns the request. */
  get(id: string): PendingRequest | undefined {
    const req = statement(this.db, "SELECT * FROM pending_requests WHERE id = ?").get(id) as StoredRequest | undefined;
    return req && this.readRequest(req);
  }

  /**
   * Read only (the hosted approval display, review round 1, M8): the request as stored. It applies no expiry, changes no
   * row and writes no audit entry. A caller must check expires_at itself.
   */
  peek(id: string): PendingRequest | undefined {
    const req = statement(this.db, "SELECT * FROM pending_requests WHERE id = ?").get(id) as StoredRequest | undefined;
    return req && this.readRequest(req, false);
  }

  private readRequest(req: StoredRequest, applyExpiry = true): PendingRequest {
    // An expiry can clear the payload, and another process can set a later deadline with an approval. So the answer has the row as it is after it.
    if (applyExpiry && this.now().toISOString() >= req.expires_at) {
      this.expire(req.id);
      req = statement(this.db, "SELECT * FROM pending_requests WHERE id = ?").get(req.id) as StoredRequest;
    }
    const items = statement(this.db, "SELECT resource, description, reason, state, count FROM pending_items WHERE request_id = ? ORDER BY rowid")
      .all(req.id) as PendingItemRow[];
    const { native_approval: _native, operation, ...stored } = req;
    const connections = readConnections(operation);
    const payload = readPayload(operation);
    // The row lost its mark, but its content is temporary all the same.
    if (payload && this.finishedForm(req) !== null) payload.temporary = true;
    return { ...stored, payload, ...(connections !== undefined ? { connections } : {}), items };
  }

  /**
   * expire the open items, and write one "request_expired" audit entry for them. The update and the entry share one
   * transaction: when the audit append fails, the expiry rolls back and the error goes up (fail closed). Only the call that
   * changes the items writes the entry, so an expiry is written once.
   * ts is the write time. expired_at holds the time the request expired.
   * The entry has no purpose and no task ID when the connector clears them (ClearRule.agentText, or PayloadCodec.finished). auditEntry in the lifecycle has the same rule.
   * It reads the deadline again in the transaction: another process can approve the request after the read of the caller, and an
   * approval can set a later deadline (approvedMinutes). Returns true when the request expired now.
   */
  private expire(id: string): boolean {
    return this.db.transaction(() => {
      const req = statement(this.db, "SELECT * FROM pending_requests WHERE id = ?").get(id) as StoredRequest | undefined;
      if (!req || this.now().toISOString() < req.expires_at) return false;
      const open = statement(this.db, `SELECT resource FROM pending_items WHERE request_id = ? AND state IN (${OPEN_STATES.map(() => "?").join(",")}) ORDER BY rowid`)
        .all(req.id, ...OPEN_STATES) as Array<{ resource: string }>;
      if (!open.length) return false;
      statement(this.db, "UPDATE pending_items SET state = 'expired' WHERE request_id = ? AND state IN ('pending','approved_once','approved_always')").run(req.id);
      const cleared = this.finishedForm(req) !== null || this.clearRuleOf(readPayload(req.operation))?.rule.agentText === "clear";
      this.clean(req.id);
      this.audit?.append({
        ts: this.now().toISOString(), agent: req.agent, tool: "request_expired", question: null, purpose: cleared ? null : req.purpose, task_id: cleared ? null : req.task_id,
        jev: null, approval_path: "none", weak: false, status: "expired", request_id: req.id, expired_at: req.expires_at,
        note: `Expired at ${req.expires_at}`,
        items: open.map(({ resource }) => ({ resource, rule: "approval expiry", decision: "ask" as const, outcome: "expired" })),
      });
      this.clearFinished(req.id);
      return true;
    }).immediate();
  }

  /**
   * Replaces the content of a request with its metadata (PayloadCodec.finished), whatever its state. The items keep their state, and the
   * write commands do not change. It throws when the row does not hold exactly the finished payload, or still has a text, after it.
   */
  private clearContent(id: string): boolean {
    const read = () => statement(this.db, "SELECT operation, purpose, task_id, question FROM pending_requests WHERE id = ?").get(id) as (ContentRow & { question: string | null }) | undefined;
    const row = read();
    const finished = row ? this.finishedForm(row) : null;
    if (finished === null) return false;
    // The agent writes the purpose and the task ID, so they can repeat the content and go with it.
    const { changes } = statement(this.db, "UPDATE pending_requests SET operation = ?, purpose = '', task_id = NULL WHERE id = ?").run(finished, id);
    // Without the payload, no connector can say which other text holds content. So the question and the words of the items go too.
    const unreadable = parseStored(row!.operation!) === undefined;
    if (unreadable) {
      statement(this.db, "UPDATE pending_requests SET question = NULL WHERE id = ?").run(id);
      statement(this.db, "UPDATE pending_items SET description = '', reason = '' WHERE request_id = ?").run(id);
    }
    const now = read();
    if (changes !== 1 || now?.operation !== finished || now.purpose !== "" || now.task_id !== null) throw contentStays();
    if (unreadable && (now.question !== null || statement(this.db, "SELECT 1 FROM pending_items WHERE request_id = ? AND (description <> '' OR reason <> '')").get(id))) throw contentStays();
    return true;
  }

  /**
   * The same for the connectors with PayloadCodec.finished: applies a due expiry to each request that still holds content, and
   * clears the finished ones. No later call may come for such a request, so the self-hosted service runs this at the start and on a timer. A crash during a provider call is cleared here too.
   */
  sweep(): void {
    this.each(this.holding(), (id) => { if (this.get(id)) this.clearFinished(id); });
  }

  /**
   * the state of a request, read only. "waiting": an item still waits and the request has not expired.
   * "expired": the request expired with an item open, or an item expired. "settled": every item has an answer.
   * undefined: no such request. It never changes a row and never writes to the audit log.
   */
  waitState(id: string, at: Date = this.now()): RequestWaitState | undefined {
    const req = statement(this.db, "SELECT expires_at FROM pending_requests WHERE id = ?").get(id) as { expires_at: string } | undefined;
    if (!req) return undefined;
    const states = (statement(this.db, "SELECT state FROM pending_items WHERE request_id = ?").all(id) as Array<{ state: ItemState }>).map((r) => r.state);
    const due = at.toISOString() >= req.expires_at;
    if (states.includes("pending") && !due) return "waiting";
    if (states.includes("expired") || (due && states.some((s) => (OPEN_STATES as readonly string[]).includes(s)))) return "expired";
    return "settled";
  }

  /** First answer wins: only items still 'pending' change. Returns the URIs that changed. */
  answer(id: string, answers: Record<string, ItemAnswer>): string[] {
    const stmt = statement(this.db,
      "UPDATE pending_items SET state = ? WHERE request_id = ? AND resource = ? AND state = 'pending'",
    );
    return this.db.transaction(() => {
      const request = this.get(id);
      if (!request) return [];
      const changed: string[] = [];
      for (const [uri, answer] of Object.entries(answers)) {
        if (!Object.hasOwn(STATE_FOR, answer)) throw new Error("Invalid approval answer");
        if (stmt.run(STATE_FOR[answer], id, uri).changes > 0) changed.push(uri);
      }
      const minutes = request.payload?.approvedMinutes;
      if (minutes !== undefined && changed.some((uri) => answers[uri] === "allow_once")) {
        statement(this.db, "UPDATE pending_requests SET expires_at = ? WHERE id = ?").run(new Date(this.now().getTime() + minutes * 60_000).toISOString(), id);
      }
      if (changed.length) this.clean(id);
      if (changed.length) this.clearFinished(id);
      return changed;
    }).immediate();
  }

  claimDelivery(id: string, uris: string[]): string[] {
    const stmt = statement(this.db,
      "UPDATE pending_items SET state = 'delivered' WHERE request_id = ? AND resource = ? AND state IN ('approved_once','approved_always')",
    );
    return this.db.transaction(() => {
      if (!this.get(id)) return [];
      const claimed: string[] = [];
      for (const uri of uris) if (stmt.run(id, uri).changes === 1) claimed.push(uri);
      if (claimed.length) this.clean(id);
      return claimed;
    }).immediate();
  }

  /**
   * The only way to give an approval back (plan decision 6). Call it only with proof that the provider did not make the change:
   * Warden did not send the request, or the provider refused it (HTTP 429, a blocked tool).
   * A time-out or an unknown result is NOT proof. Then the claim stays. It also stays when PayloadCodec.clear cleared the payload: nothing can run.
   * `byRule`: the items that only a rule approved. The owner did not answer them, so they wait for an answer again.
   */
  cancelIfUnsent(id: string, uris: string[], byRule: readonly string[] = []): string[] {
    const stmt = statement(this.db, "UPDATE pending_items SET state = ? WHERE request_id = ? AND resource = ? AND state = 'delivered'");
    return this.db.transaction(() => {
      const request = this.get(id);
      if (!request || isCleared(request.payload)) return [];
      return uris.filter((uri) => stmt.run(byRule.includes(uri) ? "pending" : "approved_once", id, uri).changes === 1);
    }).immediate();
  }

  /**
   * The owner withdraws an approval: only an item that is approved and not claimed changes to 'denied'.
   * The update has the same guard as claimDelivery, on the same rows. So a withdrawal and a delivery cannot both win:
   * the first write changes the row, and the second one changes nothing. Returns the URIs that changed.
   */
  withdraw(id: string, uris: string[]): string[] {
    const stmt = statement(this.db,
      "UPDATE pending_items SET state = 'denied' WHERE request_id = ? AND resource = ? AND state IN ('approved_once','approved_always')",
    );
    return this.db.transaction(() => {
      if (!this.get(id)) return [];
      const changed = uris.filter((uri) => stmt.run(id, uri).changes === 1);
      if (changed.length) { this.clean(id); this.clearFinished(id); }
      return changed;
    }).immediate();
  }

  /**
   * The owner removes an integration, or connects another account: every open request on it closes. `prefix` is the scheme
   * of its resources, such as "superlist:". It reads the rows directly, so a request of a removed agent closes too, and
   * a request that no connector can read. Each request that it closes gets one audit entry, without the purpose and the task ID.
   * It also clears the content of every other request on the integration, such as one whose provider call is in progress now:
   * that call has its data in memory. The claim and the write command stay, so the request still cannot run a second time.
   * All of it is one transaction: when a part fails, nothing changes and the error goes up. Returns the number of requests that it closed.
   */
  closeAll(prefix: `${string}:`, source: string): number {
    return this.db.transaction(() => {
      const ids = statement(this.db, `SELECT DISTINCT request_id AS id FROM pending_items WHERE substr(resource, 1, ?) = ? AND state IN (${OPEN_STATES.map(() => "?").join(",")})`)
        .all(prefix.length, prefix, ...OPEN_STATES) as Array<{ id: string }>;
      let closed = 0;
      for (const { id } of ids) {
        // It applies a due expiry first, with its own entry.
        const request = this.get(id);
        const changed = request ? this.deny(id, request.items.map((item) => item.resource)) : [];
        if (!request || !changed.length) continue;
        this.audit?.append({
          ts: this.now().toISOString(), agent: request.agent, tool: "owner_decision", question: null, purpose: null, task_id: null,
          jev: null, approval_path: "owner", weak: false, status: "decision_recorded", request_id: id, source, note: "integration_reset",
          items: changed.map((uri) => ({ resource: uri, rule: "integration removed or changed", decision: "deny" as const, approval: "deny" as const, outcome: "denied" })),
        });
        closed += 1;
      }
      for (const { id } of this.holding(prefix)) this.clearContent(id);
      return closed;
    }).immediate();
  }

  /** A current deny rule defeats pending and approved items. */
  deny(id: string, uris: string[]): string[] {
    const stmt = statement(this.db,
      "UPDATE pending_items SET state = 'denied' WHERE request_id = ? AND resource = ? AND state IN ('pending','approved_once','approved_always')",
    );
    return this.db.transaction(() => {
      if (!this.get(id)) return [];
      const denied: string[] = [];
      for (const uri of uris) if (stmt.run(id, uri).changes === 1) denied.push(uri);
      if (denied.length) { this.clean(id); this.clearFinished(id); }
      return denied;
    }).immediate();
  }
}
