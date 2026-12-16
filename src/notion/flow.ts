import { createHash } from "node:crypto";
import type { AuditEntry, AuditItem, AuditLog } from "../audit.js";
import { canonicalJson } from "../audit.js";
import type { Config } from "../config.js";
import { approvalPath, assertAuthorized, type CallContext } from "../core.js";
import { commandIdFor, isUnsettled, newCommandId, WRITE_DONE_MESSAGE, WRITE_UNKNOWN_NOTE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage,
  type WriteExecutionStore, type WriteOutcome } from "../executions.js";
import { FinalizationQueues } from "../finalization.js";
import { RateLimit } from "../granola/flow.js";
import type { AuditArgs } from "../messages/types.js";
import type { PendingRequest, PendingStore } from "../pending.js";
import type { ApprovalItem, Decision, ItemAnswer, ToolName } from "../types.js";
import { UpstreamError } from "../upstream/mcp.js";
import { NotionNeedsReconnectError } from "./credentials.js";
import { NOTION_TOOLS } from "./mapping.js";
import { NotionFormatError } from "./parse.js";
import type { NotionPolicy } from "./policy.js";
import { NotionBlockedError, type NotionSource } from "./source.js";
import { oneLine } from "../text.js";
import { quoted, readWords, writeWords } from "./summary.js";
import {
  databaseUri, normalizeNotionId, pageUri, PEOPLE_ITEM, SEARCH_ITEM, WORKSPACE_ITEM,
  type Ancestor, type Chain, type NotionCall, type NotionMeta, type NotionOperation, type NotionResponse, type NotionResultOut,
  type ParentRef, type Person, type SearchHit,
} from "./types.js";
import { chatApprovalText, nativeApprovalText } from "../approvals/wording.js";

export interface NotionInput { purpose: string; task_id?: string | null }

/** One thing the agent asked for, with the rule decision for it. A bulk item covers many rows. */
interface Row {
  key: string;
  item: string;
  describe: string;
  decision: Decision;
  chains: Chain[];
  /** A write row: the places that need an exact rule. The intent transaction decides again with them. */
  targets?: Chain[];
  hit?: SearchHit & { parent: string | null };
  meta?: NotionMeta;
  /** A fetched page's text. It stays in memory for this call only, and leaves only when the row is delivered. */
  content?: string;
}

const PROVIDER = "Notion";
/** One provider write, from the intent transaction to the result transaction. */
interface WriteStep { commandId: string; requestId: string | null; claimed: string[]; intentSeq: number }
/** Set when a call failed after its write intent. The result entry and the stored result commit together. */
class WriteFailure extends Error {
  constructor(readonly step: WriteStep, readonly outcome: Exclude<WriteOutcome, "succeeded">, readonly error: unknown) { super("The Notion write failed."); }
}
const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : canonicalJson(value)).digest("hex");
const approved = (state: string) => state === "approved_once" || state === "approved_always";
const uriOf = (m: Pick<NotionMeta, "id" | "kind">) => (m.kind === "database" ? databaseUri(m.id) : pageUri(m.id));
const chainOf = (m: NotionMeta): Chain => ({ id: m.id, ancestors: m.ancestors?.map((a) => a.id) ?? null });
const parentChain = (m: NotionMeta): Chain | null => {
  const parent = m.ancestors?.[0];
  return parent ? { id: parent.id, ancestors: m.ancestors!.slice(1).map((a) => a.id) } : null;
};
const textLength = (call: NotionCall): number => {
  switch (call.tool) {
    case "notion_create_pages": return call.pages.reduce((n, p) => n + p.title.length + (p.content?.length ?? 0) + JSON.stringify(p.properties ?? {}).length, 0);
    case "notion_update_page": return (call.new_str?.length ?? 0) + (call.selection?.length ?? 0) + JSON.stringify(call.properties ?? {}).length;
    case "notion_create_comment": return call.text.length;
    case "notion_create_database": return call.title.length + JSON.stringify(call.properties).length;
    case "notion_update_database": return (call.title?.length ?? 0) + JSON.stringify(call.properties ?? {}).length;
    default: return 0;
  }
};

/**
 * Review of PR #14: an item description holds page and parent titles. The agent gets it only when it must show the request
 * to the owner itself: native mode, or a read on the chat path in client mode. Chat cannot approve a change, so a
 * change on that path gets no title. A form (client mode) and the owner queue show the
 * titles to the owner, and the agent sees only a generic item, as in Drive.
 */
const relay = (ctx: CallContext, request: PendingRequest, op: NotionOperation) =>
  request.approval_mode === "native" || (request.approval_mode === "client" && approvalPath(ctx) === "chat" && !op.write);
