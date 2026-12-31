import type { AuditEntry, AuditItem } from "../audit.js";
import type { PendingStore, RequestWaitState } from "../pending.js";
import { NEW_DRAFT_REASON } from "../policy.js";
import { agentName, ruleSentence, targetPhrase, type AgentNamer, type ChatNames } from "./words.js";

/** turn an audit entry into plain sentences. The raw entry stays in the "Details" part of the entry page. */

export type EntryKind = "requests" | "approvals" | "denials" | "partial" | "rules";

/** An item of the entry was denied. Other items can have another result. */
const hasDenial = (entry: AuditEntry): boolean => entry.items.some((i) => i.approval === "deny" || i.outcome === "denied" || i.decision === "deny");

/**
 * The kind of an entry. "denials": nothing was allowed. "partial": one item was allowed and another was denied. A denied
 * item next to an item that still waits is a request: the owner has a decision to make. Without a lookup, a "pending" item waits.
 */
export function auditKind(entry: AuditEntry, lookup?: WaitLookup): EntryKind {
  if (entry.tool === "rule_change") return "rules";
  if (hasDenial(entry)) return stillWaits(entry, lookup) ? "requests" : partlyAllowed(entry) || partlyApproved(entry) ? "partial" : "denials";
  if (entry.items.some(approvedItem)) return "approvals";
  return "requests";
}

export const accessChange = (entry: AuditEntry): string | null =>
  ["connected", "disconnected", "revoked"].includes(entry.status) ? `Access ${entry.status}` : null;

/** Only completed decisions and administrative changes belong on the Dashboard. */
export function majorEvent(entry: AuditEntry): boolean {
  if (waiting(entry) || entry.status === "pending") return false;
  if (entry.write?.phase === "intent" || entry.write?.phase === "receipt") return false;
  // Only a new client answer belongs here. The owner path records its answer in owner_decision.
  if (entry.tool === "check_request") return entry.approval_path === "elicitation" && entry.items.some((i) => i.approval !== undefined);
  if (entry.rule || entry.tool_change || entry.trust || entry.withdrawal) return true;
  if (["rule_change", "request_expired", "write_reconcile", "owner_decision", "beeper_draft_ended"].includes(entry.tool)) return true;
  if (accessChange(entry)) return true;
  return auditKind(entry) !== "requests";
}

const waiting = (entry: AuditEntry) => entry.items.some((i) => i.outcome === "pending");

/**
 * what a "pending" entry's request is now. An audit entry is written once and keeps "pending" after the request
 * expires or gets an answer, so the pages ask this before they say "Waiting for you".
 */
export type WaitLookup = (entry: AuditEntry) => RequestWaitState;
const stillWaits = (entry: AuditEntry, lookup?: WaitLookup): boolean => waiting(entry) && (lookup ? lookup(entry) : "waiting") === "waiting";

/** item outcomes that show the request got an answer. */
const ANSWERED = new Set(["approved", "returned", "denied", "delivered", "already_delivered", "not_returned", "written", "created", "changed"]);

/**
 * what the later audit entries say about a request, or undefined when they do not say. Expired anywhere wins:
 * expiry is final. Otherwise the newest entry that tells: a "pending" entry means it can still wait (the TTL decides),
 * and an answer means it is settled. Entries that tell nothing (an error, no items) are skipped.
 */
function historyState(entries: AuditEntry[]): RequestWaitState | undefined {
  if (entries.some((e) => e.tool === "request_expired" || e.items.some((i) => i.outcome === "expired"))) return "expired";
  for (let n = entries.length - 1; n >= 0; n--) {
    const e = entries[n]!;
    if (waiting(e)) return undefined;
    if (e.tool === "owner_decision" || e.items.some((i) => i.approval !== undefined || ANSWERED.has(i.outcome))) return "settled";
  }
  return undefined;
}

/**
 * the pending store decides, by request_id. An entry with no request on file (no request_id, or an unknown one)
 * expires by the configured TTL from the time of the entry. Read only: it never applies expiry.
 * between the two, the audit history. When the pending row is gone, later entries for the same request_id that
 * show an answer or an expiry decide, so an old "pending" entry in a decided request is never a TTL guess "waiting".
 */
export function waitLookup(pending: Pick<PendingStore, "waitState">, ttlHours: number, now: number,
  history: ReadonlyArray<{ seq: number; entry: AuditEntry }> = []): WaitLookup {
  const at = new Date(now);
  const cache = new Map<string, RequestWaitState | undefined>();
  let byRequest: Map<string, AuditEntry[]> | undefined;
  const fromHistory = (id: string) => {
    if (!byRequest) {
      byRequest = new Map();
      for (const { entry } of [...history].sort((a, b) => a.seq - b.seq)) {
        if (!entry.request_id) continue;
        const list = byRequest.get(entry.request_id);
        if (list) list.push(entry);
        else byRequest.set(entry.request_id, [entry]);
      }
    }
    return historyState(byRequest.get(id) ?? []);
  };
  return (entry) => {
    if (entry.request_id) {
      if (!cache.has(entry.request_id)) cache.set(entry.request_id, pending.waitState(entry.request_id, at) ?? fromHistory(entry.request_id));
      const state = cache.get(entry.request_id);
      if (state) return state;
    }
    return Date.parse(entry.ts) + ttlHours * 3_600_000 <= now ? "expired" : "waiting";
  };
}

/**
 * the time the event happened. Usually the write time (ts). An expiry entry is written when Warden next reads the
 * request, so it keeps the real expiry time in expired_at. The order of the log stays the write order.
 */
export const eventTime = (entry: AuditEntry): string =>
  entry.tool === "request_expired" && entry.expired_at ? entry.expired_at : entry.ts;

export type ResultTag = { text: string; tone: "allow" | "ask" | "deny" | "" };

const EXPIRED: ResultTag = { text: "Expired", tone: "" };

/**
 * A short label for the result of the entry. null means nothing special.
 * with a lookup, a "pending" entry whose request expired says "Expired", and one whose request has an answer
 * says nothing (the later entries tell the answer). An item that waits comes before a denied item. Without a lookup, the entry speaks for itself, as before.
 */
export function resultTag(entry: AuditEntry, lookup?: WaitLookup): ResultTag | null {
  if (entry.tool === "rule_change") return null;
  if (stillWaits(entry, lookup)) return { text: "Waiting for you", tone: "ask" };
  if (hasDenial(entry)) return { text: "Blocked", tone: "deny" };
  if (waiting(entry) && lookup?.(entry) === "expired") return EXPIRED;
  if (auditKind(entry) === "approvals") return { text: "Approved", tone: "allow" };
  if (entry.items.some((i) => i.outcome === "expired")) return EXPIRED;
  return null;
}

