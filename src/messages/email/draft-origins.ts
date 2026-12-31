import { MAX_MATCHES } from "../../gmail/api.js";
import { exactMessageIds, messageIds } from "../../gmail/mime.js";
import { SourceUnavailableError } from "../types.js";
import { mayBeDraft, type Addr, type MessageBody, type MessageMeta, type OriginHeaders } from "./adapter.js";
import type { ReplyHeaders } from "./raw-draft.js";

/**
 * Takes the Gmail quota units of one request, right before the request. It throws OverBudgetError when they do not fit.
 * `checkOnly`: it takes nothing, and only checks that they fit.
 */
export type Spend = (units: number, checkOnly?: boolean) => void;

/** The reply headers of a draft, and the raw text that has them. */
export interface RawReply { headers: ReplyHeaders; raw: string }

/**
 * The one interface behind the check of the original email of a draft. The Gmail API path has all of it (GmailApiAdapter.origins).
 * The Gmail MCP path uses it too (mcpOrigins), because no metadata view of Google's MCP tools has the reply headers.
 * Each message that it gives has `origin`. A refusal that a retry does not change throws OriginUnresolvedError.
 */
export interface DraftOriginSource {
  /** The headers of the draft itself. null: Gmail does not have it, or it is another draft than the one of the answer. */
  headers(draft: MessageMeta, spend: Spend): Promise<MessageMeta | null>;
  /** Each email of the account with this Message-ID, also in Spam and Trash. null: Warden cannot tell which ones. */
  byMessageId(messageId: string, spend: Spend): Promise<MessageMeta[] | null>;
  /** Every message of a thread. null: Gmail does not have the thread. */
  thread(threadId: string, spend: Spend): Promise<MessageMeta[] | null>;
  /** One page of the list of all drafts: the message ID and the thread ID of each. */
  drafts(pageToken: string | null, spend: Spend): Promise<{ drafts: Array<{ id: string; threadId: string }>; next: string | null }>;
  /**
   * Only the source of Warden Cloud has it (GmailMcpAdapter.origins). Its headers() cannot give the reply headers, and its thread() leaves
   * drafts out, so no message of thread() is a draft. This reads the reply headers of a simple draft. A draft without them, such as one with
   * an attachment, throws OriginUnresolvedError. When Google gives no RAW at all, that error is a RawUnavailableError, and when the answer
   * lists a file, it is a RawListsFilesError. `raw`: the whole draft as Google gives it, to compare two reads.
   */
  replyHeaders?(draft: MessageMeta, spend: Spend): Promise<RawReply>;
  /**
   * Only next to replyHeaders(). Each thread with an email that has this Message-ID. The answer does not say which email that is, and it can
   * have only some emails of the thread. []: the search found nothing. An answer that is not complete throws OriginUnresolvedError.
   */
  search?(messageId: string, spend: Spend): Promise<Array<{ id: string; messages: MessageMeta[] }>>;
  /**
   * Only next to replyHeaders(). true: the audit log of this owner proves that Warden created this draft in this account as a new email,
   * not as a reply or a forward. It counts only when Google gives no RAW. It reads no email and uses no units. Absent: nothing proves it.
   */
  createdAlone?(draft: MessageMeta): boolean;
  /**
   * Only next to replyHeaders(). The original emails that the audit log of this owner records for this draft. []: it records none.
   * null: Warden cannot read the log. It uses no units.
   */
  recordedOriginals?(draft: MessageMeta): string[] | null;
  /** Only next to replyHeaders(). One email that is not a draft, by its ID. null: Google does not have it. */
  message?(id: string, spend: Spend): Promise<MessageMeta | null>;
  /** Only next to replyHeaders(). The content of a draft, with its metadata from the same answer (MessageBody.draft). null: Google does not have it. */
  content?(draft: MessageMeta, spend: Spend): Promise<MessageBody | null>;
}

