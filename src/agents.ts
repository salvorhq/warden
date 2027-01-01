import { statement } from "./store/sqlite/statements.js";
import type { SqlDatabase } from "./ports/sql.js";
import { createHash, randomBytes } from "node:crypto";
import { eventIdOf } from "./event-id.js";
import { isAgentClient, isAgentLabel } from "./agent-clients.js";
import { checkApprovalHold } from "./approval-hold.js";

/**
 * A stored setting of the agent. It does not select where the owner answers: every request is in the owner's queue, and a client
 * with forms also shows a form. "owner" turns chat approval off. It is the explicit choice of the owner.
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
  /** Present only on an agent that had the old native mode: its client declines each form by itself, so Warden sends it no form. */
  skips_forms?: true;
  prompt_wait_s: number | null;
  /** The short hold in seconds (src/approval-hold.ts). Absent: the default. */
  approval_hold_s?: number;
  created_at: string;
}

interface DbRow {
  id: string;
  approval_mode: ApprovalMode;
  /** 1: an agent of the old native mode. */
  native_approval: number;
  chat_approval: number;
  prompt_wait_s: number | null;
  created_at: string;
  label: string | null;
  client: string | null;
  approval_hold_s: number | null;
}

/** The stored webhook of an agent. `sealed`: only the WebhookStore can open it. */
export interface AgentWebhookRow { id: string; sealed: string; allow_private: number }