const genericItem = (op: NotionOperation, item: string) =>
  op.write ? "Notion change" : item === SEARCH_ITEM ? "Notion search results" : item === PEOPLE_ITEM ? "Notion people and teams"
    : item.startsWith("notion:database:") ? "Notion database" : "Notion page";

/** the Notion tools. Reads and writes go through rules, approvals and the audit log like every other source. */
export class NotionFlow {
  private readonly queues = new FinalizationQueues();
  private readonly limiter: RateLimit;
  private readonly now: () => Date;

  constructor(private readonly d: {
    source: NotionSource; policy: NotionPolicy; pending: PendingStore; executions: WriteExecutionStore; audit: AuditLog; config: Config;
    now?: () => Date; transaction: <T>(work: () => T) => T;
    /** The workspace name for prompts, or null. */
    workspace: () => string | null;
  }) {
    this.now = d.now ?? (() => new Date());
    this.limiter = new RateLimit(d.config.notion.calls_per_minute, () => this.now().getTime());
  }

  /** The one entry for every Notion tool. IDs can be in any Notion form; Warden normalizes them first. */
  async run(ctx: CallContext, input: NotionInput, raw: NotionCall): Promise<NotionResponse> {
    const row = NOTION_TOOLS[raw.tool];
    const call = this.normalize(raw);
    const entry = this.frame(ctx, raw.tool, input.purpose, input.task_id ?? null, call ? this.auditArgs(call) : {});
    try {
      assertAuthorized(ctx);
      if (!call || typeof input.purpose !== "string" || !input.purpose.trim() || input.purpose.length > 2000 || (input.task_id != null && input.task_id.length > 200)) {
        entry.note = "invalid_input";
        return this.commit(entry, this.reply({ message: "The request is not valid." }));
      }
      if (!this.d.source.tools().has(call.tool)) {
        entry.note = "tool_unavailable";
        return this.commit(entry, this.reply({ message: "Notion does not offer this tool now." }));
      }
      const limited = this.limited(ctx, entry);
      if (limited) return limited;
      const op: NotionOperation = { version: 1, source: "notion", tool: call.tool, op: row.op, write: row.write, args: entry.args ?? {}, call, chains: {} };
      return this.commit(entry, await this.settle(ctx, entry, op, undefined, {}, input.purpose, input.task_id ?? null));
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      return this.commit(entry, this.failure(entry, error));
    }
  }

  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<NotionResponse & { items: [] }> {
    const isChat = answer !== undefined;
    const entry = this.frame(ctx, isChat ? "approve_request" : "check_request", null, null, {});
    if (isChat) { entry.approval_path = "chat"; entry.weak = true; }
    const done = (r: NotionResponse) => ({ ...this.commit(entry, r), items: [] as [] });
    try {
      assertAuthorized(ctx);
      const request = this.d.pending.get(requestId);
      const op = request?.notion;
      if (!request || !op || request.agent !== ctx.agent.id || request.approval_mode !== ctx.agent.approval_mode) {
        entry.note = "invalid_request";
        return done(this.reply({}));
      }
      if (isChat && (!ctx.agent.chat_approval || request.approval_mode === "owner" || !["allow_once", "deny"].includes(answer))) {
        entry.note = "invalid_request";
        return done(this.reply({}));
      }
      // a chat answer in client mode is the agent's word, not the owner's. It cannot approve a change.
      if (isChat && op.write && request.approval_mode === "client" && answer === "allow_once") {
        entry.note = "write_needs_owner";
        return done(this.reply({ message: "A Notion change needs the owner's own answer in a form, or an exact rule. Chat approval cannot approve it." }));
      }
      Object.assign(entry, { request_id: request.id, purpose: request.purpose, task_id: request.task_id, args: op.args });
      if (request.approval_mode === "owner") entry.approval_path = "owner";
      const limited = this.limited(ctx, entry);
      if (limited) return { ...limited, items: [] };
      // A retry of a write reads the first result. It does not claim again and it does not call Notion.
      const receipt = op.write ? this.receipt(entry, request) : null;
      if (receipt) return done(receipt);
      const answers = isChat ? Object.fromEntries(request.items.map((i) => [i.resource, answer])) : {};
      // A check without an answer shows the prompt again, as the vault flow does.
      const response = await this.settle(ctx, entry, op, request, answers, request.purpose, request.task_id, !isChat);
      return { ...this.commit(entry, response), items: [] };
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      return done(this.failure(entry, error));
    }
  }

  // ---- input --------------------------------------------------------------------------------------

