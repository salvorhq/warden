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
export interface DraftAgent { id: string; created_at: string; uid?: string }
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
    // An entry from before version 8 has no identity. Two agents can have the same ID and the same time, so the owner decides.
    if (typeof args.agent_uid !== "string" || args.agent_uid !== agent.uid) return null;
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
/** Only a forward starts a thread of its own. The original message of a reply is in the thread, and the gate reads it there. */
const recordedIn = (find: Find, threadId: string): string[] => find(threadId).filter((args) => args.thread_id === threadId && typeof args.forward_message_id === "string").flatMap(originalsOf);

/** These messages, and each earlier one that they come from, through drafts and direct sends of Warden. */
function chain(find: Find, first: string[]): string[] {
  const origins = new Set(first);
  // A Set also gives the entries that come while the loop runs, each of them one time.
  for (const origin of origins) for (const earlier of recordedFor(find, origin)) origins.add(earlier);
  return [...origins];
}

/**
 * The messages that a draft of Warden replies to or forwards. An original message can come from Warden too, such as a
 * forward that went out. Its own original messages are then in the list, because their text can be in the draft. The audit entry of each new draft has their IDs, also when a rule
 * allowed the draft without a request. Warden never deletes an audit entry. A draft keeps its ID when its content changes.
 */
export function draftOrigins(db: SqlDatabase, draftId: string): string[] { const find = entriesIn(db); return chain(find, recorded(find, draftId)); }

/**
 * The same messages for a draft or a sent email that a call names by its message ID. Each change of a draft gives it another
 * message ID, and the audit entry of each change by Warden has the new one. After an edit in Gmail, no entry has the message ID,
 * but a draft keeps its thread. `threadId`: the thread of a message that is a draft now. null: only the message ID counts.
 */
export function messageOrigins(db: SqlDatabase, messageId: string, threadId: string | null): string[] {
  const find = entriesIn(db);
  return chain(find, [...recordedFor(find, messageId), ...(threadId === null ? [] : recordedIn(find, threadId))]);
}

/** What a change names now: its draft, its thread, and its messages with every message of the thread. */
export interface OriginQuery { draftId: string | null; threadId: string | null; messageIds: string[] }
/**
 * The original messages of all of them, as the audit log has them now. Another call can record one at any moment. A thread can have
 * many messages, so this reads the audit log one time for all of them.
 */
export function currentOrigins(db: SqlDatabase, { draftId, threadId, messageIds }: OriginQuery): string[] {
  if (draftId === null && threadId === null && !messageIds.length) return [];
  // An entry without one of these names gives no original message.
  const entries = argsOf(statement(db, "SELECT entry FROM audit WHERE instr(entry, '\"draft_id\"') > 0 OR instr(entry, '\"reply_to_message_id\"') > 0 OR instr(entry, '\"forward_message_id\"') > 0").all() as Array<{ entry: string }>);
  const find: Find = () => entries;
  return chain(find, [...(draftId === null ? [] : recorded(find, draftId)), ...(threadId === null ? [] : recordedIn(find, threadId)), ...messageIds.flatMap((id) => recordedFor(find, id))]);
}

/** A sent email in a thread. `isSent`: true for another message of the thread that went out from this account. */
export interface AnswerQuery { accountId: string; threadId: string; messageId: string; isSent: (messageId: string) => boolean }
/**
 * The message that a reply to this message is about, for the check of a repeated reply. When Warden sent the message as a reply, that
 * is the message that Warden answered, so a retry after the send finds the first reply. An email that the owner sent stays itself.
 * A send whose answer Warden lost can be the sent message too, also when the owner reconciled it as applied: nobody told Warden its
 * message ID. The owner can also have sent that message. `unsure` then says that `id` is only a guess.
 */
export function answeredMessage(db: SqlDatabase, { accountId, threadId, messageId, isSent }: AnswerQuery): { id: string; unsure: boolean } {
  const find: Find = (id) => entriesIn(db)(id).filter((args) => args.account === accountId);
  /** What an entry says that it answers. A send of a draft does not say it, but the entry that created the draft does. */
  const answers = (args: Args): string | undefined => typeof args.draft_id !== "string" ? textOf(args.reply_to_message_id)[0]
    : find(args.draft_id).filter((each) => each.draft_id === args.draft_id).flatMap((each) => textOf(each.reply_to_message_id))[0];
  const lost = argsOf(statement(db, `SELECT a.entry FROM write_executions w JOIN audit a ON a.seq = w.intent_seq WHERE w.source = 'gmail' AND w.tool IN ('gmail_send_message','gmail_send_draft')
    AND (w.state IN ('intent','outcome_unknown') OR w.resolution = 'applied') ORDER BY w.intent_seq DESC`).all() as Array<{ entry: string }>)
    .filter((args) => args.account === accountId && args.thread_id === threadId).map(answers);
  const seen = new Set<string>();
  let id = messageId;
  let unsure = false;
  while (isSent(id) && !seen.has(id)) {
    seen.add(id);
    const sent = find(id).filter((args) => args.message_id === id && args.written === true && args.thread_id === threadId); // Not a change of labels, which names no thread.
    let next = sent.map(answers).find((each) => each !== undefined);
    // The newest lost send first. One that answers this message cannot be this message.
    while (next === undefined && !sent.length && lost.length) { const each = lost.shift(); if (each !== id) { next = each; unsure ||= each !== undefined; } }
    if (next === undefined) break;
    id = next;
  }
  return { id, unsure };
}
