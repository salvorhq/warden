import { createHash } from "node:crypto";
import type { AuditArgs, AuditItem } from "../audit.js";
import { canonicalJson } from "../audit.js";
import { checkShape, NO_EXACT_RULE, type Connector } from "../application/connector.js";
import { approvalPath, approved, changePath, type CallContext } from "../application/context.js";
import type { Call, Ledger, Lifecycle } from "../application/lifecycle.js";
import { ownerBase, pendingItems } from "../application/owner.js";
import { RateLimit } from "../application/rate-limit.js";
import type { Config } from "../config.js";
import { WRITE_DONE_MESSAGE, WRITE_UNKNOWN_NOTE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage, type WriteExecution } from "../executions.js";
import type { PendingRequest } from "../pending.js";
import type { WriteChange } from "../write-keys.js";
import type { ApprovalItem, Decision, ItemAnswer } from "../types.js";
import { tightenOnly } from "../policy.js";
import { UpstreamError } from "../upstream/mcp.js";
import { NotionNeedsReconnectError } from "./provider.js";
import { NOTION_TOOLS } from "./mapping.js";
import { NotionFormatError } from "./parse.js";
import type { NotionPolicy } from "./policy.js";
import { NotionBlockedError, NotionToolCheckError, NotionWorkspaceError, refusedBeforeWrite, type NotionSource } from "./source.js";
import { oneLine } from "../text.js";
import { quoted, readWords, writeWords } from "./summary.js";
import {
  DATA_SOURCE, databaseUri, isNotionOperation, normalizeNotionId, pageUri, PEOPLE_ITEM, SEARCH_ITEM, WORKSPACE_ITEM,
  type Ancestor, type Chain, type NotionCall, type NotionMeta, type NotionOperation, type NotionResponse, type NotionResultOut,
  type ParentRef, type Person, type SearchHit,
} from "./types.js";
import { chatApprovalText } from "../approvals/wording.js";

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
  /** A read row: the decision by the rules now. The delivery transaction calls it, and the result can only tighten `decision`. */
  current?: (rules: NotionPolicy) => Decision;
  /** Set by the delivery transaction: an allow became a question during the read. The row leaves only under an approval that covers it. */
  raised?: boolean;
  hit?: SearchHit & { parent: string | null };
  meta?: NotionMeta;
  /** A fetched page's text. It stays in memory for this call only, and leaves only when the row is delivered. */
  content?: string;
}

const PROVIDER = "Notion";
/** Set when a call failed after its write intent. The lifecycle holds the outcome. The result entry and the stored result commit together. */
class WriteFailure extends Error {
  constructor(readonly error: unknown) { super("The Notion write failed."); }
}
/**
 * A 429, a blocked tool or a failed tool check before the send (NotionToolCheckError, review RR-MAJ-2) never reached
 * Notion's write. Every other failure can come after the change: the result is unknown.
 */
const refusedByNotion = (error: unknown) => refusedBeforeWrite(error) || error instanceof NotionToolCheckError;
/** The error that a NotionToolCheckError wraps. The answer and the audit note come from it. */
const unwrap = (error: unknown) => (error instanceof NotionToolCheckError ? error.cause : error);
const isStored = (value: unknown): value is NotionOperation => isNotionOperation(value as { op: string } | null);
const PAYLOAD_VERSION = 2;
/**
 * A payload from before version 2. A search then stored unknown parents as [], the same as the top of the workspace, so [] is read as
 * unknown (null) here, and a deny on any page counts. Every other tool stored null for unknown parents, so its [] keeps its meaning.
 */
function readOld(stored: unknown): NotionOperation | null {
  if (!isStored(stored)) return null;
  const chains = stored.tool !== "notion_search" ? stored.chains : Object.fromEntries(Object.entries(stored.chains ?? {}).map(([item, list]) =>
    [item, list.map((c) => ({ ...c, ancestors: c.ancestors?.length ? c.ancestors : null }))]));
  return { ...stored, version: PAYLOAD_VERSION, chains };
}
const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : canonicalJson(value)).digest("hex");
const uriOf = (m: Pick<NotionMeta, "id" | "kind">) => (m.kind === "database" ? databaseUri(m.id) : pageUri(m.id));
const chainOf = (m: NotionMeta): Chain => ({ id: m.id, ancestors: m.ancestors?.map((a) => a.id) ?? null });
/** `seen`: the parents that the hits of one object name, when they do not agree. `conflict`: these hits do not agree about the title or the date. */
type MergedHit = SearchHit & { seen: Chain[]; conflict: boolean };
/**
 * One hit for each URI, in the order of Notion. The page and database forms of one ID are the same object for a rule. When the
 * hits of one object name different parents, or one names none, the parents of now are unknown for all of them. Every parent that a
 * hit named stays in `seen`, and a rule on each of them still counts.
 */
