import type { AgentRow } from "../agents.js";
import type { Approver } from "../types.js";

/** One tool call of one agent. The transport builds it. */
export interface CallContext {
  agent: AgentRow;
  approver: Approver;
  signal?: AbortSignal;
  /** false: the transport cannot keep a call open for the owner's answer, such as one stateless HTTP request. */
  hold?: boolean;
  /**
   * The start of a call that asks several sources in turn, in milliseconds on the clock of the lifecycle. All sources then share
   * one sync_wait_seconds. Absent: the call asks one source.
   */
  startedAt?: number;
  isAuthorized?: () => boolean;
}

export function assertAuthorized(ctx: CallContext): void {
  if (ctx.signal?.aborted || ctx.isAuthorized?.() === false) throw new Error("The call is no longer authorized");
}

/**
 * The approval path of this call. Every request is in the owner's queue, so a path always exists. The client adds a form when it
 * supports forms. Without a form, an agent with chat approval (an explicit choice of the owner) asks in its chat.
 */
export function approvalPath(ctx: CallContext): "elicitation" | "chat" | "owner" {
  if (ctx.approver.path === "elicitation") return "elicitation";
  return ctx.approver.path === "chat" && ctx.agent.chat_approval ? "chat" : "owner";
}

/** True for an approval that can still deliver. "approved_always" stays valid for old rows. No code writes it. */
export const approved = (state: string): boolean => state === "approved_once" || state === "approved_always";
export const textWithin = (value: unknown, max: number): boolean => typeof value === "string" && value.trim().length > 0 && value.length <= max;
export const intWithin = (value: unknown, max: number): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;
