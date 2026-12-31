import { createHash } from "node:crypto";
import type { AuditArgs, AuditItem } from "../audit.js";
import { canonicalJson } from "../audit.js";
import { checkShape, type Connector } from "../application/connector.js";
import { approvalPath, approved, type CallContext } from "../application/context.js";
import type { Call, Ledger, Lifecycle } from "../application/lifecycle.js";
import { ownerBase, pendingItems } from "../application/owner.js";
import { RateLimit } from "../application/rate-limit.js";
import type { Config } from "../config.js";
import type { PendingRequest } from "../pending.js";
import type { ApprovalItem, Decision, ItemAnswer } from "../types.js";
import { tightenOnly } from "../policy.js";
import { quotedName } from "../text.js";
import { UpstreamError } from "../upstream/mcp.js";
import { GranolaNeedsReconnectError } from "./oauth.js";
import { GranolaFormatError } from "./parse.js";
import type { GranolaPolicy, GranolaRules } from "./policy.js";
import { GranolaBlockedError, type GranolaSource } from "./source.js";
import {
  folderUri, isGranolaId, isGranolaOperation, meetingUri, TOOL_OP, type FolderInfo, type GranolaMeetingOut, type GranolaOp,
  type GranolaOperation, type GranolaResponse, type GranolaTool, type MeetingMeta,
} from "./types.js";
import { chatApprovalText } from "../approvals/wording.js";

const BULK_MEETINGS = "granola:meetings";
const BULK_FOLDERS = "granola:folders";
const ASK_ITEM = "granola:ask";
const MAX_IDS = 10;

export interface GranolaInput { purpose: string; task_id?: string | null }
export interface ListInput extends GranolaInput { query?: string; since?: string | null; until?: string | null; folder?: string; limit: number }

/** One thing the agent asked for, with the rule decision for it. A bulk item covers many rows. */
interface Row {
  key: string;
  item: string;
  describe: string;
  decision: Decision;
  /** The decision by these rules and by every folder set that the row has now. The result can only tighten `decision`. */
  current: (rules: GranolaRules) => Decision;
  /**
   * Set for a meeting: the rules of every phase of this call, the oldest first. A later read can add a folder set, and
   * `current` decides it by these rules too. An allow that arrives during the call never opens a folder that an earlier phase did not allow.
   */
  phases?: GranolaRules[];
  /** Set by tighten(): an allow became a question during the call. The row leaves only under an approval. */
  raised?: boolean;
  /** Set for a list row: the decision of the rules alone, by every folder set of `current` and by the ones that the first answer stored (`isCovered`). */
  byRules?: (rules: GranolaRules) => Decision;
  meeting?: MeetingMeta;
  /**
   * Every folder set that a read of this call gave for the meeting. null: unknown folders. No set replaces another one, and the strictest decision
   * counts, so a later read cannot take back a denied folder.
   */
  sets: Array<string[] | null>;
  /** A read of this call gave copies of the meeting that disagree. */
  conflict?: boolean;
  /** The first list of a content read confirmed the folders. When the last list does not, the meeting can have moved, so its folders are unknown. */
  listed?: boolean;
  folder?: FolderInfo;
}

const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : canonicalJson(value)).digest("hex");
const isStored = (value: unknown): value is GranolaOperation => isGranolaOperation(value as { op: string } | null);
const PAYLOAD_VERSION = 4;
/**
 * A payload from before version 4. A list request did not store what the owner was asked about, so its approval has no exact scope: it is not
 * readable, and the owner can only deny it. The other ones stored unknown folders as [], so [] is read as unknown and a deny on any folder counts.
 */
const readOld = (stored: unknown): GranolaOperation | null =>
  (isStored(stored) && stored.tool !== "granola_list_meetings" && stored.tool !== "granola_list_folders"
    ? { ...stored, version: PAYLOAD_VERSION, folders: Object.fromEntries(Object.entries(stored.folders ?? {}).map(([uri, ids]) => [uri, ids?.length ? ids : null])) } : null);

const folderIds = (m: MeetingMeta): string[] | null => m.folders?.map((f) => f.id) ?? null;
/** The folder sets that one read gave: the folders, and the IDs that it named while the folders were unknown. */
const setsOf = (m: MeetingMeta): Array<string[] | null> => [folderIds(m), ...(m.partialFolders ? [m.partialFolders] : [])];
/** The folder sets that a list named for a meeting. A list often leaves out the folders, so only the folders that it names count. */
const namedSets = (m: MeetingMeta): string[][] => setsOf(m).filter((folders) => folders !== null);
/** The folder sets, each one once. The order of the IDs in a set has no meaning. */
const distinctSets = (sets: Array<string[] | null>): Array<string[] | null> =>
  [...new Map(sets.map((folders) => [canonicalJson(folders && [...folders].sort()), folders])).values()];
/** The folder sets that the request stored for a meeting. Empty when the request does not cover it. */
const storedSets = (op: GranolaOperation, uri: string): Array<string[] | null> =>
  op.folderSets?.[uri] ?? (Object.hasOwn(op.folders, uri) ? [op.folders[uri] ?? null] : []);
