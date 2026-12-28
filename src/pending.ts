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
  items: PendingItemRow[];
}

/** The pending payload as the store keeps it. `connector` is null for a row from before the envelope. */
export interface PendingPayload {
  connector: string | null;
  version: number | null;
  payload: unknown;
}

/** New rows keep the payload in this envelope, in the `operation` column. Old rows hold the connector's JSON with no envelope. */
const ENVELOPE = "warden_payload";
/**
 * The payload that replaces the stored one when the request is finished: no content, only what the audit log and the
 * protection against a second execution need. The connector writes it with the request (PayloadCodec.finished). It comes right after the
 * envelope mark, so a query can find the requests that still hold content.
 */
const DONE = "done";
const HELD = `{"${ENVELOPE}":1,"${DONE}":`;
const HOLDS_CONTENT = `${HELD}%`;

function readPayload(json: string | null): PendingPayload | null {
  if (!json) return null;
  const value = JSON.parse(json) as Record<string, unknown> | null;
  if (value && typeof value === "object" && value[ENVELOPE] === 1 && typeof value.connector === "string") {
    return { connector: value.connector, version: typeof value.version === "number" ? value.version : null, payload: value.payload ?? null };
  }
  return { connector: null, version: null, payload: value };
}

/**
 * What stays of the payload of a finished request. The answer has `cleared: true`, so the store does not clear it again.
 * It must not throw, also for a payload that the connector cannot read.
 */
export type ClearPayload = (payload: unknown) => { cleared: true };
const isCleared = (stored: PendingPayload | null): boolean => (stored?.payload as { cleared?: unknown } | null | undefined)?.cleared === true;

/** `native_approval` is a column of an old release. It has no effect. */
type StoredRequest = Omit<PendingRequest, "items" | "payload"> & { native_approval: number; operation: string | null };

/** what a request is now, for the web pages. Read only: it never applies expiry. */
export type RequestWaitState = "waiting" | "expired" | "settled";

const OPEN_STATES = ["pending", "approved_once", "approved_always"] as const;

const STATE_FOR: Record<ItemAnswer, ItemState> = {
  allow_once: "approved_once",
  deny: "denied",
};

export class PendingStore {
  /** The connectors whose payload must not stay after the end of a request, by their ID. */
  private readonly clears = new Map<string, ClearPayload>();

  constructor(
    private readonly db: SqlDatabase,
    private readonly now: () => Date = () => new Date(),
    /** when set, each expiry that this store applies writes one audit entry in the same transaction. */
    private readonly audit: Pick<AuditLog, "append"> | null = null,
  ) {}

  /** The lifecycle calls it for each connector that has PayloadCodec.clear. The store itself knows no connector. */
  clearWith(connector: string, clear: ClearPayload): void { this.clears.set(connector, clear); }

  /**
   * Clears the content of a finished request. A connector has one of two ways to say what stays:
   * PayloadCodec.finished gave the metadata with the request, and it replaces the payload.
   * PayloadCodec.clear makes it from the stored payload now.
   * In both ways the purpose and the task ID go too (keepOnly).
   * A request is finished when no item is open and no provider call of it can be in progress. An approved request that did not
   * run yet keeps its payload, and so does one that got its approval back (failed_before_send). An intent without a result counts
   * as in progress for 10 minutes, as for the reconcile command.
   * Every change of a state calls it in the same transaction. Returns true when it changed the row.
   */
  clearFinished(id: string): boolean {
    return this.db.transaction(() => {
      const row = statement(this.db, "SELECT operation, operation LIKE ? AS held FROM pending_requests WHERE id = ?").get(HOLDS_CONTENT, id) as { operation: string | null; held: number | null } | undefined;
      const stored = row?.held || !this.clears.size ? null : readPayload(row?.operation ?? null);
      const clear = stored?.connector && !isCleared(stored) ? this.clears.get(stored.connector) : undefined;
      if (!row?.held && !clear) return false;
      if (statement(this.db, "SELECT 1 FROM pending_items WHERE request_id = ? AND state IN ('pending','approved_once','approved_always')").get(id)) return false;
      const running = new Date(this.now().getTime() - INTENT_RECONCILE_AGE_MS).toISOString();
      if (statement(this.db, "SELECT 1 FROM write_executions WHERE request_id = ? AND state = 'intent' AND updated_at > ?").get(id, running)) return false;
      if (!stored || !clear) return this.clearContent(id);
      return this.keepOnly(id, { [ENVELOPE]: 1, connector: stored.connector, version: stored.version, payload: clear(stored.payload) });
    }).immediate();
  }

  /**
   * Applies each due expiry and clears each finished request, for the connectors with PayloadCodec.clear. So the content of an
   * expired request does not wait for somebody to read it. The server calls it at its start and every few minutes.
   */
  sweepFinished(): number {
    let cleared = 0;
    for (const connector of this.clears.keys()) {
      const rows = statement(this.db, `SELECT id, expires_at FROM pending_requests WHERE CASE WHEN json_valid(operation) THEN
        json_extract(operation, '$.connector') = ? AND json_extract(operation, '$.payload.cleared') IS NULL END`).all(connector) as Array<{ id: string; expires_at: string }>;
      for (const { id, expires_at } of rows) {
        // The expiry clears the row too. A finished row from before this rule, or after a crash, has no open item.
        if (this.now().toISOString() >= expires_at) this.get(id);
        this.clearFinished(id);
        if (isCleared(this.peek(id)?.payload ?? null)) cleared++;
      }
    }
    return cleared;
  }