/** The outcomes that gave the agent something, or made the change that it asked for. */
export const GIVEN: ReadonlySet<string> = new Set(["returned", "delivered", "already_delivered", "written", "created", "changed"]);

export type ActivityTag = { text: string; tone: ResultTag["tone"] | "info" };

/**
 * Who refused an item. "unknown": the entry does not say. null: nobody refused it.
 * `approval` is the final decision, not always the owner's answer: a deny rule turns an "allow_once" into "deny". The
 * connectors record that in three ways: the ignored answer, the rule text "rule: deny ...", or an item that is gone.
 * With a deny rule in place the rule decides, whatever the owner answered, so the item then never says "by you".
 */
export function itemDenial(item: AuditItem): "owner" | "rule" | "unknown" | null {
  // The item is gone. No rule and no answer decided, also when the entry records the decision "deny".
  if (item.rule === "resource unavailable" && (item.approval === "deny" || item.decision === "deny")) return "unknown";
  if (item.approval === "deny") {
    if ((item.ignored_answer !== undefined && item.ignored_answer !== "deny") || item.rule.startsWith("rule: deny")) return "rule";
    return "owner";
  }
  if (item.decision === "deny") return "rule";
  return item.outcome === "denied" ? "unknown" : null;
}

/** Who refused an entry. The owner's own answer comes first, then a rule. */
export function entryDenial(entry: AuditEntry): ReturnType<typeof itemDenial> {
  const found = entry.items.map(itemDenial);
  return (["owner", "rule", "unknown"] as const).find((by) => found.includes(by)) ?? null;
}

/** The answer came from the chat. The agent can supply such an answer, so it never counts as the owner's own answer. */
export const weakChat = (entry: AuditEntry): boolean => entry.weak || entry.approval_path === "chat";

/** The entry records an approval of this item. A delivery alone does not prove one: a rule can allow the item. */
export const approvedItem = (item: AuditItem): boolean => item.approval === "allow_once" || (item.approval as string) === "always_allow" || item.outcome === "approved";

/** This call gave the agent one item and denied another. An item that an earlier call delivered does not count. */
export const partlyAllowed = (entry: AuditEntry): boolean => {
  const given = (i: AuditItem) => GIVEN.has(i.outcome) && i.outcome !== "already_delivered";
  return entry.items.some(given) && entry.items.some((i) => !GIVEN.has(i.outcome) && itemDenial(i) !== null);
};
/** The answer approved one item and denied another, and the call gave the agent nothing yet. */
export const partlyApproved = (entry: AuditEntry): boolean => !partlyAllowed(entry)
  && entry.items.some((i) => itemDenial(i) === null && !GIVEN.has(i.outcome) && (i.approval !== undefined || i.outcome === "approved"))
  && entry.items.some((i) => itemDenial(i) !== null);
/** The entry is a denial, gave the agent nothing, and has no item that waited for an answer. */
const blocked = (entry: AuditEntry): boolean => hasDenial(entry) && !waiting(entry) && !partlyAllowed(entry);

export type ActivityDecision = "rule" | "withdrawn" | "refused" | "deny" | "denied" | "approved" | "chat" | "chat_denied" | "partial" | "mixed" | "allow" | "no_approval" | "waiting" | "expired";

const denialOf = (entry: AuditEntry, by: ReturnType<typeof itemDenial>): ActivityDecision =>
  by === "owner" ? (weakChat(entry) ? "chat_denied" : "refused") : by === "rule" ? "deny" : "denied";
/** A new draft that no rule covers. No rule of the owner allowed it, so no text may say that. */
const isNewDraft = (item: AuditItem): boolean => item.decision === "allow" && item.rule_source === "default" && !!item.rule?.startsWith(NEW_DRAFT_REASON);
const allowOf = (item: AuditItem | undefined): ActivityDecision => item && isNewDraft(item) ? "no_approval" : "allow";
const approvalOf = (entry: AuditEntry): ActivityDecision => (weakChat(entry) ? "chat" : "approved");

/**
 * The one decision of an entry, for its label (activityTag). The "Decision or status" filter reads activityDecisions(),
 * which starts from it, so a filter always gives the entries that show its label. null: a result with no decision.
 * "refused": the owner denied it. "deny": a rule denied it. "denied": the entry does not say who denied it.
 * "chat" and "chat_denied": the answer came from the chat. "partial": one item was given and another was denied.
 * "mixed": the answer approved one item and denied another. "no_approval": a new draft that no rule covers.
 */
export function activityDecision(entry: AuditEntry, lookup?: WaitLookup): ActivityDecision | null {
  if (entry.rule) return "rule";
  if (entry.withdrawal) return "withdrawn";
  switch (resultTag(entry, lookup)?.text) {
    case "Blocked": return partlyAllowed(entry) ? "partial" : partlyApproved(entry) ? "mixed" : denialOf(entry, entryDenial(entry));
    case "Approved": return approvalOf(entry);
    case "Expired": return "expired";
    case "Waiting for you": return "waiting";
  }
  const given = entry.items.find((i) => GIVEN.has(i.outcome) || isNewDraft(i) && i.outcome === "drafted");
  return given && entry.items.every((i) => i.decision === "allow" && i.approval === undefined) ? allowOf(given) : null;
}

/** Every decision of an entry, for the filter. An entry with a denied item next to another result also has the decisions of its items: who allowed and who denied. */
export function activityDecisions(entry: AuditEntry, lookup?: WaitLookup): ActivityDecision[] {
  const decision = activityDecision(entry, lookup);
  if (decision === null) return [];
  if (decision !== "partial" && decision !== "mixed" && !(decision === "waiting" && hasDenial(entry))) return [decision];
  const found = new Set<ActivityDecision>([decision]);
  // The label says "Waiting for you", but the agent already got a part.
  if (partlyAllowed(entry)) found.add("partial");
  for (const item of entry.items) {
    const denial = itemDenial(item);
    if (denial !== null) { if (!GIVEN.has(item.outcome)) found.add(denialOf(entry, denial)); }
    else if (item.approval !== undefined) found.add(approvalOf(entry));
    else if (item.decision === "allow" && GIVEN.has(item.outcome)) found.add(allowOf(item));
  }
  return [...found];
}

/**
 * The entry asked the owner, whatever came of it. An "ask" decision alone does not prove that: without an approval path
 * the call ends and no request exists. An answer, an approval path, a request or a waiting item proves it.
 */
export const askedOwner = (entry: AuditEntry): boolean => entry.items.some((i) => i.approval !== undefined
  || (i.decision === "ask" && i.outcome !== "no_approval_path"
    && (entry.approval_path !== "none" || entry.request_id !== null || i.outcome === "pending" || i.outcome === "expired")));