/** What a request stores about the folders of its rows. */
function storeSets(rows: Row[]): Pick<GranolaOperation, "folders" | "folderSets"> {
  const several = rows.map((row) => [row.key, distinctSets(row.sets)] as const).filter(([, sets]) => sets.length > 1);
  return {
    folders: Object.fromEntries(rows.map((row) => [row.key, row.meeting ? row.sets[0] ?? null : []])),
    ...(several.length ? { folderSets: Object.fromEntries(several) } : {}),
  };
}
/** True for a row of the first answer of a list: one of the question, or one that a rule allowed. */
const wasListed = (op: GranolaOperation, key: string): boolean => Object.hasOwn(op.folders, key) || !!op.listed?.includes(key);
/** The folder sets of a meeting that a rule allowed in the first answer. A request that names the meeting without its sets gives unknown folders. */
const listedSets = (op: GranolaOperation, uri: string): Array<string[] | null> => op.listedSets?.[uri] ?? (op.listed?.includes(uri) ? [null] : []);
/** What a list request stores about its first answer. The sets of the rows of the question are in `folders`, so `listedSets` has the other meetings only. */
function storeListed(rows: Row[]): Pick<GranolaOperation, "listed" | "listedSets"> {
  const open = rows.filter((row) => row.decision.kind !== "deny"), allowed = open.filter((row) => row.meeting && row.decision.kind === "allow");
  return {
    listed: open.map((row) => row.key),
    ...(allowed.length ? { listedSets: Object.fromEntries(allowed.map((row) => [row.key, distinctSets(row.sets)])) } : {}),
  };
}
/**
 * The approval of a list covers the rows of its question, in the first call and in each check. Another row of the first answer had an allow. Hosted
 * Warden can make an ask of that allow, so that the whole list leaves by the approval. The row is then covered only while the rules alone still allow it
 * by every folder set, the first ones too: a rule that asks needs its own question. A row that is no list row has its own item, which covers it.
 */
const isCovered = (scope: GranolaOperation, row: Row, rules: GranolaRules): boolean =>
  !row.byRules || Object.hasOwn(scope.folders, row.key) || (wasListed(scope, row.key) && row.byRules(rules).kind === "allow");
/**
 * True while an approval still has a use for this row. A list row that is not in the question needs the approval only when it is asked about and
 * covered: one that a rule allows leaves without it, so it does not keep the approval open.
 */
const keepsApproval = (scope: GranolaOperation, row: Row, rules: GranolaRules): boolean =>
  row.decision.kind !== "deny" && isCovered(scope, row, rules) && (row.decision.kind === "ask" || !row.byRules || Object.hasOwn(scope.folders, row.key));
/** Add what a later read says about the meeting of a row. */
function observe(row: Row, m: MeetingMeta): void {
  row.sets.push(...setsOf(m));
  if (m.conflict) row.conflict = true;
}
/** Apply the decisions by these rules, one for each row (`Row.current`). A decision can only get stricter. */
function tighten(rows: Row[], rules: GranolaRules, fresh: readonly Decision[]): void {
  rows.forEach((row, n) => {
    const { decision, raised } = tightenOnly(row.decision, fresh[n]!);
    row.phases?.push(rules);
    row.decision = decision;
    if (raised && decision.kind === "ask") row.raised = true;
  });
}
/** The decision for a meeting by every folder set of its row. */
function decideMeeting(rules: Pick<GranolaRules, "meeting">, agent: string, op: GranolaOp, id: string, row: Pick<Row, "sets" | "conflict">): Decision {
  if (row.conflict) return { kind: "deny", ruleSource: "default", reason: "rule: deny (Granola gave different copies of this meeting)" };
  return row.sets.map((folders) => rules.meeting(agent, op, id, folders)).reduce((strictest, decision) => tightenOnly(strictest, decision).decision);
}
/**
 * The strictest decision by the rules of every phase of the call, the oldest first. The folders can be unknown until the metadata arrives, so the
 * earlier rules decide by the folder sets of now. They can only tighten: an allow that arrives during a read opens no earlier ask or deny.
 */
function decideByPhases(phases: Array<Pick<GranolaRules, "meeting">>, agent: string, op: GranolaOp, id: string, row: Pick<Row, "sets" | "conflict">): Decision {
  return phases.map((rules) => decideMeeting(rules, agent, op, id, row)).reduce((earlier, current) => tightenOnly(earlier, current).decision);
}
/**
 * The deny that these folder sets already give by the rules of any phase, or null. The rules that need no folder are read apart, by the rules alone:
 * no read gave an empty folder set, so the default ask for it is no decision about the meeting, and a wrapper of `meeting` must not count it.
 */
function denialOf(phases: GranolaRules[], agent: string, op: GranolaOp, id: string, seen: Pick<Row, "sets" | "conflict">): Decision | null {
  const withoutFolder = phases.map((rules) => rules.meetingByRules(agent, op, id, [])).find((decision) => decision.kind === "deny");
  if (withoutFolder || (!seen.sets.length && !seen.conflict)) return withoutFolder ?? null;
  const decision = decideByPhases(phases, agent, op, id, seen);
  return decision.kind === "deny" ? decision : null;
}
/** The decision for a meeting by every folder set that its request stored. */
function decideStored(rules: GranolaRules, agent: string, op: GranolaOperation, id: string): Decision {
  const sets = storedSets(op, meetingUri(id));
  return decideMeeting(rules, agent, op.op, id, { sets: sets.length ? sets : [null] });
}
/** The dates of a list request. */
const rangeOf = ({ args }: GranolaOperation) => ({ since: typeof args.since === "string" ? args.since : null, until: typeof args.until === "string" ? args.until : null });
/** False for a meeting that a list request leaves out, because it asked for one folder and this read does not name that folder. */
const inRequestedFolder = ({ args }: GranolaOperation, m: MeetingMeta) => typeof args.folder !== "string" || !args.folder || (m.folders ?? []).some((f) => f.id === args.folder);
const dateWords = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "no date");