/** The quota units of Google for one request (developers.google.com/workspace/gmail/api/reference/quota). */
export const UNITS = { list: 5, message: 20, thread: 40 } as const;
/**
 * The query cost of Google for one MCP call (developers.google.com/workspace/gmail/api/guides/quotas). `message`: nobody confirmed the cost of
 * get_message for this check, so it counts as much as a whole thread.
 */
export const MCP_UNITS = { draft: 45, message: 110, thread: 110, search: 700 } as const;
/** The most units of one agent call, and the most for its search for a name. Each path has its own budget, so one path never uses the units of the other. */
export const CALL_UNITS = { api: 500, mcp: 3000 } as const;
export const NAME_SEARCH_UNITS = { api: 250, mcp: 1500 } as const;
/** The list of drafts has up to 500 drafts on a page. After these pages the list counts as incomplete. */
const MAX_DRAFT_PAGES = 4;

export class OverBudgetError extends Error {
  constructor() { super("The budget for the lookups is used."); this.name = "OverBudgetError"; }
}
/** Warden cannot find out which email is the original, and a retry gives the same answer. */
export class OriginUnresolvedError extends Error {
  constructor() { super("Warden cannot find the original email."); this.name = "OriginUnresolvedError"; }
}
/** Google gives no RAW for this draft. A RAW that Warden can get but not read, or not use, is an OriginUnresolvedError only. */
export class RawUnavailableError extends OriginUnresolvedError {
  constructor() { super(); this.name = "RawUnavailableError"; }
}

/** The answer with the RAW of this draft lists a file, so its RAW is not the whole draft. The audit log does not replace it. */
export class RawListsFilesError extends OriginUnresolvedError {
  constructor() { super(); this.name = "RawListsFilesError"; }
}

/** The quota units for the lookups of one agent call, for all accounts of one path together. After the first request that does not fit, no other one goes out. */
export class LookupBudget {
  constructor(private left: number) {}
  private phaseLeft = Infinity;
  private stopped = false;
  /** true: one lookup did not fit. */
  reached = false;
  /** Starts a part of the call. `units`: the most that this part can use. */
  phase(units = Infinity): void { this.phaseLeft = units; this.stopped = false; }
  readonly spend: Spend = (units, checkOnly = false) => {
    if (this.stopped || units > Math.min(this.left, this.phaseLeft)) { this.stopped = true; this.reached = true; throw new OverBudgetError(); }
    if (!checkOnly) { this.left -= units; this.phaseLeft -= units; }
  };
}

/**
 * unresolved: a retry gives the same answer. failed: Gmail did not answer, so a retry can work. over_budget: no units are left.
 * In each of these states, Warden holds the draft back.
 */
export type CheckStop = "unresolved" | "failed" | "over_budget";
export interface DraftCheck {
  /** false: this is normal email, so only its own people count. */
  draft: boolean;
  /** The MCP path: the people of the draft in the Gmail API, with Bcc. */
  own: Addr[];
  /** The people of each original email. An original that is a draft brings its own originals. */
  originals: Addr[][];
  /** true: Warden found an original email, but it cannot read who is in it, or the draft names one more email that Warden did not find. */
  unknown: boolean;
  /** true: this path gives the addresses of the draft without the names of the people. */
  nameless: boolean;
  /**
   * Only in Warden Cloud: this draft, when Google gives no complete RAW of it and the audit log does not prove that it is a new email. So nobody
   * knows if it is a reply or a forward. The people of its thread are in `originals`, also of the other drafts that this call knows, and of each
   * original that the audit log records. Only an approval that says this releases it (EmailFlow).
   */
  unverified: MessageMeta | null;
  /**
   * Only in Warden Cloud: the content of the draft from before each other lookup of this check. A draft keeps its ID when it changes, so only
   * this content is checked. null: this path has no such content, or the check stopped before it.
   */
  content: MessageBody | null;
  /** Only next to `content`: the RAW that this check used. null: Google gave none, or the check stopped before it. */
  raw: string | null;
  /** Each version (draftVersion) of the other drafts of its thread that the caller gave to this check. */
  siblings: ReadonlySet<string>;
  stop: CheckStop | null;
  error: unknown;
}