const ACTIVITY_TAG: Record<Exclude<ActivityDecision, "rule">, ActivityTag> = {
  withdrawn: { text: "Withdrawn by you", tone: "deny" },
  refused: { text: "Denied by you", tone: "deny" },
  deny: { text: "Denied by rule", tone: "deny" },
  denied: { text: "Denied", tone: "deny" },
  approved: { text: "Approved by you", tone: "allow" },
  chat: { text: "Approved in chat", tone: "allow" },
  chat_denied: { text: "Denied in chat", tone: "deny" },
  partial: { text: "Partially allowed", tone: "ask" },
  mixed: { text: "Partially approved", tone: "ask" },
  allow: { text: "Allowed by rule", tone: "allow" },
  no_approval: { text: "No approval needed", tone: "allow" },
  waiting: { text: "Waiting for you", tone: "ask" },
  expired: { text: "Expired", tone: "ask" },
};

/**
 * The label of an entry on the Dashboard and in Activity: who decided, in plain words. It starts from resultTag(), so
 * the state of a request that waited is the same everywhere. A result with no decision keeps no label.
 */
export function activityTag(entry: AuditEntry, lookup?: WaitLookup): ActivityTag | null {
  if (entry.rule) return { text: { create: "Rule added", update: "Rule changed", delete: "Rule removed" }[entry.rule.action], tone: "info" };
  const decision = activityDecision(entry, lookup);
  return decision && decision !== "rule" ? ACTIVITY_TAG[decision] : null;
}

/**
 * What the entries say about one item in the end, from the newest entry that tells. A delivery or a denial can leave out
 * who decided, so an older entry then gives the name. `given`: the agent got the item. null: no entry names a decision.
 */
function itemResult(seen: Array<{ entry: AuditEntry; item: AuditItem }>, lookup?: WaitLookup): { decision: ActivityDecision | null; given: boolean } {
  let given = false;
  let denied = false;
  let byRule: ActivityDecision | null = null;
  for (const { entry, item } of seen) {
    const denial = GIVEN.has(item.outcome) ? null : itemDenial(item);
    if (denial !== null) {
      if (given) continue;
      if (denial !== "unknown") return { decision: entry.withdrawal ? "withdrawn" : denialOf(entry, denial), given };
      denied = true;
    } else if (denied) {
      // The item was refused after this entry. An older approval does not count any more.
      if (approvedItem(item)) break;
    } else if (approvedItem(item)) return { decision: approvalOf(entry), given: given || GIVEN.has(item.outcome) };
    else if (GIVEN.has(item.outcome)) {
      given = true;
      if (item.decision === "allow") byRule ??= allowOf(item);
    } else if (!given && (item.outcome === "expired" || item.outcome === "pending")) {
      const state = item.outcome === "expired" ? "expired" : lookup ? lookup(entry) : "waiting";
      if (state !== "settled") return { decision: state, given };
    }
  }
  return { decision: denied ? "denied" : byRule, given };
}

/**
 * The label of a group, entries newest first, in the words of activityTag(). It reads the final result of every item of the
 * request, so an item that was denied first does not hide an item that the agent got later. Only one request_id joins the
 * entries of an item. Calls that share only a task_id are separate, so an allowed call never hides an earlier denied call.
 */
export function activityGroupTag(entries: AuditEntry[], lookup?: WaitLookup): ActivityTag | null {
  const items = new Map<string, Array<{ entry: AuditEntry; item: AuditItem }>>();
  entries.forEach((entry, call) => {
    for (const item of entry.items) {
      const key = JSON.stringify([entry.request_id ?? call, item.resource]);
      const seen = items.get(key);
      if (seen) seen.push({ entry, item });
      else items.set(key, [{ entry, item }]);
    }
  });
  const results = [...items.values()].map((seen) => itemResult(seen, lookup));
  const found = new Set(results.map((r) => r.decision));
  const first = (...order: Array<Exclude<ActivityDecision, "rule">>) => order.find((d) => found.has(d));
  const denial = first("withdrawn", "refused", "chat_denied", "deny", "denied");
  const given = results.some((r) => r.given);
  const decision = first("waiting") ?? (denial && given ? "partial" : denial && first("approved", "chat") ? "mixed" : denial) ?? first("expired", "approved", "chat", "allow");
  if (decision) return ACTIVITY_TAG[decision];
  // No item tells a decision, such as a rule change.
  return entries.map((e) => activityTag(e, lookup)).find((tag) => tag !== null) ?? null;
}

const SOURCE_NOUN: Record<string, [string, string, string]> = {
  email: ["email", "email", "emails"],
  whatsapp: ["WhatsApp", "WhatsApp message", "WhatsApp messages"],
  granola: ["Granola meetings", "Granola meeting", "Granola meetings"],
  notion: ["Notion pages", "Notion page", "Notion pages"],
  gcal: ["calendar", "event", "events"],
  gdrive: ["Google Drive", "file", "files"],
  gmail: ["Gmail", "email", "emails"],
  superlist: ["Superlist", "Superlist task", "Superlist tasks"],
  beeper: ["Beeper", "Beeper message", "Beeper messages"],
};

/** [what the agent asks to do, what it did]. */
const TOOL_SENTENCE: Record<string, [string, string]> = {
  notion_search: ["search your Notion pages", "searched your Notion pages"],
  notion_fetch: ["read a Notion page", "read a Notion page"],
  notion_get_comments: ["read the comments on a Notion page", "read the comments on a Notion page"],
  notion_get_users: ["list the people in your Notion workspace", "listed the people in your Notion workspace"],
  notion_get_teams: ["list the teams in your Notion workspace", "listed the teams in your Notion workspace"],
  notion_create_pages: ["add pages to your Notion workspace", "added pages to your Notion workspace"],
  notion_update_page: ["change a Notion page", "changed a Notion page"],
  notion_move_page: ["move a Notion page", "moved a Notion page"],
  notion_duplicate_page: ["copy a Notion page", "copied a Notion page"],
  notion_create_comment: ["comment on a Notion page", "commented on a Notion page"],
  notion_create_database: ["add a Notion database", "added a Notion database"],
  notion_update_database: ["change a Notion database", "changed a Notion database"],
  notion_delete_page: ["delete a Notion page", "deleted a Notion page"],
  superlist_list_lists: ["see the names of your Superlist lists", "saw the names of your Superlist lists"],
  superlist_get_list: ["read a Superlist list", "read a Superlist list"],
  superlist_inbox: ["read your Superlist inbox", "read your Superlist inbox"],
  superlist_get_task: ["read a Superlist task", "read a Superlist task"],
  superlist_search: ["search Superlist", "searched Superlist"],
  superlist_create_task: ["add a task to Superlist", "added a task to Superlist"],
};
const GMAIL_SENTENCE: Record<string, [string, string]> = {
  gmail_create_draft: ["save a draft in your Gmail", "saved a draft in your Gmail"],
  gmail_update_draft: ["change a draft in your Gmail", "changed a draft in your Gmail"],
  gmail_delete_draft: ["delete a draft in your Gmail", "deleted a draft in your Gmail"],
  gmail_send_draft: ["send a draft from your Gmail", "sent a draft from your Gmail"],
  gmail_send_message: ["send an email from your Gmail", "sent an email from your Gmail"],
  gmail_modify_labels: ["change the labels of an email", "changed the labels of an email"],
  gmail_trash_message: ["move an email to Trash", "moved an email to Trash"],
};
/** [what the agent asks to do, what it did]. */
const BEEPER_SENTENCE: Record<string, [string, string]> = {
  beeper_list_chats: ["list your Beeper chats", "listed your Beeper chats"],
  beeper_search_messages: ["search your Beeper messages", "searched your Beeper messages"],
  beeper_read_messages: ["read a Beeper chat", "read a Beeper chat"],
  beeper_create_draft: ["write a Beeper draft", "wrote a Beeper draft"],
  beeper_send_draft: ["send a Beeper draft", "sent a Beeper draft"],
  beeper_send_message: ["send a Beeper message", "sent a Beeper message"],
};
const BEEPER_DONE = new Set(["returned", "drafted", "sent"]);
const source = (entry: AuditEntry) => SOURCE_NOUN[entry.source ?? ""] ?? ["your messages", "message", "messages"];
/** a Drive or Beeper entry repeats the count on its approval item. Count it once. */
const delivered = (entry: AuditEntry) => entry.items.filter((i) => !((entry.source === "gdrive" || entry.source === "beeper") && i.rule === "query approval"))
  .reduce((sum, i) => sum + (i.delivered_count ?? 0), 0);
