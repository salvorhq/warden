import type { AgentRow } from "./agents.js";
import type { AuditEntry, AuditItem, AuditLog } from "./audit.js";
import type { Config } from "./config.js";
import { FinalizationQueues } from "./finalization.js";
import type { CalendarResponse } from "./calendar/flow.js";
import type { DriveResponse } from "./drive/flow.js";
import type { ResumeResponse } from "./messages/router.js";
import type { MessageResponse } from "./messages/types.js";
import type { PendingRequest, PendingStore } from "./pending.js";
import { classify } from "./resolver/classify.js";
import {
  ResolverUnavailableError, type Approver, type Item, type ItemAnswer, type Policy,
  type ResourceDecision, type ResourceMeta, type ResourceScore, type Resolver,
  type Source, type ToolName, type WardenResponse,
} from "./types.js";
import { chatApprovalText, nativeApprovalText } from "./approvals/wording.js";

export interface CallContext {
  agent: AgentRow;
  approver: Approver;
  signal?: AbortSignal;
  isAuthorized?: () => boolean;
}

interface Dependencies {
  source: Source;
  resolver: Resolver;
  policy: Policy;
  pending: PendingStore;
  audit: AuditLog;
  config: Config;
  now?: () => Date;
  /** The caller must use the same database connection as all stores and the audit log. */
  transaction: <T>(work: () => T) => T;
  /** The message router. It routes every connector request (shared connector prep), so core.ts knows no connector. */
  messages?: {
    owns(request: PendingRequest): boolean;
    resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<ResumeResponse>;
  };
}

export type CheckResponse = WardenResponse & Partial<Pick<MessageResponse, "source" | "untrusted" | "chats" | "candidates">>
  & Partial<Pick<CalendarResponse, "account" | "calendars" | "events" | "more" | "created">>
  & Partial<Pick<DriveResponse, "account" | "files" | "next_page_token" | "content" | "written" | "notice">>;

interface Frame {
  ctx: CallContext;
  entry: AuditEntry;
  catalog: ResourceMeta[];
  scores: Map<string, ResourceScore>;
  direct: string[];
  requestId?: string;
  finalizationTurn?: Promise<() => void>;
  answers: Record<string, ItemAnswer>;
  values: Map<string, unknown>;
}

const unavailable = (): WardenResponse => ({ status: "not_available", items: [], pending: null, message: null });
const approved = (state: string) => state === "approved_once" || state === "approved_always";
const textWithin = (value: unknown, max: number) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const probability = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;

export function assertAuthorized(ctx: CallContext): void {
  if (ctx.signal?.aborted || ctx.isAuthorized?.() === false) throw new Error("The call is no longer authorized");
}

export function approvalPath(ctx: CallContext): Approver["path"] {
  if (ctx.agent.approval_mode === "owner") return "owner";
  if (ctx.agent.approval_mode === "native") return ctx.agent.chat_approval ? "chat" : "none";
  return ctx.approver.path === "chat" && !ctx.agent.chat_approval ? "none" : ctx.approver.path;
}