/** plain words for the owner. Never an ID. */
export function describeMeeting(m: MeetingMeta, what: string): string {
  const names = m.attendees.map((a) => a.name);
  const who = names.length ? `with ${names.length > 4 ? `${names.slice(0, 4).join(", ")} and ${names.length - 4} more` : names.join(", ")}` : "with no listed attendees";
  const folder = m.folders === null ? "folder unknown" : m.folders.length ? `folder ${m.folders.map((f) => f.name).join(", ")}` : "in no folder";
  return `${what}: ${quotedName(m.title)}, ${dateWords(m.at)}, ${who}, ${folder}`;
}

export class GranolaFlow {
  private readonly limiter: RateLimit;
  private readonly now: () => Date;
  /** The connector value that the lifecycle knows (plan 3.7). The methods of this class are its tool handlers. */
  readonly connector: Connector<GranolaOperation>;

  constructor(private readonly d: {
    source: GranolaSource; policy: GranolaPolicy; config: Config; now?: () => Date;
    /** The shared request lifecycle: the approval store, the audit log and the delivery transaction. */
    lifecycle: Lifecycle;
    /** False while Granola is not connected. The default is true. */
    available?: () => boolean;
  }) {
    this.now = d.now ?? (() => new Date());
    this.limiter = new RateLimit(d.config.granola.calls_per_minute, () => this.now().getTime());
    this.connector = d.lifecycle.register<Connector<GranolaOperation>>({
      // Granola has no purpose check (plan decision 9): its rules and approvals decide alone.
      id: "granola", source: "granola", needsPurpose: false,
      tools: [
        { name: "granola_list_meetings", handler: (ctx, input: ListInput) => this.listMeetings(ctx, input) },
        { name: "granola_get_meeting", handler: (ctx, input: GranolaInput & { ids: string[] }) => this.getMeeting(ctx, input) },
        { name: "granola_get_transcript", handler: (ctx, input: GranolaInput & { id: string }) => this.getTranscript(ctx, input) },
        { name: "granola_list_folders", handler: (ctx, input: GranolaInput) => this.listFolders(ctx, input) },
        { name: "granola_ask", handler: (ctx, input: GranolaInput & { question: string }) => this.ask(ctx, input) },
      ],
      available: () => d.available?.() ?? true,
      payload: { version: PAYLOAD_VERSION, adopt: readOld, read: (version, payload) => version === 3 ? readOld(payload) : version === PAYLOAD_VERSION && isStored(payload) ? payload : null },
      resume: async (ctx, requestId, answer) => checkShape(await this.resume(ctx, requestId, answer)),
      owner: {
        summary: (request, op) => ({ ...ownerBase(request), question: `${op.op} Granola meetings`, operation: { op: op.op, args: op.args }, notion: null, items: request.items }),
        // One item for each meeting, or one bulk item. The owner answers items or the whole request. A current deny rule wins.
        review: (request, op, answer, resource) => {
          const selected = pendingItems(request, resource);
          const rules = d.policy.snapshot();
          const decisions = new Map(selected.map((item) => {
            const meeting = /^granola:meeting:(.+)$/.exec(item.resource)?.[1];
            return [item.resource, meeting ? decideStored(rules, request.agent, op, meeting) : null] as const;
          }));
          return {
            selected,
            answers: () => Object.fromEntries(selected.map((item) => [item.resource, decisions.get(item.resource)?.kind === "deny" ? "deny" : answer])),
            record: (changed, answers) => ({
              entry: { question: null, source: "granola", args: op.args, items: changed.map((uri) => ({
                resource: uri, rule: decisions.get(uri)?.reason ?? "query approval", decision: decisions.get(uri)?.kind ?? "ask",
                rule_source: decisions.get(uri)?.ruleSource ?? "default", approval: answers[uri], outcome: answers[uri] === "deny" ? "denied" : "approved" })) },
              result: { changed: changed.length, denied: changed.filter((uri) => answers[uri] === "deny").length },
            }),
          };
        },
      },
    });
  }

  // ---- the five tools -------------------------------------------------------------------------

  listMeetings(ctx: CallContext, i: ListInput): Promise<GranolaResponse> {
    const args: AuditArgs = { since: i.since ?? null, until: i.until ?? null, folder: i.folder ?? null, limit: i.limit, query_sha256: i.query ? sha(i.query) : null };
    return this.start(ctx, i, { tool: "granola_list_meetings", args, query: i.query ?? null, ids: [] });
  }
  getMeeting(ctx: CallContext, i: GranolaInput & { ids: string[] }): Promise<GranolaResponse> {
    return this.start(ctx, i, { tool: "granola_get_meeting", args: { count: i.ids.length }, query: null, ids: i.ids });
  }
  getTranscript(ctx: CallContext, i: GranolaInput & { id: string }): Promise<GranolaResponse> {
    return this.start(ctx, i, { tool: "granola_get_transcript", args: {}, query: null, ids: [i.id] });
  }
  listFolders(ctx: CallContext, i: GranolaInput): Promise<GranolaResponse> {
    return this.start(ctx, i, { tool: "granola_list_folders", args: {}, query: null, ids: [] });
  }
  ask(ctx: CallContext, i: GranolaInput & { question: string }): Promise<GranolaResponse> {
    return this.start(ctx, i, { tool: "granola_ask", args: { question_sha256: sha(i.question) }, query: i.question, ids: [] });
  }

  // ---- shared steps ---------------------------------------------------------------------------

  private reply(p: Partial<GranolaResponse>): GranolaResponse {
    return { status: "not_available", source: "granola", untrusted: true, meetings: [], folders: [], answer: null, pending: null, retry_after_s: null, message: null, ...p };
  }

