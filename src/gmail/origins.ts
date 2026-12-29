import { mayBeDraft } from "../messages/email/adapter.js";
import type { SqlDatabase } from "../ports/sql.js";
import { statement } from "../store/sqlite/statements.js";

const textOf = (value: unknown): string[] => typeof value === "string" ? [value] : [];

type Args = Record<string, unknown>;
/** Finds the arguments of audit entries for an ID. It can give entries without the ID too, so each caller compares the ID again. */
type Find = (id: string) => Args[];
const argsOf = (rows: Array<{ entry: string }>): Args[] => rows.flatMap(({ entry }) => {
  try {
    const args = (JSON.parse(entry) as { args?: Args | null } | null)?.args;
    return args ? [args] : [];
  } catch { return []; }
});
/** The arguments of each audit entry that names the ID. */
const entriesIn = (db: SqlDatabase): Find => (id) =>
  argsOf(statement(db, "SELECT entry FROM audit WHERE instr(entry, ?) > 0").all(JSON.stringify(id)) as Array<{ entry: string }>);

/**
 * The SHA-256 of the raw message that Gmail stored for the newest version of a draft that Warden saved. null: Warden did not save
 * the draft in this account, or it could not read the stored message after the newest save. An older version never counts.
 */
export function savedDraftHash(db: SqlDatabase, accountId: string, draftId: string): string | null {
  const rows = statement(db, "SELECT entry FROM audit WHERE instr(entry, ?) > 0 ORDER BY seq DESC").all(JSON.stringify(draftId)) as Array<{ entry: string }>;
  for (const { entry } of rows) {
    let saved: { source?: unknown; args?: Args | null } | null;
    try { saved = JSON.parse(entry) as typeof saved; } catch { continue; }
    const args = saved?.args;
    if (saved?.source !== "gmail" || !args || args.written !== true || args.account !== accountId || args.draft_id !== draftId) continue;
    return typeof args.stored_sha256 === "string" ? args.stored_sha256 : null;
  }
  return null;
}

/** The agent of a call. The ID alone is not enough: an agent can be renamed or removed, and another one can then have its ID. */
export interface DraftAgent { id: string; created_at: string }
/**
 * The same SHA-256, but only for a draft that belongs to this agent: this agent created it through Warden, and each later save
 * through Warden is from this agent too. An approved update of another draft never makes it a draft of this agent. null: another
 * agent or nobody in Warden created it, another agent changed it, or Warden cannot tell, such as after a rename of the agent.
 */
export function ownDraftHash(db: SqlDatabase, agent: DraftAgent, accountId: string, draftId: string): string | null {
  // The command says which tool made the change. The audit entry of an approved change has the tool check_request.
  const rows = statement(db, "SELECT a.entry, w.tool FROM audit a LEFT JOIN write_executions w ON w.result_seq = a.seq AND w.source = 'gmail' WHERE instr(a.entry, ?) > 0 ORDER BY a.seq")
    .all(JSON.stringify(draftId)) as Array<{ entry: string; tool: string | null }>;
  let hash: string | null = null;
  let created = false;
  for (const { entry, tool } of rows) {
    let saved: { source?: unknown; agent?: unknown; args?: Args | null } | null;
    try { saved = JSON.parse(entry) as typeof saved; } catch { continue; }
    const args = saved?.args;
    if (saved?.source !== "gmail" || !args || args.written !== true || args.account !== accountId || args.draft_id !== draftId) continue;
    if (saved.agent !== agent.id || args.agent_added_at !== agent.created_at) return null;
    if (tool !== (created ? "gmail_update_draft" : "gmail_create_draft")) return null;
    created = true;
    hash = typeof args.stored_sha256 === "string" ? args.stored_sha256 : null;
  }
  return hash;
}

/** The messages that one entry names as the original ones. */
const originalsOf = (args: Args): string[] => [...textOf(args.reply_to_message_id), ...textOf(args.forward_message_id)];
/** The messages that the audit entries of one draft name as its original messages. */
const recorded = (find: Find, draftId: string): string[] => find(draftId).filter((args) => args.draft_id === draftId).flatMap(originalsOf);
/**
 * The original messages of an email or draft that Warden made, by its message ID. The entry of a draft can be another one than the
 * entry with this message ID, such as the one of its send. A direct send has no draft, and its own entry names them.
 */
