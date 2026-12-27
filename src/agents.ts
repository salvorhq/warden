import { statement } from "./store/sqlite/statements.js";
import type { SqlDatabase } from "./ports/sql.js";
import { createHash, randomBytes } from "node:crypto";
import { eventIdOf } from "./event-id.js";
import { isAgentClient, isAgentLabel } from "./agent-clients.js";

/**
 * A stored setting of the agent. It does not select where the owner answers: every request is in the owner's queue, and a client
 * with forms also shows a form. "owner" only excludes chat approval.
 */
export type ApprovalMode = "client" | "owner";

export interface AgentRow {
  id: string;
  /** The display name of the agent. None: the pages make the name from the ID. */
  label?: string;
  /** The MCP client of the agent, such as "codex" (CLIENT_NAME). None: the pages read it from the name or the ID. */
  client?: string;
  approval_mode: ApprovalMode;
  chat_approval: boolean;
  prompt_wait_s: number | null;
  created_at: string;
}

interface DbRow {
  id: string;
  approval_mode: ApprovalMode;
  /** 1: an agent of the removed native mode. That mode turned chat_approval on by itself, so toRow ignores the flag of such a row. */
  native_approval: number;
  chat_approval: number;
  prompt_wait_s: number | null;
  created_at: string;
  label: string | null;
  client: string | null;
}