  /** Map a failure to a response. No upstream text or secret reaches the agent. */
  private failure(call: Call, error: unknown): GranolaResponse {
    const entry = call.entry;
    entry.items = entry.items.map((i) => (i.outcome === "pending" ? { ...i, outcome: "operation_failed" } : i));
    if (error instanceof UpstreamError && error.status === 429) {
      entry.note = "rate_limited_upstream";
      return this.reply({ status: "rate_limited", retry_after_s: Math.max(1, Math.ceil(error.retryAfterMs / 1000)), message: "Granola is busy. Try again after the wait." });
    }
    if (error instanceof GranolaBlockedError) {
      entry.note = "blocked";
      return this.reply({ message: "Granola is not ready. Tell the owner to run warden granola check." });
    }
    entry.note = error instanceof GranolaNeedsReconnectError ? "needs_reconnect" : error instanceof GranolaFormatError ? "unreadable_response" : "operation_failed";
    return this.reply({ status: "upstream_error", message: "Granola is not available now. Tell the owner." });
  }

  /** The caller is gone. An answer that this call saved still needs its audit entry. Without one, the call leaves no entry, as before. */
  private gone(call: Call, error: unknown): unknown {
    if (call.entry.items.some((i) => i.approval !== undefined)) this.commit(call, this.failure(call, error));
    return error;
  }

  /** The end of every call. A call whose delivery transaction appended its entry passes through. Every other call gets its entry here. */
  private commit(call: Call, response: GranolaResponse): GranolaResponse {
    return call.close(response, () => this.reply({ message: "Granola is not available now." }));
  }

  private limited(call: Call): GranolaResponse | null {
    const wait = this.limiter.take(call.agent);
    if (!wait) return null;
    call.entry.note = "rate_limited";
    return this.commit(call, this.reply({ status: "rate_limited", retry_after_s: wait, message: `Too many Granola calls. Wait ${wait} seconds.` }));
  }

  private async start(ctx: CallContext, input: GranolaInput, base: Omit<GranolaOperation, "version" | "source" | "op" | "folders">): Promise<GranolaResponse> {
    const op: GranolaOperation = { version: PAYLOAD_VERSION, source: "granola", op: TOOL_OP[base.tool], folders: {}, ...base };
    return this.d.lifecycle.run(ctx, this.connector, { tool: base.tool, purpose: input.purpose, taskId: input.task_id ?? null, args: base.args }, { work: async (call) => {
      const entry = call.entry;
      if (typeof input.purpose !== "string" || !input.purpose.trim() || input.purpose.length > 2000 || (input.task_id != null && input.task_id.length > 200)
        || op.ids.length > MAX_IDS || op.ids.some((id) => !isGranolaId(id))) {
        entry.note = "invalid_input";
        return this.commit(call, this.reply({ message: "The request is not valid." }));
      }
      const limited = this.limited(call);
      if (limited) return limited;
      return this.commit(call, await this.settle(call, op, undefined, input.purpose, input.task_id ?? null));
    }, failure: (call, error) => {
      // A caller that is gone gets the error. No answer goes to it.
      if (ctx.signal?.aborted) throw this.gone(call, error);
      return this.commit(call, this.failure(call, error));
    }, unavailable: () => this.reply({}) });
  }

  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<GranolaResponse & { items: [] }> {
    const isChat = answer !== undefined;
    const done = (call: Call, r: GranolaResponse) => ({ ...this.commit(call, r), items: [] as [] });
    const failed = (call: Call, error: unknown) => {
      if (ctx.signal?.aborted) throw this.gone(call, error);
      return done(call, this.failure(call, error));
    };
    return this.d.lifecycle.run(ctx, this.connector, { tool: isChat ? "approve_request" : "check_request", purpose: null, taskId: null, args: {}, chat: isChat }, { work: async (call) => {
      const entry = call.entry;
      const request = call.stored(requestId);
      const op = call.payloadOf<GranolaOperation>(request);
      if (!request || !op || request.agent !== ctx.agent.id) {
        entry.note = "invalid_request";
        return done(call, this.reply({}));
      }
      if (isChat && (!ctx.agent.chat_approval || request.approval_mode === "owner" || !["allow_once", "deny"].includes(answer))) {
        entry.note = "invalid_request";
        return done(call, this.reply({}));
      }
      call.adopt(request);
      Object.assign(entry, { purpose: request.purpose, task_id: request.task_id, args: op.args });
      const limited = this.limited(call);
      if (limited) return { ...limited, items: [] as [] };
      // A check without an answer shows the prompt again, as the vault flow does.
      const settle = async () => done(call, await this.settle(call, op, request, request.purpose, request.task_id, !isChat));
      if (!isChat) return settle();
      // First answer wins: the chat answer is saved before the metadata read, so an owner answer during the read cannot replace it.
      this.save(call, Object.fromEntries(request.items.map((i) => [i.resource, answer])));
      // The entry of a failed read is written before the next call in the queue continues, so that call finds the chat answer.
      return call.exclusive(async () => { try { return await settle(); } catch (error) { return failed(call, error); } });
    }, failure: failed, unavailable: () => ({ ...this.reply({}), items: [] as [] }) });
  }

  // ---- decisions ------------------------------------------------------------------------------