const recordedFor = (find: Find, messageId: string): string[] => find(messageId).filter((args) => args.message_id === messageId)
  .flatMap((args) => typeof args.draft_id === "string" ? recorded(find, args.draft_id) : originalsOf(args));
/**
 * Only a forward starts a thread of its own. The original message of a reply is in the thread, and the gate reads it there.
 * A draft that Warden deleted or sent says nothing about another draft in its thread.
 */
const recordedIn = (find: Find, threadId: string, ended: ReadonlySet<string>): string[] => find(threadId)
  .filter((args) => args.thread_id === threadId && typeof args.forward_message_id === "string" && !(typeof args.draft_id === "string" && ended.has(args.draft_id))).flatMap(originalsOf);

/** These messages, and each earlier one that they come from, through drafts and direct sends of Warden. */
function chain(find: Find, first: string[]): string[] {
  const origins = new Set(first);
  // A Set also gives the entries that come while the loop runs, each of them one time.
  for (const origin of origins) for (const earlier of recordedFor(find, origin)) origins.add(earlier);
  return [...origins];
}

/* ---------- The drafts and the unresolved saves (migration 007) ---------- */

interface DraftRow { draft_id: string; created_by_warden: number; origins_json: string }
interface SaveRow { thread_id: string | null; origins_json: string; started_at: string }
const listOf = (row: { origins_json: string }): string[] => JSON.parse(row.origins_json) as string[];

/** What Warden learns from its own changes. Each method runs in the transaction of the audit entry of the change. */
export class DraftRecords {
  constructor(private readonly db: SqlDatabase) {}

  /**
   * Right before Warden asks Gmail for a new draft with content of other messages. `id`: the command of the save. The row stays until
   * this one save has a result, so also after a crash or a lost answer. No other draft and no list of Gmail ever closes it.
   */
  started(save: { id: string; account: string; threadId: string | null; origins: readonly string[]; at: string }): void {
    if (!save.origins.length) return;
    statement(this.db, "INSERT OR REPLACE INTO gmail_unresolved_saves (id, account, thread_id, origins_json, started_at) VALUES (?, ?, ?, ?, ?)")
      .run(save.id, save.account, save.threadId, JSON.stringify(chain(entriesIn(this.db), [...save.origins])), save.at);
  }
  /** Proof that Gmail did not make the draft of this save. */
  failed(id: string): void { statement(this.db, "DELETE FROM gmail_unresolved_saves WHERE id = ?").run(id); }
  /** Gmail gave the ID of the new draft of this save. Only this method says that Warden created a draft. */
  created(id: string, draft: { account: string; draftId: string; messageId: string | null; threadId: string | null; origins: readonly string[] }): void {
    // A row of this draft is there only when an update came first, and the update then has the newer message ID.
    statement(this.db, `INSERT INTO gmail_drafts (account, draft_id, created_by_warden, message_id, thread_id, origins_json) VALUES (?, ?, 1, ?, ?, ?)
      ON CONFLICT (account, draft_id) DO UPDATE SET created_by_warden = 1, origins_json = excluded.origins_json`)
      .run(draft.account, draft.draftId, draft.messageId, draft.threadId, JSON.stringify(chain(entriesIn(this.db), [...draft.origins])));
    this.failed(id);
  }
  /** An update proves who changed the draft, not who created it. So the creator and the original messages stay, and each unresolved save too. */
  updated(draft: { account: string; draftId: string; messageId: string | null; threadId: string | null }): void {
    statement(this.db, `INSERT INTO gmail_drafts (account, draft_id, created_by_warden, message_id, thread_id) VALUES (?, ?, 0, ?, ?)
      ON CONFLICT (account, draft_id) DO UPDATE SET message_id = COALESCE(excluded.message_id, message_id), thread_id = COALESCE(excluded.thread_id, thread_id)`)
      .run(draft.account, draft.draftId, draft.messageId, draft.threadId);
  }
  /** Gmail confirmed that the draft is gone. Another draft in its thread is then not this one. */
  ended(account: string, draftId: string, state: "deleted" | "sent"): void {
    statement(this.db, "UPDATE gmail_drafts SET state = ? WHERE account = ? AND draft_id = ?").run(state, account, draftId);
  }
}