  /** Every ID in one form, every text within its limit. null means the call is not valid. */
  private normalize(call: NotionCall): NotionCall | null {
    const id = (value: string) => normalizeNotionId(value);
    const parent = (p: ParentRef | null): ParentRef | null | undefined => {
      if (p === null) return null;
      const pid = id(p.id);
      return pid && (p.kind === "page" || p.kind === "database") ? { kind: p.kind, id: pid } : undefined;
    };
    const max = this.d.config.notion.max_write_chars;
    const fits = (c: NotionCall) => textLength(c) <= max;
    switch (call.tool) {
      case "notion_search": return call.query.trim() && call.query.length <= 500 && call.limit >= 1 && call.limit <= 25 ? call : null;
      case "notion_get_users": case "notion_get_teams": return call.query === null || call.query.length <= 200 ? call : null;
      case "notion_fetch": case "notion_get_comments": case "notion_duplicate_page": case "notion_delete_page": {
        const nid = id(call.id);
        return nid ? { ...call, id: nid } : null;
      }
      case "notion_create_comment": case "notion_update_page": case "notion_update_database": {
        const nid = id(call.id);
        const next = nid ? { ...call, id: nid } : null;
        return next && fits(next) ? next : null;
      }
      case "notion_move_page": {
        const nid = id(call.id);
        const to = parent(call.to);
        return nid && to !== undefined && to?.id !== nid ? { ...call, id: nid, to } : null;
      }
      case "notion_create_pages": case "notion_create_database": {
        const p = parent(call.parent);
        if (p === undefined) return null;
        const next = { ...call, parent: p } as NotionCall;
        return fits(next) ? next : null;
      }
    }
  }

  /**
   * Step 3 of a write that failed: the result entry, the stored result and (only with proof that Notion made no change)
   * the give-back commit in ONE transaction. When that transaction fails, the claim stays and a retry is refused as unknown.
   */
  private writeFailure(entry: AuditEntry, failure: WriteFailure): NotionResponse {
    const { step, outcome } = failure;
    const response = outcome === "outcome_unknown"
      ? this.reply({ status: "upstream_error", message: writeUnknownMessage(PROVIDER) })
      : this.failure(entry, failure.error);
    if (outcome === "outcome_unknown") entry.note = WRITE_UNKNOWN_NOTE;
    try {
      this.d.transaction(() => {
        // The only give-back (plan decision 6): a 429 or a blocked tool never reached Notion's write.
        if (outcome === "failed_before_send" && step.requestId) this.d.pending.cancelIfUnsent(step.requestId, step.claimed);
        this.appendWith(entry, response.status, step, outcome);
      });
      this.appended.add(entry);
    } catch {
      this.appended.add(entry);
      return this.reply({ message: WRITE_UNRECORDED_MESSAGE });
    }
    return response;
  }

  /** counts and hashes only. Never a query, a title or text. */
  private auditArgs(call: NotionCall): AuditArgs {
    switch (call.tool) {
      case "notion_search": return { query_sha256: sha(call.query), limit: call.limit };
      case "notion_get_users": case "notion_get_teams": return { query_sha256: call.query ? sha(call.query) : null };
      case "notion_fetch": case "notion_get_comments": return {};
      default: {
        const count = call.tool === "notion_create_pages" ? call.pages.length : 1;
        return { call_sha256: sha(call), chars: textLength(call), count };
      }
    }
  }

  // ---- shared steps -------------------------------------------------------------------------------

  private frame(ctx: CallContext, tool: ToolName, purpose: string | null, taskId: string | null, args: AuditArgs): AuditEntry {
    return {
      ts: this.now().toISOString(), agent: ctx.agent.id, tool, question: null, purpose, task_id: taskId, jev: null, items: [],
      approval_path: "none", weak: false, status: "not_available", request_id: null, source: "notion", args,
    };
  }

  private reply(p: Partial<NotionResponse>): NotionResponse {
    return { status: "not_available", source: "notion", untrusted: true, results: [], page: null, people: [], write: null, pending: null, retry_after_s: null, message: null, ...p };
  }

  /** Map a failure to a response. No upstream text or secret reaches the agent. */
  private failure(entry: AuditEntry, error: unknown): NotionResponse {
    if (error instanceof WriteFailure) return this.writeFailure(entry, error);
    entry.items = entry.items.map((i) => (i.outcome === "pending" ? { ...i, outcome: "operation_failed" } : i));
    if (error instanceof UpstreamError && error.status === 429) {
      entry.note = "rate_limited_upstream";
      return this.reply({ status: "rate_limited", retry_after_s: Math.max(1, Math.ceil(error.retryAfterMs / 1000)), message: "Notion is busy. Try again after the wait." });
    }
    if (error instanceof NotionBlockedError) {
      entry.note = "blocked";
      return this.reply({ message: "Notion is not ready. Tell the owner to run warden notion check." });
    }
    entry.note = error instanceof NotionNeedsReconnectError ? "needs_reconnect" : error instanceof NotionFormatError ? "unreadable_response" : "operation_failed";
    return this.reply({ status: "upstream_error", message: "Notion is not available now. Tell the owner." });
  }

