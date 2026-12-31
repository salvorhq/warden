import { clientOf, type AgentIdentity } from "./agent-clients.js";

/**
 * The short hold (HAR-144): how long a call that would return its pending request at once stays open for the owner's answer.
 * It is a setting of each agent, in whole seconds. 0: the call returns at once. The long wait (sync_wait_seconds) is another one.
 */
export const DEFAULT_APPROVAL_HOLD_S = 10;
/** Many clients stop a tool call after 60 seconds. */
export const MAX_APPROVAL_HOLD_S = 55;
/** The bridge of Grok Bot stops a tool call after about 15 seconds, and the answer needs time after the approval too. */
export const MAX_GROK_APPROVAL_HOLD_S = 12;

export const maxApprovalHold = (agent: AgentIdentity): number => clientOf(agent) === "grok" ? MAX_GROK_APPROVAL_HOLD_S : MAX_APPROVAL_HOLD_S;

/** A value of the owner. The message is for the owner, in the web app and in the local command. */
export class ApprovalHoldError extends Error {}
export function checkApprovalHold(agent: AgentIdentity, seconds: number): void {
  const max = maxApprovalHold(agent);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > max) throw new ApprovalHoldError(`Use a whole number from 0 to ${max} for the wait.`);
}

/** The hold in use. The limit counts here too: the client of an agent can change after the owner saved the value. */
export const approvalHoldSeconds = (agent: AgentIdentity & { approval_hold_s?: number }): number =>
  Math.min(Math.max(agent.approval_hold_s ?? DEFAULT_APPROVAL_HOLD_S, 0), maxApprovalHold(agent));
