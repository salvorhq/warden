/** The fixed refusals of an answer that has a response limit: a hosted context with a WhatsApp bridge. */
import type { PendingInfo } from "../types.js";
import type { MessageResponse, SourceName } from "./types.js";

export const BRIDGE_UNAVAILABLE = "WhatsApp is unavailable. Try again when the bridge is online.";
export const RESULT_TOO_LARGE = "The result is too large. Use a smaller time range or limit.";

const refusal = (source: SourceName, message: string): MessageResponse => ({ status: "not_available", source, untrusted: true, chats: [], pending: null, message });
/** The answer in place of one that is over the limit. */
export const tooLargeRefusal = (source: SourceName): MessageResponse => refusal(source, RESULT_TOO_LARGE);
/** The room that each refusal of one source needs: the one with the longest fixed text. */
export const longestRefusal = (source: SourceName): MessageResponse =>
  refusal(source, BRIDGE_UNAVAILABLE.length > RESULT_TOO_LARGE.length ? BRIDGE_UNAVAILABLE : RESULT_TOO_LARGE);
/** The shortest form of a request that stays: its ID and what to do with it. No query, no purpose and no link. check_request gives the rest. */
export const compactPending = ({ request_id, expires_at, items }: Omit<PendingInfo, "message">): PendingInfo =>
  ({ request_id, expires_at, items, message: "Call check_request with this request ID." });
/**
 * A refusal with the request that stays: in full when that fits, else in the compact form. The ID never gives way, because
 * a call checks the room for the compact form (longestRefusal with compactPending) before it makes or resumes a request.
 */
export function namedRefusal(refusal: MessageResponse, pending: PendingInfo | null, fits: (response: MessageResponse) => boolean): MessageResponse {
  if (!pending) return refusal;
  const full = { ...refusal, pending };
  return fits(full) ? full : { ...refusal, pending: compactPending(pending) };
}