  /**
   * Read metadata only. The notes are dropped at once. The list names the folders of recent meetings, and get_meetings gives each meeting as it is
   * now. Both count for the rules, and so do the folders that the request stored. A meeting that the list denies is not looked up. A read that
   * fails ends the call: nothing is recovered from it, and no meeting gets a read of its own. `before`: the rules from before the first read.
   * `phases`: those rules and the ones that this method read. A deny in any of them counts.
   */
  private async metas(agent: string, op: GranolaOperation, ids: string[], before: GranolaRules): Promise<{ found: Map<string, Pick<Row, "sets" | "conflict" | "listed"> & { meeting: MeetingMeta }>; denied: Map<string, Decision>; phases: GranolaRules[] }> {
    const found = new Map<string, Pick<Row, "sets" | "conflict" | "listed"> & { meeting: MeetingMeta }>(), denied = new Map<string, Decision>();
    const phases = [before];
    if (!ids.length) return { found, denied, phases };
    const listed = new Map((await this.d.source.listMeetings({ since: null, until: null })).map((m) => [m.id, m]));
    const seen = new Map(ids.map((id): [string, Pick<Row, "sets" | "conflict">] => {
      const known = listed.get(id);
      return [id, { sets: [...(known ? namedSets(known) : []), ...storedSets(op, meetingUri(id))], conflict: !!known?.conflict }];
    }));
    const deny = (among: string[]) => {
      phases.push(this.d.policy.snapshot());
      for (const id of among) {
        const decision = denialOf(phases, agent, op.op, id, seen.get(id)!);
        if (decision) denied.set(id, decision);
      }
    };
    deny(ids);
    const open = ids.filter((id) => !denied.has(id));
    if (!open.length) return { found, denied, phases };
    for (const m of await this.d.source.metadata(open)) {
      const known = listed.get(m.id), earlier = seen.get(m.id);
      if (earlier) found.set(m.id, { meeting: { ...m, folders: m.folders ?? known?.folders ?? null }, sets: [...setsOf(m), ...earlier.sets], conflict: !!(m.conflict || earlier.conflict), listed: !!known?.folders });
    }
    // The metadata can leave out a meeting. What the list and the request said about it still counts by the rules.
    deny(open.filter((id) => !found.has(id)));
    return { found, denied, phases };
  }