function mergeHits(hits: readonly SearchHit[]): MergedHit[] {
  const groups = new Map<string, SearchHit[]>();
  for (const h of hits) groups.set(h.id, [...(groups.get(h.id) ?? []), h]);
  const differ = (values: unknown[]) => new Set(values.map((v) => canonicalJson(v))).size > 1;
  const byUri = new Map<string, MergedHit>();
  for (const h of hits) {
    if (byUri.has(uriOf(h))) continue;
    const copies = groups.get(h.id)!;
    const conflict = differ(copies.map((c) => [c.title, c.edited]));
    // The titles of the parents count too, because the result names the nearest one.
    const parents = differ(copies.map((c) => c.ancestors?.map((a) => [a.id, a.title]) ?? null));
    byUri.set(uriOf(h), { ...h, conflict, named: copies.flatMap((c) => c.named ?? []), ...(parents ? { ancestors: null, seen: copies.filter((c) => c.ancestors !== null).map((c) => ({ id: c.id, ancestors: c.ancestors!.map((a) => a.id) })) } : { seen: [] }) });
  }
  return [...byUri.values()];
}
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
 * to the owner itself: a read on the chat path. Chat cannot approve a change, so a
 * change on that path gets no title. A form and the owner queue show the
 * titles to the owner, and the agent sees only a generic item, as in Drive.
 */
const relay = (ctx: CallContext, op: NotionOperation) => approvalPath(ctx) === "chat" && !op.write;
const genericItem = (op: NotionOperation, item: string) =>
  op.write ? "Notion change" : item === SEARCH_ITEM ? "Notion search results" : item === PEOPLE_ITEM ? "Notion people and teams"
    : item.startsWith("notion:database:") ? "Notion database" : "Notion page";

/**
 * Which change this is, for Call.once. The hash covers the whole call, with its IDs. A Notion ID is unique in all workspaces, so only
 * a new object at the top level needs the workspace. A page change is then the same change also after a new sign-in.
 * Only a change that sets a whole value can end an earlier one. A replaced range is not one: the new text can hold the old text, and a
 * second run would add to it again.
 */
function changeOf({ call, args, identity = null }: NotionOperation, item: string, chains: Chain[]): WriteChange {
  const properties = (values: Record<string, unknown> | null) => Object.fromEntries(Object.entries(values ?? {}).map(([name, value]) => [`property:${name}`, value]));
  const sets = call.tool === "notion_update_page" ? (call.command === "update_properties" ? properties(call.properties) : call.command === "replace_content" ? { content: call.new_str } : undefined)
    : call.tool === "notion_move_page" ? { place: call.to }
    : call.tool === "notion_update_database" ? { ...(call.title === null ? {} : { title: call.title }), ...properties(call.properties) } : undefined;
  return { tool: call.tool, account: item === WORKSPACE_ITEM ? identity : null, target: item, change: args.call_sha256, state: chains, ...(sets ? { sets } : {}) };
}
/** A new object at the top level names no page, so only the workspace says where it goes. */
const atTop = ({ call }: NotionOperation): boolean => (call.tool === "notion_create_pages" || call.tool === "notion_create_database") && call.parent === null;
/** A read of the whole workspace: its people, its teams or a search. It names no page, so only the workspace says whose data it gives. */
const ofWorkspace = ({ tool }: NotionOperation): boolean => tool === "notion_get_users" || tool === "notion_get_teams" || tool === "notion_search";
/** A request from before NotionOperation.identity that does not say its workspace. It never runs. The ID of a page is unique, so one that names a page can run. */
const nowhere = (op: NotionOperation): boolean => op.identity === undefined && (atTop(op) || ofWorkspace(op));
const WORKSPACE_CHANGED = "The connected Notion workspace is not the one of this request, or Warden cannot tell. Warden made no change, and an approval does not count any more. Submit a new request.";

/** the Notion tools. Reads and writes go through rules, approvals and the audit log like every other source. */
export class NotionFlow {
  private readonly limiter: RateLimit;
  private readonly now: () => Date;
  /** The connector value that the lifecycle knows (plan 3.7). The methods of this class are its tool handlers. */
  readonly connector: Connector<NotionOperation>;

