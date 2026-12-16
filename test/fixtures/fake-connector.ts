import type { Connector } from "../../src/application/connector.js";
import { approved, type CallContext } from "../../src/application/context.js";
import type { Call, CallOpening, Lifecycle } from "../../src/application/lifecycle.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../../src/application/owner.js";
import { WRITE_UNRECORDED_MESSAGE } from "../../src/executions.js";
import type { RuleDecision } from "../../src/types.js";

/**
 * A connector that exists only in the tests: a small notes list with one read tool and one write tool.
 * It proves that a new connector is one module. No file under src/ names it.
 */
declare module "../../src/types.js" {
  interface ConnectorToolNames { notes_read: true; notes_add: true }
}
declare module "../../src/application/connector.js" {
  interface CheckFields { notes: string[]; added: boolean }
}

export const NOTES_ITEM = "notes:request";
export interface NotesOperation { tool: "notes_read" | "notes_add"; text: string | null }
export interface NotesResponse {
  status: "ok" | "not_available"; notes: string[]; added: boolean;
  pending: { request_id: string } | null; message: string | null;
}
export interface NotesProvider { list(): Promise<string[]>; add(text: string, sending: () => void): Promise<void> }
export interface NotesRules { decide(agent: string, tool: NotesOperation["tool"]): RuleDecision }

const EMPTY = (): NotesResponse => ({ status: "not_available", notes: [], added: false, pending: null, message: null });
const isStored = (value: unknown): value is NotesOperation =>
  !!value && typeof value === "object" && ["notes_read", "notes_add"].includes((value as { tool?: string }).tool ?? "");