const COLUMNS = "SELECT draft_id, created_by_warden, origins_json FROM gmail_drafts";
const draftBy = (db: SqlDatabase, account: string, draftId: string | null, messageId: string | null): DraftRow | undefined =>
  (draftId !== null ? statement(db, `${COLUMNS} WHERE account = ? AND draft_id = ?`).get(account, draftId)
    : statement(db, `${COLUMNS} WHERE account = ? AND message_id = ?`).get(account, messageId)) as DraftRow | undefined;
/** The drafts in this thread that Warden deleted or sent. */
const endedIn = (db: SqlDatabase, account: string, threadId: string | null): ReadonlySet<string> => new Set(threadId === null ? []
  : (statement(db, `${COLUMNS} WHERE account = ? AND thread_id = ? AND state <> 'active'`).all(account, threadId) as DraftRow[]).map((row) => row.draft_id));

/** The clock of Gmail and the clock of Warden can differ by this much. */
const CLOCK_SKEW_MS = 300_000;
/** The saves of this account with no known result. When the owner says that a change did not happen (reconcile), its save is over too. */
const unresolvedIn = (db: SqlDatabase, account: string): SaveRow[] =>
  statement(db, `SELECT s.thread_id, s.origins_json, s.started_at FROM gmail_unresolved_saves s LEFT JOIN write_executions w ON w.command_id = s.id
    WHERE s.account = ? AND NOT (w.state IS 'reconciled' AND w.resolution IS 'not_applied')`).all(account) as SaveRow[];
/**
 * The original messages of each save that can have made this draft. A reply is in the thread of its save. A forward starts a thread that
 * only the result names. So nothing but the time tells a lost forward from another draft, and Warden never compares their text.
 * `threadId` null: unknown. `at`: the time of the draft in Gmail, or null when Gmail gave none.
 */
const possibleOrigins = (saves: readonly SaveRow[], { threadId, at }: { threadId: string | null; at: number | null }): string[] =>
  saves.filter((save) => (save.thread_id === null || threadId === null || save.thread_id === threadId) &&
    !(at !== null && at < Date.parse(save.started_at) - CLOCK_SKEW_MS)).flatMap(listOf);

/** A message that is a draft now, or that can be one (mayBeDraft). `at`: as in possibleOrigins. */
export interface DraftNow { id: string; threadId: string; at: number | null }
/** The original messages of the unresolved saves that can have made this draft. None when Warden knows which save created it. */
function unsureOrigins(db: SqlDatabase, account: string, draftId: string | null, draft: DraftNow | null): string[] {
  const saves = draft ? unresolvedIn(db, account) : [];
  return !draft || !saves.length || draftBy(db, account, draftId, draft.id)?.created_by_warden === 1 ? [] : possibleOrigins(saves, draft);
}

/* ---------- The original messages, for a change ---------- */

/**
 * The messages that a draft of Warden replies to or forwards. An original message can come from Warden too, such as a
 * forward that went out. Its own original messages are then in the list, because their text can be in the draft. The audit entry of each new draft has their IDs, also when a rule
 * allowed the draft without a request. Warden never deletes an audit entry. A draft keeps its ID when its content changes.
 * A draft that an unresolved save can have made has the original messages of that save too.
 */
export function draftOrigins(db: SqlDatabase, account: string, draftId: string, draft: DraftNow): string[] {
  const find = entriesIn(db);
  return chain(find, [...recorded(find, draftId), ...unsureOrigins(db, account, draftId, draft)]);
}

/**
 * The same messages for a draft or a sent email that a call names by its message ID. Each change of a draft gives it another
 * message ID, and the audit entry of each change by Warden has the new one. After an edit in Gmail, no entry has the message ID,
 * but a draft keeps its thread. `draft`: the message when it can be a draft now. null: only the message ID counts.
 */
