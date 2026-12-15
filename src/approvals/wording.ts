/**
 * the words that tell an agent how to ask the owner about a pending request.
 * The owner sees two choices and the items in plain words. The request ID and the purpose
 * stay between the agent and Warden: the agent passes the request ID only to approve_request.
 */
const CHOICES = "Offer exactly two choices: Allow once and Deny. " +
  "Name only the listed items, in plain words, such as a meeting title and date. " +
  "Do not show the request ID or the purpose in chat. Use the request ID only in approve_request.";

const call = (requestId?: string) => requestId
  ? `call approve_request with request_id=${requestId} and decision=allow_once or decision=deny.`
  : "call approve_request with allow_once or deny.";

/** Native mode: the agent asks with its own native question tool. */
export function nativeApprovalText(requestId?: string): string {
  return `Use your own native question tool to ask the owner. ${CHOICES} ` +
    "The choice applies to all listed items. Wait for the owner's answer to this request. " +
    `Then ${call(requestId)} A cancel means deny. Never infer approval from an earlier answer or from the task itself. ` +
    "If your native question tool is unavailable, leave this request pending and tell the owner.";
}

/** Chat mode: the agent asks the owner in its chat. */
export function chatApprovalText(): string {
  return `Ask the owner in chat. ${CHOICES} After the owner's answer, ${call()}`;
}