interface Owner { id: string; path: string }
/** confirmed: Gmail says that it is a draft. possible: Warden cannot exclude it. It gets the rules of a draft, and it stays a possible original of another draft. */
type Kind = "confirmed" | "possible" | "normal";
interface DraftList { ids: Set<string>; threads: Map<string, string[]>; complete: boolean }

/**
 * The emails that the headers name: every ID of In-Reply-To, and the last ID of References. `linked`: the message has a reply header, also
 * an empty one. `malformed`: Warden cannot read one of them. An empty value is such a header, because it can have lost its ID.
 */
function parentsOf(origin: OriginHeaders): { ids: string[]; linked: boolean; malformed: boolean } {
  const { inReplyTo: replies, references } = origin;
  const own = new Set(origin.messageId.flatMap(messageIds));
  const ids = [...replies.flatMap(messageIds), ...references.flatMap((value) => messageIds(value).slice(-1))];
  return { ids: [...new Set(ids)].filter((id) => !own.has(id)), linked: replies.length + references.length > 0, malformed: [...replies, ...references].some((value) => exactMessageIds(value) === null) };
}

const NO_LINKS: Readonly<ReplyHeaders> = Object.freeze({ messageId: [], inReplyTo: [], references: [] });
const addressesOf = (people: readonly Addr[]): string => JSON.stringify([...new Set(people.map((a) => a.address))].sort());
/**
 * One version of a draft, by its ID and the metadata of one answer. A draft keeps its ID when it changes. The list of drafts can leave the Bcc
 * out, so the date and the message ID count too: they can be the only sign of a new Bcc.
 */
export const draftVersion = (m: MessageMeta): string => JSON.stringify([m.id, m.draftMessageId ?? null, m.at, m.participantsValid, m.from?.address ?? null,
  addressesOf(m.to), addressesOf(m.cc), m.bcc ? addressesOf(m.bcc) : m.bcc === null ? "unreadable" : null]);
/** The same people and date in two answers of get_draft. The message ID counts only when both answers have it, so this alone never releases a draft. */
const sameVersion = (a: MessageMeta, b: MessageMeta): boolean =>
  draftVersion({ ...a, draftMessageId: a.draftMessageId ?? b.draftMessageId }) === draftVersion({ ...b, draftMessageId: b.draftMessageId ?? a.draftMessageId });
/** The same people, date, text and attachments in two answers with the content of one draft. An answer without its metadata proves nothing. */
const sameContent = (a: MessageBody, b: MessageBody): boolean => {
  const words = (m: MessageBody) => JSON.stringify([m.subject, m.text, m.html, m.attachments.map((file) => [file.name, file.type, file.size])]);
  return !!a.draft && !!b.draft && sameVersion(a.draft, b.draft) && words(a) === words(b);
};
/**
 * get_thread can only give the draft itself by mistake. Only the ID of its message proves that. Without that ID, a message with the same date,
 * recipients and sender can be the draft or another email. Then nobody can tell, and Warden holds the draft back.
 */
function isItself(m: MessageMeta, draft: MessageMeta): boolean {
  if (draft.draftMessageId !== undefined) return m.id === draft.draftMessageId;
  if (m.at === draft.at && addressesOf(m.to) === addressesOf(draft.to) && addressesOf(m.cc) === addressesOf(draft.cc)
    && (!m.from || !draft.from || m.from.address === draft.from.address)) throw new OriginUnresolvedError();
  return false;
}

/**
 * The checks of the original emails of one agent call (HAR-130). Each lookup runs one time. Nothing stays after the call, and
 * nothing of an original reaches the agent. EmailFlow applies the rules to the result.
 */
export class DraftOrigins {
  private readonly budgets = { api: new LookupBudget(CALL_UNITS.api), mcp: new LookupBudget(CALL_UNITS.mcp) };
  private readonly found = new Map<string, Promise<unknown>>();
  constructor(private readonly sourceFor: (account: string) => DraftOriginSource | null, private readonly owners: () => ReadonlySet<string>) {}

