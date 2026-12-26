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
import type { GranolaPolicy } from "./policy.js";
import { GranolaBlockedError, type GranolaSource } from "./source.js";
import {
  folderUri, isGranolaId, isGranolaOperation, meetingUri, TOOL_OP, type FolderInfo, type GranolaMeetingOut, type GranolaOp,
  type GranolaOperation, type GranolaResponse, type GranolaTool, type MeetingDetail, type MeetingMeta,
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
  /** The decision by the rules now. The delivery transaction calls it, and the result can only tighten `decision`. */
  current: () => Decision;
  /** Set by the delivery transaction: an allow became a question during the read. The row leaves only under an approval. */
  raised?: boolean;
  meeting?: MeetingMeta;
  folder?: FolderInfo;
}

const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : canonicalJson(value)).digest("hex");
const isStored = (value: unknown): value is GranolaOperation => isGranolaOperation(value as { op: string } | null);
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
      payload: { version: 3, adopt: (stored) => isStored(stored) ? stored : null, read: (version, payload) => version === 3 && isStored(payload) ? payload : null },
      resume: async (ctx, requestId, answer) => checkShape(await this.resume(ctx, requestId, answer)),
      owner: {
        summary: (request, op) => ({ ...ownerBase(request), question: `${op.op} Granola meetings`, operation: { op: op.op, args: op.args }, notion: null, items: request.items }),
        // One item for each meeting, or one bulk item. The owner answers items or the whole request. A current deny rule wins.
        review: (request, op, answer, resource) => {
          const selected = pendingItems(request, resource);
          const decisions = new Map(selected.map((item) => {
            const meeting = /^granola:meeting:(.+)$/.exec(item.resource)?.[1];
            return [item.resource, meeting ? d.policy.meeting(request.agent, op.op, meeting, op.folders[item.resource] ?? []) : null] as const;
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
    const op: GranolaOperation = { version: 3, source: "granola", op: TOOL_OP[base.tool], folders: {}, ...base };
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

  /** Read metadata only. The notes are dropped at once, and nothing is cached beyond a few minutes. */
  private async metas(ids: string[]): Promise<MeetingMeta[]> {
    // a listed meeting counts only when the list named its folders. Otherwise get_meetings gives them, so a folder rule always applies.
    const byId = new Map((await this.d.source.listMeetings({ since: null, until: null })).filter((m) => m.folders !== null).map((m) => [m.id, m]));
    const rest = ids.filter((id) => !byId.has(id));
    if (rest.length) for (const m of await this.d.source.metadata(rest)) byId.set(m.id, m);
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  private async rows(agent: string, op: GranolaOperation): Promise<Row[]> {
    const { policy } = this.d;
    const folderIds = (m: MeetingMeta) => (m.folders ?? []).map((f) => f.id);
    switch (op.tool) {
      case "granola_list_meetings": {
        const since = typeof op.args.since === "string" ? op.args.since : null;
        const until = typeof op.args.until === "string" ? op.args.until : null;
        const folder = typeof op.args.folder === "string" ? op.args.folder : null;
        const needle = op.query?.toLowerCase();
        const limit = typeof op.args.limit === "number" ? op.args.limit : 20;
        const sorted = (await this.d.source.listMeetings({ since, until }))
          .filter((m) => (!since || !m.at || m.at >= since) && (!until || !m.at || m.at <= until))
          .filter((m) => !folder || (m.folders ?? []).some((f) => f.id === folder))
          .filter((m) => !needle || m.title.toLowerCase().includes(needle) || m.attendees.some((a) => a.name.toLowerCase().includes(needle)))
          .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))
          .map((m) => ({ meeting: m, current: () => policy.meeting(agent, "search", m.id, folderIds(m)) }))
          .map((r) => ({ ...r, decision: r.current() }));
        // The limit counts the meetings that may be shown. A denied meeting never uses up a place.
        const shown = sorted.filter((r) => r.decision.kind !== "deny").slice(0, limit);
        const span = `from ${dateWords(shown.at(-1)?.meeting.at ?? null)} to ${dateWords(shown[0]?.meeting.at ?? null)}`;
        return [...shown, ...sorted.filter((r) => r.decision.kind === "deny")].map(({ meeting: m, decision, current }) => ({
          key: meetingUri(m.id), item: BULK_MEETINGS, meeting: m, decision, current,
          describe: `A list of ${shown.length} meeting${shown.length === 1 ? "" : "s"} ${span}: titles, dates, attendees and folders` }));
      }
      case "granola_get_meeting":
      case "granola_get_transcript": {
        const what = op.tool === "granola_get_transcript" ? "The full transcript of" : "The notes of";
        return (await this.metas(op.ids)).map((m) => {
          const current = () => policy.meeting(agent, op.op as GranolaOp, m.id, folderIds(m));
          return { key: meetingUri(m.id), item: meetingUri(m.id), meeting: m, decision: current(), current, describe: describeMeeting(m, what) };
        });
      }
      case "granola_list_folders": {
        const folders = await this.d.source.folders();
        return folders.map((f) => ({ key: folderUri(f.id), item: BULK_FOLDERS, folder: f, decision: policy.folder(agent, f.id), current: () => policy.folder(agent, f.id),
          describe: `A list of your ${folders.length} meeting folder${folders.length === 1 ? "" : "s"}: names and note counts` }));
      }
      case "granola_ask": {
        const current = (): Decision => {
          const base = policy.digest(agent);
          return base.kind !== "deny" && policy.hasDenyRule(agent)
            ? { kind: "deny", ruleSource: base.ruleSource, reason: "rule: deny (a deny rule on a folder or meeting cannot limit an answer)" } : base;
        };
        const q = op.query ?? "";
        return [{ key: ASK_ITEM, item: ASK_ITEM, decision: current(), current, describe: `Ask Granola, which searches all your meetings: “${q.length > 200 ? `${q.slice(0, 200)}…` : q}”` }];
      }
    }
  }

  // ---- delivery -------------------------------------------------------------------------------

  private meetingOut(m: MeetingMeta, extra: Partial<GranolaMeetingOut> = {}): GranolaMeetingOut {
    return { id: m.id, title: m.title, at: m.at, attendees: m.attendees, folders: m.folders ?? [], ...extra };
  }

  /** Fetch the content of the rows that may leave. Private notes stay behind unless an exact rule allows them. */
  private async content(agent: string, op: GranolaOperation, rows: Row[]): Promise<Partial<GranolaResponse> & { hashes: Map<string, string> }> {
    const hashes = new Map<string, string>();
    switch (op.tool) {
      case "granola_list_meetings": {
        const meetings = rows.map((r) => this.meetingOut(r.meeting!));
        rows.forEach((r, n) => hashes.set(r.key, sha(meetings[n])));
        return { meetings, hashes };
      }
      case "granola_get_meeting": {
        if (!rows.length) return { hashes };
        const wanted = new Map(rows.map((r) => [r.meeting!.id, r.meeting!]));
        const details = (await this.d.source.getMeetings([...wanted.keys()])).filter((m: MeetingDetail) => wanted.has(m.id));
        const meetings = details.map((m) => {
          const known = wanted.get(m.id)!;
          const folders = m.folders ?? known.folders;
          const privateOk = this.d.policy.privateNotesAllowed(agent, m.id, (folders ?? []).map((f) => f.id));
          return this.meetingOut({ ...known, folders }, { notes: m.notes, ...(privateOk ? { private_notes: m.privateNotes } : {}) });
        });
        for (const m of meetings) hashes.set(meetingUri(m.id), sha(m));
        return { meetings, hashes };
      }
      case "granola_get_transcript": {
        const row = rows[0];
        if (!row) return { hashes };
        const transcript = await this.d.source.transcript(row.meeting!.id);
        const meeting = this.meetingOut(row.meeting!, { transcript });
        hashes.set(row.key, sha(meeting));
        return { meetings: [meeting], hashes };
      }
      case "granola_list_folders": {
        const folders = rows.map((r) => ({ id: r.folder!.id, name: r.folder!.name, count: r.folder!.count }));
        rows.forEach((r, n) => hashes.set(r.key, sha(folders[n])));
        return { folders, hashes };
      }
      case "granola_ask": {
        if (!rows.length) return { hashes };
        const answer = await this.d.source.ask(op.query ?? "");
        hashes.set(ASK_ITEM, sha(answer));
        return { answer, hashes };
      }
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
    const rows = await this.rows(agent, op);
    call.assertAuthorized();
    for (const row of rows) op.folders[row.key] = (row.meeting?.folders ?? []).map((f) => f.id);
    const askItems = new Map<string, ApprovalItem>();
    for (const row of rows) if (row.decision.kind === "ask" && !askItems.has(row.item)) askItems.set(row.item, { uri: row.item, description: row.describe, reason: row.decision.reason });
    const path = approvalPath(ctx);

    if (!request && askItems.size) {
      request = call.ask({ question: null, items: [...askItems.values()], payload: op });
    }
    if (request) {
      const answers: Record<string, ItemAnswer> = {};
      if (prompt) {
        const open = call.request()!.items.filter((i) => i.state === "pending" && askItems.has(i.resource));
        if (open.length) {
          entry.approval_path = path;
          entry.weak = path === "chat";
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
      const deliver = rows.filter((r) => r.decision.kind === "allow" || (r.decision.kind === "ask" && approved(state(r.item) ?? "")));
      const body = await this.content(agent, op, deliver);
      call.assertAuthorized();

      // The delivery claim and its audit entry commit in ONE transaction. When the append throws, the claim rolls back:
      // no data goes out, the approval stays usable, and no claim exists without an audit entry.
      const itemsBefore = [...entry.items];
      // The delivery transaction decides again by the rules of now. They can only tighten: a deny, or a question that has no
      // approval, stops the row. An allow that arrives during the read changes nothing.
      const deliverTransaction = (): GranolaResponse => call.commit(() => rows.map((row) => row.current()), (ledger: Ledger, fresh) => {
        rows.forEach((row, n) => {
          const { decision, raised } = tightenOnly(row.decision, fresh[n]!);
          row.decision = decision;
          if (raised && decision.kind === "ask") row.raised = true;
        });
        const items = new Map<string, AuditItem>();
        let claimed = new Set<string>();
        /** The items that this call approved and that a deny rule of now denies. */
        const overruled = new Set<string>();
        if (request) {
          const stillAsked = (item: string) => rows.some((r) => r.item === item && r.decision.kind !== "deny");
          const denyItems = request.items.map((i) => i.resource).filter((item) => !stillAsked(item));
          // A deny rule of now defeats an approval of this call. The entry then shows the denial only, and the denied rows
          // keep the answer as ignored_answer, so another call of the request can name the surface that answered.
          const defeated = new Set(ledger.deny(denyItems));
          entry.items = entry.items.filter((i) => {
            if (i.approval !== "allow_once" || !defeated.has(i.resource)) return true;
            overruled.add(i.resource);
            return false;
          });
          claimed = new Set(ledger.claim([...new Set(deliver.filter((r) => r.decision.kind === "ask").map((r) => r.item))]));
        }
        const outKeys = new Set<string>();
        for (const row of rows) {
          const delivered = row.decision.kind === "allow" || (row.decision.kind === "ask" && claimed.has(row.item));
          // The words of Drive and Calendar for a rule that changed during the read: the item is "not_returned", the note is "rules_changed".
          if (!delivered && row.raised) entry.note = "rules_changed";
          const outcome = delivered ? "returned" : row.decision.kind === "deny" ? "denied" : row.raised ? "not_returned"
            : request ? (state(row.item) === "delivered" ? "already_delivered" : "pending") : "no_approval_path";
          const audit: AuditItem = { resource: row.key, rule: row.decision.reason, decision: row.decision.kind, rule_source: row.decision.ruleSource, outcome };
          if (delivered && body.hashes.get(row.key)) audit.content_sha256 = body.hashes.get(row.key)!;
          if (row.decision.kind === "deny" && overruled.has(row.item)) audit.ignored_answer = "allow_once";
          if (delivered) outKeys.add(row.key);
          items.set(row.key, audit);
        }
        entry.items.push(...items.values());

        const after = ledger.request();
        const open = after?.items.filter((i) => i.state === "pending" || approved(i.state)) ?? [];
        const pending = after && open.length ? { request_id: after.id, expires_at: after.expires_at, items: open.map((i) => i.description), message: this.pendingText(ctx, after, open), ...this.d.lifecycle.pendingFields(after) } : null;

        // A bulk answer that the owner approved only for its bulk item: drop rows that were not delivered.
        const meetings = (body.meetings ?? []).filter((m) => outKeys.has(meetingUri(m.id)));
        const folders = (body.folders ?? []).filter((f) => outKeys.has(folderUri(f.id)));
        const answer = outKeys.has(ASK_ITEM) ? body.answer ?? null : null;
        const got = meetings.length || folders.length || answer !== null;
        const asked = rows.some((r) => r.decision.kind === "ask" && !outKeys.has(r.key));
        const hidden = rows.some((r) => r.decision.kind === "deny");
        const missing = op.ids.filter((id) => !rows.some((r) => r.meeting?.id === id));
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
