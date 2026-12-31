import type { SqlDatabase } from "../ports/sql.js";
import { statement } from "../store/sqlite/statements.js";

const textOf = (value: unknown): string[] => typeof value === "string" ? [value] : [];

type Args = Record<string, unknown>;
/** The fields of an audit entry that createdAlone reads. */
interface Entry { source?: unknown; tool?: unknown; ts?: unknown; request_id?: unknown; args?: Args | null; write?: { phase?: unknown; outcome?: unknown } | null }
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

/**
 * True only when the audit log proves that Warden created this draft in this account as a new email (HAR-130): no reply, no forward and
 * not in an existing thread. The first write that names the draft must be its successful creation, and each later one must be a change
 * of the draft in the same thread. Each entry that is missing, ambiguous or not readable gives false.
 * `account`: the row of now. An entry from before its creation is about an earlier account with the same ID.
 * `threadId`: the thread of the draft now. A draft keeps its thread.
 */
export function createdAlone(db: SqlDatabase, account: { id: string; created_at: string }, draftId: string, threadId: string): boolean {
  /** Each entry that has this text, the oldest first. null: one of them is not readable. */
  const entriesWith = (text: string): Entry[] | null => {
    const rows = statement(db, "SELECT entry FROM audit WHERE instr(entry, ?) > 0 ORDER BY seq").all(JSON.stringify(text)) as Array<{ entry: string }>;
    try { return rows.map(({ entry }) => JSON.parse(entry) as Entry); } catch { return null; }
  };
  /** The entry of an approved write has the tool check_request or approve_request. The entries of its request name the Gmail tool. */
  const toolOf = (entry: Entry): unknown => {
    if (entry.tool !== "check_request" && entry.tool !== "approve_request") return entry.tool;
    if (typeof entry.request_id !== "string") return null;
    const tools = new Set(entriesWith(entry.request_id)?.filter((e) => e.source === "gmail" && e.request_id === entry.request_id).map((e) => e.tool)
      .filter((tool) => typeof tool === "string" && tool.startsWith("gmail_")));
    return tools.size === 1 ? [...tools][0] : null;
  };
  let created = false;
  for (const entry of entriesWith(draftId) ?? [null]) {
    if (!entry) return false;
    const { source, args, write, ts } = entry;
    if (source !== "gmail" || !args || args.account !== account.id || args.draft_id !== draftId) continue;
    // gmail_create_draft always records the original of a reply, of a forward and of a draft in an existing thread.
    if ("reply_to_message_id" in args || "forward_message_id" in args) return false;
    if (args.written !== true) continue;
    if (write?.phase !== "result" || write.outcome !== "succeeded" || typeof ts !== "string" || ts < account.created_at || args.thread_id !== threadId) return false;
    if (toolOf(entry) !== (created ? "gmail_update_draft" : "gmail_create_draft")) return false;
    created = true;
  }
  return created;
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

/**
 * The original messages that the audit log records for a draft of Warden Cloud whose origin the draft itself does not show (HAR-130): of the draft,
 * and of each forward in its thread, with each earlier original. []: the log records none, so the origin is unknown.
 * null: an entry that names one of them is not readable, so nobody knows if there are more.
 * An entry of another account does not count, because another mailbox can have the same IDs. But the mailbox of this account can have had another
 * account ID before. So an entry stays out only when it is from the time of another account that is connected now.
 */
export function recordedOriginals(db: SqlDatabase, accountId: string, draftId: string, threadId: string): string[] | null {
  const others = new Map((statement(db, "SELECT id, created_at FROM email_accounts WHERE id <> ?").all(accountId) as Array<{ id: string; created_at: string }>).map((a) => [a.id, a.created_at]));
  const elsewhere = (entry: string): boolean => {
    try {
      const { ts, args } = JSON.parse(entry) as Entry;
      const since = typeof args?.account === "string" ? others.get(args.account) : undefined;
      return since !== undefined && typeof ts === "string" && ts >= since;
    } catch { return false; }
  };
  const rows = (statement(db, "SELECT entry FROM audit WHERE instr(entry, '\"draft_id\"') > 0 OR instr(entry, '\"reply_to_message_id\"') > 0 OR instr(entry, '\"forward_message_id\"') > 0 OR instr(entry, ?) > 0 OR instr(entry, ?) > 0")
    .all(JSON.stringify(draftId), JSON.stringify(threadId)) as Array<{ entry: string }>).filter(({ entry }) => !elsewhere(entry));
  const entries = argsOf(rows);
  const find: Find = () => entries;
  const origins = chain(find, [...recorded(find, draftId), ...recordedIn(find, threadId)]);
  // An original that Warden sent from a draft: the entries of that draft count too.
  const names = new Set([draftId, threadId, ...origins]);
  for (const args of entries) if (typeof args.message_id === "string" && origins.includes(args.message_id) && typeof args.draft_id === "string") names.add(args.draft_id);
  const named = (args: Args) => [args.draft_id, args.message_id, args.thread_id].some((id) => typeof id === "string" && names.has(id));
  const bad = (value: unknown) => typeof value !== "string" || !value;
  if (entries.some((args) => named(args) && ["reply_to_message_id", "forward_message_id"].some((key) => key in args && bad(args[key])))) return null;
  const readable = (entry: string) => { try { JSON.parse(entry); return true; } catch { return false; } };
  return rows.some(({ entry }) => !readable(entry) && [...names].some((id) => entry.includes(JSON.stringify(id)))) ? null : origins;
}

/** True when Warden saved this draft of this account as a forward. A draft keeps its ID, so an update does not change the answer. */
export const isForward = (db: SqlDatabase, accountId: string, draftId: string): boolean => entriesIn(db)(draftId).some((args) =>
  args.written === true && args.account === accountId && args.draft_id === draftId && typeof args.forward_message_id === "string");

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