  /** true: one lookup did not fit. */
  get overBudget(): boolean { return this.budgets.api.reached || this.budgets.mcp.reached; }
  /** The search for a name can use half of each budget. It ends with `false`. */
  nameSearch(on: boolean): void {
    this.budgets.api.phase(on ? NAME_SEARCH_UNITS.api : undefined);
    this.budgets.mcp.phase(on ? NAME_SEARCH_UNITS.mcp : undefined);
  }
  /** The MCP path of self-hosted Warden does its lookups in the Gmail API, so it uses that budget. */
  private spendOf(source: DraftOriginSource): Spend { return this.budgets[source.replyHeaders ? "mcp" : "api"].spend; }

  /** One lookup for the call. A lookup that did not fit in the budget can run again in a later part of the call. */
  private once<T>(key: string, work: () => Promise<T>): Promise<T> {
    const known = this.found.get(key) as Promise<T> | undefined;
    if (known) return known;
    const started = work();
    this.found.set(key, started);
    started.catch((error) => { if (error instanceof OverBudgetError) this.found.delete(key); });
    return started;
  }

  private listOf(account: Owner, source: DraftOriginSource): Promise<DraftList> {
    return this.once(`list ${account.id}`, async () => {
      const list: DraftList = { ids: new Set(), threads: new Map(), complete: false };
      let next: string | null = null;
      for (let page = 0; page < MAX_DRAFT_PAGES; page++) {
        const answer = await source.drafts(next, this.spendOf(source));
        for (const { id, threadId } of answer.drafts) { list.ids.add(id); list.threads.set(threadId, [...(list.threads.get(threadId) ?? []), id]); }
        next = answer.next;
        if (next === null) { list.complete = true; break; }
      }
      return list;
    });
  }

  /** `near`: the messages of its thread that this call has. A draft in the thread never makes another message of the thread a confirmed draft. */
  private async kindOf(account: Owner, source: DraftOriginSource | null, m: MessageMeta, near: readonly MessageMeta[]): Promise<Kind> {
    if (m.labelIds.includes("DRAFT")) return "confirmed";
    if (!mayBeDraft(m) || source?.replyHeaders) return "normal";
    let list: DraftList | null = null;
    // Without the list, the message is a possible draft. A lookup that this check still needs shows the error.
    try { list = source && await this.listOf(account, source); } catch { /* see above */ }
    if (list?.ids.has(m.id)) return "confirmed";
    // The MCP tools for normal email leave drafts out, and they can leave the labels out.
    if (!m.origin) return "normal";
    if (!list?.complete || !m.from || this.owners().has(m.from.address)) return "possible";
    // An edit gives a draft another message ID. A listed draft that the thread does not have can be this message after an edit.
    return (list.threads.get(m.threadId) ?? []).some((id) => !near.some((each) => each.id === id)) ? "possible" : "normal";
  }

  /** The metadata of a draft of the MCP path in Warden Cloud, one time for each version of the draft that the call got. */
  private draftOf(account: Owner, source: DraftOriginSource, draft: MessageMeta): Promise<MessageMeta | null> {
    return this.once(`draft ${account.id} ${draftVersion(draft)}`, () => source.headers(draft, this.spendOf(source)));
  }

  /**
   * The content of a draft now, for its delivery, and if it is still the draft of its check. As the read of each other email of the answer, it uses
   * no units of the checks. null: Google does not have the draft.
   * Gmail gives a draft another message ID with each change, so the same ID in both reads is the proof. An ID in only one of them proves nothing.
   * Google documents no message ID and no attachments for get_draft. When both reads have no ID, the RAW must be the same as the one of the check.
   * This read of the RAW comes last, so the content between the two is of the same draft. Google refuses the RAW of a draft with an attachment,
   * so a new attachment shows. A draft that had no RAW in its check passed only with the proof of the audit log (createdAlone), and it must still have none.
   */
  async current(account: Owner, draft: MessageMeta, check: DraftCheck): Promise<{ body: MessageBody; same: boolean } | null> {
    const source = this.sourceFor(account.id);
    if (!source?.content || !source.replyHeaders || !check.content) throw new OriginUnresolvedError();
    const body = await source.content(draft, () => {});
    if (!body) return null;
    const [before, now] = [check.content.draft?.draftMessageId, body.draft?.draftMessageId];
    if (before !== now || !sameContent(check.content, body)) return { body, same: false };
    if (now !== undefined) return { body, same: true };
    try { return { body, same: (await source.replyHeaders(draft, () => {})).raw === check.raw }; }
    catch (error) {
      if (!(error instanceof OriginUnresolvedError)) throw error;
      return { body, same: error instanceof RawUnavailableError && check.raw === null };
    }
  }

