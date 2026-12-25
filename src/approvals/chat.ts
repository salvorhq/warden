import type { ApprovalPrompt, ApprovalResult, Approver } from "../types.js";

/** Spec §9.4: the owner answers in the agent's own chat; the agent calls approve_request. */
export class ChatApprover implements Approver {
  readonly path = "chat" as const;
  async request(_prompt: ApprovalPrompt): Promise<ApprovalResult> {
    return { kind: "pending" };
  }
}

/** The client shows no form and the agent has no chat approval. The request waits in the owner's queue. */
export class NoApprover implements Approver {
  readonly path = "none" as const;
  async request(_prompt: ApprovalPrompt): Promise<ApprovalResult> {
    return { kind: "pending" };
  }
}
