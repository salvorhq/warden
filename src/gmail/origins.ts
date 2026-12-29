import type { AuditLog } from "../audit.js";
import type { SqlDatabase } from "../ports/sql.js";
import type { SavedDraft } from "./api.js";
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

/** A message as an email read finds it. A draft of the Gmail MCP path has the ID "d-" and its draft ID. */
export interface FoundMessage { id: string; threadId: string; labelIds: string[]; at: string }
/** The clock of Gmail and the clock of Warden can differ by this much. */
export const CLOCK_SKEW_MS = 300_000;
interface Save { command: string; tool: string; state: string; open: boolean; started: number; changed: number; intent: number; agent: string; request: string | null; args: Args }

/** Each Gmail change has one row here, so this reads only their audit entries. */
function savesIn(db: SqlDatabase): Save[] {
  const rows = statement(db, "SELECT a.entry, w.* FROM write_executions w JOIN audit a ON a.seq = COALESCE(w.result_seq, w.intent_seq) WHERE w.source = 'gmail'")
    .all() as Array<{ entry: string; command_id: string; request_id: string | null; agent: string; tool: string; state: string; resolution: string | null; intent_seq: number; created_at: string; updated_at: string }>;
  return rows.flatMap((row): Save[] => argsOf([row]).map((args) => ({ command: row.command_id, request: row.request_id, agent: row.agent, tool: row.tool, state: row.state, args,
    started: Date.parse(row.created_at), changed: Date.parse(row.updated_at), intent: row.intent_seq,
    open: row.state === "intent" || row.state === "outcome_unknown" || row.state === "reconciled" && row.resolution !== "not_applied" })));
}

/** The note of the audit entry that ends the search for the draft of a save (LostDrafts). */
const LOST_DRAFT = "lost_draft";
/** A new forward starts its own thread, and only the result of the save names that thread. Here Warden never got the result. */
const isLost = ({ tool, state, args }: Save): boolean =>
  tool === "gmail_create_draft" && state !== "failed_before_send" && args.written !== true && args.thread_id === undefined && typeof args.forward_message_id === "string";
/** What Warden found out later about the lost forwards, by command. `draft_id`: the draft itself. `possible`: the drafts that can be it. */
function settledIn(db: SqlDatabase, saves: readonly Save[]): Map<string, Args> {
  const found = new Map<string, Args>();
  if (!saves.some(isLost)) return found;
  for (const { entry } of statement(db, "SELECT entry FROM audit WHERE instr(entry, ?) > 0 ORDER BY seq").all(`"note":"${LOST_DRAFT}"`) as Array<{ entry: string }>) {
    const { note, args, write } = JSON.parse(entry) as { note?: unknown; args?: Args | null; write?: { command_id?: unknown } };
    if (note === LOST_DRAFT && args && typeof write?.command_id === "string") found.set(write.command_id, args);
  }
  return found;
}
/** The IDs of the drafts in `possible`: each thread, and each draft in the form of the Gmail MCP path. */
const possibleIn = (args: Args): string[] => typeof args.possible === "string" ? JSON.parse(args.possible) as string[] : [];

/** A forward whose draft Warden still looks for. `hash`: emailHash of its content. `changed`: the time of its last known state. */
export interface LostSave { command: string; request: string | null; agent: string; intent: number; account: string; original: string; hash: string | null; started: number; changed: number }
export function lostSaves(db: SqlDatabase, accountId: string): LostSave[] {
  const saves = savesIn(db);
  const settled = settledIn(db, saves);
  return saves.filter((save) => isLost(save) && save.open && save.args.account === accountId && !settled.has(save.command))
    .map(({ command, request, agent, intent, started, changed, args }) => ({ command, request, agent, intent, started, changed, account: accountId,
      original: args.forward_message_id as string, hash: typeof args.content_sha256 === "string" ? args.content_sha256 : null }))
    .sort((a, b) => a.started - b.started);
}
/** The drafts of this account that belong to a save already. No lost save made them. */
export function placedDrafts(db: SqlDatabase, accountId: string): Set<string> {
  const saves = savesIn(db);
  return new Set([...saves.filter(({ args }) => args.written === true).map(({ args }) => args), ...settledIn(db, saves).values()]
    .filter((args) => args.account === accountId).flatMap((args) => textOf(args.draft_id)));
}
/**
 * Ends the search: `draft` is the draft of the save, or null and each of `possible` can be it. The result of the write stays unknown.
 * The entry has the IDs only, and the owner sees it with the other steps of the request. Another call can be first, and its entry stays.
 */
