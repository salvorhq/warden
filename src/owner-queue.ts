import type Database from "better-sqlite3";
import type { AgentStore } from "./agents.js";
import type { Lifecycle } from "./application/lifecycle.js";
import type { AuditLog } from "./audit.js";
import { auditArgsOf, describeNeed, describeOperation } from "./messages/operation.js";
import { isCalendarOperation, isDriveOperation, isV2Operation, requestItemOf, SOURCE_LABEL, sourceOf } from "./messages/types.js";
import type { MessagePolicy } from "./messages/policy.js";
import type { GranolaPolicy } from "./granola/policy.js";
import type { NotionPolicy } from "./notion/policy.js";
import type { PendingRequest, PendingStore } from "./pending.js";
import type { ItemAnswer, Policy, ResourceDecision, Source } from "./types.js";

/** Local owner authority only. This class has no MCP or HTTP endpoint. */
export class OwnerQueue {
  constructor(
    private readonly db: Database.Database,
    private readonly pending: PendingStore,
    private readonly agents: AgentStore,
    private readonly source: Pick<Source, "list">,
    private readonly policy: Policy,
    private readonly audit: AuditLog,
    private readonly now: () => Date = () => new Date(),
    private readonly messagePolicy: Pick<MessagePolicy, "decide"> | null = null,
    private readonly granolaPolicy: Pick<GranolaPolicy, "meeting"> | null = null,
    private readonly notionPolicy: Pick<NotionPolicy, "denies"> | null = null,
    /** The shared lifecycle. A request that one of its connectors can read goes there. */
    private readonly lifecycle: Pick<Lifecycle, "resolve" | "ownerDecide"> | null = null,
  ) {}

  list() {
    return this.pending.listOwner().filter((request) => this.agents.get(request.agent)).map((request) => this.summary(request));
  }

  show(id: string) {
    return this.summary(this.get(id));
  }

  private get(id: string) {
    const request = this.pending.get(id);
    if (!request || request.approval_mode !== "owner") throw new Error("No owner request has this ID.");
    return request;
  }

  decide(id: string, answer: ItemAnswer, resource?: string): { changed: number; denied: number } {
    if (!["allow_once", "deny"].includes(answer)) throw new Error("Invalid owner decision.");
    // apply a due expiry first, outside the decision transaction, so its audit entry stays when the decision is refused.
    const stored = this.pending.get(id);
    if (stored && this.lifecycle?.resolve(stored)) return this.lifecycle.ownerDecide(id, answer, resource);
    return this.db.transaction(() => {
      const request = this.get(id);
      if (request.granola) return this.decideGranola(request, id, answer, resource);
      if (request.notion) return this.decideNotion(request, id, answer, resource);
      const label = request.operation ? SOURCE_LABEL[sourceOf(request.operation)] : "";
      if (request.operation && resource && resource !== requestItemOf(request.operation)) throw new Error(`Answer the whole ${label} ${isCalendarOperation(request.operation) || isDriveOperation(request.operation) ? "request" : "query"}. Omit --resource.`);
      if (!this.agents.get(request.agent)) throw new Error("The request's agent no longer exists.");
      const selected = request.items.filter((item) => item.state === "pending" && (!resource || !!request.operation || item.resource === resource));
      if (!selected.length) throw new Error("No item awaits a decision. The request can be expired or already answered.");
      const decisions = this.decisions(request, selected.map((item) => item.resource));
      const answers = Object.fromEntries(selected.map((item) => {
        const matches = decisions.filter((decision) => decision.resource === item.resource);
        return [item.resource, matches.length === 1 && matches[0]!.kind !== "deny" ? answer : "deny"];
      })) as Record<string, ItemAnswer>;
      const changed = this.pending.answer(id, answers);
      const allDenied = changed.every((uri) => answers[uri] === "deny");
      this.audit.append({
        ts: this.now().toISOString(), agent: request.agent, tool: "owner_decision",
        question: request.operation ? (isCalendarOperation(request.operation) || isDriveOperation(request.operation) ? `${request.operation.op} ${label}` : `${request.operation.op} ${label} messages`) : request.question, purpose: request.purpose, task_id: request.task_id, jev: null,
        approval_path: "owner", weak: false, status: "decision_recorded", request_id: id,
        ...(request.operation ? { source: sourceOf(request.operation), args: auditArgsOf(request.operation) } : {}),
        items: request.operation ? [{
          resource: requestItemOf(request.operation), rule: "query approval", decision: allDenied ? "deny" : "ask",
          approval: allDenied ? "deny" : answer, outcome: allDenied ? "denied" : "approved", delivered_count: 0,
          ...(allDenied && answer !== "deny" ? { ignored_answer: answer } : {}),
        }] : changed.map((uri) => {
          const decision = decisions.find((item) => item.resource === uri);
          return {
            resource: uri, rule: decision?.reason ?? "resource unavailable", decision: decision?.kind ?? "deny",
            rule_source: decision?.ruleSource ?? "default", approval: answers[uri],
            outcome: answers[uri] === "deny" ? "denied" : "approved",
          };
        }),
      });
      return request.operation
        ? { changed: 1, denied: allDenied ? 1 : 0 }
        : { changed: changed.length, denied: changed.filter((uri) => answers[uri] === "deny").length };
    }).immediate();
  }