  /**
   * For an unverified draft: the people of each other draft that this call knows in its thread, because get_thread leaves drafts out. The list of
   * drafts and get_draft can give different people, so both count. A draft that changed during the call counts with each of its versions.
   * Then the people of each original that the audit log records.
   */
  private async knownPeople(account: Owner, source: DraftOriginSource, draft: MessageMeta, siblings: readonly MessageMeta[], result: DraftCheck): Promise<void> {
    for (const other of siblings) {
      const read = await this.draftOf(account, source, other);
      for (const m of [other, read]) {
        if (!m?.participantsValid || m.bcc === null) throw new OriginUnresolvedError();
        result.originals.push([m.from, ...m.to, ...m.cc, ...(m.bcc ?? [])].filter((a): a is Addr => a !== null));
      }
    }
    const recorded = source.recordedOriginals ? source.recordedOriginals(draft) : [];
    if (!recorded) throw new OriginUnresolvedError();
    for (const id of recorded) {
      const original = source.message ? await this.once(`message ${account.id} ${id}`, () => source.message!(id, this.spendOf(source))) : null;
      if (!original?.origin?.people || original.labelIds.includes("DRAFT")) throw new OriginUnresolvedError();
      result.originals.push(original.origin.people);
    }
  }

  /**
   * `thread`: every message of the thread of `meta` that this call already has, also the ones that Warden cannot deliver.
   * `siblings`: the other drafts of the thread that this call knows from the list of drafts, each version of them. Only the check of an
   * unverified draft uses them.
   */
  async check(account: Owner, meta: MessageMeta, thread: readonly MessageMeta[], siblings: readonly MessageMeta[] = []): Promise<DraftCheck> {
    const result: DraftCheck = { draft: true, own: [], originals: [], unknown: false, nameless: false, unverified: null, content: null, raw: null, siblings: new Set(siblings.map(draftVersion)), stop: null, error: undefined };
    const source = this.sourceFor(account.id);
    if (await this.kindOf(account, source, meta, thread) === "normal") return { ...result, draft: false };
    try {
      if (!source) throw new OriginUnresolvedError();
      result.nameless = source.replyHeaders !== undefined;
      const spend = this.spendOf(source);
      let draft = meta;
      let unverified = false;
      if (!meta.origin) {
        // This read comes first. When the content is still the same at the delivery, each lookup between the two reads was for this content.
        if (source.replyHeaders) {
          const content = source.content ? await this.once(`content ${account.id} ${draftVersion(meta)}`, () => source.content!(meta, spend)) : null;
          if (!content?.draft) throw new OriginUnresolvedError();
          result.content = content;
        }
        const read = await (source.replyHeaders ? this.draftOf(account, source, meta) : source.headers(meta, spend));
        if (!read?.origin || !read.participantsValid) throw new OriginUnresolvedError();
        // The draft changed between the two reads. A retry can work.
        if (result.content && !sameVersion(result.content.draft!, read)) throw new SourceUnavailableError("The draft changed during its check.");
        // No RAW of this draft can release it. So without the proof in the audit log, only the owner can.
        unverified = read.listsFiles === true && !source.createdAlone?.(read);
        draft = read;
        result.own = [draft.from, ...draft.to, ...draft.cc, ...(draft.bcc ?? [])].filter((a): a is Addr => a !== null);
      }
      if (draft.bcc === null) throw new OriginUnresolvedError();
      const threads = new Map(meta.origin && thread.length ? [[draft.threadId, thread]] : []);
      if (source.replyHeaders) {
        const given = await this.once(`thread ${account.id} ${draft.threadId}`, () => source.thread(draft.threadId, spend));
        // An absent thread does not show that the draft has no original. An answer without messages does.
        if (!given) throw new OriginUnresolvedError();
        const others = given.filter((m) => !m.labelIds.includes("DRAFT") && !isItself(m, draft));
        // The reply headers can name an email outside the thread. Without them, the thread alone never releases the draft.
        // Without a RAW, only the audit log can say that the draft has none. Each other email of the thread still counts.
        const named = draft;
        const reply = unverified ? NO_LINKS : await this.once(`raw ${account.id} ${draftVersion(meta)}`, () => source.replyHeaders!(named, spend)).then(({ headers, raw }) => {
          result.raw = raw;
          return headers;
        }, (error: unknown): ReplyHeaders => {
          if (!(error instanceof RawUnavailableError || error instanceof RawListsFilesError)) throw error;
          const alone = source.createdAlone?.(draft) === true;
          if (alone && error instanceof RawListsFilesError) throw error;
          unverified = !alone;
          return NO_LINKS;
        });
        // The owner decides without an original. So the people of each message of the thread must be known, also of another draft.
        if (unverified) for (const m of given) {
          if (!m.labelIds.includes("DRAFT") || m.id === draft.draftMessageId) continue;
          if (!m.origin?.draftPeople) throw new OriginUnresolvedError();
          result.originals.push(m.origin.draftPeople);
        }
        if (unverified) await this.knownPeople(account, source, draft, siblings, result);
        if (draft.origin) draft = { ...draft, origin: { ...draft.origin, ...reply } };
        threads.set(draft.threadId, [...others, draft]);
      }
      await this.trace(account, source, draft, threads, result, []);
      if (unverified && result.unknown) throw new OriginUnresolvedError();
      if (unverified) result.unverified = draft;
    } catch (error) {
      result.stop = error instanceof OverBudgetError ? "over_budget" : error instanceof OriginUnresolvedError ? "unresolved" : "failed";
      result.error = error;
    }
    return result;
  }