/** No transaction spans an asynchronous operation. Delivery is claimed only in finish(). */
export class Warden {
  private readonly now: () => Date;
  private readonly queues = new FinalizationQueues();
  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? (() => new Date());
  }

  async ask(ctx: CallContext, input: { question: string; purpose: string; task_id?: string | null }): Promise<WardenResponse> {
    return this.initial(ctx, "ask", input.question, input.purpose, input.task_id ?? null);
  }

  async requestData(ctx: CallContext, input: { resource: string; purpose: string; task_id?: string | null }): Promise<WardenResponse> {
    return this.initial(ctx, "request_data", null, input.purpose, input.task_id ?? null, input.resource);
  }

  async checkRequest(ctx: CallContext, requestId: string): Promise<CheckResponse> {
    return (await this.messageResume(ctx, requestId)) ?? this.resume(ctx, requestId);
  }

  async approveRequest(ctx: CallContext, requestId: string, decision: "allow_once" | "deny"): Promise<CheckResponse> {
    return (await this.messageResume(ctx, requestId, decision)) ?? this.resume(ctx, requestId, decision);
  }

  private async messageResume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<CheckResponse | null> {
    if (!this.deps.messages || !textWithin(requestId, 100)) return null;
    const request = this.deps.pending.get(requestId);
    if (!request || !this.deps.messages.owns(request)) return null;
    return { ...(await this.deps.messages.resume(ctx, requestId, answer)), items: [] };
  }

  private frame(ctx: CallContext, tool: ToolName, question: string | null, purpose: string | null, taskId: string | null): Frame {
    return {
      ctx, catalog: [], scores: new Map(), direct: [], answers: Object.create(null), values: new Map(),
      entry: {
        ts: this.now().toISOString(), agent: ctx.agent.id, tool, question, purpose, task_id: taskId,
        jev: null, items: [], approval_path: "none", weak: false, status: "not_available", request_id: null,
      },
    };
  }

  private assertAuthorized(ctx: CallContext): void {
    assertAuthorized(ctx);
  }

  private path(ctx: CallContext): Approver["path"] {
    return approvalPath(ctx);
  }

  private decide(frame: Frame, catalog = frame.catalog): Map<string, ResourceDecision> {
    const decisions = this.deps.policy.decide({
      agent: frame.ctx.agent.id, question: frame.entry.question, purpose: frame.entry.purpose ?? "",
      taskId: frame.entry.task_id,
      resources: catalog.map((resource) => ({ resource, purposeFit: frame.scores.get(resource.uri)?.purposeFit ?? null })),
    });
    const result = new Map<string, ResourceDecision>();
    for (const meta of catalog) {
      const matches = decisions.filter((d) => d.resource === meta.uri);
      const decision = matches.length === 1 ? matches[0] : undefined;
      result.set(meta.uri, decision && ["allow", "ask", "deny"].includes(decision.kind) ? decision : {
        resource: meta.uri, kind: "deny", reason: "policy decision unavailable", ruleSource: "default",
      });
    }
    return result;
  }

  private item(frame: Frame, decision: ResourceDecision, outcome: string): AuditItem {
    let item = frame.entry.items.find((i) => i.resource === decision.resource);
    if (!item) {
      item = { resource: decision.resource, rule: decision.reason, decision: decision.kind, outcome };
      frame.entry.items.push(item);
    }
    Object.assign(item, { rule: decision.reason, rule_source: decision.ruleSource, decision: decision.kind, outcome });
    return item;
  }

  private async safe(frame: Frame, work: () => Promise<WardenResponse>): Promise<WardenResponse> {
    try {
      this.assertAuthorized(frame.ctx);
      return await work();
    } catch {
      // The failed transaction has rolled back answers, grants, claims, and audit writes.
      frame.entry.status = "not_available";
      frame.entry.note = "operation_failed";
      frame.entry.items = frame.entry.items.map(({ approval, ...item }) => ({
        ...item, outcome: item.decision === "deny" ? "denied" : "operation_failed",
        ...(approval ? { ignored_answer: approval } : {}),
      }));
      try { this.deps.transaction(() => this.deps.audit.append(frame.entry)); } catch { /* Fail closed if the log also fails. */ }
      return unavailable();
    }
  }

  private async initial(
    ctx: CallContext, tool: "ask" | "request_data", question: string | null,
    purpose: string, taskId: string | null, resource?: string,
  ): Promise<WardenResponse> {
    const frame = this.frame(ctx, tool, question, purpose, taskId);
    return this.safe(frame, async () => {
      if (!textWithin(purpose, 2000) || (tool === "ask" && !textWithin(question, 4000)) ||
          (tool === "request_data" && !textWithin(resource, 200)) ||
          (taskId !== null && (typeof taskId !== "string" || taskId.length > 200))) {
        frame.entry.note = "invalid_input";
        return this.finish(frame);
      }
      frame.catalog = this.deps.source.list().filter((m) => tool === "ask" || m.uri === resource);
      const before = this.decide(frame);
      frame.catalog = frame.catalog.filter((m) => {
        const decision = before.get(m.uri)!;
        if (decision.kind !== "deny") return true;
        this.item(frame, decision, "denied");
        return false;
      });
      if (!frame.catalog.length) return this.finish(frame);

      let scores: ResourceScore[];
      try {
        scores = await this.deps.resolver.score({
          question: question ?? frame.catalog[0]!.description, purpose,
        }, frame.catalog);
      } catch (error) {
        if (!(error instanceof ResolverUnavailableError)) throw error;
        if (tool === "ask") return this.finish(frame, "resolver_unavailable");
        scores = [];
      }
      this.assertAuthorized(ctx);
      for (const meta of frame.catalog) {
        const matches = scores.filter((s) => s.resource === meta.uri);
        const score = matches.length === 1 ? matches[0] : undefined;
        frame.scores.set(meta.uri, {
          resource: meta.uri,
          relevance: tool === "request_data" ? 1 : probability(score?.relevance),
          purposeFit: probability(score?.purposeFit),
          ...(score?.model ? { model: score.model } : {}),
        });
      }
      const current = this.decide(frame);
      const visible = [...frame.scores.values()].filter((score) => {
        const decision = current.get(score.resource)!;
        if (decision.kind !== "deny") return true;
        this.item(frame, decision, "denied");
        return false;
      });
      const { relevant, borderline } = classify(visible, this.deps.config.thresholds);
      frame.entry.jev = {
        model: scores.find((s) => s.model)?.model ?? null,
        scores: [...relevant, ...borderline],
      };
      for (const score of borderline) this.item(frame, current.get(score.resource)!, "borderline");
      if (!relevant.length) return this.finish(frame, borderline.length ? "clarify" : undefined);

      const ask = [];
      for (const score of relevant) {
        const decision = current.get(score.resource)!;
        const meta = frame.catalog.find((m) => m.uri === score.resource)!;
        this.item(frame, decision, decision.kind === "allow" ? "not_returned" : "pending");
        if (decision.kind === "allow") frame.direct.push(meta.uri);
        else if (this.path(ctx) !== "none") ask.push({ uri: meta.uri, description: meta.description, reason: decision.reason });
        else this.item(frame, decision, "no_approval_path");
      }
      if (ask.length) {
        const request = this.deps.pending.create({ agent: ctx.agent.id, question, purpose, taskId, items: ask, approvalMode: ctx.agent.approval_mode }, this.deps.config.approval_ttl_hours);
        frame.requestId = request.id;
        frame.entry.request_id = request.id;
        await this.prompt(frame);
      }
      return this.complete(frame);
    });
  }

  private async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<WardenResponse> {
    const isChat = answer !== undefined;
    const frame = this.frame(ctx, isChat ? "approve_request" : "check_request", null, null, null);
    if (isChat) { frame.entry.approval_path = "chat"; frame.entry.weak = true; }
    return this.safe(frame, async () => {
      if (!textWithin(requestId, 100) || (isChat && (!ctx.agent.chat_approval || !["allow_once", "deny"].includes(answer)))) {
        frame.entry.note = "invalid_request";
        return this.finish(frame);
      }
      const request = this.deps.pending.get(requestId);
      if (!request || request.agent !== ctx.agent.id) return this.finish(frame);
      // A client cannot turn a locally controlled request into a chat approval.
      if (isChat && (request.approval_mode === "owner" || ctx.agent.approval_mode === "owner")) return this.finish(frame);
      if (request.approval_mode !== ctx.agent.approval_mode) return this.finish(frame);
      frame.entry.approval_path = request.approval_mode === "owner" ? "owner" : frame.entry.approval_path;
      frame.requestId = request.id;
      Object.assign(frame.entry, {
        request_id: request.id, question: request.question, purpose: request.purpose, task_id: request.task_id,
      });
      frame.catalog = this.deps.source.list().filter((m) => request.items.some((i) => i.resource === m.uri));
      if (isChat) frame.answers = Object.fromEntries(request.items.map((i) => [i.resource, answer]));
      else await this.prompt(frame);
      return this.complete(frame);
    });
  }

  private async prompt(frame: Frame): Promise<void> {
    this.assertAuthorized(frame.ctx);
    const path = this.path(frame.ctx);
    if (!frame.requestId || path === "none") return;
    const request = this.deps.pending.get(frame.requestId);
    if (!request || request.agent !== frame.ctx.agent.id) return;
    if (request.approval_mode === "owner") {
      frame.entry.approval_path = "owner";
      return;
    }
    const decisions = this.decide(frame);
    const existing = new Set(this.deps.source.list().map((m) => m.uri));
    const items = request.items.filter((i) => i.state === "pending" && existing.has(i.resource) && decisions.get(i.resource)?.kind !== "deny");
    if (!items.length) return;
    frame.entry.approval_path = path;
    frame.entry.weak = path === "chat";
    // Native mode accepts answers only through approve_request, never elicitation.
    if (request.approval_mode === "native") return;
    const result = await frame.ctx.approver.request({
      requestId: request.id, agent: request.agent, question: request.question, purpose: request.purpose,
      items: items.map((i) => ({ uri: i.resource, description: i.description, reason: i.reason })),
    });
    if (result.kind === "answered") {
      frame.answers = Object.fromEntries(items.filter((i) => Object.hasOwn(result.answers, i.resource)).map((i) => [i.resource, result.answers[i.resource]!]));
      // Reserve in the same continuation that receives the answer, before any source read.
      this.reserveFinalization(frame);
    }
  }

  private reserveFinalization(frame: Frame): void {
    if (!frame.requestId || frame.finalizationTurn) return;
    frame.finalizationTurn = this.queues.reserve(frame.requestId);
  }

  private async complete(frame: Frame): Promise<WardenResponse> {
    // Chat answers reach this point without an intervening await. Prompts reserve on receipt.
    this.reserveFinalization(frame);
    const release = frame.finalizationTurn ? await frame.finalizationTurn : undefined;
    try {
      await this.prepareValues(frame);
      return this.finish(frame);
    } finally {
      release?.();
    }
  }

  private validAnswer(frame: Frame, answer: ItemAnswer): ItemAnswer {
    return answer === "allow_once" ? answer : "deny";
  }

  private async prepareValues(frame: Frame): Promise<void> {
    this.assertAuthorized(frame.ctx);
    const request = frame.requestId ? this.deps.pending.get(frame.requestId) : undefined;
    const wanted = new Set(frame.direct);
    for (const item of request?.items ?? []) {
      const answer = frame.answers[item.resource];
      if (approved(item.state) || (item.state === "pending" && answer && this.validAnswer(frame, answer) !== "deny")) wanted.add(item.resource);
    }
    for (const uri of wanted) {
      this.assertAuthorized(frame.ctx);
      const current = this.decide(frame).get(uri);
      if (!current || current.kind === "deny" || !this.deps.source.list().some((m) => m.uri === uri)) continue;
      if (frame.direct.includes(uri) && current.kind !== "allow") continue;
      if (request) {
        const item = this.deps.pending.get(request.id)?.items.find((i) => i.resource === uri);
        if (item && !["pending", "approved_once", "approved_always"].includes(item.state)) continue;
      }
      const value = await this.deps.source.read(uri);
      if (value !== undefined) frame.values.set(uri, value);
    }
  }

  private pendingInfo(frame: Frame, request: PendingRequest | undefined): WardenResponse["pending"] {
    const items = request?.items.filter((i) => i.state === "pending" || approved(i.state)) ?? [];
    if (!request || !items.length) return null;
    if (items.every((item) => approved(item.state))) return {
      request_id: request.id, expires_at: request.expires_at, items: items.map((item) => item.description),
      message: "Approval is saved. Call check_request again to complete delivery.",
    };
    const action = request.approval_mode === "owner"
      ? `Ask the owner to review this request with warden approvals show ${request.id}. ` +
        "Only the owner can approve it on the Warden Mac. Wait for the owner, then call check_request. Do not approve it yourself."
      : request.approval_mode === "native"
      ? nativeApprovalText(request.id)
      : this.path(frame.ctx) === "chat"
      ? chatApprovalText()
      : "Call check_request to request approval again.";
    return {
      request_id: request.id, expires_at: request.expires_at, items: items.map((i) => i.description),
      message: [`Warden needs the owner's approval.`, `Request: ${request.id}`, `Agent: ${request.agent}`,
        ...(request.question ? [`Question: ${request.question}`] : []), `Purpose: ${request.purpose}`,
        ...items.map((i) => `- ${i.description} (${i.resource}): ${i.reason}`), action].join("\n"),
    };
  }

  private finish(frame: Frame, special?: "clarify" | "resolver_unavailable"): WardenResponse {
    return this.deps.transaction(() => {
      this.assertAuthorized(frame.ctx);
      const decisions = this.decide(frame);
      const existing = new Map(this.deps.source.list().map((m) => [m.uri, m]));
      for (const decision of decisions.values()) {
        if (decision.kind === "deny") this.item(frame, decision, "denied");
      }
      const items: Item[] = [];
      for (const uri of frame.direct) {
        const decision = decisions.get(uri)!;
        const deliver = decision.kind === "allow" && frame.values.has(uri) && existing.has(uri);
        this.item(frame, decision, deliver ? "returned" : decision.kind === "deny" ? "denied" : "not_returned");
        if (deliver) items.push({ resource: uri, description: existing.get(uri)!.description, value: frame.values.get(uri) });
      }
      let request = frame.requestId ? this.deps.pending.get(frame.requestId) : undefined;
      if (request && request.agent === frame.ctx.agent.id) {
        const denied = request.items.filter((i) => !existing.has(i.resource) || !decisions.has(i.resource) ||
          decisions.get(i.resource)!.kind === "deny" ||
          (i.state === "pending" && frame.entry.tool === "check_request" && this.path(frame.ctx) === "none"));
        this.deps.pending.deny(request.id, denied.map((i) => i.resource));
        request = this.deps.pending.get(request.id)!;
        const eligible = Object.fromEntries(Object.entries(frame.answers)
          .filter(([uri]) => request!.items.some((i) => i.resource === uri && i.state === "pending"))
          .map(([uri, answer]) => [uri, this.validAnswer(frame, answer)]));
        const changed = new Set(this.deps.pending.answer(request.id, eligible));
        const claimed = new Set(this.deps.pending.claimDelivery(request.id, [...frame.values.keys()].filter((uri) =>
          existing.has(uri) && decisions.has(uri) && decisions.get(uri)!.kind !== "deny")));
        request = this.deps.pending.get(request.id)!;
        for (const pendingItem of request.items) {
          const decision = decisions.get(pendingItem.resource) ?? {
            resource: pendingItem.resource, kind: "deny" as const, reason: "resource unavailable", ruleSource: "default" as const,
          };
          const outcome = claimed.has(pendingItem.resource) ? "returned" :
            pendingItem.state === "delivered" ? "already_delivered" : pendingItem.state;
          const audit = this.item(frame, decision, outcome);
          const answer = frame.answers[pendingItem.resource];
          if (answer) {
            if (changed.has(pendingItem.resource)) audit.approval = eligible[pendingItem.resource];
            else audit.ignored_answer = this.validAnswer(frame, answer);
          }
          if (claimed.has(pendingItem.resource)) items.push({
            resource: pendingItem.resource, description: existing.get(pendingItem.resource)!.description,
            value: frame.values.get(pendingItem.resource),
          });
        }
      }
      const pending = this.pendingInfo(frame, request);
      let status: WardenResponse["status"] = items.length || pending ? "ok" : "not_available";
      if (special === "resolver_unavailable" && [...decisions.values()].some((d) =>
        d.kind !== "deny" && existing.has(d.resource))) status = special;
      if (special === "clarify" && frame.entry.items.some((i) =>
        i.outcome === "borderline" && existing.has(i.resource) && decisions.get(i.resource)?.kind !== "deny")) status = special;
      frame.entry.status = status;
      frame.entry.ts = this.now().toISOString();
      this.deps.audit.append(frame.entry);
      return { status, items, pending, message: status === "clarify" ? "Please specify the data that the task needs." : null };
    });
  }
}