const many = (n: number, [, one, more]: [string, string, string]) => `${n} ${n === 1 ? one : more}`;
/** the calendar of a calendar entry, as a rule resource for targetPhrase. */
const calendarOf = (entry: AuditEntry) => typeof entry.args?.calendar === "string" ? `gcal:calendar:${entry.args.calendar}` : "warden://request/calendar";
/** a folder URI from a Drive entry, as a rule resource for targetPhrase. */
const driveFolder = (entry: AuditEntry, key: "folder" | "to") => typeof entry.args?.[key] === "string" ? entry.args[key] as string : "gdrive:*";
const written = (entry: AuditEntry) => entry.args?.written === true;
const fromWho = (entry: AuditEntry) => (typeof entry.args?.from === "string" && entry.args.from ? ` from ${entry.args.from}` : "");

/** The agents that the text of an entry can name: who did it, and the agent of a changed rule. */
export const entryAgents = (entry: AuditEntry): string[] =>
  [entry.agent, entry.rule?.before?.agent, entry.rule?.after?.agent].filter((id): id is string => id !== undefined);

/** One sentence: who did what. "Claude Code read 3 emails from x@y.example". `nameOf`: the names on a page with more than one agent (agentNames). */
export function headline(entry: AuditEntry, names?: ChatNames, nameOf: AgentNamer = agentName, hosted = false): string {
  const who = nameOf(entry.agent);
  const r = entry.rule;
  if (r) {
    if (r.action === "create") return `Rule added: ${ruleSentence(r.after!, names, nameOf, hosted)}`;
    if (r.action === "update") return `Rule changed: ${ruleSentence(r.after!, names, nameOf, hosted)}`;
    return `Rule removed: ${ruleSentence(r.before!, names, nameOf, hosted)}`;
  }
  if (entry.trust) {
    const name = { granola: "Granola", notion: "Notion", gmail: "Gmail", superlist: "Superlist" }[entry.trust.upstream];
    return entry.trust.trusted ? `Trust granted: Warden accepts ${name} tool changes automatically` : `Trust revoked: a ${name} tool change blocks again`;
  }
  const change = entry.tool_change;
  if (change) {
    const name = { granola: "Granola", notion: "Notion", gmail: "Gmail", superlist: "Superlist" }[change.upstream];
    const what = `${change.changed.length === 1 ? "a" : change.changed.length} ${name} ${change.changed.length === 1 ? "tool" : "tools"}`;
    // a manual accept (check --accept).
    if (!change.auto_accepted) return `You accepted a change to ${what} (check --accept)`;
    return `Warden accepted a change to ${what} automatically (trusted)`;
  }
  const noun = source(entry);
  const denied = blocked(entry);
  const n = delivered(entry);
  const plain = TOOL_SENTENCE[entry.tool];
  if (plain) {
    if (denied) return `${who} tried to ${plain[0]} and was blocked`;
    if (waiting(entry)) return `${who} wants to ${plain[0]}`;
    const done = entry.items.some((i) => i.outcome === "returned" || i.outcome === "written");
    return done ? `${who} ${plain[1]}` : `${who} tried to ${plain[0]}`;
  }
  const gmail = GMAIL_SENTENCE[entry.tool];
  if (gmail) {
    if (denied) return `${who} tried to ${gmail[0]} and was blocked`;
    if (waiting(entry)) return `${who} wants to ${gmail[0]}`;
    return written(entry) ? `${who} ${gmail[1]}` : `${who} tried to ${gmail[0]}`;
  }
  const beeper = BEEPER_SENTENCE[entry.tool];
  if (beeper) {
    if (denied) return `${who} tried to ${beeper[0]} and was blocked`;
    if (entry.write?.outcome === "outcome_unknown") return `${who} tried to ${beeper[0]}, and Warden does not know the result`;
    if (waiting(entry)) return `${who} wants to ${beeper[0]}`;
    return entry.items.some((i) => BEEPER_DONE.has(i.outcome)) ? `${who} ${beeper[1]}` : `${who} tried to ${beeper[0]}`;
  }
  switch (entry.tool) {
    case "search_messages":
      if (denied) return `${who} tried to search your ${noun[0]} and was blocked`;
      if (waiting(entry)) return `${who} wants to search your ${noun[0]}`;
      return n ? `${who} searched your ${noun[0]} and found ${many(n, noun)}` : entry.status === "ok" ? `${who} searched your ${noun[0]}` : `${who} tried to search your ${noun[0]}`;
    case "get_messages":
      if (denied) return `${who} tried to read your ${noun[0]} and was blocked`;
      if (waiting(entry)) return `${who} wants to read your ${noun[0]}`;
      return n ? `${who} read ${many(n, noun)}${fromWho(entry)}` : `${who} tried to read your ${noun[0]}`;
    case "message_digest":
      if (denied) return `${who} tried to get a digest of your ${noun[0]} and was blocked`;
      if (waiting(entry)) return `${who} wants a digest of your ${noun[0]}`;
      return n ? `${who} got a digest of ${many(n, noun)}` : `${who} asked for a digest of your ${noun[0]}`;
    case "gcal_list_calendars":
      if (denied) return `${who} tried to list your calendars and was blocked`;
      if (waiting(entry)) return `${who} wants to list your calendars`;
      return entry.status === "ok" ? `${who} listed your calendars` : `${who} tried to list your calendars`;
    case "gcal_list_events":
      if (denied) return `${who} tried to read your calendar and was blocked`;
      if (waiting(entry)) return `${who} wants to read your calendar`;
      if (entry.status !== "ok") return `${who} tried to read your calendar`;
      return n ? `${who} read ${many(n, noun)} in ${targetPhrase(calendarOf(entry), names)}` : `${who} looked at ${targetPhrase(calendarOf(entry), names)} and found no events`;
    case "gcal_get_event":
      if (denied) return `${who} tried to open an event in your calendar and was blocked`;
      if (waiting(entry)) return `${who} wants to open an event in your calendar`;
      return n ? `${who} opened an event in ${targetPhrase(calendarOf(entry), names)}` : `${who} tried to open an event in your calendar`;
    case "gcal_create_event":
      if (denied) return `${who} tried to add an event to your calendar and was blocked`;
      if (waiting(entry)) return `${who} wants to add an event to your calendar`;
      return entry.args?.created === true ? `${who} added an event to ${targetPhrase(calendarOf(entry), names)}` : `${who} tried to add an event to your calendar`;
    case "gcal_update_event":
      if (denied) return `${who} tried to change an event in your calendar and was blocked`;
      if (waiting(entry)) return `${who} wants to change an event in your calendar`;
      return entry.args?.changed === true ? `${who} changed an event in ${targetPhrase(calendarOf(entry), names)}` : `${who} tried to change an event in your calendar`;
    case "gcal_delete_event":
      if (denied) return `${who} tried to delete an event from your calendar and was blocked`;
      if (waiting(entry)) return `${who} wants to delete an event from your calendar`;
      return entry.args?.changed === true ? `${who} deleted an event from ${targetPhrase(calendarOf(entry), names)}` : `${who} tried to delete an event from your calendar`;
    case "gcal_respond_event":
      if (denied) return `${who} tried to answer an invitation in your calendar and was blocked`;
      if (waiting(entry)) return `${who} wants to answer an invitation in your calendar`;
      return entry.args?.changed === true ? `${who} answered an invitation in ${targetPhrase(calendarOf(entry), names)}` : `${who} tried to answer an invitation in your calendar`;
    case "gdrive_search":
      if (denied) return `${who} tried to search your Google Drive and was blocked`;
      if (waiting(entry)) return `${who} wants to search your Google Drive`;
      if (entry.status !== "ok") return `${who} tried to search your Google Drive`;
      return n ? `${who} searched your Google Drive and found ${many(n, noun)}` : `${who} searched your Google Drive and found no files`;
    case "gdrive_list_folder":
      if (denied) return `${who} tried to look in ${targetPhrase(driveFolder(entry, "folder"), names)} and was blocked`;
      if (waiting(entry)) return `${who} wants to look in ${targetPhrase(driveFolder(entry, "folder"), names)}`;
      if (entry.status !== "ok") return `${who} tried to look in ${targetPhrase(driveFolder(entry, "folder"), names)}`;
      return `${who} looked in ${targetPhrase(driveFolder(entry, "folder"), names)} and found ${many(n, noun)}`;
    case "gdrive_get_file":
      if (denied) return `${who} tried to see a file in your Google Drive and was blocked`;
      if (waiting(entry)) return `${who} wants to see a file in your Google Drive`;
      return n ? `${who} saw the details of a file in your Google Drive` : `${who} tried to see a file in your Google Drive`;
    case "gdrive_read_file":
      if (denied) return `${who} tried to read a file in your Google Drive and was blocked`;
      if (waiting(entry)) return `${who} wants to read a file in your Google Drive`;
      return n ? `${who} read a file in your Google Drive` : `${who} tried to read a file in your Google Drive`;
    case "gdrive_create_file":
    case "gdrive_upload_file": {
      const verb = entry.tool === "gdrive_upload_file" ? "upload a file to" : "add a file to";
      const done = entry.tool === "gdrive_upload_file" ? "uploaded a file to" : "added a file to";
      const where = targetPhrase(driveFolder(entry, "folder"), names);
      if (denied) return `${who} tried to ${verb} ${where} and was blocked`;
      if (waiting(entry)) return `${who} wants to ${verb} ${where}`;
      return written(entry) ? `${who} ${done} ${where}` : `${who} tried to ${verb} ${where}`;
    }
    case "gdrive_update_file":
      if (denied) return `${who} tried to change a file in your Google Drive and was blocked`;
      if (waiting(entry)) return `${who} wants to change a file in your Google Drive`;
      return written(entry) ? `${who} changed a file in your Google Drive` : `${who} tried to change a file in your Google Drive`;
    case "gdrive_move_file": {
      const where = targetPhrase(driveFolder(entry, "to"), names);
      if (denied) return `${who} tried to move a file to ${where} and was blocked`;
      if (waiting(entry)) return `${who} wants to move a file to ${where}`;
      return written(entry) ? `${who} moved a file to ${where}` : `${who} tried to move a file to ${where}`;
    }
    case "gdrive_trash_file":
      if (denied) return `${who} tried to move a file to the Google Drive trash and was blocked`;
      if (waiting(entry)) return `${who} wants to move a file to the Google Drive trash`;
      return written(entry) ? `${who} moved a file to the Google Drive trash` : `${who} tried to move a file to the Google Drive trash`;
    case "gdrive_restore_file":
      if (denied) return `${who} tried to restore a file from the Google Drive trash and was blocked`;
      if (waiting(entry)) return `${who} wants to restore a file from the Google Drive trash`;
      return written(entry) ? `${who} restored a file from the Google Drive trash` : `${who} tried to restore a file from the Google Drive trash`;
    case "gdrive_copy_file": {
      const where = targetPhrase(driveFolder(entry, "folder"), names);
      if (denied) return `${who} tried to copy a file to ${where} and was blocked`;
      if (waiting(entry)) return `${who} wants to copy a file to ${where}`;
      return written(entry) ? `${who} copied a file to ${where}` : `${who} tried to copy a file to ${where}`;
    }
    case "gdrive_share_file":
      if (denied) return `${who} tried to share a file in your Google Drive and was blocked`;
      if (waiting(entry)) return `${who} wants to share a file in your Google Drive`;
      return written(entry) ? `${who} shared a file in your Google Drive` : `${who} tried to share a file in your Google Drive`;
    case "ask":
    case "request_data": {
      const targets = [...new Set(entry.items.map((i) => i.resource))];
      const what = targets.length === 1 ? targetPhrase(targets[0]!, names) : targets.length ? `${targets.length} private details` : "private information";
      if (denied) return `${who} asked for ${what} and was blocked`;
      if (waiting(entry)) return `${who} wants ${what}`;
      return `${who} asked for ${what}`;
    }
    case "granola_list_meetings":
      if (denied) return `${who} tried to list your Granola meetings and was blocked`;
      if (waiting(entry)) return `${who} wants to list your Granola meetings`;
      return `${who} listed your Granola meetings`;
    case "granola_get_meeting":
      if (denied) return `${who} tried to read a Granola meeting and was blocked`;
      if (waiting(entry)) return `${who} wants to read a Granola meeting`;
      return `${who} read your Granola meeting notes`;
    case "granola_get_transcript":
      if (denied) return `${who} tried to read a Granola transcript and was blocked`;
      if (waiting(entry)) return `${who} wants to read a Granola transcript`;
      return `${who} read a Granola transcript`;
    case "granola_list_folders":
      if (denied) return `${who} tried to list your Granola folders and was blocked`;
      if (waiting(entry)) return `${who} wants to list your Granola folders`;
      return `${who} listed your Granola folders`;
    case "granola_ask":
      if (denied) return `${who} tried to ask Granola about your meetings and was blocked`;
      if (waiting(entry)) return `${who} wants to ask Granola about your meetings`;
      return `${who} asked Granola about your meetings`;
    case "check_request": return `${who} checked on an earlier request`;
    case "beeper_draft_ended": return entry.note === "draft_removed" ? `A Beeper draft from ${who} is gone from its chat` : `A Beeper draft from ${who} changed in Beeper`;
    case "webhook_delivery": return entry.status === "ok" ? `Warden told ${who} that a request has an answer` : `Warden could not tell ${who} that a request has an answer`;
    case "request_expired": return `A request from ${who} expired with no answer`;
    case "approve_request": {
      // The recorded decision, not the call: the answer from the chat can be a denial, and a rule can override it.
      const by = entryDenial(entry);
      const approved = entry.items.some((i) => approvedItem(i) && itemDenial(i) === null);
      if (approved && (by === null || partlyAllowed(entry))) return `${who} confirmed an approval`;
      if (approved && partlyApproved(entry)) return `${who} confirmed an approval of a part of a request`;
      // An unknown, expired or still open request: the answer approved nothing.
      if (by === null) return `${who} tried to answer ${entry.items.some((i) => i.outcome === "expired") ? "a request that had expired" : "an earlier request"}`;
      return by === "owner" ? `A request from ${who} was denied in chat` : by === "rule" ? `Your rules denied a request from ${who}` : `A request from ${who} was denied`;
    }
    case "owner_decision": {
      const about = entry.source === "gcal" ? " about your calendar" : entry.source === "gdrive" ? " about your Google Drive" : entry.source === "gmail" ? " about your Gmail" : entry.source ? ` about ${noun[0]}` : "";
      if (entry.withdrawal) return `You withdrew your approval of a request from ${who}${about}`;
      if (partlyApproved(entry)) return `You approved a part of a request from ${who}${about}`;
      const refused = entry.items.some((i) => i.approval === "deny") && !entry.items.some((i) => i.approval === "allow_once");
      const by = entryDenial(entry);
      // The rule or a missing item decided here. The entry does not prove that the owner chose Deny.
      if (refused && by === "rule") return `Your rules denied a request from ${who}${about}`;
      if (refused && by === "unknown") return `A request from ${who}${about} was denied`;
      return `${refused ? "You denied" : "You approved"} a request from ${who}${about}`;
    }
    case "get_attachment": return `${who} opened an attachment`;
    case "submit_feedback": return `${who} sent feedback`;
    // one recall from GAIA. The entry holds the filters and the ids, never the text.
    case "memory_recall": {
      const r = entry.memory_recall;
      if (r?.denied) return `${who} tried to recall captured memory and was blocked`;
      const scope = r?.project ? ` for project ${r.project}` : "";
      return `${who} recalled ${r?.returned ?? 0} captured memory ${r?.returned === 1 ? "item" : "items"}${scope}`;
    }
    case "memory_capture": return "GAIA captured a change to a memory file";
    case "memory_forget": return entry.forget?.action === "resume" ? "You let GAIA capture a forgotten path again" : "You made GAIA forget captured memory";
    case "memory_correct": return "You added a note to captured memory";
    case "memory_dedup": return "Jev proposed duplicate and conflicting memory";
    default: return `${who} made a request`;
  }
}