  /**
   * Adds the people of each original of `draft`. Each ID of its headers has its own lookup. For an ID that no email has, and for a header
   * that Warden cannot read, the other emails of the thread count. A draft with a reply header must get an original from one of the two.
   * Only a draft without a reply header, in a complete thread with only drafts, has no original.
   * In Warden Cloud, each ID must have an original that Warden can check, or the draft stays back. An ID that no email of the thread is
   * known to have gets its own search, and each email of a thread that it finds counts. Each other email of the thread counts too.
   * `path`: the messages from the first draft to this one, and `named` says that the headers of the message before it name it.
   */
  private async trace(account: Owner, source: DraftOriginSource, draft: MessageMeta, threads: Map<string, readonly MessageMeta[]>, result: DraftCheck,
    path: ReadonlyArray<{ id: string; named: boolean }>, seen = new Set<string>(), named = false): Promise<void> {
    // Without the headers, nobody knows if the draft has a link.
    if (!draft.origin?.complete) throw new OriginUnresolvedError();
    seen.add(draft.id);
    const steps = [...path, { id: draft.id, named }];
    const visit = async (original: MessageMeta, byHeader: boolean) => {
      const at = steps.findIndex((step) => step.id === original.id);
      // Emails that name only each other: the real original is somewhere else.
      if (at >= 0 && byHeader && steps.slice(at + 1).every((step) => step.named)) result.unknown = true;
      if (seen.has(original.id)) return;
      const normal = await this.kindOf(account, source, original, threads.get(original.threadId) ?? []) === "normal";
      const people = normal ? original.origin?.people : original.origin?.draftPeople;
      if (people) result.originals.push(people); else result.unknown = true;
      if (normal) { seen.add(original.id); return; }
      if (original.bcc === null) throw new OriginUnresolvedError();
      await this.trace(account, source, original, threads, result, steps, seen, byHeader);
    };
    const { ids, linked, malformed } = parentsOf(draft.origin);
    // In Warden Cloud, the thread never takes the place of an original that the headers name.
    if (source.replyHeaders && linked && (malformed || !ids.length)) throw new OriginUnresolvedError();
    let wholeThread = malformed || !ids.length;
    /** The emails that the lookups of the IDs gave. */
    const byId = new Set<string>();
    const spend = this.spendOf(source);
    for (const id of ids) {
      const near = (threads.get(draft.threadId) ?? []).filter((m) => m.id !== draft.id && m.origin?.messageId.some((value) => messageIds(value).includes(id)));
      if (source.search) {
        if (near.length > MAX_MATCHES || near.some((m) => !m.origin?.people)) throw new OriginUnresolvedError();
        if (!near.length) await this.searched(account, source, draft, id, result);
        else for (const original of near) await visit(original, true);
        continue;
      }
      const matches = near.length ? near : await this.once(`id ${account.id} ${id}`, () => source.byMessageId(id, spend));
      if (!matches || matches.length > MAX_MATCHES) throw new OriginUnresolvedError();
      const originals = matches.filter((m) => m.id !== draft.id);
      if (!originals.length) wholeThread = true;
      for (const original of originals) { byId.add(original.id); await visit(original, true); }
    }
    if (!wholeThread && !source.replyHeaders) return;
    let thread = threads.get(draft.threadId);
    if (!thread) {
      thread = await this.once(`thread ${account.id} ${draft.threadId}`, () => source.thread(draft.threadId, spend)) ?? [];
      threads.set(draft.threadId, thread);
    }
    // A thread without the draft is an incomplete answer. It never proves that there is no original.
    if (!thread.some((m) => m.id === draft.id)) throw new SourceUnavailableError("Gmail returned an incomplete thread.");
    let others = false;
    for (const m of thread) {
      if (m.id === draft.id || await this.kindOf(account, source, m, thread) === "confirmed") continue;
      // An email that another ID names already does not explain the missing one.
      if (!byId.has(m.id)) others = true;
      await visit(m, false);
    }
    if (!wholeThread || !linked || others) return;
    if (!byId.size) throw new OriginUnresolvedError();
    result.unknown = true;
  }

