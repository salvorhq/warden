/**
 * The complete check of a stored WhatsApp or email operation. The owner approves the public arguments, and the call later
 * runs the query with the scope. So a stored operation counts only when all of its parts say the same: the operation, the
 * query, the public arguments, the selector, the scope and the approval item. Anything else is unreadable, and the call
 * then ends before it reaches a reader. No result names the part that failed.
 */
import { intWithin, textWithin } from "../application/context.js";
import type { PendingRequest } from "../pending.js";
import { ACCOUNT_ID, parseMessageUri, parseSelector } from "./email/uri.js";
import { parseQuery } from "./query.js";
import { MAX_WINDOW_MS, parseTimeArg } from "./time.js";
import { CATEGORIES, CHAT_URI, MESSAGE_QUERY_ITEM, MESSAGE_URI, chatOfMessage, type Category, type EmailOperation, type MessageOperation } from "./types.js";

/** The parts of the stored request that the operation must fit. Absent: the request does not exist yet. */
export type StoredFacts = Pick<PendingRequest, "items" | "created_at">;
type Fields = Record<string, unknown>;

export const isRecord = (value: unknown): value is Fields => value !== null && typeof value === "object" && !Array.isArray(value);
/** True when `value` has each required key and no key outside the two lists. */
export function hasKeys(value: Fields, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value).filter((key) => value[key] !== undefined);
  return required.every((key) => keys.includes(key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}
/** An absolute UTC time in the one form that Warden stores. */
export function isStoredTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}
/** A row from before the query approval can hold an absolute time in another ISO form. A duration is not absolute. */
const isOldTime = (value: unknown): boolean => typeof value === "string" && Number.isFinite(Date.parse(value)) && parseTimeArg(value, new Date(0))?.getTime() === Date.parse(value);
/** A request for one whole call has exactly its one generic item, with no count. */
export const hasOneItem = (request: StoredFacts | undefined, uri: string): boolean =>
  request === undefined || (request.items.length === 1 && request.items[0]!.resource === uri && request.items[0]!.count === null);

const orNull = (value: unknown, check: (value: unknown) => boolean): boolean => value === null || check(value);
const text = (max: number) => (value: unknown): boolean => textWithin(value, max);
const distinct = (list: readonly unknown[]): boolean => new Set(list).size === list.length;

/** The purpose check and the chat list run between the arguments and the request. The rest is room for a clock that changes. */
const CLOCK_ROOM_MS = 3_600_000;

/**
 * The time arguments of the prompt give the stored times. An absolute time must be equal. A duration counts back from the
 * start of the call, so all durations of one call give the same start, and it is near the creation of the request.
 */
function timesFit(pairs: ReadonlyArray<readonly [raw: unknown, stored: unknown]>, created: number | null): boolean {
  let start: number | null = null;
  for (const [raw, stored] of pairs) {
    if (raw === undefined && stored === null) continue;
    if (typeof raw !== "string" || !isStoredTime(stored)) return false;
    const zero = parseTimeArg(raw, new Date(0));
    const one = parseTimeArg(raw, new Date(1));
    if (!zero || !one) return false;
    if (zero.getTime() === one.getTime()) { if (zero.toISOString() !== stored) return false; continue; }
    const at = Date.parse(stored) - zero.getTime();
    if ((start !== null && at !== start) || (created !== null && Math.abs(created - at) > CLOCK_ROOM_MS)) return false;
    start = at;
  }
  return true;
}
/** The common limits of a stored query, without its selectors. `extra`: the fields that only email has. `isTime`: the form of its times. */
function queryFits(query: Fields, extra: readonly string[], isTime = isStoredTime as (value: unknown) => boolean): boolean {
  switch (query.op) {
    case "search":
      if (!hasKeys(query, ["op", "query", "chat", "from", "since", "until", "limit", ...extra]) || !textWithin(query.query, 500) || !orNull(query.chat, text(200)) ||
        !orNull(query.from, text(200)) || !intWithin(query.limit, 50)) return false;
      try { if (!parseQuery(query.query as string).length) return false; } catch { return false; }
      break;
    case "read":
      if (!hasKeys(query, ["op", "chat", "around", "since", "until", "limit", ...extra]) || !orNull(query.chat, text(200)) || !intWithin(query.limit, 100)) return false;
      break;
    case "digest":
      return hasKeys(query, ["op", "since", "include_archived", "per_chat", ...extra]) && isTime(query.since) && typeof query.include_archived === "boolean" && intWithin(query.per_chat, 200);
    default: return false;
  }
  return orNull(query.since, isTime) && orNull(query.until, isTime) && !(query.since !== null && query.until !== null && Date.parse(query.since as string) > Date.parse(query.until as string));
}
/**
 * The arguments that the owner saw are the arguments of the query. An absent argument means its default. `later`: the request can continue an
 * earlier one, so the absolute start of its digest can be older than the longest window.
 */