  constructor(private readonly d: {
    source: NotionSource; policy: NotionPolicy; config: Config; now?: () => Date;
    /** The shared request lifecycle: the approval store, the audit log and the write protocol. */
    lifecycle: Lifecycle;
    /** The workspace name for prompts, or null. */
    workspace: () => string | null;
    /** The ID of the connected workspace, or of the sign-in when Notion gave no workspace ID. null: not known. Absent: the hosted profile. */
    identity?: () => string | null;
  }) {
    this.now = d.now ?? (() => new Date());
    this.limiter = new RateLimit(d.config.notion.calls_per_minute, () => this.now().getTime());
    this.connector = d.lifecycle.register<Connector<NotionOperation>>({
      // Notion has no purpose check (plan decision 9): its rules and approvals decide alone.
      id: "notion", source: "notion", needsPurpose: false,
      tools: (Object.keys(NOTION_TOOLS) as Array<keyof typeof NOTION_TOOLS>).map((name) => ({
        name, handler: (ctx: CallContext, input: { input: NotionInput; call: NotionCall }) => this.run(ctx, input.input, input.call) })),
      available: () => d.source.tools().size > 0,
      change: (op, request) => {
        const item = request.items[0]?.resource;
        // Only the self-hosted lifecycle asks. "unknown" also ends a read that does not name its workspace.
        if (nowhere(op)) return "unknown";
        if (!op.write) return null;
        return item === undefined ? "unknown" : changeOf(op, item, op.chains[item] ?? []);
      },
      payload: { version: PAYLOAD_VERSION, adopt: readOld,
        read: (version, payload) => version === PAYLOAD_VERSION && isStored(payload) ? payload : version === 1 ? readOld(payload) : null },
      resume: async (ctx, requestId, answer) => checkShape(await this.resume(ctx, requestId, answer)),
      owner: {
        // The stored call can hold new page text. The owner list shows the item descriptions, not the call.
        summary: (request, op) => ({
          ...ownerBase(request), question: `${op.op} Notion ${op.write ? "(change)" : "pages"}`,
          operation: { op: op.op, args: op.args }, items: request.items,
          // Copies need the parent, moves need both ends, and unknown parents always require approval.
          // A search asks with unknown parents only while no page rule exists, and a rule can then answer it.
          [NO_EXACT_RULE]: op.tool === "notion_duplicate_page" || op.tool === "notion_move_page" || op.tool !== "notion_search" &&
            request.items.some(({ resource }) => op.chains?.[resource]?.some((chain) => chain.ancestors === null)),
        }),
        // One item for each page, or one bulk item. A deny rule that now covers the page wins.
        review: (request, op, answer, resource) => {
          const selected = pendingItems(request, resource);
          const rules = d.policy.snapshot();
          const denied = (uri: string) => rules.denies(request.agent, op.op, op.chains[uri] ?? [], op.write);
          return {
            selected,
            answers: () => Object.fromEntries(selected.map((item) => [item.resource, denied(item.resource) ? "deny" : answer])),
            record: (changed, answers) => ({
              entry: { question: null, source: "notion", args: op.args, items: changed.map((uri) => ({
                resource: uri, rule: answers[uri] === "deny" && answer !== "deny" ? "rule: deny (current rule)" : "owner approval", decision: "ask",
                rule_source: "default", approval: answers[uri], outcome: answers[uri] === "deny" ? "denied" : "approved" })) },
              result: { changed: changed.length, denied: changed.filter((uri) => answers[uri] === "deny").length },
            }),
          };
        },
      },
    });
  }