  /**
   * Warden Cloud: adds the people of each email that can have this ID. Nobody knows which email of a found thread has it, so Warden must be
   * able to read the people of each one. The search and get_thread can give one email with different people, so both answers count.
   * Google documents no Message-ID in these answers. When they show that each found email has another one, the original is absent.
   */
  private async searched(account: Owner, source: DraftOriginSource, draft: MessageMeta, id: string, result: DraftCheck): Promise<void> {
    const spend = this.spendOf(source);
    const found = await this.once(`search ${account.id} ${id}`, () => source.search!(id, spend));
    if (!found.length) throw new OriginUnresolvedError();
    /** Each found email. false: one of its answers has a Message-ID, and it is another one. */
    const possible = new Map<string, boolean>();
    for (const { id: threadId, messages } of found) {
      const whole = await this.once(`thread ${account.id} ${threadId}`, () => source.thread(threadId, spend));
      const all = [...messages, ...(whole ?? [])];
      const drafts = new Set(all.filter((m) => m.labelIds.includes("DRAFT")).map((m) => m.id));
      const emails = all.filter((m) => !m.labelIds.includes("DRAFT") && !(threadId === draft.threadId && isItself(m, draft)));
      // Gmail found the thread, so an answer without its emails is not complete. One email is a draft in both answers or in none.
      if (!whole || !emails.length || emails.some((m) => drafts.has(m.id))) throw new OriginUnresolvedError();
      for (const { id: emailId, origin } of emails) {
        if (!origin?.people) throw new OriginUnresolvedError();
        result.originals.push(origin.people);
        const known = origin.messageId.flatMap(messageIds);
        possible.set(emailId, possible.get(emailId) !== false && (!known.length || known.includes(id)));
      }
    }
    if (![...possible.values()].includes(true)) throw new OriginUnresolvedError();
  }
}