const humanize = (value: string) => {
  const text = value.replace(/_/g, " ");
  return text[0]!.toUpperCase() + text.slice(1);
};

const STATUS: Record<string, string> = {
  ok: "Done",
  received: "Received",
  decision_recorded: "Your decision is saved",
  approval_withdrawn: "You withdrew your approval",
  not_available: "The source was not available",
  rejected: "Rejected",
  operation_failed: "It did not work",
  too_large: "Too large to send",
  failed: "Failed",
  rule_created: "The rule is saved",
  rule_updated: "The rule is changed",
  rule_deleted: "The rule is removed",
};
export const statusText = (status: string) => STATUS[status] ?? humanize(status);

const OUTCOME: Record<string, string> = {
  returned: "Shared with the agent",
  created: "Added to your calendar",
  changed: "Changed in your calendar",
  written: "Saved in your Google Drive",
  drafted: "Draft written in Beeper",
  sent: "Beeper accepted the message",
  not_returned: "Nothing was shared",
  approved: "You approved it",
  denied: "Not shared",
  pending: "Waiting for your answer",
  expired: "The request expired",
  borderline: "Close call, so Warden asked you",
  not_relevant: "Not needed for the request",
  operation_failed: "It did not work",
};
/** `weak`: the answer came from the chat (weakChat), so the text does not name the owner. */
export const outcomeText = (outcome: string, weak = false, source?: string) => outcome === "written" && source === "gmail" ? "Done in your Gmail" : weak && outcome === "approved" ? "Approved in the chat" : OUTCOME[outcome] ?? humanize(outcome);