function argsFit(args: unknown, query: Fields, defaults: { chat: string | null; extra: Fields }, request: StoredFacts | undefined, later = false): boolean {
  if (!isRecord(args)) return false;
  const created = request ? Date.parse(request.created_at) : null;
  const same = (key: string, absent: unknown, stored: unknown = query[key]) => (args[key] === undefined ? absent : args[key]) === stored;
  const extra = Object.keys(defaults.extra);
  if (!extra.every((key) => args[key] === undefined || args[key] === defaults.extra[key])) return false;
  if (query.op === "digest") {
    if (!hasKeys(args, ["window"], ["include_archived", "per_chat", ...extra]) || !same("include_archived", true) || !same("per_chat", 50) || !timesFit([[args.window, query.since]], created)) return false;
    if (later && args.window === query.since) return true;
    const age = created === null ? 0 : created - Date.parse(query.since as string);
    return age >= -CLOCK_ROOM_MS && age <= MAX_WINDOW_MS + CLOCK_ROOM_MS;
  }
  if (!same("chat", defaults.chat) || !timesFit([[args.since, query.since], [args.until, query.until]], created)) return false;
  return query.op === "search"
    ? hasKeys(args, ["query"], ["chat", "from", "since", "until", "limit", ...extra]) && same("query", undefined) && same("from", null) && same("limit", 20)
    : hasKeys(args, [], ["chat", "around", "since", "until", "limit", ...extra]) && same("around", null) && same("limit", 30);
}

/** The exact chat of a WhatsApp query, or null for a name and for no selector. undefined: the selectors do not fit each other. */
function exactChat(query: Fields): string | null | undefined {
  if (query.op === "digest" || (query.op === "search" && query.chat === null)) return null;
  if (typeof query.chat !== "string") return undefined;
  const named = CHAT_URI.test(query.chat) ? query.chat : null;
  if (query.op !== "read" || query.around === null) return named;
  if (typeof query.around !== "string" || !MESSAGE_URI.test(query.around)) return undefined;
  const near = chatOfMessage(query.around)!;
  return named !== null && named !== near ? undefined : near;
}
const chatsFit = (chats: readonly unknown[], exact: string | null): boolean =>
  distinct(chats) && chats.every((chat) => typeof chat === "string" && CHAT_URI.test(chat) && (exact === null || chat === exact));

/**
 * A WhatsApp operation: a query request (version 2, no source), or a row from before the query approval (no version, one
 * item for each chat). Every other connector marks its payload with a source, so this check claims no row of another one.
 */
