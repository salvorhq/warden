import type { OwnerSummary } from "./application/connector.js";
import type { ApprovedBy, Lifecycle } from "./application/lifecycle.js";
import type { ItemAnswer } from "./types.js";

/**
 * Owner authority only: the local command, and the approval page of the owner web app (behind the owner session and the CSRF token).
 * This class has no MCP endpoint. An agent token cannot reach it.
 * It knows no connector: the lifecycle finds the connector of each request by its stored payload.
 */
export class OwnerQueue {
  constructor(private readonly lifecycle: Pick<Lifecycle, "ownerList" | "ownerShow" | "ownerDecide" | "ownerApproved" | "ownerWithdraw">
    & Partial<Pick<Lifecycle, "ownerDisplay">>) {}

  /** The waiting owner requests. Each one is in the words of its connector, with no private snapshot. */
  list(options?: { readOnly?: boolean }): OwnerSummary[] {
    return this.lifecycle.ownerList(options);
  }

  show(id: string): OwnerSummary {
    return this.lifecycle.ownerShow(id);
  }

  /** The names of one request, read again from its upstream for the approval page. Nothing is stored. `signal`: the deadline. */
  async display(id: string, signal?: AbortSignal): Promise<string | null> {
    return this.lifecycle.ownerDisplay ? this.lifecycle.ownerDisplay(id, signal) : null;
  }

  /** The owner's answer. A current deny rule defeats "allow_once". One "owner_decision" audit entry records it. */
  decide(id: string, answer: ItemAnswer, resource?: string, by?: ApprovedBy): { changed: number; denied: number } {
    return this.lifecycle.ownerDecide(id, answer, resource, by);
  }

  /** The approved owner requests that were not delivered yet. The owner can withdraw each one. */
  approved(): OwnerSummary[] {
    return this.lifecycle.ownerApproved();
  }

  /**
   * The owner withdraws an approval before the delivery. The approved items become denied. One "owner_decision" audit
   * entry with the status "approval_withdrawn" records it. It refuses when the delivery already happened or started,
   * and when the approved items are not the ones of `version` (withdrawalVersion).
   */
  withdraw(id: string, resource?: string, by?: ApprovedBy, version?: string): { changed: number } {
    return this.lifecycle.ownerWithdraw(id, resource, by, version);
  }
}