  create(
    input: {
      approvalMode?: ApprovalMode; agent: string; question: string | null; purpose: string; taskId: string | null;
      items: ApprovalItem[];
      /** The connector's payload. The store keeps it as JSON and never reads it. A vault request has none. */
      payload?: { connector: string; version: number; payload: unknown; finished?: unknown } | null;
    },
    ttlHours: number,
  ): PendingRequest {
    if (!Number.isFinite(ttlHours) || ttlHours <= 0) throw new Error("The approval TTL must be positive");
    if (input.approvalMode && !["client", "owner"].includes(input.approvalMode)) throw new Error("Invalid approval mode");
    const id = `req_${randomBytes(9).toString("base64url")}`;
    const created = this.now();
    const expires = new Date(created.getTime() + ttlHours * 3_600_000);
    this.db.transaction(() => {
      statement(this.db, "INSERT INTO pending_requests (id, agent, approval_mode, question, purpose, task_id, created_at, expires_at, operation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, input.agent, input.approvalMode ?? "client",
          input.question, input.purpose, input.taskId, created.toISOString(), expires.toISOString(),
          input.payload ? JSON.stringify({ [ENVELOPE]: 1, ...(input.payload.finished === undefined ? {} : { [DONE]: input.payload.finished }), connector: input.payload.connector, version: input.payload.version, payload: input.payload.payload }) : null);
      const stmt = statement(this.db,
        "INSERT INTO pending_items (request_id, resource, description, reason, state, count) VALUES (?, ?, ?, ?, 'pending', ?)",
      );
      for (const item of input.items) stmt.run(id, item.uri, item.description, item.reason, item.count ?? null);
    })();
    return this.get(id)!;
  }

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
    // An expiry can clear the payload, so the answer has the row as it is after it.
    if (applyExpiry && this.now().toISOString() >= req.expires_at && this.expire(req)) {
      req = statement(this.db, "SELECT * FROM pending_requests WHERE id = ?").get(req.id) as StoredRequest;
    }
    const items = statement(this.db, "SELECT resource, description, reason, state, count FROM pending_items WHERE request_id = ? ORDER BY rowid")
      .all(req.id) as PendingItemRow[];
    const { native_approval: _native, operation, ...stored } = req;
    return { ...stored, payload: readPayload(operation), items };
  }

  /**
   * expire the open items, and write one "request_expired" audit entry for them. The update and the entry share one
   * transaction: when the audit append fails, the expiry rolls back and the error goes up (fail closed). Only the call that
   * changes the items writes the entry, so an expiry is written once.
   * ts is the write time. expired_at holds the time the request expired.
   * The entry has no purpose and no task ID when the payload of the connector must not stay (auditEntry in the lifecycle has the same rule).
   */
  private expire(req: Pick<StoredRequest, "id" | "agent" | "purpose" | "task_id" | "expires_at" | "operation">): boolean {
    return this.db.transaction(() => {
      const open = statement(this.db, `SELECT resource FROM pending_items WHERE request_id = ? AND state IN (${OPEN_STATES.map(() => "?").join(",")}) ORDER BY rowid`)
        .all(req.id, ...OPEN_STATES) as Array<{ resource: string }>;
      if (!open.length) return false;
      statement(this.db, "UPDATE pending_items SET state = 'expired' WHERE request_id = ? AND state IN ('pending','approved_once','approved_always')").run(req.id);
      const cleared = req.operation?.startsWith(HELD) || this.clears.has(readPayload(req.operation)?.connector ?? "");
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

  /** Replaces the content of a request with its metadata (PayloadCodec.finished), whatever its state. The items and the write commands do not change. */
  private clearContent(id: string): boolean {
    const row = statement(this.db, "SELECT operation FROM pending_requests WHERE id = ? AND operation LIKE ?").get(id, HOLDS_CONTENT) as { operation: string } | undefined;
    if (!row) return false;
    const { [DONE]: done, ...envelope } = JSON.parse(row.operation) as Record<string, unknown>;
    return this.keepOnly(id, { ...envelope, payload: done });
  }

  /** The one update that removes content. The agent writes the purpose and the task ID, so they can repeat the content and go with it. */
  private keepOnly(id: string, envelope: Record<string, unknown>): boolean {
    return statement(this.db, "UPDATE pending_requests SET operation = ?, purpose = '', task_id = NULL WHERE id = ?").run(JSON.stringify(envelope), id).changes === 1;
  }

  /**
   * The same for the connectors with PayloadCodec.finished: applies a due expiry to each request that still holds content, and
   * clears the finished ones. No later call may come for such a request, so the self-hosted service runs this at the start and on a timer. A crash during a provider call is cleared here too.
   */
  sweep(): void {
    const rows = statement(this.db, "SELECT id FROM pending_requests WHERE operation LIKE ?").all(HOLDS_CONTENT) as Array<{ id: string }>;
    for (const { id } of rows) if (this.get(id)) this.clearFinished(id);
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
      if (changed.length) this.clearFinished(id);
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
      const held = statement(this.db, "SELECT id FROM pending_requests WHERE operation LIKE ? AND EXISTS (SELECT 1 FROM pending_items WHERE request_id = pending_requests.id AND substr(resource, 1, ?) = ?)")
        .all(HOLDS_CONTENT, prefix.length, prefix) as Array<{ id: string }>;
      for (const { id } of held) this.clearContent(id);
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
      if (denied.length) this.clearFinished(id);
      return denied;
    }).immediate();
  }
}