export function isWhatsAppOperation(value: unknown, request?: StoredFacts): value is MessageOperation {
  if (!isRecord(value) || value.source !== undefined) return false;
  if (value.version === undefined) {
    const exact = queryFits(value, [], isOldTime) ? exactChat(value) : undefined;
    return exact !== undefined && (request === undefined || (request.items.length > 0 && chatsFit(request.items.map((item) => item.resource), exact)));
  }
  if (value.version !== 2 || !hasKeys(value, ["version", "op", "query", "publicArgs", "scope", "output"], ["format", "bridge_device_id"])) return false;
  const { query, scope } = value;
  if (!isRecord(query) || query.op !== value.op || !queryFits(query, []) || !Array.isArray(scope) || !hasOneItem(request, MESSAGE_QUERY_ITEM)) return false;
  const exact = exactChat(query);
  if (exact === undefined || !chatsFit(scope, exact)) return false;
  const near = query.op === "read" && query.around !== null ? exact : null;
  if (!argsFit(value.publicArgs, query, { chat: near, extra: {} }, request)) return false;
  // Only a name can fit several chats, and the answer then asks which one. The scope of a name has each chat that fits.
  const several = exact === null && query.op !== "digest" && query.chat !== null && scope.length > 1;
  return value.output === (several ? "clarify" : "messages");
}

const isIdentity = (value: unknown): boolean => isRecord(value) && hasKeys(value, ["address", "created_at"], ["generation"]) &&
  typeof value.address === "string" && typeof value.created_at === "string" && (value.generation === undefined || typeof value.generation === "string");
/** The drafts that an approval covers: at least one, each one time, and each in an account of the scope. */
const draftsFit = (value: unknown, scope: readonly unknown[]): boolean => Array.isArray(value) && value.length > 0 && value.every((one) => isRecord(one) && hasKeys(one, ["account", "draft", "proof"]) &&
  scope.includes(one.account) && typeof one.draft === "string" && one.draft.startsWith("d-") && typeof one.proof === "string") && distinct(value.map((one: Fields) => `${one.account}:${one.draft}`));

/** An email operation. Its account identities can be absent: the flow refuses such an old request with its own text. */
export function isStoredEmailOperation(value: unknown, request?: StoredFacts): value is EmailOperation {
  if (!isRecord(value) || value.version !== 2 || value.source !== "email" ||
    !hasKeys(value, ["version", "source", "op", "query", "publicArgs", "scope", "selector", "output"], ["accountIdentities", "format", "drafts"])) return false;
  const { query, scope, accountIdentities: identities, drafts } = value;
  if (!isRecord(query) || query.op !== value.op || !queryFits(query, ["accounts", "categories"]) || value.output !== "messages" || !hasOneItem(request, MESSAGE_QUERY_ITEM)) return false;
  const { accounts, categories } = query;
  if (!orNull(accounts, (list) => Array.isArray(list) && list.length === 1 && ACCOUNT_ID.test(String(list[0]))) ||
    !orNull(categories, (list) => Array.isArray(list) && list.length > 0 && distinct(list) && list.every((c) => CATEGORIES.includes(c as Category)))) return false;
  const account = accounts === null ? null : (accounts as string[])[0]!;
  if (query.op === "read") {
    if (query.chat === null && query.around === null) return false;
    const around = query.around === null ? null : typeof query.around === "string" ? parseMessageUri(query.around) : undefined;
    if (around === undefined || (query.around !== null && (!around || around.account !== account))) return false;
  }
  const selector = query.op !== "digest" && query.chat !== null ? parseSelector(query.chat as string) : null;
  if (value.selector !== (selector && selector.kind !== "name" ? selector.uri : null)) return false;
  if (!Array.isArray(scope) || !scope.length || !distinct(scope) || !scope.every((id) => typeof id === "string" && ACCOUNT_ID.test(id) && (account === null || id === account))) return false;
  if (drafts !== undefined && !draftsFit(drafts, scope)) return false;
  if (identities !== undefined && !(isRecord(identities) && Object.values(identities).every(isIdentity))) return false;
  const args = value.publicArgs;
  // A message ID names its account, so the account argument can be absent beside it.
  if (!isRecord(args) || (account !== null && args.account === undefined && !(query.op === "read" && query.around !== null)) || (categories !== null && args.categories === undefined)) return false;
  return argsFit(args, query, { chat: null, extra: { account, categories: categories === null ? null : JSON.stringify(categories) } }, request, drafts !== undefined);
}