const COLUMNS = "id, approval_mode, native_approval, chat_approval, prompt_wait_s, created_at, label, client, approval_hold_s";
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
  /**
   * `chatByDefault`: chat approval is on for each agent, unless its approval mode is "owner". The stored chat_approval cannot
   * tell the old default from a choice, so it does not count then. Self-hosted Warden sets it. Without it, chat approval
   * needs its own flag, and the native flag of an old row turns it off.
   * `now`: the clock of the requests, because a repeated change compares the age of an agent with the age of a request.
   */
  constructor(private readonly db: SqlDatabase, private readonly options: { chatByDefault?: boolean; now?: () => Date } = {}) {}

  private row({ native_approval, label, client, approval_hold_s, ...r }: DbRow): AgentRow {
    const { chatByDefault } = this.options;
    return {
      ...r, chat_approval: chatByDefault ? r.approval_mode !== "owner" : r.chat_approval === 1 && native_approval !== 1,
      ...(chatByDefault && native_approval === 1 ? { skips_forms: true as const } : {}),
      ...(label === null ? {} : { label }), ...(client === null ? {} : { client }), ...(approval_hold_s === null ? {} : { approval_hold_s }),
    };
  }

  /** `chatApproval: false` is an explicit off, so with chatByDefault it stores the approval mode "owner". */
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
    const { chatByDefault } = this.options;
    const mode = chatByDefault && opts.chatApproval === false ? "owner" : opts.approvalMode ?? "client";
    const chat = opts.chatApproval ?? (chatByDefault === true && mode !== "owner");
    return this.db.transaction(() => {
      statement(this.db, "INSERT INTO agents (id, token_hash, approval_mode, chat_approval, prompt_wait_s, created_at, label, client) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, hashToken(token), mode,
          chat ? 1 : 0, opts.promptWaitS ?? null, this.newCreationTime(id), opts.label ?? null, opts.client ?? null);
      return { agent: this.get(id)!, token };
    }).immediate();
  }

  /**
   * The creation time tells an agent from another one that had its ID (ownDraftHash, and the reuse of a waiting request). So no
   * two agents get the same one, also when the clock stands still or goes back. It is the time of the clock, or the first later
   * millisecond that is after each request of this ID and that no agent has, in the table or in the audit log.
   */
  private newCreationTime(id: string): string {
    const last = statement(this.db, "SELECT max(created_at) AS at FROM pending_requests WHERE agent = ?").get(id) as { at: string | null };
    let time = (this.options.now?.() ?? new Date()).getTime();
    if (last.at !== null) time = Math.max(time, Date.parse(last.at) + 1 || 0);
    for (;; time++) {
      const at = new Date(time).toISOString();
      if (!statement(this.db, "SELECT 1 FROM agents WHERE created_at = ?").get(at) &&
          !statement(this.db, "SELECT 1 FROM audit WHERE instr(entry, ?) > 0 LIMIT 1").get(`"agent_added_at":"${at}"`)) return at;
    }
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
    return r ? this.row(r) : undefined;
  }

  get(id: string): AgentRow | undefined {
    const r = statement(this.db, `SELECT ${COLUMNS} FROM agents WHERE id = ?`).get(id) as
      | DbRow
      | undefined;
    return r ? this.row(r) : undefined;
  }

  /**
   * The agent, the hash of its token and its webhook. One statement reads them, so they are always of one agent, also when another process
   * replaces the agent at the same time. The hash is only for the revision of the settings. It never leaves Warden.
   */
  withWebhook(id: string): { agent: AgentRow; tokenHash: string; webhook: AgentWebhookRow | undefined } | undefined {
    const r = statement(this.db, `SELECT ${COLUMNS}, token_hash, webhook_id, sealed, allow_private FROM agents
      LEFT JOIN (SELECT agent AS webhook_agent, id AS webhook_id, sealed, allow_private FROM agent_webhooks) ON webhook_agent = agents.id WHERE agents.id = ?`).get(id) as
      | DbRow & { token_hash: string; webhook_id: string | null; sealed: string; allow_private: number }
      | undefined;
    if (!r) return undefined;
    const { token_hash, webhook_id, sealed, allow_private, ...agent } = r;
    return { agent: this.row(agent), tokenHash: token_hash, webhook: webhook_id === null ? undefined : { id: webhook_id, sealed, allow_private } };
  }

  list(): AgentRow[] {
    return (statement(this.db, `SELECT ${COLUMNS} FROM agents ORDER BY id`).all() as DbRow[]).map(
      (r) => this.row(r),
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
      // The body of a stored event keeps the old ID, because each retry must send the same bytes.
      statement(this.db, "UPDATE agent_webhooks SET agent = ? WHERE agent = ?").run(nextId, id);
      statement(this.db, "UPDATE request_outcomes SET agent = ? WHERE agent = ?").run(nextId, id);
      return this.get(nextId)!;
    }).immediate();
  }

  setApprovalMode(id: string, mode: ApprovalMode): AgentRow {
    if (!["client", "owner"].includes(mode)) throw new Error("Use owner or client for the approval mode");
    if (!this.get(id)) throw new Error(`Agent "${id}" does not exist`);
    if (this.options.chatByDefault) {
      // The native flag stays: the client of such an agent still declines forms by itself.
      statement(this.db, "UPDATE agents SET approval_mode = ?, chat_approval = ? WHERE id = ?").run(mode, mode === "owner" ? 0 : 1, id);
      return this.get(id)!;
    }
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

  /** Seconds, or null for the default. A value that the client of the agent cannot use throws an ApprovalHoldError. */
  setApprovalHold(id: string, seconds: number | null): AgentRow {
    const agent = this.get(id);
    if (!agent) throw new Error(`Agent "${id}" does not exist`);
    if (seconds !== null) checkApprovalHold(agent, seconds);
    statement(this.db, "UPDATE agents SET approval_hold_s = ? WHERE id = ?").run(seconds, id);
    return this.get(id)!;
  }

  /** The webhook and its events go with the agent, so a later agent with this ID gets none of them. An event with an open attempt stays until the attempt has its outcome. */
  remove(id: string): boolean {
    return this.db.transaction(() => {
      statement(this.db, "DELETE FROM agent_webhooks WHERE agent = ?").run(id);
      statement(this.db, "DELETE FROM request_outcomes WHERE agent = ? AND lease_until IS NULL").run(id);
      return statement(this.db, "DELETE FROM agents WHERE id = ?").run(id).changes > 0;
    }).immediate();
  }
}