  /**
   * The answer to a retry of a write that already started, or null when the write did not start.
   * An unknown result is refused until the owner reconciles it.
   */
  private receipt(entry: AuditEntry, request: PendingRequest): NotionResponse | null {
    const item = request.items[0];
    if (!item || request.items.length !== 1 || item.state !== "delivered") return null;
    const execution = this.d.executions.get(commandIdFor(request.id, item.resource));
    if (!execution) return null;
    const unknown = isUnsettled(execution);
    const outcome = unknown ? "outcome_unknown" : execution.state === "reconciled" ? execution.resolution ?? "applied" : execution.state as WriteOutcome;
    entry.write = { command_id: execution.command_id, phase: "receipt", outcome, intent_seq: execution.intent_seq };
    entry.items.push({ resource: item.resource, rule: "approval", decision: "ask", outcome: unknown ? "outcome_unknown" : "already_delivered" });
    entry.note = unknown ? WRITE_UNKNOWN_NOTE : "already_delivered";
    if (unknown) return this.reply({ message: writeUnknownMessage(PROVIDER) });
    return this.reply({ message: outcome === "succeeded" || outcome === "applied" ? WRITE_DONE_MESSAGE : "This request was already used. Submit a new request." });
  }

  /** Entries that their own delivery transaction already appended. commit() does not append them again. */
  private readonly appended = new WeakSet<AuditEntry>();

  /**
   * Append the entry inside the caller's transaction, together with the delivery claim (a read) or the stored result (a write).
   * When the append throws, the caller's transaction rolls back: no claim without an audit entry.
   */
  private appendWith(entry: AuditEntry, status: NotionResponse["status"], step?: WriteStep, outcome?: WriteOutcome): void {
    entry.status = status;
    entry.ts = this.now().toISOString();
    if (step && outcome) entry.write = { command_id: step.commandId, phase: "result", outcome, intent_seq: step.intentSeq };
    const { seq } = this.d.audit.append(entry);
    // When the command is no longer in the intent state (the owner reconciled it during the call), everything rolls back.
    if (step && outcome && !this.d.executions.finish(step.commandId, outcome, seq)) throw new Error("The write command is not open.");
  }

  private commit(entry: AuditEntry, response: NotionResponse): NotionResponse {
    if (this.appended.has(entry)) return response;
    entry.status = response.status;
    entry.ts = this.now().toISOString();
    try { this.d.transaction(() => this.d.audit.append(entry)); } catch {
      // The change can be done already. The agent must not repeat it.
      if (response.write) return this.reply({ message: "The change may be done, but Warden could not record it. Do not repeat it. Tell the owner." });
      return this.reply({ message: "Notion is not available now." });
    }
    return response;
  }

  private limited(ctx: CallContext, entry: AuditEntry): NotionResponse | null {
    const wait = this.limiter.take(ctx.agent.id);
    if (!wait) return null;
    entry.note = "rate_limited";
    return this.commit(entry, this.reply({ status: "rate_limited", retry_after_s: wait, message: `Too many Notion calls. Wait ${wait} seconds.` }));
  }

  // ---- decisions ----------------------------------------------------------------------------------

