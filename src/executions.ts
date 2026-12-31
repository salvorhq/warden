import { createHash, randomBytes } from "node:crypto";
import type { SqlDatabase } from "./ports/sql.js";
import type { AuditLog } from "./audit.js";
import { statement } from "./store/sqlite/statements.js";

/**
 * The write protocol (refactor plan 3.6, decisions 4 and 6). An external write has three steps:
 *   1. One transaction claims the execution and appends a write-intent audit entry. When it fails, Warden does not call the provider.
 *   2. Warden calls the provider.
 *   3. A second transaction appends the result entry and stores the result here.
 * Warden does not promise an exactly-once provider effect. It promises one execution claim and an honest result.
 */

/** What Warden knows after the provider call. */
export type WriteOutcome =
  /** The provider confirmed the change. */
  | "succeeded"
  /** Proof that the provider did not make the change: Warden did not send the request, or the provider refused it. Only this result gives an approval back. */
  | "failed_before_send"
  /** A time-out, a lost connection, a provider error, or an answer that Warden could not read. The change may be done. */
  | "outcome_unknown";

/** "intent": the provider call started and no result is on record. After a crash it stays, and it counts as unknown. */
export type WriteState = "intent" | WriteOutcome | "reconciled";
export type WriteResolution = "applied" | "not_applied";

/** The `write` field of an audit entry. Ids, a phase and a result only. Never content. */
export interface WriteAudit {
  command_id: string;
  /** intent: before the provider call. result: after it. receipt: a retry that read the first result. reconcile: the owner closed an unknown result. */
  phase: "intent" | "result" | "receipt" | "reconcile";
  outcome?: WriteOutcome | WriteResolution;
  /** The audit sequence of the intent entry of this attempt. */
  intent_seq?: number;
  /**
   * Only on a failed_before_send result: the HTTP status of the provider's refusal (for example 429, 401 or 403), when the
   * refusal was an HTTP answer. Absent on every other entry and on every entry from before this field.
   */
  http_status?: number;
}

export interface WriteExecution {
  command_id: string;
  request_id: string | null;
  agent: string;
  source: string;
  tool: string;
  resource: string;
  state: WriteState;
  attempts: number;
  intent_seq: number;
  result_seq: number | null;
  resolution: WriteResolution | null;
  created_at: string;
  updated_at: string;
}

const short = (bytes: Buffer) => bytes.toString("base64url").slice(0, 16);

/** The command id of an approved write. One request and one item always give the same id, so a retry finds the first execution. */
export function commandIdFor(requestId: string, item: string): string {
  return `cmd_${short(createHash("sha256").update(JSON.stringify(["warden-command", requestId, item])).digest())}`;
}

/** The command id of a write that a rule allows without a request. Each call is a new command. */
export function newCommandId(): string {
  return `cmd_${short(randomBytes(12))}`;
}

/** True when a retry must not call the provider: the first call has no known result. */
export const isUnsettled = (execution: Pick<WriteExecution, "state"> | undefined): boolean =>
  execution?.state === "intent" || execution?.state === "outcome_unknown";

/** Longer than any provider call: the time-outs are 30 and 60 seconds, with one retry. */
export const INTENT_RECONCILE_AGE_MS = 600_000;
export const WRITE_UNKNOWN_NOTE = "outcome_unknown";
export const WRITE_DONE_MESSAGE = "This change is already done. Warden made it one time. Do not submit it again.";
export const writeUnknownMessage = (provider: string): string =>
  `Warden does not know if this change reached ${provider}. It can be in progress, or its result was lost. ` +
  "Warden will not repeat it. Do not submit it again. Tell the owner to check it.";
export const WRITE_UNRECORDED_MESSAGE = "The change may be done, but Warden could not record it. Do not repeat it. Tell the owner.";

export class WriteExecutionStore {
  constructor(
    private readonly db: SqlDatabase,
    private readonly now: () => Date = () => new Date(),
    private readonly audit: Pick<AuditLog, "append"> | null = null,
    /** Runs in the transaction that reconciles a command of a request. The request is then finished (PendingStore.clearFinished). */
    private readonly reconciled: (requestId: string) => void = () => undefined,
  ) {}

  get(commandId: string): WriteExecution | undefined {
    return statement(this.db, "SELECT * FROM write_executions WHERE command_id = ?").get(commandId) as WriteExecution | undefined;
  }

  forRequest(requestId: string): WriteExecution[] {
    return statement(this.db, "SELECT * FROM write_executions WHERE request_id = ? ORDER BY created_at, command_id").all(requestId) as WriteExecution[];
  }