  /** The rows of a call. `request`: the one that this call checks. Its question fixed the set of meetings or folders that need an answer. */
  private async rows(agent: string, op: GranolaOperation, request: PendingRequest | undefined): Promise<Row[]> {
    const { policy } = this.d;
    /** False for a row of a list that needs an answer and that the owner was not asked about. */
    const inScope = (r: Row, rules: GranolaRules) => !request || r.decision.kind !== "ask" || isCovered(op, r, rules);
    switch (op.tool) {
      case "granola_list_meetings": {
        const { since, until } = rangeOf(op);
        const needle = op.query?.toLowerCase();
        const limit = typeof op.args.limit === "number" ? op.args.limit : 20;
        const before = policy.snapshot();
        const listed = await this.d.source.listMeetings({ since, until });
        const phases = [before, policy.snapshot()];
        const sorted = listed
          .filter((m) => (!since || !m.at || m.at >= since) && (!until || !m.at || m.at <= until))
          .filter((m) => inRequestedFolder(op, m))
          .filter((m) => !needle || m.title.toLowerCase().includes(needle) || m.attendees.some((a) => a.name.toLowerCase().includes(needle)))
          .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))
          .map((m): Row => {
            const seen = { sets: [...setsOf(m), ...storedSets(op, meetingUri(m.id))], conflict: !!m.conflict };
            const row: Row = { key: meetingUri(m.id), item: BULK_MEETINGS, describe: "", decision: decideByPhases(phases, agent, "search", m.id, seen),
              phases: [...phases], current: (now) => decideByPhases([...row.phases!, now], agent, "search", m.id, row), meeting: m, ...seen,
              // The sets and the rules of the whole call count here too, so a later read or an earlier rule can only refuse.
              byRules: (now) => decideByPhases([...row.phases!, now].map((rules) => ({ meeting: rules.meetingByRules })), agent, "search", m.id,
                { conflict: row.conflict, sets: [...row.sets, ...listedSets(op, meetingUri(m.id))] }) };
            return row;
          })
          .filter((r) => inScope(r, phases.at(-1)!));
        // The limit counts the meetings that may be shown. A denied meeting never uses up a place.
        const open = sorted.filter((r) => r.decision.kind !== "deny");
        // A meeting of the first answer gets its place before a new one, or the approval would be lost. The answer keeps the order by date.
        const isFirst = (r: Row) => !!request && wasListed(op, r.key);
        const places = new Set([...open.filter(isFirst), ...open.filter((r) => !isFirst(r))].slice(0, limit));
        const shown = open.filter((r) => places.has(r));
        const span = `from ${dateWords(shown.at(-1)?.meeting!.at ?? null)} to ${dateWords(shown[0]?.meeting!.at ?? null)}`;
        const describe = `A list of ${shown.length} meeting${shown.length === 1 ? "" : "s"} ${span}: titles, dates, attendees and folders`;
        const rows = [...shown, ...sorted.filter((r) => r.decision.kind === "deny")];
        // Never a copy of a row: `current` reads the row itself, so it sees a conflict that the second list finds.
        for (const row of rows) row.describe = describe;
        return rows;
      }
      case "granola_get_meeting":
      case "granola_get_transcript": {
        const what = op.tool === "granola_get_transcript" ? "The full transcript of" : "The notes of";
        const before = policy.snapshot();
        // A denied meeting is not looked up: one that the owner denied in this request, or one that a rule denies in every folder or in a stored one.
        const denied = new Map([...new Set(op.ids)].flatMap((id): Array<[string, Decision]> => {
          if (request?.items.some((i) => i.resource === meetingUri(id) && i.state === "denied")) return [[id, { kind: "deny", ruleSource: "default", reason: "approval: denied" }]];
          const decision = denialOf([before], agent, op.op, id, { sets: storedSets(op, meetingUri(id)) });
          return decision ? [[id, decision]] : [];
        }));
        const metas = await this.metas(agent, op, [...new Set(op.ids)].filter((id) => !denied.has(id)), before);
        const phases = [...metas.phases, policy.snapshot()];
        return [...new Set(op.ids)].flatMap((id): Row[] => {
          const base = { key: meetingUri(id), item: meetingUri(id) }, refused = denied.get(id) ?? metas.denied.get(id), found = metas.found.get(id);
          if (refused) return [{ ...base, describe: what, decision: refused, current: () => refused, sets: [] }];
          if (!found) return [];
          const row: Row = { ...base, ...found, describe: describeMeeting(found.meeting, what), decision: decideByPhases(phases, agent, op.op, id, found),
            phases: [...phases], current: (now) => decideByPhases([...row.phases!, now], agent, op.op, id, row) };
          return [row];
        });
      }
      case "granola_list_folders": {
        const folders = await this.d.source.folders();
        const rules = policy.snapshot();
        const describe = `A list of your ${folders.length} meeting folder${folders.length === 1 ? "" : "s"}: names and note counts`;
        return folders.map((f): Row => ({ key: folderUri(f.id), item: BULK_FOLDERS, folder: f, sets: [], decision: rules.folder(agent, f.id), current: (now) => now.folder(agent, f.id), describe,
          byRules: (now) => now.folderByRules(agent, f.id) })).filter((r) => inScope(r, rules));
      }
      case "granola_ask": {
        const current = (rules: GranolaRules): Decision => {
          const base = rules.digest(agent);
          return base.kind !== "deny" && rules.hasDenyRule(agent)
            ? { kind: "deny", ruleSource: base.ruleSource, reason: "rule: deny (a deny rule on a folder or meeting cannot limit an answer)" } : base;
        };
        const q = op.query ?? "";
        return [{ key: ASK_ITEM, item: ASK_ITEM, sets: [], decision: current(policy.snapshot()), current, describe: `Ask Granola, which searches all your meetings: “${q.length > 200 ? `${q.slice(0, 200)}…` : q}”` }];
      }
    }
  }

  // ---- delivery -------------------------------------------------------------------------------

  private meetingOut(m: MeetingMeta, extra: Partial<GranolaMeetingOut> = {}): GranolaMeetingOut {
    return { id: m.id, title: m.title, at: m.at, attendees: m.attendees, folders: m.folders ?? [], ...extra };
  }

  /** The private notes may leave only when an exact rule allows them for every folder set of the row, in every phase of the call. */
  private withoutPrivateNotes(rules: GranolaRules, agent: string, rows: Row[], meetings: GranolaMeetingOut[]): GranolaMeetingOut[] {
    return meetings.map((m) => {
      if (!Object.hasOwn(m, "private_notes")) return m;
      const row = rows.find((r) => r.key === meetingUri(m.id));
      if (row && [...(row.phases ?? []), rules].every((phase) => row.sets.every((folders) => phase.privateNotesAllowed(agent, m.id, folders)))) return m;
      const { private_notes: _p, ...rest } = m;
      return rest;
    });
  }

  /**
   * Fetch the content of the rows that may leave. Each row also gets the folders that Granola names at the end of the read, in the metadata and
   * in the list, so the delivery transaction decides by them. The first list can be old: a form can stay open for a long time.
   * A meeting that Granola does not give any more has no content, and its approval stays usable.
   */
  private async content(agent: string, op: GranolaOperation, rows: Row[]): Promise<Pick<Partial<GranolaResponse>, "meetings" | "folders" | "answer">> {
    if (!rows.length) return {};
    switch (op.tool) {
      case "granola_list_meetings": {
        const listed = new Map((await this.d.source.listMeetings(rangeOf(op))).map((m) => [m.id, m]));
        return { meetings: rows.flatMap((row) => {
          const m = listed.get(row.meeting!.id);
          if (!m) return [];
          // First the rules, so a denied meeting is closed as denied also when it left the requested folder.
          observe(row, m);
          if (!inRequestedFolder(op, m)) return [];
          return [this.meetingOut({ ...row.meeting!, folders: m.folders ?? row.meeting!.folders })];
        }) };
      }
      case "granola_get_meeting": {
        // An allow for private notes that arrives during the read changes nothing.
        const rules = this.d.policy.snapshot();
        const details = new Map((await this.d.source.getMeetings(rows.map((r) => r.meeting!.id))).map((m) => [m.id, m]));
        const meetings = rows.flatMap((row) => {
          const m = details.get(row.meeting!.id);
          if (!m) return [];
          observe(row, m);
          return [this.meetingOut({ ...row.meeting!, folders: m.folders ?? row.meeting!.folders }, { notes: m.notes, private_notes: m.privateNotes })];
        });
        await this.observeList(rows);
        return { meetings: this.withoutPrivateNotes(rules, agent, rows, meetings) };
      }
      case "granola_get_transcript": {
        const row = rows[0]!, id = row.meeting!.id;
        const transcript = await this.d.source.transcript(id);
        // A transcript does not name the folders, so the metadata is read again after it.
        const m = (await this.d.source.metadata([id])).find((found) => found.id === id);
        if (!m) return {};
        observe(row, m);
        await this.observeList(rows);
        return { meetings: [this.meetingOut({ ...row.meeting!, folders: m.folders ?? row.meeting!.folders }, { transcript })] };
      }
      case "granola_list_folders": return { folders: rows.map((r) => ({ id: r.folder!.id, name: r.folder!.name, count: r.folder!.count })) };
      case "granola_ask": return { answer: await this.d.source.ask(op.query ?? "") };
    }
  }

  /**
   * Read the list again and add the folders that it names now. Only the list can name the new folder of a meeting that moved during the call.
   * A list that never confirmed the folders says nothing: it often leaves them out, and it has no older meetings. But when the first list of this
   * call confirmed them and this one does not, the folders are unknown, and a deny or ask rule on any folder counts.
   */
  private async observeList(rows: Row[]): Promise<void> {
    const listed = new Map((await this.d.source.listMeetings({ since: null, until: null })).map((m) => [m.id, m]));
    for (const row of rows) {
      const m = listed.get(row.meeting!.id);
      if (row.listed && !m?.folders) row.sets.push(null);
      if (!m) continue;
      row.sets.push(...namedSets(m));
      if (m.conflict) row.conflict = true;
    }
  }

  /** Saves the answers and sets their audit items at once. A failed read then still records the answers. */
  private save(call: Call, answers: Record<string, ItemAnswer>): void {
    for (const item of call.answer(answers)) {
      call.entry.items.push({ resource: item, rule: "approval", decision: "ask", approval: answers[item]!, outcome: answers[item] === "deny" ? "denied" : "approved" });
    }
  }

  /** The center of every call. A first call and a resume both end here. */
  private async settle(
    call: Call, op: GranolaOperation, request: PendingRequest | undefined,
    purpose: string, _taskId: string | null, prompt = true,
  ): Promise<GranolaResponse> {
    const { ctx, entry } = call;
    const agent = ctx.agent.id;
    const rows = await this.rows(agent, op, request);
    call.assertAuthorized();
    const asks = rows.filter((row) => row.decision.kind === "ask");
    const askItems = new Map<string, ApprovalItem>();
    for (const row of asks) if (!askItems.has(row.item)) askItems.set(row.item, { uri: row.item, description: row.describe, reason: row.decision.reason });
    const path = approvalPath(ctx);

    /** The request as it is stored: what its approval covers. */
    let scope = op;
    if (!request && askItems.size) {
      // `ids` keeps a meeting that a rule allows now, because a check can still give it by that rule. `folders` has the rows of the question only.
      const isList = op.tool === "granola_list_meetings" || op.tool === "granola_list_folders";
      scope = { ...op, ...storeSets(asks), ...(isList ? storeListed(rows) : {}) };
      request = call.ask({ question: null, items: [...askItems.values()], payload: scope,
        // A list has one item for all its rows, so the rows of the question count too.
        sameRead: (stored: GranolaOperation) => Object.keys(stored.folders ?? {}).sort() });
      // An identical read that still waits: its approval covers only the rows that the owner sees, so this call goes on as check_request does.
      if (call.reused) return this.settle(call, call.payloadOf<GranolaOperation>(request)!, request, request.purpose, _taskId, prompt);
    }
    if (request) {
      const answers: Record<string, ItemAnswer> = {};
      if (prompt) {
        const open = call.request()!.items.filter((i) => i.state === "pending" && askItems.has(i.resource));
        if (open.length) {
          entry.approval_path = path;
          entry.weak = path === "chat";
          // The stored words. Hosted Warden stores no title there, so the words of now must not replace them.
          const result = await call.prompt({ question: null, purpose,
            items: open.map((i) => ({ uri: i.resource, description: i.description, reason: i.reason })) });
          if (result.kind === "answered") for (const i of open) if (Object.hasOwn(result.answers, i.resource)) answers[i.resource] = result.answers[i.resource]!;
        }
      }
      // First answer wins: the answers are saved before the provider read, so an owner answer during the read cannot replace them.
      if (Object.keys(answers).length) this.save(call, answers);
    }

    return call.exclusive(async () => {
      call.assertAuthorized();
      const current = call.request();
      const state = (item: string) => current?.items.find((i) => i.resource === item)?.state;
      // The form can stay open for a long time, so the rules are read again before the content.
      const afterForm = this.d.policy.snapshot();
      tighten(rows, afterForm, rows.map((row) => row.current(afterForm)));
      /** False for a row that needs an answer and that the approval of this request does not cover: a rule stopped to allow it during the call. */
      const canLeave = (r: Row, by: GranolaRules) => r.decision.kind === "allow" || (r.decision.kind === "ask" && approved(state(r.item) ?? "") && isCovered(scope, r, by));
      const deliver = rows.filter((r) => canLeave(r, afterForm));
      const body = await this.content(agent, op, deliver);
      call.assertAuthorized();

      // The delivery claim and its audit entry commit in ONE transaction. When the append throws, the claim rolls back:
      // no data goes out, the approval stays usable, and no claim exists without an audit entry.
      const itemsBefore = [...entry.items];
      // The delivery transaction decides again by the rules of now and by every folder set of this call. They can only tighten: a deny, or a
      // question that has no approval, stops the row. An allow that arrives during the read changes nothing.
      // `commit` gets the decision of each row, because hosted Warden wraps it and checks these decisions before the delivery.
      let rules = afterForm;
      const recheck = (): Decision[] => {
        const now = rules = this.d.policy.snapshot();
        return rows.map((row) => row.current(now));
      };
      const deliverTransaction = (): GranolaResponse => call.commit(recheck, (ledger: Ledger, fresh) => {
        tighten(rows, rules, fresh);
        const content = new Map<string, unknown>([
          ...this.withoutPrivateNotes(rules, agent, rows, body.meetings ?? []).map((m) => [meetingUri(m.id), m] as const),
          ...(body.folders ?? []).map((f) => [folderUri(f.id), f] as const), ...(typeof body.answer === "string" ? [[ASK_ITEM, body.answer] as const] : [])]);
        const ready = deliver.filter((r) => content.has(r.key) && (r.decision.kind !== "ask" || isCovered(scope, r, rules)));
        const items = new Map<string, AuditItem>();
        let claimed = new Set<string>();
        /** The items that this call approved and that a deny rule of now denies. */
        const overruled = new Set<string>();
        if (request) {
          // An item is closed when no row needs its approval any more: the rules deny its rows, or the meetings of a list question are gone. A single meeting that Granola does not give now keeps its approval.
          const denyItems = request.items.map((i) => i.resource).filter((item) => {
            const own = rows.filter((r) => r.item === item);
            return own.length ? !own.some((r) => keepsApproval(scope, r, rules)) : !item.startsWith(meetingUri(""));
          });
          // A deny rule of now defeats an approval of this call. The entry then shows the denial only, and the denied rows
          // keep the answer as ignored_answer, so another call of the request can name the surface that answered. Without a denied row, the entry
          // keeps the approval itself, because nothing else in it would show the answer.
          const defeated = new Set(ledger.deny(denyItems));
          entry.items = entry.items.filter((i) => {
            if (i.approval !== "allow_once" || !defeated.has(i.resource) || !rows.some((r) => r.item === i.resource && r.decision.kind === "deny")) return true;
            overruled.add(i.resource);
            return false;
          });
          claimed = new Set(ledger.claim([...new Set(ready.filter((r) => r.decision.kind === "ask").map((r) => r.item))]));
        }
        const outKeys = new Set<string>();
        for (const row of rows) {
          const fetched = ready.includes(row);
          const delivered = fetched && (row.decision.kind === "allow" || (row.decision.kind === "ask" && claimed.has(row.item)));
          // The words of Drive and Calendar for a rule that changed during the read: the item is "not_returned", the note is "rules_changed".
          if (!delivered && row.raised) entry.note = "rules_changed";
          const outcome = delivered ? "returned" : row.decision.kind === "deny" ? "denied" : row.raised || (!fetched && deliver.includes(row)) ? "not_returned"
            : request ? (state(row.item) === "delivered" ? "already_delivered" : "pending") : "no_approval_path";
          const audit: AuditItem = { resource: row.key, rule: row.decision.reason, decision: row.decision.kind, rule_source: row.decision.ruleSource, outcome };
          if (delivered) {
            audit.content_sha256 = sha(content.get(row.key));
            outKeys.add(row.key);
          }
          if (row.decision.kind === "deny" && overruled.has(row.item)) audit.ignored_answer = "allow_once";
          items.set(row.key, audit);
        }
        entry.items.push(...items.values());

        const after = ledger.request();
        const open = after?.items.filter((i) => i.state === "pending" || approved(i.state)) ?? [];
        const pending = after && open.length ? { request_id: after.id, expires_at: after.expires_at, items: open.map((i) => i.description), message: this.pendingText(ctx, after, open), ...this.d.lifecycle.pendingFields(after) } : null;

        // A bulk answer that the owner approved only for its bulk item: drop rows that were not delivered.
        const out = <T>(uriOf: (value: T) => string, values: T[] = []) => values.map(uriOf).filter((uri) => outKeys.has(uri)).map((uri) => content.get(uri) as T);
        const meetings = out((m) => meetingUri(m.id), body.meetings);
        const folders = out((f) => folderUri(f.id), body.folders);
        const answer = outKeys.has(ASK_ITEM) ? body.answer ?? null : null;
        const got = meetings.length || folders.length || answer !== null;
        const asked = rows.some((r) => r.decision.kind === "ask" && !outKeys.has(r.key));
        const hidden = rows.some((r) => r.decision.kind === "deny");
        const missing = op.ids.filter((id) => !rows.some((r) => r.key === meetingUri(id) && (ready.includes(r) || !deliver.includes(r))));
        const response = this.reply({
          status: got || pending || (!rows.length && !missing.length && op.ids.length === 0) ? "ok" : "not_available",
          meetings, folders, answer, pending,
          message: !got && !pending && (asked || hidden) ? "The owner's rules do not let Warden return this now." : missing.length ? "Granola did not find some meetings." : null,
        });
        entry.status = response.status;
        return response;
      });
      // The lifecycle marks the call as audited only after the transaction returned, so a rollback still gets a failure entry.
      try { return deliverTransaction(); }
      catch (error) {
        // The transaction rolled back. The entry must not keep the results that it lost. The saved answers stay.
        entry.items = itemsBefore;
        throw error;
      }
    });
  }

  /** The same instructions as a vault request, so every client behaves in one way. */
  private pendingText(ctx: CallContext, request: PendingRequest, items: Array<{ description: string; reason: string; state: string }>): string {
    if (items.every((i) => approved(i.state))) return "Approval is saved. Call check_request again to complete delivery.";
    const action = approvalPath(ctx) === "chat" ? chatApprovalText() : this.d.lifecycle.ownerText("ownerReview", request);
    return ["Warden needs the owner's approval.", `Request: ${request.id}`, `Agent: ${request.agent}`, `Purpose: ${request.purpose}`,
      ...items.map((i) => `- ${i.description}: ${i.reason}`), action].join("\n");
  }
}
