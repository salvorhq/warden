/** What Warden stores with a Beeper request, the owner's words for it, and its public arguments. */
import type { AuditArgs } from "../audit.js";
import type { ChatRequest, OutgoingText } from "../application/connector.js";
import { hasKeys, hasOneItem, isRecord, type StoredFacts } from "../messages/stored-operation.js";
import { oneLine, quotedName } from "../text.js";
import type { BeeperOp } from "./policy.js";
import { sha256 } from "./text.js";
import { beeperChatUri, BEEPER_REQUEST_ITEM, isBeeperId, isBeeperResource } from "./uri.js";

export type BeeperTool = "beeper_list_chats" | "beeper_search_messages" | "beeper_read_messages" | "beeper_create_draft" | "beeper_send_draft" | "beeper_send_message";
declare module "../types.js" {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface ConnectorToolNames extends Record<BeeperTool, true> {}
}

export type BeeperCall =
  | { kind: "chats"; accounts: string[]; query: string | null; limit: number; cursor: string | null }
  | { kind: "search"; accounts: string[]; chat: string | null; query: string | null; after: string | null; before: string | null; limit: number; cursor: string | null }
  | { kind: "messages"; account: string; chat: string; cursor: string | null }
  /** `text` is null after the end of the request. The hash and the length stay. */
  | { kind: "draft"; account: string; chat: string; text: string | null; text_sha256: string; chars: number }
  | { kind: "send"; account: string; chat: string; text: string | null; text_sha256: string; chars: number; draft: { id: string; sha256: string } | null };

/** What a person can compare in Beeper. `participants` are without the owner. `total` counts the owner too. */
export interface ChatDetails { type: "single" | "group"; lastActivity: string | null; participants: string[]; total: number }
/** `sameName`: as in ChatRequest. */
export interface ShownChat extends ChatDetails { sameName: "distinct" | "alike" | null }
/**
 * What the owner sees about the target. Cleared with the text. `sameTitle`: the name does not tell the chat apart.
 * Then the other surfaces show the chat ID.
 * `shown`: only for the web pages, without an ID of a chat, an account or a person. No approval check reads it: the checks and the other surfaces use the rest.
 */
export interface BeeperFacts { accounts: string[]; title: string | null; sameTitle: boolean; participants: string[]; total: number; shown: { accounts: string[]; chat: ShownChat | null } }

export interface BeeperOperation {
  source: "beeper"; tool: BeeperTool; op: BeeperOp | "send";
  /** The connection, the accounts and their people that the request belongs to (bindingOf). */
  connection: string;
  call: BeeperCall;
  facts: BeeperFacts | null;
  /** A hash of the participant IDs, for a write. It also tells which of them is the owner. The owner approved these people. */
  people: string | null;
  /** The targets that a Deny rule closed when a list or a search started. They stay closed for the request, also when the owner removes the rule. */
  denied: string[];
  purposeFit: number | null;
  /** true: the request is over, and its content is cleared. */
  finished: boolean;
}

export const isWrite = (op: Pick<BeeperOperation, "op">): boolean => op.op === "create" || op.op === "send";

const TOOLS: Record<BeeperTool, { kind: BeeperCall["kind"]; op: BeeperOperation["op"]; words: string }> = {
  beeper_list_chats: { kind: "chats", op: "search", words: "List your Beeper chats." },
  beeper_search_messages: { kind: "search", op: "search", words: "Search your Beeper messages." },
  beeper_read_messages: { kind: "messages", op: "read", words: "Read messages in a Beeper chat." },
  beeper_create_draft: { kind: "draft", op: "create", words: "Write a draft in a Beeper chat." },
  beeper_send_draft: { kind: "send", op: "send", words: "Send a draft in a Beeper chat." },
  beeper_send_message: { kind: "send", op: "send", words: "Send a message in a Beeper chat." },
};
export const opOf = (tool: BeeperTool): BeeperOperation["op"] => TOOLS[tool].op;
/** The words with no name and no text in them. The request row, the audit log and a finished request use them. */
export const genericWords = (tool: BeeperTool): string => TOOLS[tool].words;
/** The need for the purpose check. It leaves Warden, so it holds no name, no search word and no text. */
export const needOf = (tool: BeeperTool): string => ({ beeper_list_chats: "the list of the owner's Beeper chats", beeper_search_messages: "a search in the owner's Beeper messages",
  beeper_read_messages: "the messages in one of the owner's Beeper chats", beeper_create_draft: "write a draft in one of the owner's Beeper chats",
  beeper_send_draft: "send a draft", beeper_send_message: "send a message" })[tool];