  /** Search hits with a parent chain. Unknown chains are looked up only when a page rule could apply. */
  private async searchRows(agent: string, query: string, limit: number): Promise<Row[]> {
    const { policy, source } = this.d;
    const need = policy.needsChain(agent);
    const hits = await source.search(query);
    const rows: Array<{ hit: SearchHit & { parent: string | null }; decision: Decision; chain: Chain }> = [];
    let shown = 0;
    // A lookup costs one Notion call. Stop when the list is full.
    for (const hit of hits.slice(0, 100)) {
      if (shown >= limit) break;
      let ancestors: Ancestor[] | null = hit.ancestors;
      // A fresh lookup: a cached chain could miss a move below a denied page.
      if (ancestors === null && need) ancestors = await source.metadata(hit.id, true).then((m) => m.ancestors, () => null);
      const chain: Chain = { id: hit.id, ancestors: ancestors?.map((a) => a.id) ?? (need ? null : []) };
      // A hit whose parents Warden cannot see could sit below a denied page. It stays hidden.
      const decision: Decision = chain.ancestors === null
        ? { kind: "deny", ruleSource: "default", reason: "rule: hidden (the parent pages are unknown)" }
        : policy.read(agent, "search", chain);
      if (decision.kind !== "deny") shown++;
      rows.push({ hit: { ...hit, ancestors, parent: ancestors?.[0]?.title ?? null }, decision, chain });
    }
    const visible = rows.filter((r) => r.decision.kind !== "deny");
    const describe = `A list of ${visible.length} Notion search result${visible.length === 1 ? "" : "s"} for ${quoted(query)}: titles and types only, no page text`;
    return [...visible, ...rows.filter((r) => r.decision.kind === "deny")].map((r) => ({
      key: uriOf(r.hit), item: SEARCH_ITEM, describe, decision: r.decision, chains: [r.chain], hit: r.hit }));
  }

  private async rows(agent: string, op: NotionOperation): Promise<Row[]> {
    const { policy, source } = this.d;
    const workspace = this.d.workspace();
    const call = op.call;
    switch (call.tool) {
      case "notion_search": return this.searchRows(agent, call.query, call.limit);
      case "notion_fetch":
      case "notion_get_comments": {
        // Always a fresh fetch: the parent chain must be current. The text stays in memory and leaves only after the decision.
        const { meta, content } = await source.fetch(call.id);
        const uri = uriOf(meta);
        return [{ key: uri, item: uri, meta, chains: [chainOf(meta)], describe: readWords(call, meta, workspace),
          decision: policy.read(agent, "read", chainOf(meta)), ...(call.tool === "notion_fetch" ? { content } : {}) }];
      }
      case "notion_get_users":
      case "notion_get_teams":
        return [{ key: PEOPLE_ITEM, item: PEOPLE_ITEM, chains: [], decision: policy.people(agent),
          describe: call.tool === "notion_get_teams" ? "A list of the teams in your Notion workspace: names only" : "A list of the people in your Notion workspace: names and email addresses" }];
      default: return [await this.writeRow(agent, op)];
    }
  }

  /** one row for a write. The facts come from fresh fetches, never from the cache. */
  private async writeRow(agent: string, op: NotionOperation): Promise<Row> {
    const { policy, source } = this.d;
    const call = op.call;
    const metas = new Map<string, NotionMeta>();
    const meta = async (id: string) => {
      if (!metas.has(id)) metas.set(id, (await source.fetch(id)).meta);
      return metas.get(id)!;
    };
    let item: string;
    let targets: Chain[];
    let chains: Chain[];
    switch (call.tool) {
      case "notion_create_pages":
      case "notion_create_database": {
        const parent = call.parent ? await meta(call.parent.id) : null;
        item = parent ? uriOf(parent) : WORKSPACE_ITEM;
        targets = parent ? [chainOf(parent)] : [];
        chains = targets;
        break;
      }
      case "notion_move_page": {
        const page = await meta(call.id);
        const to = call.to ? await meta(call.to.id) : null;
        item = uriOf(page);
        // A move needs an exact allow on the page and on its new place. A move to the top level always asks.
        targets = to ? [chainOf(page), chainOf(to)] : [];
        chains = to ? [chainOf(page), chainOf(to)] : [chainOf(page)];
        break;
      }
      case "notion_duplicate_page": {
        const page = await meta(call.id);
        const parent = parentChain(page);
        item = uriOf(page);
        // The copy lands next to the page, so the exact create rule must be on its parent.
        targets = parent ? [parent] : [];
        chains = [chainOf(page)];
        break;
      }
      default: {
        const page = await meta((call as { id: string }).id);
        item = uriOf(page);
        targets = [chainOf(page)];
        chains = targets;
      }
    }
    return { key: item, item, chains, targets, decision: policy.write(agent, op.op, targets, chains), describe: writeWords(call, metas, this.d.workspace()) };
  }

  // ---- delivery -----------------------------------------------------------------------------------

