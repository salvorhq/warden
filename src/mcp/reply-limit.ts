/**
 * The response limit of WhatsApp for a whole MCP request (hosted with a bridge). The flows measure each answer that they
 * make. This file covers the answers that no flow makes: arguments that the SDK refuses, an ID that names no request or no
 * file, and a request of a device that is gone. The transport applies it to the raw message, before any other step.
 */
import { BRIDGE_LIMITS } from "../bridge/protocol.js";
import { longestRefusal } from "../messages/reply-limit.js";
import { mergeResponses } from "../messages/router.js";
import type { SourceName } from "../messages/types.js";
import type { AnyTenantContext as App } from "../tenant-context.js";
import { selectorOf } from "./messages.js";
import { mcpResponseBytes, toolReply } from "./reply.js";

/** The text in place of an answer that is over the limit and that no flow made, such as a long list of invalid arguments. */
const ANSWER_TOO_LARGE = "The answer is too large. Check the arguments of the call.";

/**
 * The most bytes of the answer to one tools/call, or undefined for a call with no limit: every call without a bridge, each
 * call of another connector and each call that only Gmail answers. `params` is not validated. An ID that names nothing of
 * this agent has the limit, because it can be an ID of WhatsApp.
 */
export async function whatsappReplyLimit(app: Pick<App, "messages" | "attachments" | "lifecycle">, agent: string, params: unknown): Promise<number | undefined> {
  if (!await app.messages.limited({ source: "whatsapp" })) return undefined;
  const { name, arguments: given } = (params ?? {}) as { name?: unknown; arguments?: unknown };
  const args = (given !== null && typeof given === "object" ? given : {}) as Record<string, unknown>;
  switch (name) {
    case "get_attachment": return app.attachments.replyLimitOf(args.id, agent);
    case "check_request":
    case "approve_request": {
      const connector = app.lifecycle.connectorIdOf(args.request_id, agent);
      return connector === undefined || connector === "whatsapp" ? BRIDGE_LIMITS.maxMcpResponseBytes : undefined;
    }
    case "search_messages":
    case "get_messages":
    case "message_digest": {
      const source: SourceName | undefined = args.source === "whatsapp" || args.source === "email" ? args.source : undefined;
      const selector = name === "message_digest" ? undefined : selectorOf(args, name === "get_messages");
      return await app.messages.limited(source ? { source } : {}, selector) ? BRIDGE_LIMITS.maxMcpResponseBytes : undefined;
    }
    default: return undefined;
  }
}

/** The room that every refusal of a limited call needs: the refusals of both sources in one check_request answer. */
export function refusalBytes(requestId: string | number): number {
  return mcpResponseBytes(toolReply({ ...mergeResponses([longestRefusal("whatsapp"), longestRefusal("email")]), items: [] }), requestId);
}

/** The body of the answer, or the fixed error when the body is over the limit. The body then holds no delivery: the flows measured theirs. */
export function limitedBody(body: string, limit: number, requestId: string | number): string {
  return new TextEncoder().encode(body).length <= limit ? body
    : JSON.stringify({ jsonrpc: "2.0", id: requestId, result: { content: [{ type: "text", text: ANSWER_TOO_LARGE }], isError: true } });
}
