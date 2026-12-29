/**
 * What the write protocol recorded about Beeper. It reads the execution rows and their audit entries. There is no own table: the end
 * of a draft ID is one audit entry.
 */
import type { AuditEntry, SqliteAuditLog } from "../audit.js";
import type { WriteExecution, WriteExecutionStore } from "../executions.js";
import type { PendingStore } from "../pending.js";
import type { SqlDatabase } from "../ports/sql.js";
import { statement } from "../store/sqlite/statements.js";
import { DRAFT_ENDED, type BeeperRecords } from "./flow.js";
import { parseBeeperChat } from "./uri.js";

declare module "../types.js" {
  /** Warden saw that a draft that it wrote changed or went away. No agent call. */
  interface ConnectorToolNames { beeper_draft_ended: true }
}

export const SEND_TOOLS = ["beeper_send_message", "beeper_send_draft"] as const;
const SHA = /^[0-9a-f]{64}$/;

export function beeperRecords(o: { db: SqlDatabase; executions: WriteExecutionStore; audit: Pick<SqliteAuditLog, "get" | "append">; pending: Pick<PendingStore, "peek">; now: () => Date }): BeeperRecords {
  const args = (seq: number | null) => seq === null ? undefined : o.audit.get(seq)?.entry.args;
  /** Beeper did not take the message: it refused it, or the owner looked and said so. */
  const notSent = (e: WriteExecution) => e.state === "failed_before_send" || e.state === "reconciled" && e.resolution === "not_applied";
  /** The request follows a renamed agent. The execution row keeps the first name. */
  const agentOf = (e: WriteExecution) => (e.request_id ? o.pending.peek(e.request_id)?.agent : undefined) ?? e.agent;
  const records: BeeperRecords = {
    draft(id, agent) {
      const e = o.executions.get(id);
      if (!e || e.source !== "beeper" || e.tool !== "beeper_create_draft" || e.state !== "succeeded") return null;
      if (agentOf(e) !== agent) return null;
      const chat = parseBeeperChat(e.resource);
      const found = args(e.result_seq);
      const sha = (value: unknown): string | null => typeof value === "string" && SHA.test(value) ? value : null;
      const [textSha, draftSha, connection] = [sha(found?.text_sha256), sha(found?.draft_sha256), sha(found?.connection)];
      return chat && textSha && draftSha && connection ? { account: chat.account, chat: chat.chat, textSha, draftSha, connection } : null;
    },
    draftEnded(id) {
      const e = o.executions.get(id);
      if (!e || e.result_seq === null) return true;
      // Warden starts to write a draft only after it saw the chat without one. So a later start proves that this one was gone, also when
      // Beeper refused the later one.
      if (o.executions.on("beeper", e.resource, ["beeper_create_draft"]).some((later) => later.intent_seq > e.intent_seq)) return true;
      // The audit log keeps each time that Warden found the draft changed or removed.
      return (statement(o.db, "SELECT entry FROM audit WHERE seq > ? AND instr(entry, ?) > 0").all(e.result_seq, JSON.stringify(id)) as Array<{ entry: string }>)
        .some((row) => { const { args, note } = JSON.parse(row.entry) as Pick<AuditEntry, "args" | "note">; return args?.draft_id === id && note !== undefined && DRAFT_ENDED.has(note); });
    },
    liveDraft(chatUri) {
      // Each later draft ends the earlier ones, so only the last one can be live.
      const [last] = o.executions.on("beeper", chatUri, ["beeper_create_draft"]).sort((a, b) => b.intent_seq - a.intent_seq);
      const found = last && records.draft(last.command_id, agentOf(last));
      return found && !records.draftEnded(last.command_id) && !records.draftUsed(last.command_id, chatUri) ? { id: last.command_id, draftSha: found.draftSha } : null;
    },
    endDraft(id, note) {
      o.db.transaction(() => {
        const e = o.executions.get(id);
        if (!e || records.draftEnded(id)) return;
        o.audit.append({ ts: o.now().toISOString(), agent: agentOf(e), tool: "beeper_draft_ended", question: null, purpose: null, task_id: null, jev: null, items: [],
          approval_path: "none", weak: false, status: "ok", request_id: null, source: "beeper", args: { chat: e.resource, draft_id: id }, note });
      }).immediate();
    },
    draftUsed: (id, chatUri) => o.executions.on("beeper", chatUri, ["beeper_send_draft"]).some((e) => !notSent(e) && args(e.intent_seq)?.draft_id === id),
    sendOpen: (chatUri) => o.executions.unsettledOn("beeper", chatUri, SEND_TOOLS).length > 0,
  };
  return records;
}

/** The sends whose result the owner must look up in Beeper. */
export const openSends = (executions: WriteExecutionStore): WriteExecution[] =>
  executions.unreconciled().filter((e) => e.source === "beeper" && (SEND_TOOLS as readonly string[]).includes(e.tool));
