import type { Connector } from "./application/connector.js";
import { approved, textWithin, type CallContext } from "./application/context.js";
import type { Call, CallOpening, Lifecycle } from "./application/lifecycle.js";
import { ownerBase, pendingItems } from "./application/owner.js";
import type { AuditEntry, AuditItem } from "./audit.js";
import type { Config } from "./config.js";
import type { PendingRequest } from "./pending.js";
import { classify } from "./resolver/classify.js";
import {
  ResolverUnavailableError, type Item, type ItemAnswer, type Policy,
  type ResourceDecision, type ResourceMeta, type ResourceScore,
  type Source, type WardenResponse,
} from "./types.js";
import { chatApprovalText, nativeApprovalText } from "./approvals/wording.js";

interface Dependencies {
  source: Source;
  policy: Policy;
  config: Config;
  now?: () => Date;
  /** The shared request lifecycle: the approval store, the resolver, the audit log and the delivery transaction. */
  lifecycle: Lifecycle;
}

/** A vault request stores no payload: its items name the resources. This marker says that a stored request is a vault request. */
const VAULT = { vault: true } as const;
type VaultPayload = typeof VAULT;

/** One tool call. `call` is the lifecycle's handle; `ctx` and `entry` are its context and its audit entry. */
interface Frame {
  call: Call;
  ctx: CallContext;
  entry: AuditEntry;
  catalog: ResourceMeta[];
  scores: Map<string, ResourceScore>;
  direct: string[];
  answers: Record<string, ItemAnswer>;
  values: Map<string, unknown>;
}

const unavailable = (): WardenResponse => ({ status: "not_available", items: [], pending: null, message: null });
const probability = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;

/** The vault tools: ask and request_data. No transaction spans an asynchronous operation. Delivery is claimed only in finish(). */
export class VaultFlow {
  /** The connector value that the lifecycle knows (plan 3.7). The methods of this class are its tool handlers. */
  readonly connector: Connector<VaultPayload>;
  constructor(private readonly deps: Dependencies) {
    this.connector = deps.lifecycle.register<Connector<VaultPayload>>({
      id: "vault", needsPurpose: true,
      tools: [
        { name: "ask", handler: (ctx, input: { question: string; purpose: string; task_id?: string | null }) => this.ask(ctx, input) },
        { name: "request_data", handler: (ctx, input: { resource: string; purpose: string; task_id?: string | null }) => this.requestData(ctx, input) },
      ],
      available: () => true,
      // A vault row has no payload (NULL in the store), before and after the envelope. No other connector takes such a row.
      payload: { version: 1, adopt: (stored) => stored === null ? VAULT : null, read: () => null },
      resume: (ctx, requestId, answer) => this.resume(ctx, requestId, answer),
      owner: {
        summary: (request) => ({ ...ownerBase(request), operation: null, granola: null, notion: null, items: request.items }),
        // One item for each resource. Current rules only: the purpose fit is unknown here, so only "deny" matters.
        review: (request, _op, answer, resource) => {
          const selected = pendingItems(request, resource);
          const uris = selected.map((item) => item.resource);
          const decisions = deps.policy.decide({
            agent: request.agent, question: request.question, purpose: request.purpose, taskId: request.task_id,
            resources: deps.source.list().filter((meta) => uris.includes(meta.uri)).map((meta) => ({ resource: meta, purposeFit: null })),
          });
          return {
            selected,
            answers: () => Object.fromEntries(selected.map((item) => {
              const matches = decisions.filter((decision) => decision.resource === item.resource);
              return [item.resource, matches.length === 1 && matches[0]!.kind !== "deny" ? answer : "deny"];
            })),
            record: (changed, answers) => ({
              entry: { question: request.question, items: changed.map((uri) => {
                const decision = decisions.find((item) => item.resource === uri);
                return {
                  resource: uri, rule: decision?.reason ?? "resource unavailable", decision: decision?.kind ?? "deny",
                  rule_source: decision?.ruleSource ?? "default", approval: answers[uri],
                  outcome: answers[uri] === "deny" ? "denied" : "approved",
                };
              }) },
              result: { changed: changed.length, denied: changed.filter((uri) => answers[uri] === "deny").length },
            }),
          };
        },
      },
    });
  }