const DECISION = { allow: "Your rules allow it", ask: "Your rules say to ask you", deny: "Your rules block it" } as const;
/** A recorded answer wins over the decision field: some connectors write "deny" there for the owner's own answer. */
export const itemDecisionText = (item: AuditItem, weak = false) => {
  if (isNewDraft(item)) return "A new draft needs no approval";
  if (item.approval !== "deny" && item.rule !== "resource unavailable") return DECISION[item.decision];
  const by = itemDenial(item);
  if (by === null) return DECISION[item.decision];
  return { owner: weak ? "Denied in the chat" : "You denied it", rule: DECISION.deny, unknown: "It is no longer available" }[by];
};

export const APPROVAL_PATH: Record<AuditEntry["approval_path"], string> = {
  none: "No approval was needed.",
  elicitation: "The agent asked you in its own app.",
  chat: "The agent asked you in the chat.",
  owner: "You answered in this app.",
};

/**
 * the key that ties related Activity entries together. The same agent and the same request_id (the pending
 * request that a call opened, its checks and the owner's answer) come first. Then the same agent and the same task_id,
 * which the agent gives. An entry with neither key stays on its own. Time alone never groups entries.
 * activityGroups folds bursts of entries with neither key. groupKey and groupActivity stay id only.
 */
export function groupKey(entry: AuditEntry): string | null {
  if (entry.request_id) return JSON.stringify([entry.agent, "request", entry.request_id]);
  if (entry.task_id) return JSON.stringify([entry.agent, "task", entry.task_id]);
  return null;
}