  /** The content of the rows that may leave. A write runs here, once. */
  private async content(op: NotionOperation, rows: Row[]): Promise<{ results?: NotionResultOut[]; page?: NotionResponse["page"]; people?: Person[]; write?: string[]; hashes: Map<string, string> }> {
    const hashes = new Map<string, string>();
    const call = op.call;
    if (!rows.length) return { hashes };
    switch (call.tool) {
      case "notion_search": {
        const results = rows.map((r) => ({ id: r.hit!.id, type: r.hit!.kind, title: r.hit!.title, parent: r.hit!.parent, edited: r.hit!.edited }));
        rows.forEach((r, n) => hashes.set(r.key, sha(results[n])));
        return { results, hashes };
      }
      case "notion_fetch":
      case "notion_get_comments": {
        const row = rows[0]!;
        const m = row.meta!;
        const base = { id: m.id, type: m.kind, title: m.title, parent: m.ancestors?.[0]?.title ?? null };
        const page = call.tool === "notion_fetch" ? { ...base, content: row.content ?? "" } : { ...base, comments: await this.d.source.comments(m.id) };
        hashes.set(row.key, sha(page));
        return { page, hashes };
      }
      case "notion_get_users":
      case "notion_get_teams": {
        const people = await this.d.source.people(call.tool === "notion_get_teams", call.query);
        hashes.set(PEOPLE_ITEM, sha(people));
        return { people, hashes };
      }
      default: {
        const ids = await this.d.source.write(call);
        // The hash proves what Warden wrote, without a copy of it.
        hashes.set(rows[0]!.key, sha(call));
        return { write: ids, hashes };
      }
    }
  }

