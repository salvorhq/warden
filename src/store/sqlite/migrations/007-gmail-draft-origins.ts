import type { SqlDatabase } from "../../../ports/sql.js";

type Args = Record<string, unknown>;
interface WriteRow { command_id: string; tool: string; state: string; created_at: string; entry: string }
const text = (value: unknown): string | null => typeof value === "string" ? value : null;

/**
 * Two tables for the drafts of Gmail (src/gmail/origins.ts). A read of an email uses only them, never the audit log.
 * - gmail_drafts: each draft that Warden saved with a known result, and the original messages whose content is in it.
 * - gmail_unresolved_saves: each new reply or forward draft whose save has no known result. `id` is the command of the save.
 * The rows hold IDs only, no address, no subject and no text.
 */
export function addGmailDraftOrigins(db: SqlDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gmail_drafts (
      account TEXT NOT NULL,
      draft_id TEXT NOT NULL,
      created_by_warden INTEGER NOT NULL CHECK (created_by_warden IN (0, 1)),
      message_id TEXT,
      thread_id TEXT,
      origins_json TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','deleted','sent')),
      PRIMARY KEY (account, draft_id)
    );
    CREATE INDEX IF NOT EXISTS gmail_drafts_message ON gmail_drafts(account, message_id);
    CREATE INDEX IF NOT EXISTS gmail_drafts_thread ON gmail_drafts(account, thread_id, state);
    CREATE INDEX IF NOT EXISTS gmail_drafts_protected ON gmail_drafts(account) WHERE origins_json <> '[]';
    CREATE TABLE IF NOT EXISTS gmail_unresolved_saves (
      id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      thread_id TEXT,
      origins_json TEXT NOT NULL,
      started_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gmail_unresolved_saves_account ON gmail_unresolved_saves(account);
  `);
  adoptEarlierSaves(db);
}

/** The drafts that an earlier version saved have only their audit entries. This reads them one time. It changes no audit byte. */
function adoptEarlierSaves(db: SqlDatabase): void {
  const rows = db.prepare(`SELECT w.command_id, w.tool, w.state, w.created_at, a.entry FROM write_executions w
    JOIN audit a ON a.seq = COALESCE(w.result_seq, w.intent_seq) WHERE w.source = 'gmail' ORDER BY a.seq`).all() as WriteRow[];
  const saves = rows.flatMap((row) => {
    let args: Args | null | undefined;
    try { args = (JSON.parse(row.entry) as { args?: Args | null } | null)?.args; } catch { /* The audit check reports this entry. */ }
    const account = text(args?.account);
    return args && account !== null ? [{ ...row, args, account, draftId: text(args.draft_id), messageId: text(args.message_id), threadId: text(args.thread_id) }] : [];
  });
  type Save = (typeof saves)[number];
  const named = ({ args }: Save): string[] => [text(args.reply_to_message_id), text(args.forward_message_id)].filter((id) => id !== null);
  const key = (account: string, id: string) => JSON.stringify([account, id]);
  const byDraft = new Map<string, string[]>();
  for (const save of saves) if (save.draftId !== null) byDraft.set(key(save.account, save.draftId), [...(byDraft.get(key(save.account, save.draftId)) ?? []), ...named(save)]);
  const byMessage = new Map<string, string[]>();
  for (const save of saves) if (save.messageId !== null) {
    const at = key(save.account, save.messageId);
    byMessage.set(at, [...(byMessage.get(at) ?? []), ...(save.draftId === null ? named(save) : byDraft.get(key(save.account, save.draftId))!)]);
  }
  /** These messages, and each earlier one whose content can be in them. A Set also gives the values that the loop adds. */
  const chain = (account: string, first: string[]): string => {
    const all = new Set(first);
    for (const id of all) for (const earlier of byMessage.get(key(account, id)) ?? []) all.add(earlier);
    return JSON.stringify([...all]);
  };
  const add = db.prepare("INSERT OR IGNORE INTO gmail_drafts (account, draft_id, created_by_warden, message_id, thread_id, origins_json) VALUES (?, ?, ?, ?, ?, ?)");
  const change = db.prepare("UPDATE gmail_drafts SET message_id = COALESCE(?, message_id), thread_id = COALESCE(?, thread_id) WHERE account = ? AND draft_id = ?");
  const end = db.prepare("UPDATE gmail_drafts SET state = ? WHERE account = ? AND draft_id = ?");
  const open = db.prepare("INSERT OR IGNORE INTO gmail_unresolved_saves (id, account, thread_id, origins_json, started_at) VALUES (?, ?, ?, ?, ?)");
  for (const save of saves) {
    const { tool, account, draftId, messageId, threadId } = save;
    const created = tool === "gmail_create_draft";
    if (save.args.written === true && draftId !== null) {
      if (created || tool === "gmail_update_draft") {
        add.run(account, draftId, created ? 1 : 0, messageId, threadId, chain(account, byDraft.get(key(account, draftId))!));
        change.run(messageId, threadId, account, draftId);
      } else if (tool === "gmail_delete_draft" || tool === "gmail_send_draft") end.run(tool === "gmail_delete_draft" ? "deleted" : "sent", account, draftId);
    } else if (created && ["intent", "outcome_unknown", "reconciled"].includes(save.state) && named(save).length) {
      open.run(save.command_id, account, threadId, chain(account, named(save)), save.created_at);
    }
  }
}