export function registerNotes(lifecycle: Lifecycle, provider: NotesProvider, rules: NotesRules) {
  const connector: Connector<NotesOperation> = lifecycle.register<Connector<NotesOperation>>({
    id: "notes", source: "notes", needsPurpose: false,
    tools: [
      { name: "notes_read", handler: (ctx, input: { purpose: string }) => read(ctx, input) },
      { name: "notes_add", handler: (ctx, input: { purpose: string; text: string }) => add(ctx, input) },
    ],
    available: () => true,
    payload: { version: 1, check: (_op, items) => assertWholeRequestItem(items, NOTES_ITEM), adopt: () => null,
      read: (version, payload) => version === 1 && isStored(payload) ? payload : null },
    resume: async (ctx, requestId, answer) => ({ ...(await resume(ctx, requestId, answer)), items: [] }),
    owner: {
      summary: (request, op) => ({ ...ownerBase(request), question: op.tool, operation: { op: op.tool, args: {} }, items: request.items }),
      review: (request, op, answer, resource) => wholeRequestReview({ request, answer, resource, item: NOTES_ITEM,
        what: "notes request", question: op.tool, source: "notes", args: {} }),
    },
  });

  const run = (ctx: CallContext, opening: CallOpening, work: (call: Call) => Promise<NotesResponse>): Promise<NotesResponse> =>
    lifecycle.run(ctx, connector, opening, { work, unavailable: EMPTY,
      failure: (call) => { Object.assign(call.entry, { status: "not_available", note: "operation_failed", items: [] }); return call.fail(EMPTY()); } });

  const read = (ctx: CallContext, input: { purpose: string }) =>
    run(ctx, { tool: "notes_read", purpose: input.purpose, taskId: null }, (call) => settle(call, { tool: "notes_read", text: null }));
  const add = (ctx: CallContext, input: { purpose: string; text: string }) =>
    run(ctx, { tool: "notes_add", purpose: input.purpose, taskId: null }, (call) => settle(call, { tool: "notes_add", text: input.text }));

  const resume = (ctx: CallContext, requestId: string, answer?: "allow_once" | "deny") =>
    run(ctx, { tool: answer === undefined ? "check_request" : "approve_request", purpose: null, taskId: null }, async (call) => {
      const request = call.stored(requestId);
      const op = call.payloadOf<NotesOperation>(request);
      if (!request || !op || request.agent !== ctx.agent.id || request.approval_mode !== ctx.agent.approval_mode ||
        (answer !== undefined && (!ctx.agent.chat_approval || request.approval_mode === "owner"))) return finish(call, null, "unknown_request");
      call.adopt(request);
      Object.assign(call.entry, { purpose: request.purpose, task_id: request.task_id });
      if (answer !== undefined) {
        Object.assign(call.entry, { approval_path: "chat", weak: true });
        call.answer({ [NOTES_ITEM]: answer });
      }
      return settle(call, op);
    });

  async function settle(call: Call, op: NotesOperation): Promise<NotesResponse> {
    const decision = rules.decide(call.agent, op.tool);
    if (decision === "deny") return finish(call, op, "denied");
    if (decision === "ask" && !call.requestId) {
      if (call.path() === "none") return finish(call, op, "no_approval_path");
      call.ask({ question: op.tool, items: [{ uri: NOTES_ITEM, description: "Notes request", reason: "rule: ask" }], payload: op });
    }
    return call.exclusive(async () => {
      const viaApproval = !!call.requestId;
      const state = call.request()?.items[0]?.state;
      if (viaApproval && !approved(state ?? "")) {
        // A retry of a write reads the first result. It does not call the provider.
        const earlier = state === "delivered" && op.tool === "notes_add" ? call.started(NOTES_ITEM) : undefined;
        if (earlier) { call.receipt(earlier); return finish(call, op, "already_delivered"); }
        return finish(call, op, state === "delivered" ? "already_delivered" : state ?? "expired");
      }
      if (op.tool === "notes_read") return finish(call, op, "returned", await provider.list());
      // The write: intent, provider call, result.
      const ended = call.intent((ledger): NotesResponse | null => {
        if (rules.decide(call.agent, op.tool) === "deny") { ledger.deny([NOTES_ITEM]); return finish(call, op, "denied"); }
        const claimed = viaApproval ? ledger.claim([NOTES_ITEM]) : [];
        if (viaApproval && !claimed.length) return finish(call, op, "already_delivered");
        ledger.begin({ item: viaApproval ? NOTES_ITEM : null, claimed, resource: "notes:list", tool: op.tool,
          items: [{ resource: NOTES_ITEM, rule: "notes rule", decision: viaApproval ? "ask" : "allow", outcome: "intent" }] });
        return null;
      });
      if (ended) return ended;
      const sent = await call.send((sending) => provider.add(op.text ?? "", sending), () => false);
      return call.result(() => finish(call, op, "error" in sent ? "write_failed" : "written"), () => ({ ...EMPTY(), message: WRITE_UNRECORDED_MESSAGE }));
    });
  }

  /** The closing transaction: the rules are read again, the approval is claimed, and the entry is appended, together. */
  function finish(call: Call, op: NotesOperation | null, outcome: string, notes: string[] = []): NotesResponse {
    return call.commit(() => op ? rules.decide(call.agent, op.tool) : "deny" as const, (ledger, fresh): NotesResponse => {
      let result = outcome;
      // A current deny rule defeats a pending or approved item, on every path.
      if (op && fresh === "deny") { ledger.deny([NOTES_ITEM]); if (result !== "written" && result !== "write_failed") result = "denied"; }
      else if (result === "returned") {
        if (call.requestId) result = ledger.claim([NOTES_ITEM]).length ? "returned" : "already_delivered";
        else if (fresh !== "allow") result = "no_approval_path";
      }
      const request = ledger.request();
      const waiting = !!request?.items.some((item) => item.state === "pending" || approved(item.state));
      const delivered = result === "returned" || result === "written";
      call.entry.items = op ? [{ resource: NOTES_ITEM, rule: "notes rule", decision: fresh, outcome: result }] : [];
      if (!op) call.entry.note = result;
      call.entry.status = delivered || waiting ? "ok" : "not_available";
      return { status: call.entry.status as NotesResponse["status"], notes: result === "returned" ? notes : [], added: result === "written",
        pending: waiting && request ? { request_id: request.id } : null, message: null };
    });
  }

  return { connector, read, add, resume };
}
