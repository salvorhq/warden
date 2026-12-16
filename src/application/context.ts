import type { AgentRow } from "../agents.js";
import type { Approver } from "../types.js";

/** One tool call of one agent. The transport builds it. */
export interface CallContext {
  agent: AgentRow;
  approver: Approver;
  signal?: AbortSignal;
  isAuthorized?: () => boolean;
}

export function assertAuthorized(ctx: CallContext): void {
  if (ctx.signal?.aborted || ctx.isAuthorized?.() === false) throw new Error("The call is no longer authorized");
}

/** The approval path of this call. The agent's approval mode decides first, then the client. */
export function approvalPath(ctx: CallContext): Approver["path"] {
  if (ctx.agent.approval_mode === "owner") return "owner";
  if (ctx.agent.approval_mode === "native") return ctx.agent.chat_approval ? "chat" : "none";
  return ctx.approver.path === "chat" && !ctx.agent.chat_approval ? "none" : ctx.approver.path;
}

/** True for an approval that can still deliver. "approved_always" stays valid for old rows. No code writes it. */
export const approved = (state: string): boolean => state === "approved_once" || state === "approved_always";
export const textWithin = (value: unknown, max: number): boolean => typeof value === "string" && value.trim().length > 0 && value.length <= max;
export const intWithin = (value: unknown, max: number): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;