  /** a Granola request has one item for each meeting, or one bulk item. The owner answers items or the whole request. */
  private decideGranola(request: PendingRequest, id: string, answer: ItemAnswer, resource?: string): { changed: number; denied: number } {
    const op = request.granola!;
    if (!this.agents.get(request.agent)) throw new Error("The request's agent no longer exists.");
    const selected = request.items.filter((item) => item.state === "pending" && (!resource || item.resource === resource));
    if (!selected.length) throw new Error("No item awaits a decision. The request can be expired or already answered.");
    const decisions = new Map(selected.map((item) => {
      const meeting = /^granola:meeting:(.+)$/.exec(item.resource)?.[1];
      const current = meeting && this.granolaPolicy ? this.granolaPolicy.meeting(request.agent, op.op, meeting, op.folders[item.resource] ?? []) : null;
      return [item.resource, current] as const;
    }));
    const answers = Object.fromEntries(selected.map((item) => [item.resource, decisions.get(item.resource)?.kind === "deny" ? "deny" : answer])) as Record<string, ItemAnswer>;
    const changed = this.pending.answer(id, answers);
    this.audit.append({
      ts: this.now().toISOString(), agent: request.agent, tool: "owner_decision", question: null, purpose: request.purpose, task_id: request.task_id, jev: null,
      approval_path: "owner", weak: false, status: "decision_recorded", request_id: id, source: "granola", args: op.args,
      items: changed.map((uri) => ({
        resource: uri, rule: decisions.get(uri)?.reason ?? "query approval", decision: decisions.get(uri)?.kind ?? "ask",
        rule_source: decisions.get(uri)?.ruleSource ?? "default", approval: answers[uri], outcome: answers[uri] === "deny" ? "denied" : "approved",
      })),
    });
    return { changed: changed.length, denied: changed.filter((uri) => answers[uri] === "deny").length };
  }

  /** a Notion request has one item for each page, or one bulk item. A deny rule that now covers the page wins. */
  private decideNotion(request: PendingRequest, id: string, answer: ItemAnswer, resource?: string): { changed: number; denied: number } {
    const op = request.notion!;
    if (!this.agents.get(request.agent)) throw new Error("The request's agent no longer exists.");
    const selected = request.items.filter((item) => item.state === "pending" && (!resource || item.resource === resource));
    if (!selected.length) throw new Error("No item awaits a decision. The request can be expired or already answered.");
    // Without the policy, a Notion item cannot be checked again, so it is denied.
    const denied = (uri: string) => !this.notionPolicy || this.notionPolicy.denies(request.agent, op.op, op.chains[uri] ?? [], op.write);
    const answers = Object.fromEntries(selected.map((item) => [item.resource, denied(item.resource) ? "deny" : answer])) as Record<string, ItemAnswer>;
    const changed = this.pending.answer(id, answers);
    this.audit.append({
      ts: this.now().toISOString(), agent: request.agent, tool: "owner_decision", question: null, purpose: request.purpose, task_id: request.task_id, jev: null,
      approval_path: "owner", weak: false, status: "decision_recorded", request_id: id, source: "notion", args: op.args,
      items: changed.map((uri) => ({
        resource: uri, rule: answers[uri] === "deny" && answer !== "deny" ? "rule: deny (current rule)" : "owner approval", decision: "ask",
        rule_source: "default", approval: answers[uri], outcome: answers[uri] === "deny" ? "denied" : "approved",
      })),
    });
    return { changed: changed.length, denied: changed.filter((uri) => answers[uri] === "deny").length };
  }

  /** The local owner interface also omits the private snapshot and all legacy chat metadata. */
  private summary(full: PendingRequest) {
    const found = this.lifecycle?.resolve(full);
    if (found) return found.connector.owner.summary(full, found.op);
    // The payload envelope is not part of the owner's view.
    const { payload: _payload, ...request } = full;
    if (request.notion) {
      // The stored call can hold new page text. The owner list shows the item descriptions, not the call.
      const { notion, granola: _g, ...rest } = request;
      return { ...rest, question: `${notion.op} Notion ${notion.write ? "(change)" : "pages"}`, operation: { op: notion.op, args: notion.args } };
    }
    if (request.granola) {
      const { granola, ...rest } = request;
      return { ...rest, question: `${granola.op} Granola meetings`, operation: { op: granola.op, args: granola.args } };
    }
    if (!request.operation) return request;
    const pending = request.items.find((item) => item.state === "pending");
    const state = pending?.state ?? request.items[0]?.state ?? "expired";
    return {
      ...request,
      question: describeOperation(request.operation),
      operation: { op: request.operation.op, args: isV2Operation(request.operation) ? request.operation.publicArgs : {} },
      items: [isCalendarOperation(request.operation)
        ? { resource: requestItemOf(request.operation), description: "Google Calendar request", reason: "Allow this one calendar request.", state, count: null }
        : isDriveOperation(request.operation)
        ? { resource: requestItemOf(request.operation), description: request.operation.op === "search" || request.operation.op === "read" ? "Google Drive request" : "Google Drive change",
          reason: "Allow this one Drive request.", state, count: null }
        : { resource: requestItemOf(request.operation), description: `${SOURCE_LABEL[sourceOf(request.operation)]} query`, reason: "Allow one response to this query.", state, count: null }],
    };
  }

  /** Current rules only. The purpose fit is unknown here, so only "deny" matters. */
  private decisions(request: PendingRequest, uris: string[]): ResourceDecision[] {
    if (request.operation) {
      if (isV2Operation(request.operation)) return uris.map((resource) => ({
        resource, kind: "ask", ruleSource: "default", reason: "query approval",
      }));
      if (!this.messagePolicy) return [];
      return this.messagePolicy.decide({
        agent: request.agent, operation: request.operation.op, purpose: request.purpose, taskId: request.task_id,
        need: describeNeed(request.operation), purposeFit: null, chats: uris,
      });
    }
    const catalog = this.source.list().filter((meta) => uris.includes(meta.uri));
    return this.policy.decide({
      agent: request.agent, question: request.question, purpose: request.purpose, taskId: request.task_id,
      resources: catalog.map((meta) => ({ resource: meta, purposeFit: null })),
    });
  }
}