  /** The center of every call. A first call and a resume both end here. */
  private async settle(
    ctx: CallContext, entry: AuditEntry, op: NotionOperation, request: PendingRequest | undefined,
    answers: Record<string, ItemAnswer>, purpose: string, taskId: string | null, prompt = true,
  ): Promise<NotionResponse> {
    const agent = ctx.agent.id;
    const found = await this.rows(agent, op);
    // a search approval covers the hits that the owner saw, not new hits of a later run.
    const rows = request && op.shown ? found.filter((r) => r.decision.kind !== "ask" || op.shown!.includes(r.key)) : found;
    assertAuthorized(ctx);
    for (const row of rows) if (row.decision.kind === "ask") op.chains[row.item] = [...(op.chains[row.item] ?? []), ...row.chains];
    const askItems = new Map<string, ApprovalItem>();
    for (const row of rows) if (row.decision.kind === "ask" && !askItems.has(row.item)) askItems.set(row.item, { uri: row.item, description: row.describe, reason: row.decision.reason });
    const path = approvalPath(ctx);

    if (!request && askItems.size && path !== "none") {
      if (op.call.tool === "notion_search") op.shown = rows.filter((r) => r.decision.kind === "ask").map((r) => r.key);
      request = this.d.pending.create({ agent, question: null, purpose, taskId, items: [...askItems.values()], approvalMode: ctx.agent.approval_mode, notion: op },
        this.d.config.approval_ttl_hours);
      entry.request_id = request.id;
    }
    if (request) {
      // Native and owner modes answer outside this call. Client mode asks the form here.
      if (request.approval_mode === "owner") entry.approval_path = "owner";
      else if (path !== "none" && request.approval_mode === "client" && prompt) {
        const open = this.d.pending.get(request.id)!.items.filter((i) => i.state === "pending" && askItems.has(i.resource));
        if (open.length) {
          entry.approval_path = path;
          entry.weak = path === "chat";
          const result = await ctx.approver.request({ requestId: request.id, agent, question: null, purpose, notion: { write: op.write },
            items: open.map((i) => ({ uri: i.resource, description: i.description, reason: i.reason })) });
          if (result.kind === "answered") for (const i of open) if (Object.hasOwn(result.answers, i.resource)) answers[i.resource] = result.answers[i.resource]!;
        }
      }
    }
    // in client mode, the chat path is the agent's own word. It cannot approve a change.
    if (op.write && request?.approval_mode === "client" && path === "chat") for (const [item, a] of Object.entries(answers)) if (a === "allow_once") delete answers[item];

    const release = request ? await this.queues.reserve(request.id) : undefined;
    try {
      assertAuthorized(ctx);
      const current = request ? this.d.pending.get(request.id) : undefined;
      const state = (item: string) => current?.items.find((i) => i.resource === item)?.state;
      const answerable = (item: string) => state(item) === "pending" && answers[item] === "allow_once";
      const itemOk = (r: Row) => approved(state(r.item) ?? "") || answerable(r.item);
      let deliver = rows.filter((r) => r.decision.kind === "allow" || (r.decision.kind === "ask" && itemOk(r)));

      // Record answers, drop items that a rule now denies, and (for a write) use up the approval before the call.
      // A write that times out after Notion made the change must not run a second time.
      const record = () => {
        if (!request) return new Set<string>();
        const stillAsked = (item: string) => rows.some((r) => r.item === item && r.decision.kind !== "deny");
        this.d.pending.deny(request.id, request.items.map((i) => i.resource).filter((item) => !stillAsked(item)));
        const eligible = Object.fromEntries(Object.entries(answers).filter(([item]) => this.d.pending.get(request!.id)?.items.some((i) => i.resource === item && i.state === "pending")));
        const changed = new Set(this.d.pending.answer(request.id, eligible));
        for (const item of changed) entry.items.push({ resource: item, rule: "approval", decision: "ask", approval: eligible[item]!, outcome: eligible[item] === "deny" ? "denied" : "approved" });
        for (const item of Object.keys(answers)) delete answers[item];
        // An item that a rule now allows in full is closed too. Otherwise a later check_request would deliver it again.
        const byRule = [...new Set(rows.map((r) => r.item))].filter((item) => rows.filter((r) => r.item === item).every((r) => r.decision.kind === "allow"));
        const open = new Set(this.d.pending.get(request.id)?.items.filter((i) => i.state === "pending").map((i) => i.resource) ?? []);
        this.d.pending.answer(request.id, Object.fromEntries(byRule.filter((item) => open.has(item)).map((item) => [item, "allow_once" as const])));
        return new Set(this.d.pending.claimDelivery(request.id, [...new Set([...deliver.filter((r) => r.decision.kind === "ask").map((r) => r.item), ...byRule])]));
      };
      let claimed = new Set<string>();
      let step: WriteStep | undefined;
      if (op.write) {
        // check the tool pin first, so a blocked tool does not use up the approval.
        if (deliver.length) await this.d.source.prepare(op.call.tool);
        // Step 1 of a write (plan 3.6): ONE transaction decides again by the current rules, claims the execution,
        // appends the write-intent entry and stores the command. When any part fails, it rolls back and Notion is not called.
        const itemsBefore = entry.items.length;
        try {
          step = this.d.transaction(() => {
            assertAuthorized(ctx);
            // No decision from before an await is used: the rules are read again here.
            for (const row of rows) if (row.targets) row.decision = this.d.policy.write(agent, op.op, row.targets, row.chains);
            const now = request ? this.d.pending.get(request.id) : undefined;
            const stateNow = (item: string) => now?.items.find((i) => i.resource === item)?.state;
            deliver = rows.filter((r) => r.decision.kind === "allow" || (r.decision.kind === "ask" && (approved(stateNow(r.item) ?? "") || (stateNow(r.item) === "pending" && answers[r.item] === "allow_once"))));
            claimed = record();
            // A write runs only with a claim, or under a rule on a call that has no pending item. It never runs twice.
            const inRequest = new Set(request?.items.map((i) => i.resource) ?? []);
            deliver = deliver.filter((r) => claimed.has(r.item) || (r.decision.kind === "allow" && !inRequest.has(r.item)));
            const row = deliver[0];
            if (!row) return undefined;
            const commandId = request && claimed.has(row.item) ? commandIdFor(request.id, row.item) : newCommandId();
            const { seq } = this.d.audit.append({ ...entry, status: "intent", ts: this.now().toISOString(), write: { command_id: commandId, phase: "intent" },
              items: [{ resource: row.key, rule: row.decision.reason, decision: row.decision.kind, rule_source: row.decision.ruleSource, outcome: "intent" },
                ...[...claimed].map((item): AuditItem => ({ resource: item, rule: "approval", decision: "ask", outcome: "claimed" }))] });
            this.d.executions.begin({ commandId, requestId: request?.id ?? null, agent, source: "notion", tool: op.call.tool, resource: row.key, intentSeq: seq });
            return { commandId, requestId: request?.id ?? null, claimed: [...claimed], intentSeq: seq };
          });
        } catch (error) {
          // The transaction rolled back. The entry must not keep the answers and claims that it lost.
          entry.items.length = itemsBefore;
          throw error;
        }
      }
      let body: Awaited<ReturnType<NotionFlow["content"]>>;
      try {
        body = await this.content(op, deliver);
      } catch (error) {
        if (op.write && step) {
          for (const r of deliver) entry.items.push({ resource: r.key, rule: r.decision.reason, decision: r.decision.kind, rule_source: r.decision.ruleSource, outcome: "operation_failed" });
          // A 429 or a blocked tool never reached Notion's write. Every other failure can come after the change: the result is unknown.
          const unsent = (error instanceof UpstreamError && error.status === 429) || error instanceof NotionBlockedError;
          throw new WriteFailure(step, unsent ? "failed_before_send" : "outcome_unknown", error);
        }
        throw error;
      }
      const reauthorized = () => { try { assertAuthorized(ctx); return true; } catch { return false; } };
      // A write that Notion made is recorded as made, also when the caller is gone. No data goes to that caller.
      const gone = !reauthorized();
      if (gone && !step) assertAuthorized(ctx);

      const itemsBefore = entry.items.length;
      const deliverTransaction = (): NotionResponse => this.d.transaction(() => {
        if (!op.write) claimed = record();
        const after = request ? this.d.pending.get(request.id) : undefined;
        const outKeys = new Set<string>();
        for (const row of rows) {
          const delivered = op.write ? deliver.includes(row) : row.decision.kind === "allow" || (row.decision.kind === "ask" && claimed.has(row.item));
          const outcome = delivered ? (op.write ? "written" : "returned") : row.decision.kind === "deny" ? "denied"
            : request ? (after?.items.find((i) => i.resource === row.item)?.state === "delivered" ? "already_delivered" : "pending") : "no_approval_path";
          const audit: AuditItem = { resource: row.key, rule: row.decision.reason, decision: row.decision.kind, rule_source: row.decision.ruleSource, outcome };
          if (delivered && body.hashes.get(row.key)) audit.content_sha256 = body.hashes.get(row.key)!;
          if (delivered) outKeys.add(row.key);
          entry.items.push(audit);
        }

        const open = after?.items.filter((i) => i.state === "pending" || approved(i.state)) ?? [];
        const shown = (i: { resource: string; description: string }) => (relay(ctx, after!, op) ? i.description : genericItem(op, i.resource));
        const pending = after && open.length ? { request_id: after.id, expires_at: after.expires_at, items: open.map(shown), message: this.pendingText(ctx, after, op, open) } : null;

        const results = (body.results ?? []).filter((r) => outKeys.has(uriOf({ id: r.id, kind: r.type })));
        const page = body.page && outKeys.has(uriOf({ id: body.page.id, kind: body.page.type })) ? body.page : null;
        const people = outKeys.has(PEOPLE_ITEM) ? body.people ?? [] : [];
        const write = body.write && outKeys.size ? { done: true as const, ids: body.write } : null;
        const got = results.length || page || people.length || write;
        const asked = rows.some((r) => r.decision.kind === "ask" && !outKeys.has(r.key));
        const hidden = rows.some((r) => r.decision.kind === "deny");
        const emptySearch = op.call.tool === "notion_search" && !rows.length;
        const response = this.reply({
          status: got || pending || emptySearch ? "ok" : "not_available",
          results, page, people, write, pending,
          message: !got && !pending && (asked || hidden) ? "The owner's rules do not let Warden do this now." : null,
        });
        if (gone) entry.note = "caller_gone";
        // The delivery claim (a read) or the result of the write commits with its audit entry, or not at all.
        this.appendWith(entry, response.status, step, step ? "succeeded" : undefined);
        return response;
      });
      let response: NotionResponse;
      // The marker is set only after the transaction returned, so a rollback still gets a failure entry.
      try { response = deliverTransaction(); this.appended.add(entry); }
      catch (error) {
        entry.items.length = itemsBefore;
        if (step) {
          // The change is done and Warden could not record it. The claim stays, and a retry is refused as unknown.
          this.appended.add(entry);
          return this.reply({ message: WRITE_UNRECORDED_MESSAGE });
        }
        throw error;
      }
      if (gone) throw new Error("The call is no longer authorized");
      return response;
    } finally { release?.(); }
  }