/** The audit holds a hash and a length of a text, and only the length of a search. */
export function argsOf({ call }: Pick<BeeperOperation, "call">): AuditArgs {
  switch (call.kind) {
    case "chats": return { accounts: call.accounts.join(", "), query_chars: call.query?.length ?? 0, limit: call.limit };
    case "search": return { accounts: call.accounts.join(", "), ...(call.chat !== null ? { chat: beeperChatUri(call.accounts[0]!, call.chat) } : {}), query_chars: call.query?.length ?? 0,
      after: call.after, before: call.before, limit: call.limit };
    case "messages": return { account: call.account, chat: beeperChatUri(call.account, call.chat) };
    case "draft": return { account: call.account, chat: beeperChatUri(call.account, call.chat), text_chars: call.chars, text_sha256: call.text_sha256 };
    case "send": return { account: call.account, chat: beeperChatUri(call.account, call.chat), text_chars: call.chars, text_sha256: call.text_sha256, ...(call.draft ? { draft_id: call.draft.id } : {}) };
  }
}

const quoted = (text: string, max = 200) => quotedName(oneLine(text, max));

/** What a list gives to the agent (BeeperChatOut). It names no person and no account, so the agent can see it before the approval. */
export const LIST_GIVES = "For each chat, the agent gets the name, IDs, network, type, participants and time of the last activity. " +
  "A participant can show as a phone number or an email address. It gets no messages.";

/** The owner's words. The first line is the title of the request. The exact text of a write comes apart (outgoingOf). */
export function summaryOf(op: BeeperOperation): string {
  const { call, facts } = op;
  if (!facts) return genericWords(op.tool);
  const where = facts.accounts.join(", ");
  const id = facts.sameTitle && "chat" in call && call.chat !== null ? call.chat : null;
  const chat = `${quoted(facts.title ?? "")}${id !== null ? ` (chat ID ${id})` : ""}`;
  switch (call.kind) {
    case "chats": return `List your Beeper chats, with participants and last activity, in ${where}${call.query ? `, with a name like ${quoted(call.query)}` : ""}.\n${LIST_GIVES}`;
    case "search": return `Search your Beeper messages for ${quoted(call.query ?? "")} in ${facts.title !== null ? `the chat ${chat}, ` : ""}${where}${call.after ? `, after ${call.after}` : ""}${call.before ? `, before ${call.before}` : ""}.`;
    case "messages": return `Read ${call.cursor ? "older" : "the newest"} messages in the Beeper chat ${chat}, ${where}.`;
    default:
      return [
        call.kind === "draft" ? `Write a draft in the Beeper chat ${quoted(facts.title ?? "")}. It is not sent.` : `Send ${call.draft ? "a draft" : "a message"} in the Beeper chat ${quoted(facts.title ?? "")}.`,
        `Account: ${where}`, ...(id !== null ? [`Chat ID: ${id}`] : []),
        `Participants (${facts.total}, with you): ${facts.participants.join(", ") || "none named"}`,
        ...(call.kind === "send" && call.draft ? ["The draft can stay in Beeper after the send. Clear it there."] : []),
      ].join("\n");
  }
}

export function outgoingOf(op: BeeperOperation): OutgoingText | undefined {
  const { call, facts } = op;
  if ((call.kind !== "draft" && call.kind !== "send") || call.text === null || !facts) return undefined;
  return { kind: call.kind, account: facts.accounts.join(", "), chat: facts.title ?? "", chat_id: facts.sameTitle ? call.chat : null, participants: facts.participants, participants_total: facts.total, text: call.text };
}

/** The same facts in parts, for the approval pages. They hold no ID of a chat. */
export function chatRequestOf({ call, facts }: BeeperOperation): ChatRequest {
  const search = call.kind === "search" ? call : null;
  const chat = facts?.shown.chat ?? null;
  const query = call.kind === "chats" || call.kind === "search" ? call.query : null;
  return { kind: call.kind, fromDraft: call.kind === "send" && call.draft !== null, accounts: facts?.shown.accounts ?? [],
    chat: facts && facts.title !== null ? quoted(facts.title || "no name") : null, details: chat && { type: chat.type, lastActivity: chat.lastActivity, sameName: chat.sameName },
    participants: chat?.participants ?? [], total: chat?.total ?? 0, query: query ? quoted(query) : null,
    after: search?.after ?? null, before: search?.before ?? null, older: call.kind === "messages" && call.cursor !== null, gives: facts && call.kind === "chats" ? LIST_GIVES : null };
}

/** The form of a client is one text. Each line of the exact text has a mark, so it cannot look like a line of Warden. */
export function promptOf(op: BeeperOperation): string {
  const outgoing = outgoingOf(op);
  return outgoing ? `${summaryOf(op)}\nExact text, each line after "| ":\n${outgoing.text.split("\n").map((line) => `| ${line}`).join("\n")}` : summaryOf(op);
}