const COLUMNS = "id, approval_mode, native_approval, chat_approval, prompt_wait_s, created_at, label, client";
const toRow = ({ native_approval, label, client, ...r }: DbRow): AgentRow => ({
  ...r, chat_approval: r.chat_approval === 1 && native_approval !== 1, ...(label === null ? {} : { label }), ...(client === null ? {} : { client }),
});
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The one parser for the local token shape: "wdn_" and 43 base64url characters. */
export function isAgentToken(token: string): boolean {
  return /^wdn_[A-Za-z0-9_-]{43}$/.test(token);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The ID of a new calendar event comes from the agent ID of its request. A rename keeps that first agent ID in the request, so
 * the request stays consistent and a repeat finds the same event. A second rename changes nothing.
 * After a rename of an older Warden, the agent of the request is not the first one. Then the ID does not fit, and nothing is
 * stored: a wrong name would hide that the first one is not known.
 * The payload is in the envelope of PendingStore. An old row holds it with no envelope.
 */
const NEW_EVENTS = ["$.payload", "$"].map((payload) => ({
  find: `SELECT id, json_extract(operation, '${payload}') AS op FROM pending_requests
    WHERE agent = ? AND CASE WHEN json_valid(operation) THEN json_extract(operation, '${payload}.source') = 'gcal'
      AND json_extract(operation, '${payload}.op') = 'create' AND json_type(operation, '${payload}.event_agent') IS NULL END`,
  keep: `UPDATE pending_requests SET operation = json_set(operation, '${payload}.event_agent', agent) WHERE id = ?`,
}));
function eventIdComesFrom(agent: string, json: string): boolean {
  const op = JSON.parse(json) as { calendar?: unknown; call?: { event?: { id?: unknown } | null } | null };
  const event = op.call?.event;
  return typeof op.calendar === "string" && !!event && typeof event === "object" && event.id === eventIdOf(agent, op.calendar, event);
}

export class AgentStore {
  constructor(private readonly db: SqlDatabase) {}

  add(id: string, opts: { chatApproval?: boolean; promptWaitS?: number; approvalMode?: ApprovalMode; label?: string; client?: string } = {}): { agent: AgentRow; token: string } {
    if (!ID.test(id)) throw new Error(`Invalid agent id "${id}": use a-z, 0-9, - and _`);
    if (opts.promptWaitS !== undefined && (!Number.isFinite(opts.promptWaitS) || opts.promptWaitS <= 0)) {
      throw new Error("The prompt wait must be a positive number");
    }
    if (this.get(id)) throw new Error(`Agent "${id}" exists`);
    if (opts.approvalMode && !["client", "owner"].includes(opts.approvalMode)) throw new Error("Invalid approval mode");
    if (opts.approvalMode === "owner" && opts.chatApproval) throw new Error("Owner approval cannot use chat approval");
    if (opts.label !== undefined && !isAgentLabel(opts.label)) throw new Error("Invalid agent name");
    if (opts.client !== undefined && !isAgentClient(opts.client)) throw new Error("Invalid agent client");
    const token = `wdn_${randomBytes(32).toString("base64url")}`;
    const createdAt = new Date().toISOString();
    statement(this.db, "INSERT INTO agents (id, token_hash, approval_mode, chat_approval, prompt_wait_s, created_at, label, client) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, hashToken(token), opts.approvalMode ?? "client",
        opts.chatApproval ? 1 : 0, opts.promptWaitS ?? null, createdAt, opts.label ?? null, opts.client ?? null);
    return { agent: this.get(id)!, token };
  }

  verify(token: string): AgentRow | undefined {
    if (!isAgentToken(token)) return undefined;
    return this.byTokenHash(hashToken(token));
  }

  /** The agent that holds the token with this SHA-256 hash now. A rotated or removed token finds nothing. */
  byTokenHash(hash: string): AgentRow | undefined {
    const r = statement(this.db, `SELECT ${COLUMNS} FROM agents WHERE token_hash = ?`).get(
      hash,
    ) as DbRow | undefined;
    return r ? toRow(r) : undefined;
  }

  get(id: string): AgentRow | undefined {
    const r = statement(this.db, `SELECT ${COLUMNS} FROM agents WHERE id = ?`).get(id) as
      | DbRow
      | undefined;
    return r ? toRow(r) : undefined;
  }

  list(): AgentRow[] {
    return (statement(this.db, `SELECT ${COLUMNS} FROM agents ORDER BY id`).all() as DbRow[]).map(
      toRow,
    );
  }

  rename(id: string, nextId: string): AgentRow {
    if (!ID.test(nextId)) throw new Error("Use a-z, 0-9, - and _ for the agent ID.");
    return this.db.transaction(() => {
      if (!this.get(id)) throw new Error(`Agent "${id}" does not exist`);
      if (id === nextId) return this.get(id)!;
      if (this.get(nextId) || statement(this.db, "SELECT 1 FROM rules WHERE agent = ?").get(nextId) ||
          statement(this.db, "SELECT 1 FROM pending_requests WHERE agent = ?").get(nextId)) {
        throw new Error(`Agent ID "${nextId}" already has state`);
      }
      statement(this.db, "UPDATE agents SET id = ? WHERE id = ?").run(nextId, id);
      statement(this.db, "UPDATE rules SET agent = ? WHERE agent = ?").run(nextId, id);
      for (const { find, keep } of NEW_EVENTS) {
        for (const row of statement(this.db, find).all(id) as Array<{ id: string; op: string }>) {
          if (eventIdComesFrom(id, row.op)) statement(this.db, keep).run(row.id);
        }
      }
      statement(this.db, "UPDATE pending_requests SET agent = ? WHERE agent = ?").run(nextId, id);
      return this.get(nextId)!;
    }).immediate();
  }

  setApprovalMode(id: string, mode: ApprovalMode): AgentRow {
    if (!["client", "owner"].includes(mode)) throw new Error("Use owner or client for the approval mode");
    if (!this.get(id)) throw new Error(`Agent "${id}" does not exist`);
    statement(this.db, `UPDATE agents SET approval_mode = ?, native_approval = 0, chat_approval =
      CASE WHEN ? = 'owner' OR native_approval = 1 THEN 0 ELSE chat_approval END WHERE id = ?`)
      .run(mode, mode, id);
    return this.get(id)!;
  }

  rotate(id: string): string {
    const token = `wdn_${randomBytes(32).toString("base64url")}`;
    if (!statement(this.db, "UPDATE agents SET token_hash = ? WHERE id = ?").run(hashToken(token), id).changes) {
      throw new Error(`Agent "${id}" does not exist`);
    }
    return token;
  }

  remove(id: string): boolean {
    return statement(this.db, "DELETE FROM agents WHERE id = ?").run(id).changes > 0;
  }
}