/** rows newest first in, groups out. A group sits at its newest entry and keeps the newest-first order inside. */
export function groupActivity<T extends { entry: AuditEntry }>(rows: T[]): T[][] {
  const groups: T[][] = [];
  const byKey = new Map<string, T[]>();
  for (const row of rows) {
    const key = groupKey(row.entry);
    const group = key === null ? undefined : byKey.get(key);
    if (group) group.push(row);
    else {
      groups.push([row]);
      if (key !== null) byKey.set(key, groups[groups.length - 1]!);
    }
  }
  return groups;
}

/**
 * entries with no request_id and no task_id fold into a burst when they are next to each other in the list and
 * do the same thing: the same agent, the same action and the same target. Each entry must be at most BURST_GAP_MS
 * from the entry next to it. A gap of exactly BURST_GAP_MS still joins.
 */
export const BURST_GAP_MS = 5 * 60 * 1000;
/** a burst of one entry is a normal row. */
export const BURST_MIN_SIZE = 2;

/**
 * what must match for two entries to share a burst. The agent, the tool, the kind (so a blocked call never joins
 * an allowed one, or one that was allowed in part), waiting or not, the status and the source. Then the target, where the entry has one: the memory
 * tool of a capture, the action of a rule change, the upstream of a trust or tool change. Never a per-entry detail.
 */
export function burstKey(entry: AuditEntry): string {
  const target = entry.memory ? entry.memory.tool
    : entry.rule ? entry.rule.action
    : entry.trust ? [entry.trust.upstream, entry.trust.trusted]
    : entry.tool_change ? [entry.tool_change.upstream, entry.tool_change.auto_accepted]
    : null;
  return JSON.stringify([entry.agent, entry.tool, auditKind(entry), partlyAllowed(entry), waiting(entry), entry.status, entry.source ?? null, target]);
}

export type ActivityGroup<T> = { kind: "id" | "burst" | "single"; rows: T[] };

/**
 * rows newest first in, groups out. Id groups come first and keep their place and order. An entry with an
 * id never joins a burst, and it breaks a burst that it sits in. The gap uses eventTime, the time the row shows. For
 * every entry that can join a burst it is ts, because only request_expired entries differ and they carry a request_id.
 * Pure: no I/O, no writes.
 */
export function activityGroups<T extends { entry: AuditEntry }>(rows: T[]): ActivityGroup<T>[] {
  const idGroups = new Map<T, T[]>();
  for (const group of groupActivity(rows)) idGroups.set(group[0]!, group);
  const out: ActivityGroup<T>[] = [];
  let burst: ActivityGroup<T> | null = null;
  let last: T | null = null;
  for (const row of rows) {
    if (groupKey(row.entry) !== null) {
      burst = null;
      const group = idGroups.get(row);
      // The older entries of an id group are already in the group at its newest entry.
      if (group) out.push({ kind: group.length > 1 ? "id" : "single", rows: group });
    } else if (burst && last && burstKey(last.entry) === burstKey(row.entry)
      && Math.abs(Date.parse(eventTime(last.entry)) - Date.parse(eventTime(row.entry))) <= BURST_GAP_MS) {
      burst.rows.push(row);
    } else {
      burst = { kind: "burst", rows: [row] };
      out.push(burst);
    }
    last = row;
  }
  for (const group of out) if (group.kind === "burst" && group.rows.length < BURST_MIN_SIZE) group.kind = "single";
  return out;
}