  /** One tool call through the lifecycle: it ends with a committed audit entry, or with the empty answer. */
  private run(ctx: CallContext, opening: CallOpening, work: (frame: Frame) => Promise<WardenResponse>): Promise<WardenResponse> {
    let frame: Frame | undefined;
    const of = (call: Call): Frame => frame ??= { call, ctx: call.ctx, entry: call.entry, catalog: [], scores: new Map(), direct: [], answers: Object.create(null), values: new Map() };
    return this.deps.lifecycle.run(ctx, this.connector, opening, { work: (call) => work(of(call)), failure: (call) => this.failed(of(call)), unavailable });
  }

  async ask(ctx: CallContext, input: { question: string; purpose: string; task_id?: string | null }): Promise<WardenResponse> {
    return this.initial(ctx, "ask", input.question, input.purpose, input.task_id ?? null);
  }

  async requestData(ctx: CallContext, input: { resource: string; purpose: string; task_id?: string | null }): Promise<WardenResponse> {
    return this.initial(ctx, "request_data", null, input.purpose, input.task_id ?? null, input.resource);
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

  /** An error of a tool call: one failure entry that delivers nothing, and the empty answer. */
  private failed(frame: Frame): WardenResponse {
    // The failed transaction has rolled back answers, grants, claims, and audit writes.
    frame.entry.status = "not_available";
    frame.entry.note = "operation_failed";
    frame.entry.items = frame.entry.items.map(({ approval, ...item }) => ({
      ...item, outcome: item.decision === "deny" ? "denied" : "operation_failed",
      ...(approval ? { ignored_answer: approval } : {}),
    }));
    // The lifecycle appends the entry. When the log also fails, the call closes with no data (fail closed).
    return frame.call.fail(unavailable());
  }

  private async initial(
    ctx: CallContext, tool: "ask" | "request_data", question: string | null,
    purpose: string, taskId: string | null, resource?: string,
  ): Promise<WardenResponse> {
    return this.run(ctx, { tool, question, purpose, taskId }, async (frame) => {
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
        scores = await frame.call.score({
          question: question ?? frame.catalog[0]!.description, purpose,
        }, frame.catalog);
      } catch (error) {
        if (!(error instanceof ResolverUnavailableError)) throw error;
        if (tool === "ask") return this.finish(frame, "resolver_unavailable");
        scores = [];
      }
      frame.call.assertAuthorized();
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
        else if (frame.call.path() !== "none") ask.push({ uri: meta.uri, description: meta.description, reason: decision.reason });
        else this.item(frame, decision, "no_approval_path");
      }
      if (ask.length) {
        // A vault request stores no payload: its items name the resources.
        frame.call.ask({ question, items: ask, payload: undefined });
        await this.prompt(frame);
      }
      return this.complete(frame);
    });
  }

  /** check_request and approve_request for a vault request. */
  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<WardenResponse> {
    const isChat = answer !== undefined;
    return this.run(ctx, { tool: isChat ? "approve_request" : "check_request", purpose: null, taskId: null, chat: isChat }, async (frame) => {
      if (!textWithin(requestId, 100) || (isChat && (!ctx.agent.chat_approval || !["allow_once", "deny"].includes(answer)))) {
        frame.entry.note = "invalid_request";
        return this.finish(frame);
      }
      const request = frame.call.stored(requestId);
      if (!request || !frame.call.payloadOf<VaultPayload>(request) || request.agent !== ctx.agent.id) return this.finish(frame);
      // A client cannot turn a locally controlled request into a chat approval.
      if (isChat && (request.approval_mode === "owner" || ctx.agent.approval_mode === "owner")) return this.finish(frame);
      if (request.approval_mode !== ctx.agent.approval_mode) return this.finish(frame);
      frame.entry.approval_path = request.approval_mode === "owner" ? "owner" : frame.entry.approval_path;
      frame.call.adopt(request);
      Object.assign(frame.entry, { question: request.question, purpose: request.purpose, task_id: request.task_id });
      frame.catalog = this.deps.source.list().filter((m) => request.items.some((i) => i.resource === m.uri));
      if (isChat) frame.answers = Object.fromEntries(request.items.map((i) => [i.resource, answer]));
      else await this.prompt(frame);
      return this.complete(frame);
    });
  }

  private async prompt(frame: Frame): Promise<void> {
    frame.call.assertAuthorized();
    const path = frame.call.path();
    if (!frame.call.requestId || path === "none") return;
    const request = frame.call.request();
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
    const result = await frame.call.prompt({
      question: request.question, purpose: request.purpose,
      items: items.map((i) => ({ uri: i.resource, description: i.description, reason: i.reason })),
    });
    if (result.kind === "answered") {
      frame.answers = Object.fromEntries(items.filter((i) => Object.hasOwn(result.answers, i.resource)).map((i) => [i.resource, result.answers[i.resource]!]));
      // Reserve in the same continuation that receives the answer, before any source read.
      frame.call.reserve();
    }
  }

  private complete(frame: Frame): Promise<WardenResponse> {
    // Chat answers reach this point without an intervening await. Prompts reserve on receipt.
    return frame.call.exclusive(async () => {
      await this.prepareValues(frame);
      return this.finish(frame);
    });
  }

  private validAnswer(frame: Frame, answer: ItemAnswer): ItemAnswer {
    return answer === "allow_once" ? answer : "deny";
  }

  private async prepareValues(frame: Frame): Promise<void> {
    frame.call.assertAuthorized();
    const request = frame.call.request();
    const wanted = new Set(frame.direct);
    for (const item of request?.items ?? []) {
      const answer = frame.answers[item.resource];
      if (approved(item.state) || (item.state === "pending" && answer && this.validAnswer(frame, answer) !== "deny")) wanted.add(item.resource);
    }
    for (const uri of wanted) {
      frame.call.assertAuthorized();
      const current = this.decide(frame).get(uri);
      if (!current || current.kind === "deny" || !this.deps.source.list().some((m) => m.uri === uri)) continue;
      if (frame.direct.includes(uri) && current.kind !== "allow") continue;
      if (request) {
        const item = frame.call.request()?.items.find((i) => i.resource === uri);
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
      ? `Ask the owner to review this request with warden approval show ${request.id}. ` +
        "Only the owner can approve it on the Warden Mac. Wait for the owner, then call check_request. Do not approve it yourself."
      : request.approval_mode === "native"
      ? nativeApprovalText(request.id)
      : frame.call.path() === "chat"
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
    // The lifecycle opens the transaction and appends the entry. The rules are read again inside it, and the claim commits with the entry.
    return frame.call.commit(() => undefined, (ledger): WardenResponse => {
      frame.call.assertAuthorized();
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
      let request = ledger.request();
      if (request && request.agent === frame.ctx.agent.id) {
        const denied = request.items.filter((i) => !existing.has(i.resource) || !decisions.has(i.resource) ||
          decisions.get(i.resource)!.kind === "deny" ||
          (i.state === "pending" && frame.entry.tool === "check_request" && frame.call.path() === "none"));
        ledger.deny(denied.map((i) => i.resource));
        request = ledger.request()!;
        const eligible = Object.fromEntries(Object.entries(frame.answers)
          .filter(([uri]) => request!.items.some((i) => i.resource === uri && i.state === "pending"))
          .map(([uri, answer]) => [uri, this.validAnswer(frame, answer)]));
        const changed = new Set(ledger.answer(eligible));
        const claimed = new Set(ledger.claim([...frame.values.keys()].filter((uri) =>
          existing.has(uri) && decisions.has(uri) && decisions.get(uri)!.kind !== "deny")));
        request = ledger.request()!;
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
      return { status, items, pending, message: status === "clarify" ? "Please specify the data that the task needs." : null };
    });
  }
}