export function messageOrigins(db: SqlDatabase, account: string, messageId: string, draft: DraftNow | null): string[] {
  const find = entriesIn(db);
  return chain(find, [...recordedFor(find, messageId), ...(draft === null ? [] : recordedIn(find, draft.threadId, endedIn(db, account, draft.threadId))), ...unsureOrigins(db, account, null, draft)]);
}

/** What a change names now: its draft, its thread, and its messages with every message of the thread. `draft`: the message that the call changes, when it can be a draft. */
export interface OriginQuery { account: string; draftId: string | null; threadId: string | null; messageIds: string[]; draft: DraftNow | null }
/**
 * The original messages of all of them, as Warden knows them now. Another call can record one at any moment. A thread can have
 * many messages, so this reads the audit log one time for all of them.
 */
export function currentOrigins(db: SqlDatabase, { account, draftId, threadId, messageIds, draft }: OriginQuery): string[] {
  if (draftId === null && threadId === null && !messageIds.length) return [];
  // An entry without one of these names gives no original message.
  const entries = argsOf(statement(db, "SELECT entry FROM audit WHERE instr(entry, '\"draft_id\"') > 0 OR instr(entry, '\"reply_to_message_id\"') > 0 OR instr(entry, '\"forward_message_id\"') > 0").all() as Array<{ entry: string }>);
  const find: Find = () => entries;
  return chain(find, [...(draftId === null ? [] : recorded(find, draftId)), ...(threadId === null ? [] : recordedIn(find, threadId, endedIn(db, account, threadId))),
    ...messageIds.flatMap((id) => recordedFor(find, id)), ...unsureOrigins(db, account, draftId, draft)]);
}

/* ---------- The original messages, for a read ---------- */

/** A message as an email read finds it. A draft of the Gmail MCP path has the ID "d-" and its draft ID. `inThread`: as in MessageMeta. */
export interface FoundMessage { id: string; threadId: string; labelIds: string[]; at: string; inThread?: string | null }

/**
 * The original messages of each of these messages that is a draft of Warden, by message ID. The text or the subject of an original
 * message is in the draft, so a read of the draft needs the rules for both. A message that is not in the answer has none.
 * - A draft that Warden saved: its original messages, and the ones that these come from.
 * - Another draft in the thread of such a draft: the same ones, because an edit in Gmail gives a draft a new message ID. This ends
 *   when Warden deletes or sends its draft.
 * - A draft that an unresolved save can have made: the original messages of that save. Only a draft that Warden created with a known
 *   result is free of them. An update through Warden does not show who created the draft.
 * A message without any label can be a draft too. A sent email has none here: the owner approved its whole text, or sent it.
 * This reads two indexed tables, for this account only. It never reads the audit log, and it makes no request to Gmail.
 */
export function readOrigins(db: SqlDatabase, account: string, messages: readonly FoundMessage[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const candidates = messages.filter(({ labelIds }) => labelIds.includes("DRAFT") || !labelIds.includes("SENT"));
  if (!candidates.length) return found;
  const saves = unresolvedIn(db, account);
  // Most accounts end here.
  if (!saves.length && !statement(db, "SELECT 1 FROM gmail_drafts WHERE account = ? AND origins_json <> '[]' LIMIT 1").get(account)) return found;
  for (const message of candidates) {
    const own = draftBy(db, account, message.id.startsWith("d-") ? message.id.slice(2) : null, message.id);
    const first = own ? listOf(own) : [];
    if (own?.created_by_warden !== 1 && mayBeDraft(message)) {
      const threadId = message.inThread === undefined ? message.threadId : message.inThread;
      // A draft with an own row is not another draft of the thread.
      if (!own && threadId !== null) first.push(...(statement(db, `${COLUMNS} WHERE account = ? AND thread_id = ? AND state = 'active'`).all(account, threadId) as DraftRow[]).flatMap(listOf));
      const at = Date.parse(message.at);
      first.push(...possibleOrigins(saves, { threadId, at: at > 0 ? at : null }));
    }
    const origins = [...new Set(first)].filter((id) => id !== message.id);
    if (origins.length) found.set(message.id, origins);
  }
  return found;
}