export function settleLostSave({ db, audit, now }: { db: SqlDatabase; audit: Pick<AuditLog, "append">; now: () => Date }, save: LostSave, draft: SavedDraft | null, possible: readonly SavedDraft[]): void {
  db.transaction(() => {
    if (!lostSaves(db, save.account).some(({ command }) => command === save.command) || draft && placedDrafts(db, save.account).has(draft.id)) return;
    audit.append({ ts: now().toISOString(), agent: save.agent, tool: "gmail_create_draft", question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none", weak: false,
      status: "ok", request_id: save.request, source: "gmail", note: LOST_DRAFT, write: { command_id: save.command, phase: "receipt", outcome: "outcome_unknown", intent_seq: save.intent },
      args: { account: save.account, forward_message_id: save.original, ...(draft ? { draft_id: draft.id, message_id: draft.messageId, thread_id: draft.threadId }
        : { possible: JSON.stringify([...new Set(possible.flatMap(({ id, threadId }) => [threadId, `d-${id}`]))]) }) } });
  }).immediate();
}

/**
 * The original messages of each of these messages that is a draft of Warden, by message ID. The text or the subject of an original
 * message is in the draft, so a read of the draft needs the rules for both. A message that is not in the answer has none.
 * - A draft that Warden saved: its recorded original messages, and the ones that these come from.
 * - Another draft in the thread of such a draft: the same ones, because an edit in Gmail gives a draft a new message ID.
 * - Another draft that can be a save with no known result, such as a lost answer or a call that still runs: the original messages
 *   of that save. LostDrafts looks for the draft of such a save. After that, only the draft that it found counts, or the ones that can
 *   be it, also when the owner confirmed the save.
 * A sent email has none here: the owner approved its whole text, or sent it.
 */
export function readOrigins(db: SqlDatabase, accountId: string, messages: readonly FoundMessage[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const candidates = messages.filter(({ labelIds }) => labelIds.includes("DRAFT") || !labelIds.includes("SENT"));
  if (!candidates.length) return found;
  const saves = savesIn(db);
  const settled = settledIn(db, saves);
  const every = [...saves.map((save) => save.args), ...settled.values()];
  const find: Find = () => every;
  const here = (args: Args) => args.account === accountId;
  const drafts = saves.filter(({ tool, command, args }) => (tool === "gmail_create_draft" || tool === "gmail_update_draft") && here(args) && !settled.has(command));
  const known = [...drafts.map(({ args }) => args).filter((args) => args.written === true), ...[...settled.values()].filter(here)].filter((args) => typeof args.draft_id === "string");
  const unsure = [...settled.values()].filter(here).map((args) => ({ args, ids: new Set(possibleIn(args)) }));
  for (const message of candidates) {
    const isDraft = message.labelIds.includes("DRAFT");
    const named = message.id.startsWith("d-") ? message.id.slice(2) : undefined;
    const own = known.find((args) => named === undefined ? args.message_id === message.id : args.draft_id === named);
    let first: string[] = [];
    if (own) first = recorded(find, own.draft_id as string);
    else if (isDraft) {
      const at = Date.parse(message.at);
      const saved = drafts.filter(({ tool, open, started, args }) => {
        if (args.thread_id === message.threadId) return open;
        // The thread of a new forward is not known before its result. An older draft is not that forward. Gmail gave no time: 0.
        return open && tool === "gmail_create_draft" && args.thread_id === undefined && !(at > 0 && at < started - CLOCK_SKEW_MS);
      }).map(({ args }) => args);
      first = [...saved, ...known.filter((args) => args.thread_id === message.threadId),
        ...unsure.filter(({ ids }) => ids.has(message.threadId) || ids.has(message.id)).map(({ args }) => args)].flatMap(originalsOf);
    }
    const origins = chain(find, first).filter((id) => id !== message.id);
    if (origins.length) found.set(message.id, origins);
  }
  return found;
}
