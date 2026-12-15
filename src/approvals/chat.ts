import type { ApprovalPrompt, ApprovalResult, Approver } from "../types.js";

/** Spec §9.4: the owner answers in the agent's own chat; the agent calls approve_request. */
export class ChatApprover implements Approver {
  readonly path = "chat" as const;
  async request(_prompt: ApprovalPrompt): Promise<ApprovalResult> {
    return { kind: "pending" };
  }
}

/** No elicitation and no chat approval: items that need approval are denied (spec §9.4 step 1). */
export class NoApprover implements Approver {
  readonly path = "none" as const;
  async request(_prompt: ApprovalPrompt): Promise<ApprovalResult> {
    return { kind: "pending" };
  }
}