  /** The commands of these tools on one resource that have no known result: in progress, cut off by a crash, or unknown. */
  unsettledOn(source: string, resource: string, tools: readonly string[]): WriteExecution[] {
    return this.on(source, resource, tools).filter(isUnsettled);
  }

  /** Every command of these tools on one resource. */
  on(source: string, resource: string, tools: readonly string[]): WriteExecution[] {
    return (statement(this.db, "SELECT * FROM write_executions WHERE source = ? AND resource = ? ORDER BY created_at, command_id").all(source, resource) as WriteExecution[])
      .filter((execution) => tools.includes(execution.tool));
  }

  /**
   * Record that the provider call starts now. Call it in the transaction that claims the approval and appends the intent entry.
   * A command starts one time. It starts again only after failed_before_send. Every other state throws, and the transaction rolls back.
   */
  begin(input: { commandId: string; requestId: string | null; agent: string; source: string; tool: string; resource: string; intentSeq: number }): void {
    const at = this.now().toISOString();
    this.db.transaction(() => {
      const existing = this.get(input.commandId);
      if (!existing) {
        statement(this.db, `INSERT INTO write_executions (command_id, request_id, agent, source, tool, resource, state, attempts, intent_seq, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'intent', 1, ?, ?, ?)`)
          .run(input.commandId, input.requestId, input.agent, input.source, input.tool, input.resource, input.intentSeq, at, at);
        return;
      }
      const again = statement(this.db, `UPDATE write_executions SET state = 'intent', attempts = attempts + 1, intent_seq = ?, result_seq = NULL, updated_at = ?
        WHERE command_id = ? AND state = 'failed_before_send'`).run(input.intentSeq, at, input.commandId);
      if (again.changes !== 1) throw new Error("The write command already started.");
    }).immediate();
  }

  /** Store the result of the provider call, inside the transaction of the caller. Only a command in the intent state changes. Returns false when nothing changed. */
  finish(commandId: string, outcome: WriteOutcome, resultSeq: number): boolean {
    return statement(this.db, "UPDATE write_executions SET state = ?, result_seq = ?, updated_at = ? WHERE command_id = ? AND state = 'intent'")
      .run(outcome, resultSeq, this.now().toISOString(), commandId).changes === 1;
  }

  /**
   * The commands that the owner must look at: an unknown result, or an intent with no result.
   * An intent with no result is a call that is in progress now, or a call that a crash cut off. Warden cannot tell which.
   */
  unreconciled(): WriteExecution[] {
    return statement(this.db, "SELECT * FROM write_executions WHERE state IN ('intent','outcome_unknown') ORDER BY updated_at, command_id").all() as WriteExecution[];
  }

  /**
   * Owner only. The owner looked at the provider and says what happened. The command closes and one audit entry records the answer,
   * in one transaction. The approval is NOT given back, also for "not_applied": the agent must submit a new request.
   * Returns false when the command is not open, or when it is an intent row that is younger than `intentOlderThanMs`
   * (default 10 minutes): that call can still be in progress. Pass 0 only when the process that made the call is known to be gone.
   * Throws when the audit append fails, and then nothing changes.
   */
  reconcile(commandId: string, resolution: WriteResolution, options: { intentOlderThanMs?: number } = {}): boolean {
    if (resolution !== "applied" && resolution !== "not_applied") throw new Error("Invalid reconcile answer");
    const minAge = options.intentOlderThanMs ?? INTENT_RECONCILE_AGE_MS;
    return this.db.transaction(() => {
      const execution = this.get(commandId);
      if (!execution || !isUnsettled(execution)) return false;
      // An intent row can be a provider call that is still in progress. It can close only when it is older than any provider call.
      if (execution.state === "intent" && this.now().getTime() - Date.parse(execution.updated_at) < minAge) return false;
      const at = this.now().toISOString();
      const changed = statement(this.db, `UPDATE write_executions SET state = 'reconciled', resolution = ?, updated_at = ?
        WHERE command_id = ? AND state IN ('intent','outcome_unknown')`).run(resolution, at, commandId).changes === 1;
      if (!changed) return false;
      this.audit?.append({
        ts: at, agent: execution.agent, tool: "write_reconcile", question: null, purpose: null, task_id: null, jev: null,
        approval_path: "owner", weak: false, status: "ok", request_id: execution.request_id, source: execution.source,
        write: { command_id: commandId, phase: "reconcile", outcome: resolution, intent_seq: execution.intent_seq },
        items: [{ resource: execution.resource, rule: "owner reconcile", decision: "ask", outcome: resolution }],
        note: `${execution.tool}: ${execution.state}`,
      });
      if (execution.request_id !== null) this.reconciled(execution.request_id);
      return true;
    }).immediate();
  }
}
