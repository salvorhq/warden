import type { CheckResponse } from "./application/connector.js";
import { approvalPath, assertAuthorized, type CallContext } from "./application/context.js";
import type { WardenResponse } from "./types.js";

export { approvalPath, assertAuthorized, type CallContext, type CheckResponse };

interface Dependencies {
  /** The vault tools. */
  vault: {
    ask(ctx: CallContext, input: { question: string; purpose: string; task_id?: string | null }): Promise<WardenResponse>;
    requestData(ctx: CallContext, input: { resource: string; purpose: string; task_id?: string | null }): Promise<WardenResponse>;
  };
  /** The shared lifecycle. It finds the connector of a stored request and resumes the request there. */
  lifecycle: { resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<unknown> };
}

/**
 * The four base tools of Warden. `ask` and `request_data` read the vault. `check_request` and `approve_request` continue a
 * stored request of any connector: the lifecycle routes by the stored payload, so this class knows no connector.
 */
export class Warden {
  constructor(private readonly deps: Dependencies) {}

  ask(ctx: CallContext, input: { question: string; purpose: string; task_id?: string | null }): Promise<WardenResponse> {
    return this.deps.vault.ask(ctx, input);
  }

  requestData(ctx: CallContext, input: { resource: string; purpose: string; task_id?: string | null }): Promise<WardenResponse> {
    return this.deps.vault.requestData(ctx, input);
  }

  /** The answer has the check_request shape. A connector can add its own fields to it. */
  async checkRequest(ctx: CallContext, requestId: string): Promise<CheckResponse> {
    return await this.deps.lifecycle.resume(ctx, requestId) as CheckResponse;
  }

  async approveRequest(ctx: CallContext, requestId: string, decision: "allow_once" | "deny"): Promise<CheckResponse> {
    return await this.deps.lifecycle.resume(ctx, requestId, decision) as CheckResponse;
  }
}