/** [the verb, one thing, many things, the past verb]. A "times" entry counts the calls, not the things. */
type Plural = { verb: string; one: string; many: string; past: string; times?: boolean };
const PLURAL: Partial<Record<AuditEntry["tool"], Plural>> = {
  granola_get_transcript: { verb: "read", one: "a Granola transcript", many: "Granola transcripts", past: "read" },
  granola_get_meeting: { verb: "read", one: "a Granola meeting", many: "Granola meetings", past: "read" },
  granola_list_meetings: { verb: "list", one: "your Granola meetings", many: "", past: "listed", times: true },
  granola_list_folders: { verb: "list", one: "your Granola folders", many: "", past: "listed", times: true },
  granola_ask: { verb: "ask", one: "Granola about your meetings", many: "", past: "asked", times: true },
  memory_capture: { verb: "capture", one: "a change to a memory file", many: "changes to memory files", past: "captured" },
  memory_recall: { verb: "recall", one: "captured memory", many: "", past: "recalled", times: true },
  gcal_list_calendars: { verb: "list", one: "your calendars", many: "", past: "listed", times: true },
  gcal_list_events: { verb: "read", one: "your calendar", many: "", past: "read", times: true },
  gcal_get_event: { verb: "open", one: "an event in your calendar", many: "events in your calendar", past: "opened" },
  gcal_create_event: { verb: "add", one: "an event to your calendar", many: "events to your calendar", past: "added" },
  gcal_update_event: { verb: "change", one: "an event in your calendar", many: "events in your calendar", past: "changed" },
  gcal_delete_event: { verb: "delete", one: "an event from your calendar", many: "events from your calendar", past: "deleted" },
  gcal_respond_event: { verb: "answer", one: "an invitation in your calendar", many: "invitations in your calendar", past: "answered" },
  gdrive_search: { verb: "search", one: "your Google Drive", many: "", past: "searched", times: true },
  gdrive_list_folder: { verb: "look in", one: "a Google Drive folder", many: "Google Drive folders", past: "looked in" },
  gdrive_get_file: { verb: "see", one: "a file in your Google Drive", many: "files in your Google Drive", past: "saw" },
  gdrive_read_file: { verb: "read", one: "a file in your Google Drive", many: "files in your Google Drive", past: "read" },
  gdrive_create_file: { verb: "add", one: "a file to your Google Drive", many: "files to your Google Drive", past: "added" },
  gdrive_upload_file: { verb: "upload", one: "a file to your Google Drive", many: "files to your Google Drive", past: "uploaded" },
  gdrive_update_file: { verb: "change", one: "a file in your Google Drive", many: "files in your Google Drive", past: "changed" },
  gdrive_move_file: { verb: "move", one: "a file in your Google Drive", many: "files in your Google Drive", past: "moved" },
  gdrive_trash_file: { verb: "move", one: "a file to the Google Drive trash", many: "files to the Google Drive trash", past: "moved" },
  gdrive_restore_file: { verb: "restore", one: "a file from the Google Drive trash", many: "files from the Google Drive trash", past: "restored" },
  gdrive_copy_file: { verb: "copy", one: "a file in your Google Drive", many: "files in your Google Drive", past: "copied" },
  gdrive_share_file: { verb: "share", one: "a file in your Google Drive", many: "files in your Google Drive", past: "shared" },
  gmail_create_draft: { verb: "save", one: "a draft in your Gmail", many: "drafts in your Gmail", past: "saved" },
  gmail_update_draft: { verb: "change", one: "a draft in your Gmail", many: "drafts in your Gmail", past: "changed" },
  gmail_delete_draft: { verb: "delete", one: "a draft in your Gmail", many: "drafts in your Gmail", past: "deleted" },
  gmail_send_draft: { verb: "send", one: "a draft from your Gmail", many: "drafts from your Gmail", past: "sent" },
  gmail_send_message: { verb: "send", one: "an email from your Gmail", many: "emails from your Gmail", past: "sent" },
  gmail_modify_labels: { verb: "change", one: "the labels of an email", many: "email labels", past: "changed" },
  gmail_trash_message: { verb: "move", one: "an email to Trash", many: "emails to Trash", past: "moved" },
  beeper_list_chats: { verb: "list", one: "your Beeper chats", many: "", past: "listed", times: true },
  beeper_search_messages: { verb: "search", one: "your Beeper messages", many: "", past: "searched", times: true },
  beeper_read_messages: { verb: "read", one: "a Beeper chat", many: "Beeper chats", past: "read" },
  beeper_create_draft: { verb: "write", one: "a Beeper draft", many: "Beeper drafts", past: "wrote" },
  beeper_send_draft: { verb: "send", one: "a Beeper draft", many: "Beeper drafts", past: "sent" },
  beeper_send_message: { verb: "send", one: "a Beeper message", many: "Beeper messages", past: "sent" },
  notion_search: { verb: "search", one: "your Notion pages", many: "", past: "searched", times: true },
  notion_fetch: { verb: "read", one: "a Notion page", many: "Notion pages", past: "read" },
  notion_get_comments: { verb: "read", one: "the comments on a Notion page", many: "the comments on Notion pages", past: "read" },
  notion_update_page: { verb: "change", one: "a Notion page", many: "Notion pages", past: "changed" },
  notion_move_page: { verb: "move", one: "a Notion page", many: "Notion pages", past: "moved" },
  notion_duplicate_page: { verb: "copy", one: "a Notion page", many: "Notion pages", past: "copied" },
  notion_create_comment: { verb: "comment on", one: "a Notion page", many: "Notion pages", past: "commented on" },
  notion_delete_page: { verb: "delete", one: "a Notion page", many: "Notion pages", past: "deleted" },
  superlist_list_lists: { verb: "see", one: "the names of your Superlist lists", many: "", past: "saw", times: true },
  superlist_get_list: { verb: "read", one: "a Superlist list", many: "Superlist lists", past: "read" },
  superlist_inbox: { verb: "read", one: "your Superlist inbox", many: "", past: "read", times: true },
  superlist_get_task: { verb: "read", one: "a Superlist task", many: "Superlist tasks", past: "read" },
  superlist_search: { verb: "search", one: "Superlist", many: "", past: "searched", times: true },
  superlist_create_task: { verb: "add", one: "a task to Superlist", many: "tasks to Superlist", past: "added" },
  ask: { verb: "ask for", one: "private information", many: "", past: "asked for", times: true },
  request_data: { verb: "ask for", one: "private information", many: "", past: "asked for", times: true },
};

/** the messages tools name the source, never the sender. */
function pluralOf(entry: AuditEntry): Plural | undefined {
  // The fallback noun for an unknown source already starts with "your".
  const noun = source(entry)[0];
  const where = noun.startsWith("your ") ? noun : `your ${noun}`;
  if (entry.tool === "search_messages") return { verb: "search", one: where, many: "", past: "searched", times: true };
  if (entry.tool === "get_messages") return { verb: "read", one: where, many: "", past: "read", times: true };
  if (entry.tool === "message_digest") return { verb: "get a digest of", one: where, many: "", past: "got a digest of", times: true };
  if (entry.rule) {
    const [verb, past] = { create: ["add", "added"], update: ["change", "changed"], delete: ["remove", "removed"] }[entry.rule.action] as [string, string];
    return { verb, one: "a rule", many: "rules", past };
  }
  return PLURAL[entry.tool];
}

/**
 * one plain line for a burst, built only from the agent, the action and the source type. Never a per-entry
 * detail: no sender, title, path, calendar name or text. All entries of a burst share burstKey, so the newest speaks
 * for them all. "Grokbot read 24 Granola transcripts".
 */
export function burstSummary(entries: AuditEntry[], nameOf: AgentNamer = agentName): string {
  const entry = entries[0]!;
  const n = entries.length;
  const who = entry.tool === "memory_capture" ? "GAIA" : nameOf(entry.agent);
  const p = pluralOf(entry);
  if (!p) return `${who}: ${n} ${toolName(entry.tool)} calls`;
  if (blocked(entry)) return `${who} was blocked ${n} times trying to ${p.verb} ${p.one}`;
  if (waiting(entry)) return `${who} asked ${n} times to ${p.verb} ${p.one}`;
  if (entry.status !== "ok" && !entry.rule) return `${who} tried ${n} times to ${p.verb} ${p.one}`;
  return p.times ? `${who} ${p.past} ${p.one} ${n} times` : `${who} ${p.past} ${n} ${p.many}`;
}

/**
 * the tag of a group, entries newest first. Blocked anywhere wins. Otherwise the newest tag, so a later answer replaces "Waiting for you".
 * with a lookup, a group whose request expired says "Expired", never "Waiting for you".
 */
export function groupTag(entries: AuditEntry[], lookup?: WaitLookup): ReturnType<typeof resultTag> {
  const tags = entries.map((e) => resultTag(e, lookup));
  return tags.find((t) => t?.tone === "deny") ?? tags.find((t) => t !== null) ?? null;
}

const TOOL_PREFIX: Record<string, string> = { gcal: "Calendar", gdrive: "Drive", gmail: "Gmail", granola: "Granola", notion: "Notion", superlist: "Superlist", memory: "Memory", beeper: "Beeper" };
/** a short tool name for a group summary. "gdrive_list_folder" becomes "Drive list folder". */
export function toolName(tool: string): string {
  const [head, ...rest] = tool.split("_");
  const prefix = TOOL_PREFIX[head!];
  return prefix ? [prefix, ...rest].join(" ") : humanize(tool);
}