  /** The one entry for every Notion tool. IDs can be in any Notion form; Warden normalizes them first. */
  async run(ctx: CallContext, input: NotionInput, raw: NotionCall): Promise<NotionResponse> {
    const row = NOTION_TOOLS[raw.tool];
    const call = this.normalize(raw);
    return this.d.lifecycle.run(ctx, this.connector, { tool: raw.tool, purpose: input.purpose, taskId: input.task_id ?? null, args: call ? this.auditArgs(call) : {} }, { work: async (handle) => {
      const entry = handle.entry;
      if (!call || typeof input.purpose !== "string" || !input.purpose.trim() || input.purpose.length > 2000 || (input.task_id != null && input.task_id.length > 200)) {
        entry.note = "invalid_input";
        return this.commit(handle, this.reply({ message: "The request is not valid." }));
      }
      if (!this.d.source.tools().has(call.tool)) {
        entry.note = "tool_unavailable";
        return this.commit(handle, this.reply({ message: "Notion does not offer this tool now." }));
      }
      const limited = this.limited(handle);
      if (limited) return limited;
      const op: NotionOperation = { version: PAYLOAD_VERSION, source: "notion", tool: call.tool, op: row.op, write: row.write, args: entry.args ?? {}, call, chains: {},
        ...(this.d.identity ? { identity: this.d.identity() } : {}) };
      return this.commit(handle, await this.settle(handle, op, undefined, {}, input.purpose));
    }, failure: (handle, error) => {
      // A caller that is gone gets the error. No answer goes to it.
      if (ctx.signal?.aborted) throw this.gone(handle, error);
      return this.commit(handle, this.failure(handle, error));
    }, unavailable: () => this.reply({}) });
  }

  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<NotionResponse & { items: [] }> {
    const isChat = answer !== undefined;
    const done = (handle: Call, r: NotionResponse) => ({ ...this.commit(handle, r), items: [] as [] });
    return this.d.lifecycle.run(ctx, this.connector, { tool: isChat ? "approve_request" : "check_request", purpose: null, taskId: null, args: {}, chat: isChat }, { work: async (handle) => {
      const entry = handle.entry;
      const request = handle.stored(requestId);
      const op = handle.payloadOf<NotionOperation>(request);
      if (!request || !op || request.agent !== ctx.agent.id) {
        entry.note = "invalid_request";
        return done(handle, this.reply({}));
      }
      if (isChat && (!ctx.agent.chat_approval || request.approval_mode === "owner" || !["allow_once", "deny"].includes(answer))) {
        entry.note = "invalid_request";
        return done(handle, this.reply({}));
      }
      // a chat answer is the agent's word, not the owner's. It cannot approve a change.
      if (isChat && op.write && answer === "allow_once") {
        entry.note = "write_needs_owner";
        return done(handle, this.reply({ message: `A Notion change needs the owner's own answer in Warden${ctx.changesWait === false ? "" : " or in a form"}, or an exact rule. Chat approval cannot approve it.` }));
      }
      handle.adopt(request);
      Object.assign(entry, { purpose: request.purpose, task_id: request.task_id, args: op.args });
      const limited = this.limited(handle);
      if (limited) return { ...limited, items: [] as [] };
      // A retry of a write reads the first result. It does not claim again and it does not call Notion.
      const receipt = op.write ? this.receipt(handle, request) : null;
      if (receipt) return done(handle, receipt);
      if (this.elsewhere(op)) return done(handle, this.refuseElsewhere(handle));
      // A change that still waits needs no new read of Notion. The delivery reads the page and the rules again after the approval.
      if (op.write && !isChat && ctx.changesWait === false && request.items.every((i) => i.state === "pending")) {
        entry.approval_path = "owner";
        for (const i of request.items) entry.items.push({ resource: i.resource, rule: "approval", decision: "ask", outcome: "pending" });
        return done(handle, this.reply({ status: "ok", pending: this.pendingOf(ctx, request, op) }));
      }
      const answers = isChat ? Object.fromEntries(request.items.map((i) => [i.resource, answer])) : {};
      // A check without an answer shows the prompt again, as the vault flow does.
      const response = await this.settle(handle, op, request, answers, request.purpose, !isChat);
      return { ...this.commit(handle, response), items: [] as [] };
    }, failure: (handle, error) => {
      if (ctx.signal?.aborted) throw this.gone(handle, error);
      return done(handle, this.failure(handle, error));
    }, unavailable: () => ({ ...this.reply({}), items: [] as [] }) });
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
  private writeFailure(handle: Call, failure: WriteFailure): NotionResponse {
    const entry = handle.entry;
    const outcome = handle.write!.outcome;
    const response = outcome === "outcome_unknown"
      ? this.reply({ status: "upstream_error", message: writeUnknownMessage(PROVIDER) })
      : this.failure(handle, failure.error);
    if (outcome === "outcome_unknown") entry.note = WRITE_UNKNOWN_NOTE;
    // The lifecycle gives the approval back only for failed_before_send: a 429 or a blocked tool never reached Notion's write.
    return handle.result(() => handle.commit(() => undefined, (ledger) => {
      // The approval came back, but it is one of another workspace. So the request ends.
      if (unwrap(failure.error) instanceof NotionWorkspaceError) this.endRequest(handle, ledger);
      entry.status = response.status;
      return response;
    }),
      () => this.reply({ message: WRITE_UNRECORDED_MESSAGE }));
  }

  /**
   * The caller is gone. It gets the error and no answer. A write that failed after its intent still gets its result entry first:
   * the lifecycle set the outcome, and an aborted call is outcome_unknown (the claim stays, and a retry is refused until the
   * owner reconciles it). When that entry cannot be written, the claim and the open command stay: still no success, and no retry.
   * A change that still waits for the owner gets its entry too.
   */
  private gone(handle: Call, error: unknown): unknown {
    if (error instanceof WriteFailure && !handle.settled) this.writeFailure(handle, error);
    else if (handle.leftWaiting()) handle.fail(undefined);
    return error;
  }

  /**
   * True when a request must not run in the workspace that is connected now, for a read too: an approval to read one workspace says
   * nothing about another one.
   */
  private elsewhere(op: NotionOperation): boolean {
    if (!this.d.identity) return false;
    return op.identity === undefined ? nowhere(op) : op.identity !== this.d.identity();
  }
  private endRequest(handle: Call, ledger: Ledger): void {
    for (const item of ledger.end()) handle.entry.items.push({ resource: item, rule: "approval", decision: "deny", outcome: "denied" });
  }
  /** Ends the request of the call. The owner approved it for another workspace. */
  private refuseElsewhere(handle: Call): NotionResponse {
    const { entry } = handle;
    return handle.commit(() => undefined, (ledger) => {
      this.endRequest(handle, ledger);
      entry.note = "workspace_changed";
      const response = this.reply({ message: WORKSPACE_CHANGED });
      entry.status = response.status;
      return response;
    });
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

  private reply(p: Partial<NotionResponse>): NotionResponse {
    return { status: "not_available", source: "notion", untrusted: true, results: [], page: null, people: [], write: null, pending: null, retry_after_s: null, message: null, ...p };
  }

  /** Map a failure to a response. No upstream text or secret reaches the agent. */
  private failure(handle: Call, failed: unknown): NotionResponse {
    const entry = handle.entry;
    if (failed instanceof WriteFailure) return this.writeFailure(handle, failed);
    const error = unwrap(failed);
    entry.items = entry.items.map((i) => (i.outcome === "pending" ? { ...i, outcome: "operation_failed" } : i));
    if (error instanceof UpstreamError && error.status === 429) {
      entry.note = "rate_limited_upstream";
      return this.reply({ status: "rate_limited", retry_after_s: Math.max(1, Math.ceil(error.retryAfterMs / 1000)), message: "Notion is busy. Try again after the wait." });
    }
    if (error instanceof NotionWorkspaceError) {
      // A read did not use its approval, so the approval ends here. A write has its own result transaction (writeFailure).
      if (!handle.write && !handle.settled) try { return this.refuseElsewhere(handle); } catch { /* No audit entry, so no change. The entry of the failure comes below. */ }
      entry.note = "workspace_changed";
      return this.reply({ message: WORKSPACE_CHANGED });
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
  private receipt(handle: Call, request: PendingRequest): NotionResponse | null {
    const item = request.items[0];
    if (!item || request.items.length !== 1 || item.state !== "delivered") return null;
    const execution = handle.started(item.resource);
    return execution ? this.receiptOf(handle, item.resource, execution) : null;
  }
  private receiptOf(handle: Call, item: string, execution: WriteExecution): NotionResponse {
    const entry = handle.entry;
    const receipt = handle.receipt(execution);
    entry.items.push({ resource: item, rule: "approval", decision: "ask", outcome: receipt.unknown ? "outcome_unknown" : "already_delivered" });
    entry.note = receipt.unknown ? WRITE_UNKNOWN_NOTE : "already_delivered";
    if (receipt.unknown) return this.reply({ message: writeUnknownMessage(PROVIDER) });
    return this.reply({ message: receipt.done ? WRITE_DONE_MESSAGE : "This request was already used. Submit a new request." });
  }

  /** The end of every call. A call whose delivery transaction appended its entry passes through. Every other call gets its entry here. */
  private commit(handle: Call, response: NotionResponse): NotionResponse {
    return handle.close(response, (r) =>
      // The change can be done already. The agent must not repeat it.
      r.write ? this.reply({ message: "The change may be done, but Warden could not record it. Do not repeat it. Tell the owner." })
        : this.reply({ message: "Notion is not available now." }));
  }

  private limited(handle: Call): NotionResponse | null {
    const wait = this.limiter.take(handle.agent);
    if (!wait) return null;
    handle.entry.note = "rate_limited";
    return this.commit(handle, this.reply({ status: "rate_limited", retry_after_s: wait, message: `Too many Notion calls. Wait ${wait} seconds.` }));
  }

  // ---- decisions ----------------------------------------------------------------------------------

  /**
   * Search hits with a parent chain. Unknown chains are looked up only when a page rule could apply. The strictest decision by all parents of a hit counts.
   * `approvedOnly`: the hits that the owner was asked about. Another hit that needs an answer is left out. Null on a first call.
   */
  private async searchRows(agent: string, query: string, limit: number, approvedOnly: ReadonlySet<string> | null): Promise<Row[]> {
    const { policy, source } = this.d;
    const listed = mergeHits(await source.search(query));
    // A hit that the request covers gets its place before a new one, or its approval would be lost.
    const isCovered = (hit: SearchHit) => approvedOnly?.has(uriOf(hit)) ?? false;
    const hits: MergedHit[] = [...listed.filter(isCovered), ...listed.filter((h) => !isCovered(h))];
    let rows: Array<{ hit: SearchHit & { parent: string | null }; decision: Decision; chains: Chain[]; current: (rules: NotionPolicy) => Decision }> = [];
    const found = new Map<string, Ancestor[] | null>();
    // The rules are read once for each pass. A rule can arrive during a lookup, so a pass that waited for one only collects the parents.
    // The next pass decides every hit again by the rules of now. It waits only when those rules need more parents.
    for (let waited = true; waited;) {
      waited = false;
      rows = [];
      let shown = 0;
      const rules = policy.snapshot();
      const needsChain = rules.needsChain(agent);
      // A lookup costs one Notion call. Stop when the list is full.
      for (const hit of hits.slice(0, 100)) {
        if (shown >= limit) break;
        // A fresh lookup: a cached chain could miss a move below a denied page.
        if (hit.ancestors === null && !hit.conflict && needsChain && !found.has(hit.id)) {
          waited = true;
          // A chain that leaves out a parent that the hit named contradicts the hit, so the parents stay unknown.
          found.set(hit.id, await source.metadata(hit.id, true).then((m) =>
            hit.named?.every((id) => m.ancestors?.some((a) => a.id === id)) === false ? null : m.ancestors, () => null));
        }
        const ancestors = hit.ancestors ?? found.get(hit.id) ?? null;
        const chain: Chain = { id: hit.id, ancestors: ancestors?.map((a) => a.id) ?? null };
        // A hit whose parents Warden cannot see could sit below a denied page. It stays hidden while a page or database rule exists.
        // The chain keeps null. Without such a rule the parents change nothing, so the check alone uses an empty list.
        const byParents = (now: NotionPolicy): Decision => chain.ancestors !== null ? now.read(agent, "search", chain)
          : now.needsChain(agent) ? { kind: "deny", ruleSource: "default", reason: "rule: hidden (the parent pages are unknown)" }
          : now.read(agent, "search", { id: chain.id, ancestors: [] });
        // Warden cannot tell which title is right, and each one can come from a place that a rule denies. So none of them leaves.
        const current = (now: NotionPolicy): Decision => hit.conflict ? { kind: "deny", ruleSource: "default", reason: "rule: hidden (Notion gave different copies of this page)" }
          : hit.seen.reduce((strictest, seen) => tightenOnly(strictest, now.read(agent, "search", seen)).decision, byParents(now));
        const decision = current(rules);
        if (decision.kind === "ask" && approvedOnly && !isCovered(hit)) continue;
        if (decision.kind !== "deny") shown++;
        rows.push({ hit: { ...hit, ancestors, parent: ancestors?.[0]?.title ?? null }, decision, chains: [chain, ...hit.seen], current });
      }
    }
    // The answer keeps the order of Notion.
    const order = new Map(listed.map((h, n) => [uriOf(h), n]));
    rows.sort((a, b) => order.get(uriOf(a.hit))! - order.get(uriOf(b.hit))!);
    const visible = rows.filter((r) => r.decision.kind !== "deny");
    const describe = `A list of ${visible.length} Notion search result${visible.length === 1 ? "" : "s"} for ${quoted(query)}: titles and types only, no page text`;
    return [...visible, ...rows.filter((r) => r.decision.kind === "deny")].map((r) => ({
      key: uriOf(r.hit), item: SEARCH_ITEM, describe, decision: r.decision, chains: r.chains, hit: r.hit, current: r.current }));
  }

  private async rows(agent: string, op: NotionOperation, approvedOnly: ReadonlySet<string> | null): Promise<Row[]> {
    const { policy, source } = this.d;
    const workspace = this.d.workspace();
    const call = op.call;
    switch (call.tool) {
      case "notion_search": return this.searchRows(agent, call.query, call.limit, approvedOnly);
      case "notion_fetch":
      case "notion_get_comments": {
        // Always a fresh fetch: the parent chain must be current. The text stays in memory and leaves only after the decision.
        const { meta, content } = await source.fetch(call.id);
        const uri = uriOf(meta);
        const current = (rules: NotionPolicy) => rules.read(agent, "read", chainOf(meta));
        return [{ key: uri, item: uri, meta, chains: [chainOf(meta)], describe: readWords(call, meta, workspace),
          decision: current(policy.snapshot()), current, ...(call.tool === "notion_fetch" ? { content } : {}) }];
      }
      case "notion_get_users":
      case "notion_get_teams":
        return [{ key: PEOPLE_ITEM, item: PEOPLE_ITEM, chains: [], decision: policy.people(agent), current: (rules) => rules.people(agent),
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
  private async content(op: NotionOperation, rows: Row[], identity?: string | null): Promise<{ results?: NotionResultOut[]; page?: NotionResponse["page"]; people?: Person[]; write?: string[]; hashes: Map<string, string> }> {
    const hashes = new Map<string, string>();
    const call = op.call;
    if (!rows.length) return { hashes };
    switch (call.tool) {
      case "notion_search": {
        const results = rows.map((r) => {
          const hit = r.hit!;
          return { id: hit.id, type: hit.kind, title: hit.title, parent: hit.parent, edited: hit.edited,
            ...(hit[DATA_SOURCE] && { [DATA_SOURCE]: true }) };
        });
        rows.forEach((r, n) => hashes.set(r.key, sha(results[n])));
        return { results, hashes };
      }
      case "notion_fetch":
      case "notion_get_comments": {
        const row = rows[0]!;
        const m = row.meta!;
        const base = { id: m.id, type: m.kind, title: m.title, parent: m.ancestors?.[0]?.title ?? null,
          ...(m[DATA_SOURCE] && { [DATA_SOURCE]: true }) };
        const page = call.tool === "notion_fetch" ? { ...base, content: row.content ?? "" } : { ...base, comments: await this.d.source.comments(m.id) };
        hashes.set(row.key, sha(page));
        return { page, hashes };
      }
      case "notion_get_users":
      case "notion_get_teams": {
        const people = await this.d.source.people(call.tool === "notion_get_teams", call.query, identity);
        hashes.set(PEOPLE_ITEM, sha(people));
        return { people, hashes };
      }
      default: {
        const ids = await this.d.source.write(call, identity);
        // The hash proves what Warden wrote, without a copy of it.
        hashes.set(rows[0]!.key, sha(call));
        return { write: ids, hashes };
      }
    }
  }

  /** The center of every call. A first call and a resume both end here. */
  private async settle(
    handle: Call, op: NotionOperation, request: PendingRequest | undefined,
    answers: Record<string, ItemAnswer>, purpose: string, prompt = true,
  ): Promise<NotionResponse> {
    const { ctx, entry } = handle;
    const agent = ctx.agent.id;
    // a search approval covers the hits that the owner saw, not new hits of a later run.
    const rows = await this.rows(agent, op, request && op.shown ? new Set(op.shown) : null);
    handle.assertAuthorized();
    for (const row of rows) if (row.decision.kind === "ask") op.chains[row.item] = [...(op.chains[row.item] ?? []), ...row.chains];
    const askItems = new Map<string, ApprovalItem>();
    for (const row of rows) if (row.decision.kind === "ask" && !askItems.has(row.item)) askItems.set(row.item, { uri: row.item, description: row.describe, reason: row.decision.reason });
    // The chat path is the agent's own word. It cannot approve a change, so a change waits for the owner's own answer.
    const asked = op.write ? changePath(ctx) : approvalPath(ctx);
    const path = op.write && asked === "chat" ? "owner" : asked;

    const change = !request && op.write ? rows[0] : undefined;
    const ran = change && change.decision.kind !== "deny" ? handle.once(changeOf(op, change.item, change.chains)) : undefined;
    if (ran) return this.receiptOf(handle, change!.item, ran);
    if (!request && askItems.size) {
      if (op.call.tool === "notion_search") op.shown = rows.filter((r) => r.decision.kind === "ask").map((r) => r.key);
      const asked = handle.askChange({ question: null, items: [...askItems.values()], payload: op });
      if (asked.earlier) return this.receiptOf(handle, rows[0]!.item, asked.earlier);
      request = asked.request;
    }
    if (request) {
      if (prompt) {
        const open = handle.request()!.items.filter((i) => i.state === "pending" && askItems.has(i.resource));
        if (open.length) {
          entry.approval_path = path;
          entry.weak = path === "chat";
          const result = await handle.prompt({ question: null, purpose, notion: { write: op.write },
            items: open.map((i) => ({ uri: i.resource, description: i.description, reason: i.reason })) });
          if (result.kind === "answered") for (const i of open) if (Object.hasOwn(result.answers, i.resource)) answers[i.resource] = result.answers[i.resource]!;
        }
      }
    }

    return handle.exclusive(async () => {
      handle.assertAuthorized();
      const current = handle.request();
      // The open request of the same change can be from before a new sign-in, so its own payload counts.
      const stored = handle.payloadOf<NotionOperation>(current) ?? op;
      if (this.elsewhere(stored)) return this.refuseElsewhere(handle);
      const state = (item: string) => current?.items.find((i) => i.resource === item)?.state;
      const answerable = (item: string) => state(item) === "pending" && answers[item] === "allow_once";
      const itemOk = (r: Row) => approved(state(r.item) ?? "") || answerable(r.item);
      let deliver = rows.filter((r) => r.decision.kind === "allow" || (r.decision.kind === "ask" && itemOk(r)));

      // An approval of a search covers the hits that the owner saw, and only these hits keep, close or use it.
      const covered = (row: Row) => !op.shown || op.shown.includes(row.key);
      // Record answers, drop items that a rule now denies, and (for a write) use up the approval before the call.
      // A write that times out after Notion made the change must not run a second time.
      const record = (ledger: Ledger) => {
        if (!request) return new Set<string>();
        const stillAsked = (item: string) => rows.some((r) => r.item === item && covered(r) && r.decision.kind !== "deny");
        ledger.deny(request.items.map((i) => i.resource).filter((item) => !stillAsked(item)));
        const eligible = Object.fromEntries(Object.entries(answers).filter(([item]) => ledger.request()?.items.some((i) => i.resource === item && i.state === "pending")));
        const changed = new Set(ledger.answer(eligible));
        for (const item of changed) entry.items.push({ resource: item, rule: "approval", decision: "ask", approval: eligible[item]!, outcome: eligible[item] === "deny" ? "denied" : "approved" });
        for (const item of Object.keys(answers)) delete answers[item];
        // An item that a rule now allows in full is closed too. Otherwise a later check_request would deliver it again.
        const byRule = [...new Set(rows.map((r) => r.item))].filter((item) => stillAsked(item) && rows.every((r) => r.item !== item || !covered(r) || r.decision.kind !== "ask"));
        const open = new Set(ledger.request()?.items.filter((i) => i.state === "pending").map((i) => i.resource) ?? []);
        ledger.answer(Object.fromEntries(byRule.filter((item) => open.has(item)).map((item) => [item, "allow_once" as const])));
        return new Set(ledger.claim([...new Set([...deliver.filter((r) => r.decision.kind === "ask" && covered(r)).map((r) => r.item), ...byRule])]));
      };
      let claimed = new Set<string>();
      let step = false;
      let earlier: WriteExecution | undefined;
      if (op.write) {
        // check the tool pin first, so a blocked tool does not use up the approval.
        if (deliver.length) await this.d.source.prepare(op.call.tool);
        // Step 1 of a write (plan 3.6): ONE transaction decides again by the current rules, claims the execution,
        // appends the write-intent entry and stores the command. When any part fails, it rolls back and Notion is not called.
        const itemsBefore = entry.items.length;
        try {
          step = handle.intent((ledger) => {
            handle.assertAuthorized();
            earlier = rows[0] && ledger.started(rows[0].item);
            if (earlier) return false;
            if (this.elsewhere(stored)) throw new NotionWorkspaceError();
            // No decision from before an await is used: the rules are read again here.
            for (const row of rows) if (row.targets) row.decision = this.d.policy.write(agent, op.op, row.targets, row.chains);
            const now = ledger.request();
            const stateNow = (item: string) => now?.items.find((i) => i.resource === item)?.state;
            deliver = rows.filter((r) => r.decision.kind === "allow" || (r.decision.kind === "ask" && (approved(stateNow(r.item) ?? "") || (stateNow(r.item) === "pending" && answers[r.item] === "allow_once"))));
            claimed = record(ledger);
            // A write runs only with a claim, or under a rule on a call that has no pending item. It never runs twice.
            const inRequest = new Set(request?.items.map((i) => i.resource) ?? []);
            deliver = deliver.filter((r) => claimed.has(r.item) || (r.decision.kind === "allow" && !inRequest.has(r.item)));
            const row = deliver[0];
            if (!row) return false;
            // The lifecycle appends the intent entry and stores the command. A claimed item names the command, so a retry finds it.
            ledger.begin({ item: request && claimed.has(row.item) ? row.item : null, claimed: [...claimed], resource: row.key, tool: op.call.tool,
              items: [{ resource: row.key, rule: row.decision.reason, decision: row.decision.kind, rule_source: row.decision.ruleSource, outcome: "intent" },
                ...[...claimed].map((item): AuditItem => ({ resource: item, rule: "approval", decision: "ask", outcome: "claimed" }))] });
            return true;
          });
        } catch (error) {
          // The transaction rolled back. The entry must not keep the answers and claims that it lost.
          entry.items.length = itemsBefore;
          if (error instanceof NotionWorkspaceError) return this.refuseElsewhere(handle);
          throw error;
        }
      }
      if (earlier) return this.receiptOf(handle, rows[0]!.item, earlier);
      let body: Awaited<ReturnType<NotionFlow["content"]>>;
      if (step) {
        // The approved workspace. A change from before NotionOperation.identity names a page, so it keeps the workspace of this moment.
        const identity = this.d.identity && (stored.identity !== undefined ? stored.identity : this.d.identity());
        // Step 2 of the write: the lifecycle sets the outcome. Warden cannot see the moment of the send, so the call counts as sent from its start.
        const sent = await handle.send((sending) => { sending(); return this.content(op, deliver, identity); }, refusedByNotion,
          (error) => { const cause = unwrap(error); return cause instanceof UpstreamError ? cause.status : undefined; });
        if ("error" in sent) {
          for (const r of deliver) entry.items.push({ resource: r.key, rule: r.decision.reason, decision: r.decision.kind, rule_source: r.decision.ruleSource, outcome: "operation_failed" });
          throw new WriteFailure(sent.error);
        }
        body = sent.value;
      } else body = await this.content(op, deliver, stored.identity);
      // A write that Notion made is recorded as made, also when the caller is gone. No data goes to that caller.
      const gone = !handle.authorized;
      if (gone && !step) handle.assertAuthorized();

      const itemsBefore = entry.items.length;
      // A read decides again inside the delivery transaction (the write did it in its intent transaction). The rules of now can
      // only tighten: a deny, or a question that has no approval, stops the row. An allow that arrives during the read changes nothing.
      const recheck = () => {
        if (op.write) return [];
        const rules = this.d.policy.snapshot();
        return rows.map((row) => row.current?.(rules));
      };
      const deliverTransaction = (): NotionResponse => handle.commit(recheck, (ledger: Ledger, fresh) => {
        rows.forEach((row, n) => {
          const now = fresh[n];
          if (!now) return;
          const { decision, raised } = tightenOnly(row.decision, now);
          row.decision = decision;
          if (raised && decision.kind === "ask") row.raised = true;
        });
        if (!op.write) claimed = record(ledger);
        const after = ledger.request();
        const outKeys = new Set<string>();
        for (const row of rows) {
          const delivered = op.write ? deliver.includes(row) : row.decision.kind === "allow" || (row.decision.kind === "ask" && claimed.has(row.item) && covered(row));
          // The words of Drive and Calendar for a rule that changed during the read: the item is "not_returned", the note is "rules_changed".
          if (!delivered && row.raised) entry.note = "rules_changed";
          const outcome = delivered ? (op.write ? "written" : "returned") : row.decision.kind === "deny" ? "denied" : row.raised ? "not_returned"
            : request ? (after?.items.find((i) => i.resource === row.item)?.state === "delivered" ? "already_delivered" : "pending") : "no_approval_path";
          const audit: AuditItem = { resource: row.key, rule: row.decision.reason, decision: row.decision.kind, rule_source: row.decision.ruleSource, outcome };
          if (delivered && body.hashes.get(row.key)) audit.content_sha256 = body.hashes.get(row.key)!;
          if (delivered) outKeys.add(row.key);
          entry.items.push(audit);
        }

        const open = after?.items.filter((i) => i.state === "pending" || approved(i.state)) ?? [];
        const pending = after && open.length ? this.pendingOf(ctx, after, op) : null;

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
        entry.status = response.status;
        return response;
      });
      let response: NotionResponse;
      // The lifecycle marks the call as audited only after the transaction returned, so a rollback still gets a failure entry.
      try { response = deliverTransaction(); }
      catch (error) {
        entry.items.length = itemsBefore;
        if (step) {
          // The change is done and Warden could not record it. The claim stays, and a retry is refused as unknown.
          return handle.result<NotionResponse>(() => { throw error; }, () => this.reply({ message: WRITE_UNRECORDED_MESSAGE }));
        }
        throw error;
      }
      if (gone) throw new Error("The call is no longer authorized");
      return response;
    });
  }

  private pendingOf(ctx: CallContext, request: PendingRequest, op: NotionOperation): NonNullable<NotionResponse["pending"]> {
    const open = request.items.filter((i) => i.state === "pending" || approved(i.state));
    const shown = (i: { resource: string; description: string }) => (relay(ctx, op) ? i.description : genericItem(op, i.resource));
    return { request_id: request.id, expires_at: request.expires_at, items: open.map(shown), message: this.pendingText(ctx, request, op, open), ...this.d.lifecycle.pendingFields(request) };
  }
  /** The same instructions as a vault request, so every client behaves in one way. */
  private pendingText(ctx: CallContext, request: PendingRequest, op: NotionOperation, items: Array<{ resource: string; description: string; reason: string; state: string }>): string {
    if (items.every((i) => approved(i.state))) return "Approval is saved. Call check_request again to complete delivery.";
    const action = approvalPath(ctx) === "chat" && !op.write ? chatApprovalText() : this.d.lifecycle.ownerText("ownerReview", request);
    return ["Warden needs the owner's approval.", `Request: ${request.id}`, `Agent: ${request.agent}`, `Purpose: ${oneLine(request.purpose, 2000)}`,
      ...items.map((i) => `- ${relay(ctx, op) ? i.description : genericItem(op, i.resource)}: ${i.reason}`), action].join("\n");
  }
}