/** The same operation without the text, the search words and the names. */
export function finishedOf(op: BeeperOperation): BeeperOperation {
  const call = op.call.kind === "chats" || op.call.kind === "search" ? { ...op.call, query: null, cursor: null }
    : op.call.kind === "messages" ? { ...op.call, cursor: null } : { ...op.call, text: null };
  return { ...op, call, facts: null, denied: [], finished: true };
}

const text = (v: unknown): v is string => typeof v === "string";
const textOrNull = (v: unknown) => v === null || text(v);
const SHA = /^[0-9a-f]{64}$/;
const sha = (v: unknown): boolean => text(v) && SHA.test(v);
const number = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const ids = (v: unknown): boolean => Array.isArray(v) && v.length > 0 && v.every(isBeeperId);

function isCall(v: unknown, finished: boolean): v is BeeperCall {
  if (!isRecord(v)) return false;
  switch (v.kind) {
    case "chats": return hasKeys(v, ["kind", "accounts", "query", "limit", "cursor"]) && ids(v.accounts) && textOrNull(v.query) && number(v.limit) && textOrNull(v.cursor);
    case "search": return hasKeys(v, ["kind", "accounts", "chat", "query", "after", "before", "limit", "cursor"]) && ids(v.accounts) && (v.chat === null || isBeeperId(v.chat)) &&
      (finished ? v.query === null : text(v.query)) && textOrNull(v.after) && textOrNull(v.before) && number(v.limit) && textOrNull(v.cursor);
    case "messages": return hasKeys(v, ["kind", "account", "chat", "cursor"]) && isBeeperId(v.account) && isBeeperId(v.chat) && textOrNull(v.cursor);
    case "draft": case "send": {
      if (!hasKeys(v, ["kind", "account", "chat", "text", "text_sha256", "chars", ...(v.kind === "send" ? ["draft"] : [])]) || !isBeeperId(v.account) || !isBeeperId(v.chat) || !sha(v.text_sha256) || !number(v.chars)) return false;
      if (v.kind === "send" && v.draft !== null && !(isRecord(v.draft) && hasKeys(v.draft, ["id", "sha256"]) && text(v.draft.id) && sha(v.draft.sha256))) return false;
      return finished ? v.text === null : text(v.text) && sha256(v.text) === v.text_sha256 && v.text.length === v.chars;
    }
    default: return false;
  }
}

const isShownChat = (v: unknown): boolean => isRecord(v) && hasKeys(v, ["type", "lastActivity", "participants", "total", "sameName"]) && (v.type === "single" || v.type === "group") &&
  textOrNull(v.lastActivity) && Array.isArray(v.participants) && v.participants.every(text) && number(v.total) && (v.sameName === null || v.sameName === "distinct" || v.sameName === "alike");
const isShown = (v: unknown): boolean => isRecord(v) && hasKeys(v, ["accounts", "chat"]) && Array.isArray(v.accounts) && v.accounts.every(text) && (v.chat === null || isShownChat(v.chat));

/** The owner approves what the pages show, so a stored operation counts only when all its parts fit each other. */
export function isStoredBeeper(v: unknown, request?: StoredFacts): v is BeeperOperation {
  if (!isRecord(v) || !hasKeys(v, ["source", "tool", "op", "connection", "call", "facts", "people", "denied", "purposeFit", "finished"]) || v.source !== "beeper" || typeof v.finished !== "boolean") return false;
  const tool = text(v.tool) && Object.hasOwn(TOOLS, v.tool) ? TOOLS[v.tool as BeeperTool] : undefined;
  if (!tool || v.op !== tool.op || !text(v.connection) || !isCall(v.call, v.finished) || v.call.kind !== tool.kind || !hasOneItem(request, BEEPER_REQUEST_ITEM)) return false;
  if (v.call.kind === "send" && (v.call.draft !== null) !== (v.tool === "beeper_send_draft")) return false;
  if ((v.op === "create" || v.op === "send") ? !sha(v.people) : v.people !== null) return false;
  if (!Array.isArray(v.denied) || !v.denied.every((d) => text(d) && isBeeperResource(d))) return false;
  if (!(v.purposeFit === null || typeof v.purposeFit === "number" && v.purposeFit >= 0 && v.purposeFit <= 1)) return false;
  if (v.finished) return v.facts === null;
  const f = v.facts;
  return isRecord(f) && hasKeys(f, ["accounts", "title", "sameTitle", "participants", "total", "shown"]) && typeof f.sameTitle === "boolean" && isShown(f.shown) && Array.isArray(f.accounts) && f.accounts.every(text) && textOrNull(f.title) && Array.isArray(f.participants) && f.participants.every(text) && number(f.total);
}
