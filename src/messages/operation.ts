import { EMAIL_MESSAGE_URI, parseSelector } from "./email/uri.js";
import { CHAT_URI, MESSAGE_URI, isCalendarOperation, isDriveOperation, isQueryOperation, isEmailOperation, isV2Operation, SOURCE_LABEL, sourceOf, type AuditArgs, type StoredOperation } from "./types.js";

/** Jev gets the need and purpose, never chat metadata. */
export function describeNeed(operation: StoredOperation): string {
  if (isCalendarOperation(operation) || isDriveOperation(operation)) return operation.need;
  const op = isV2Operation(operation) ? operation.query : operation;
  if (op.op === "search") return op.query;
  if (op.op === "digest") return isEmailOperation(operation)
    ? `email threads active since ${op.since}, with older permitted context` : `all new messages since ${op.since}`;
  if (op.around) return isEmailOperation(operation) ? "the messages in one email thread" : "the messages before and after one message in one conversation";
  if (op.since || op.until) return `the messages in one conversation from ${op.since ?? "the start"} to ${op.until ?? "now"}`;
  return "the most recent messages in one conversation";
}

/** the query approval also covers the attachments of the returned messages. The prompt cannot list them, because Warden reads no message before approval. */
export const ATTACHMENT_NOTE = "Includes the attachments of returned messages";

/** Only use this for a chat ID, never a name, purpose or query. */
export function plainChat(uri: string): string {
  return uri.replace(/^whatsapp:\/\//, "").replace(/^email:\/\/addr\//, "").replace(/^email:\/\/domain\//, "@");
}

export function clientArgument(key: string, value: unknown, email: boolean): unknown {
  if (typeof value !== "string") return value;
  if (key === "chat" && (email ? parseSelector(value).kind !== "name" : CHAT_URI.test(value))) return plainChat(value);
  if (key === "around" && (email ? EMAIL_MESSAGE_URI : MESSAGE_URI).test(value)) return value.slice(value.indexOf("://") + 3);
  return value;
}

const DRAFT_WARNING = /^(Warden couldn't verify whether (?:this draft is a reply or a forward|these \d+ drafts are replies or forwards)\. Approving lets the agent read (?:the draft|these drafts) anyway\.)\s+/;
/** Why Warden asks about drafts that it cannot check. null: the request is not about such a draft. It has no content of a draft. */
export function draftWarning(op: StoredOperation): string | null {
  const count = isV2Operation(op) && isEmailOperation(op) ? op.drafts?.length ?? 0 : 0;
  if (!count) return null;
  return count === 1 ? "Warden couldn't verify whether this draft is a reply or a forward. Approving lets the agent read the draft anyway."
    : `Warden couldn't verify whether these ${count} drafts are replies or forwards. Approving lets the agent read these drafts anyway.`;
}
/** The two parts of describeOperation: the warning and the query. A caller can join the lines with a space. No argument of the agent comes before the query. */
export function splitDraftWarning(summary: string): { warning: string | null; query: string } {
  const found = DRAFT_WARNING.exec(summary);
  return { warning: found?.[1] ?? null, query: found ? summary.slice(found[0].length) : summary };
}

/** Only caller arguments may enter a public approval summary. Legacy rows have no proven public arguments. A draft warning is the first line. */
export function describeOperation(op: StoredOperation, display: "original" | "client" = "original"): string {
  if (isCalendarOperation(op) || isDriveOperation(op)) return op.summary;
  const head = `${op.op} ${SOURCE_LABEL[sourceOf(op)]} messages`;
  if (!isV2Operation(op)) return head;
  const args = Object.entries(op.publicArgs).map(([key, value]) => {
    const shown = display === "client" ? clientArgument(key, value, isEmailOperation(op)) : value;
    return `${key}=${JSON.stringify(shown)}`;
  });
  const context = isEmailOperation(op) && !(op.query.op === "read" && op.query.around)
    ? ["Includes older permitted context from selected email threads"] : [];
  const warning = draftWarning(op);
  return (warning ? `${warning}\n` : "") + [head, ...args, ...context, ATTACHMENT_NOTE].join("; ");
}

/** Audit arguments exclude chat names and withhold message URIs until authorized delivery. */
export function auditArgsOf(operation: StoredOperation): AuditArgs {
  if (isCalendarOperation(operation) || isDriveOperation(operation)) return operation.publicArgs;
  if (isEmailOperation(operation)) return { ...operation.publicArgs, around: operation.query.op === "read" && operation.query.around ? "withheld" : null };
  const op = isQueryOperation(operation) ? operation.query : operation;
  const chat = op.op !== "digest" && op.chat && CHAT_URI.test(op.chat) ? op.chat : null;
  if (op.op === "search") return { query: op.query, chat, from: op.from, since: op.since, until: op.until, limit: op.limit };
  if (op.op === "read") return { chat, around: op.around ? "withheld" : null, since: op.since, until: op.until, limit: op.limit };
  return { since: op.since, include_archived: op.include_archived, per_chat: op.per_chat };
}
