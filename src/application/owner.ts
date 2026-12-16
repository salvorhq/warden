import type { AuditArgs } from "../audit.js";
import type { PendingItemRow, PendingRequest } from "../pending.js";
import type { ApprovalItem, ItemAnswer } from "../types.js";
import type { OwnerReview } from "./connector.js";

/**
 * The fields of a request that every owner summary starts with, in the order that `warden approval show` prints them.
 * A connector adds its own keys after them. The key order is part of the printed JSON, so it must not change.
 */
export function ownerBase(request: PendingRequest): Pick<PendingRequest, "id" | "agent" | "approval_mode" | "question" | "purpose" | "task_id" | "created_at" | "expires_at"> {
  const { id, agent, approval_mode, question, purpose, task_id, created_at, expires_at } = request;
  return { id, agent, approval_mode, question, purpose, task_id, created_at, expires_at };
}

/** The pending items that an owner answer covers when the request has one item for each thing: all of them, or the one that `resource` names. */
export const pendingItems = (request: PendingRequest, resource?: string): PendingItemRow[] =>
  request.items.filter((item) => item.state === "pending" && (!resource || item.resource === resource));

/** A request with ONE approval item for the whole call has exactly that item, with no count. A connector checks it before the request is stored. */
export function assertWholeRequestItem(items: ApprovalItem[], uri: string): void {
  if (items.length !== 1 || items[0]?.uri !== uri || items[0].count !== undefined) throw new Error("A query approval needs one generic item without a count.");
}

/**
 * The owner's answer to a request that has ONE approval item for the whole call (a query, a calendar call, a Drive call).
 * The owner answers the whole request. The current rules are read again when the agent calls check_request,
 * so the answer itself is recorded as given.
 */
export function wholeRequestReview(input: {
  request: PendingRequest; answer: ItemAnswer; resource: string | undefined;
  /** The one approval item. */
  item: string;
  /** For the refusal of `--resource`, such as "Google Calendar request". */
  what: string;
  question: string; source: string; args: AuditArgs;
  /** The answer for each pending item, when the current rules can change it. The default records the owner's answer as given. */
  answers?: (selected: PendingItemRow[]) => Record<string, ItemAnswer>;
}): OwnerReview {
  const { request, answer, resource, item } = input;
  if (resource && resource !== item) throw new Error(`Answer the whole ${input.what}. Omit --resource.`);
  const selected = request.items.filter((i) => i.state === "pending");
  return {
    selected,
    answers: () => input.answers?.(selected) ?? Object.fromEntries(selected.map((i) => [i.resource, answer])),
    record: (changed, answers) => {
      const allDenied = changed.every((uri) => answers[uri] === "deny");
      return {
        entry: {
          question: input.question, source: input.source, args: input.args,
          items: [{
            resource: item, rule: "query approval", decision: allDenied ? "deny" : "ask",
            approval: allDenied ? "deny" : answer, outcome: allDenied ? "denied" : "approved", delivered_count: 0,
            ...(allDenied && answer !== "deny" ? { ignored_answer: answer } : {}),
          }],
        },
        result: { changed: 1, denied: allDenied ? 1 : 0 },
      };
    },
  };
}
