import { statement } from "./store/sqlite/statements.js";
import type { SqlDatabase } from "./ports/sql.js";
import { createHash, randomBytes } from "node:crypto";

export type ApprovalMode = "client" | "owner" | "native";

export interface AgentRow {
  id: string;
  approval_mode: ApprovalMode;
  chat_approval: boolean;
  prompt_wait_s: number | null;
  created_at: string;
}

interface DbRow {
  id: string;
  approval_mode: "client" | "owner";
  native_approval: number;
  chat_approval: number;
  prompt_wait_s: number | null;
  created_at: string;
}

const toRow = ({ native_approval, ...r }: DbRow): AgentRow => ({
  ...r, approval_mode: r.approval_mode === "client" && native_approval === 1 ? "native" : r.approval_mode,
  chat_approval: r.chat_approval === 1,
});
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The one parser for the local token shape: "wdn_" and 43 base64url characters. */
export function isAgentToken(token: string): boolean {
  return /^wdn_[A-Za-z0-9_-]{43}$/.test(token);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class AgentStore {
  constructor(private readonly db: SqlDatabase) {}

  add(id: string, opts: { chatApproval?: boolean; promptWaitS?: number; approvalMode?: ApprovalMode } = {}): { agent: AgentRow; token: string } {
    if (!ID.test(id)) throw new Error(`Invalid agent id "${id}": use a-z, 0-9, - and _`);
    if (opts.promptWaitS !== undefined && (!Number.isFinite(opts.promptWaitS) || opts.promptWaitS <= 0)) {
      throw new Error("The prompt wait must be a positive number");
    }
    if (this.get(id)) throw new Error(`Agent "${id}" exists`);
    if (opts.approvalMode && !["client", "owner", "native"].includes(opts.approvalMode)) throw new Error("Invalid approval mode");
    if (opts.approvalMode === "owner" && opts.chatApproval) throw new Error("Owner approval cannot use chat approval");
    const token = `wdn_${randomBytes(32).toString("base64url")}`;
    const createdAt = new Date().toISOString();
    statement(this.db, "INSERT INTO agents (id, token_hash, approval_mode, native_approval, chat_approval, prompt_wait_s, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, hashToken(token), opts.approvalMode === "owner" ? "owner" : "client", opts.approvalMode === "native" ? 1 : 0,
        opts.chatApproval || opts.approvalMode === "native" ? 1 : 0, opts.promptWaitS ?? null, createdAt);
    return { agent: this.get(id)!, token };
  }

  verify(token: string): AgentRow | undefined {
    if (!isAgentToken(token)) return undefined;
    return this.byTokenHash(hashToken(token));
  }

  /** The agent that holds the token with this SHA-256 hash now. A rotated or removed token finds nothing. */
  byTokenHash(hash: string): AgentRow | undefined {
    const r = statement(this.db, "SELECT id, approval_mode, native_approval, chat_approval, prompt_wait_s, created_at FROM agents WHERE token_hash = ?").get(
      hash,
    ) as DbRow | undefined;
    return r ? toRow(r) : undefined;
  }

  get(id: string): AgentRow | undefined {
    const r = statement(this.db, "SELECT id, approval_mode, native_approval, chat_approval, prompt_wait_s, created_at FROM agents WHERE id = ?").get(id) as
      | DbRow
      | undefined;
    return r ? toRow(r) : undefined;
  }

  list(): AgentRow[] {
    return (statement(this.db, "SELECT id, approval_mode, native_approval, chat_approval, prompt_wait_s, created_at FROM agents ORDER BY id").all() as DbRow[]).map(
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
      statement(this.db, "UPDATE pending_requests SET agent = ? WHERE agent = ?").run(nextId, id);
      return this.get(nextId)!;
    }).immediate();
  }

  setApprovalMode(id: string, mode: ApprovalMode): AgentRow {
    if (!["client", "owner", "native"].includes(mode)) throw new Error("Use owner, client, or native for the approval mode");
    if (!this.get(id)) throw new Error(`Agent "${id}" does not exist`);
    statement(this.db, `UPDATE agents SET approval_mode = ?, native_approval = ?, chat_approval =
      CASE WHEN ? = 'native' THEN 1 WHEN ? = 'owner' OR native_approval = 1 THEN 0 ELSE chat_approval END WHERE id = ?`)
      .run(mode === "owner" ? "owner" : "client", mode === "native" ? 1 : 0, mode, mode, id);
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
