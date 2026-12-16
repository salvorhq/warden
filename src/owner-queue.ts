import type { OwnerSummary } from "./application/connector.js";
import type { Lifecycle } from "./application/lifecycle.js";
import type { ItemAnswer } from "./types.js";

/**
 * Local owner authority only. This class has no MCP or HTTP endpoint.
 * It knows no connector: the lifecycle finds the connector of each request by its stored payload.
 */
export class OwnerQueue {
  constructor(private readonly lifecycle: Pick<Lifecycle, "ownerList" | "ownerShow" | "ownerDecide">) {}

  /** The waiting owner requests. Each one is in the words of its connector, with no private snapshot. */
  list(): OwnerSummary[] {
    return this.lifecycle.ownerList();
  }

  show(id: string): OwnerSummary {
    return this.lifecycle.ownerShow(id);
  }

  /** The owner's answer. A current deny rule defeats "allow_once". One "owner_decision" audit entry records it. */
  decide(id: string, answer: ItemAnswer, resource?: string): { changed: number; denied: number } {
    return this.lifecycle.ownerDecide(id, answer, resource);
  }
}