  /** The same instructions as a vault request, so every client behaves in one way. */
  private pendingText(ctx: CallContext, request: PendingRequest, op: NotionOperation, items: Array<{ resource: string; description: string; reason: string; state: string }>): string {
    if (items.every((i) => approved(i.state))) return "Approval is saved. Call check_request again to complete delivery.";
    const action = request.approval_mode === "owner"
      ? `Ask the owner to review this request with warden approval show ${request.id}. Only the owner can approve it on the Warden Mac. Wait for the owner, then call check_request. Do not approve it yourself.`
      : request.approval_mode === "native"
      ? nativeApprovalText(request.id)
      : approvalPath(ctx) === "chat" && op.write
      ? "A Notion change needs the owner's own answer in a form. Chat approval cannot approve it. Call check_request from a client that shows forms, or ask the owner to add a rule."
      : approvalPath(ctx) === "chat"
      ? chatApprovalText()
      : "Call check_request to request approval again.";
    return ["Warden needs the owner's approval.", `Request: ${request.id}`, `Agent: ${request.agent}`, `Purpose: ${oneLine(request.purpose, 2000)}`,
      ...items.map((i) => `- ${relay(ctx, request, op) ? i.description : genericItem(op, i.resource)}: ${i.reason}`), action].join("\n");
  }
}
