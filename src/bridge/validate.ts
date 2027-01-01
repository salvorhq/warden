/**
 * The validators of the bridge protocol. Both sides use them: Hosted Warden for the messages of the Mac, and the Mac for
 * the messages of Hosted Warden. Each one checks an exact form: an unknown field, a wrong type or a value outside the
 * request fails. Each failure is a BridgeError with a fixed code, so no part of a bad message reaches a log or a reply.
 */
import { z } from "zod";
import { checkText } from "../beeper/check-text.js";
import { isBeeperId, parseBeeperChat } from "../beeper/uri.js";
import { isSupportedMedia, mediaType, safeWhatsAppName } from "../attachments.js";
import { normalize } from "../messages/query.js";
import { parseTimeArg } from "../messages/time.js";
import { CHAT_URI, chatOfMessage, MESSAGE_URI } from "../messages/types.js";
import {
  BRIDGE_ERRORS, BRIDGE_LIMITS, BRIDGE_TIMEOUTS, BridgeError,
  type BridgeErrorCode, type HelloAckMessage, type HelloMessage, type NegotiatedLimits, type PingMessage, type PongMessage, type ProviderCapability, type RpcErrorBody, type RpcRequest,
} from "./protocol.js";
import {
  BEEPER_CAPABILITY, BEEPER_LIMITS, BEEPER_TOOL_OPERATIONS, BEEPER_WRITE_CAPABILITY, beeperWriteContentHash, isBeeperWrite, participantsHash,
  type BeeperChatRef, type BeeperDraftReceipt, type BeeperMessage, type BeeperOperation, type BeeperResults, type BeeperSent, type BeeperTool, type BeeperWriteOperation,
} from "./beeper-contract.js";
import {
  WHATSAPP_CAPABILITY, WHATSAPP_LIMITS, WHATSAPP_TOOL_OPERATIONS,
  type WhatsAppOperation, type WhatsAppResults, type WhatsAppTool, type WireAttachment,
} from "./whatsapp-contract.js";

/* ---------- Frames ---------- */

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The text of one WebSocket message. A binary message, invalid UTF-8 or a message over the limit fails. */
export function decodeFrame(data: string | ArrayBuffer | Uint8Array, isBinary: boolean, maxBytes: number = BRIDGE_LIMITS.maxMessageBytes): string {
  if (isBinary) throw new BridgeError("PROTOCOL_ERROR");
  if ((typeof data === "string" ? utf8Bytes(data) : data.byteLength) > maxBytes) throw new BridgeError("PAYLOAD_TOO_LARGE");
  if (typeof data === "string") return data;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); }
  catch { throw new BridgeError("PROTOCOL_ERROR"); }
}

/** One message as JSON text. A message over the limit fails. It is never cut. */
export function encodeMessage(message: object, maxBytes: number = BRIDGE_LIMITS.maxMessageBytes): string {
  const text = JSON.stringify(message);
  if (utf8Bytes(text) > maxBytes) throw new BridgeError("PAYLOAD_TOO_LARGE");
  return text;
}

/** The parsed message with the version of this protocol. The caller checks the rest. */
function envelope(text: string): Record<string, unknown> & { type: string } {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new BridgeError("PROTOCOL_ERROR"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BridgeError("PROTOCOL_ERROR");
  const message = value as Record<string, unknown>;
  if (typeof message["v"] !== "number") throw new BridgeError("PROTOCOL_ERROR");
  if (message["v"] !== 1) throw new BridgeError("UNSUPPORTED_VERSION");
  if (typeof message["type"] !== "string") throw new BridgeError("PROTOCOL_ERROR");
  return message as Record<string, unknown> & { type: string };
}

function check<T>(schema: z.ZodType<T>, value: unknown, code: BridgeErrorCode): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new BridgeError(code);
  return result.data;
}

/* ---------- Identifiers ---------- */

const TOKEN = /^wdb_(t_[a-z2-7]{26})\.([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;
export const TENANT_ID = /^t_[a-z2-7]{26}$/;
/** A device ID, a connection ID and a correlation ID: 16 random bytes in lowercase hexadecimal. */
export const BRIDGE_ID = /^[0-9a-f]{32}$/;

/** The routing parts of a device token, or null. The IDs prove nothing until the server checks the token. */
export function parseBridgeToken(token: unknown): { tenantId: string; deviceId: string } | null {
  const match = typeof token === "string" ? TOKEN.exec(token) : null;
  return match ? { tenantId: match[1]!, deviceId: match[2]! } : null;
}

// Control characters, line separators and the characters that change the text direction.
const UNSAFE_LABEL = /[\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
export function validDeviceLabel(label: unknown): label is string {
  return typeof label === "string" && label.trim().length > 0 && label.length <= BRIDGE_LIMITS.maxLabelChars && label.isWellFormed() && !UNSAFE_LABEL.test(label);
}

/* ---------- Handshake and heartbeat ---------- */

const unique = (values: readonly string[]) => new Set(values).size === values.length;
const name = z.string().min(1).max(64);
const capabilitySchema = z.strictObject({
  provider: name, version: z.number().int().positive(), readOnly: z.boolean(), tools: z.array(name).min(1).max(BRIDGE_LIMITS.maxTools).refine(unique),
  connection: z.string().regex(BRIDGE_ID).optional(),
});
const helloSchema = z.strictObject({
  v: z.literal(1), type: z.literal("hello"), bridgeVersion: z.string().regex(/^[0-9A-Za-z.+-]{1,64}$/), deviceLabel: z.string().refine(validDeviceLabel),
  mode: z.enum(["pair", "start"]), capabilities: z.array(z.unknown()),
});
/** Room in one message for all of an attachment result except its base64 data: the envelope, the name and the type. */
const ATTACHMENT_FRAME_BYTES = 2_048;
/** A request and the largest attachment each fit one message, and the heartbeat is faster than the dead peer check. */
const compatible = (l: NegotiatedLimits) => l.deadPeerMs > l.heartbeatMs && l.maxRequestBytes <= l.maxMessageBytes
  && 4 * Math.ceil(l.maxAttachmentBytes / 3) + ATTACHMENT_FRAME_BYTES <= l.maxMessageBytes;
const upTo = (max: number, min = 1) => z.number().int().min(min).max(max);
const ackSchema = z.strictObject({
  v: z.literal(1), type: z.literal("hello_ack"), tenantId: z.string().regex(TENANT_ID), deviceId: z.string().regex(BRIDGE_ID), connectionId: z.string().regex(BRIDGE_ID),
  // The server can lower a limit, but not below the shortest request. It can never raise one.
  limits: z.strictObject({
    maxMessageBytes: upTo(BRIDGE_LIMITS.maxMessageBytes), maxRequestBytes: upTo(BRIDGE_LIMITS.maxRequestBytes, BRIDGE_LIMITS.minRequestBytes), maxAttachmentBytes: upTo(BRIDGE_LIMITS.maxAttachmentBytes),
    maxInflight: upTo(BRIDGE_LIMITS.maxInflight), heartbeatMs: upTo(BRIDGE_LIMITS.heartbeatMs, 1_000), deadPeerMs: upTo(BRIDGE_LIMITS.deadPeerMs, 1_000),
  }).refine(compatible),
});

/** Every capability that this version knows. An earlier Mac knows only beeper/2, so a server names both versions of Beeper. */
const CAPABILITIES: readonly ProviderCapability[] = Object.freeze([WHATSAPP_CAPABILITY, BEEPER_CAPABILITY, BEEPER_WRITE_CAPABILITY]);
/** The value of BRIDGE_PROVIDERS_HEADER for a server that accepts all of them. */
export const BRIDGE_PROVIDERS: string = CAPABILITIES.map((c) => `${c.provider}/${c.version}`).join(",");

/**
 * What the Mac announces in hello. `offer`: the value of BRIDGE_PROVIDERS_HEADER. A server from before the header refuses a hello
 * with any other provider than WhatsApp, so WhatsApp needs no offer and each other provider does. An empty list tells the server
 * that the Mac serves nothing now. Only a server that names a version of Beeper accepts it. null: the Mac sends no hello.
 * A Mac that has the Beeper writes announces the read-only version to a server that names only that one.
 */
export function announcedCapabilities(available: readonly ProviderCapability[], offer: unknown): ProviderCapability[] | null {
  const offered = new Set(typeof offer === "string" ? offer.split(",").map((part) => part.trim()) : []);
  const accepts = (c: ProviderCapability) => offered.has(`${c.provider}/${c.version}`);
  const list = available.flatMap((c): ProviderCapability[] => c.provider === WHATSAPP_CAPABILITY.provider || accepts(c) ? [c]
    : c.provider === BEEPER_WRITE_CAPABILITY.provider && c.version === BEEPER_WRITE_CAPABILITY.version && accepts(BEEPER_CAPABILITY) ? [{ ...BEEPER_CAPABILITY, connection: c.connection }] : []);
  return list.length || accepts(BEEPER_CAPABILITY) || accepts(BEEPER_WRITE_CAPABILITY) ? list : null;
}

/** Only the capabilities that this version knows, each one complete. The list can be empty. Only Beeper has a connection, and always. An unknown provider, version or tool fails. */
export function parseCapabilities(value: unknown): ProviderCapability[] {
  const list = check(z.array(capabilitySchema).max(BRIDGE_LIMITS.maxProviders).refine((all) => unique(all.map((c) => c.provider))), value, "PROTOCOL_ERROR");
  for (const c of list) {
    const known = CAPABILITIES.find((k) => k.provider === c.provider && k.version === c.version);
    if (!known || c.readOnly !== known.readOnly || c.tools.length !== known.tools.length || !known.tools.every((tool) => c.tools.includes(tool))
      || (c.connection !== undefined) !== (c.provider === BEEPER_CAPABILITY.provider)) throw new BridgeError("PROTOCOL_ERROR");
  }
  return list;
}

/** A response of the Mac before the check of its result. validateWhatsAppResult and validateBeeperResult check the result against the request. */
export type ResponseEnvelope = { id: string } & ({ ok: true; result: unknown } | { ok: false; error: RpcErrorBody });

const errorSchema = z.strictObject({ code: z.string().refine((code): code is BridgeErrorCode => Object.hasOwn(BRIDGE_ERRORS, code)), retryable: z.boolean() })
  .refine((error) => error.retryable === BRIDGE_ERRORS[error.code]);
const responseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ v: z.literal(1), type: z.literal("rpc_response"), id: z.string().regex(BRIDGE_ID), ok: z.literal(true), result: z.unknown() }),
  z.strictObject({ v: z.literal(1), type: z.literal("rpc_response"), id: z.string().regex(BRIDGE_ID), ok: z.literal(false), error: errorSchema }),
]);

/** A message that the Mac sent. */
export function parseClientMessage(text: string): HelloMessage | PingMessage | { type: "rpc_response"; response: ResponseEnvelope } {
  const message = envelope(text);
  switch (message.type) {
    case "ping": check(z.strictObject({ v: z.literal(1), type: z.literal("ping") }), message, "PROTOCOL_ERROR"); return { v: 1, type: "ping" };
    case "hello": {
      if (utf8Bytes(text) > BRIDGE_LIMITS.maxHandshakeBytes) throw new BridgeError("PAYLOAD_TOO_LARGE");
      const hello = check(helloSchema, message, "PROTOCOL_ERROR");
      return { ...hello, capabilities: parseCapabilities(hello.capabilities) };
    }
    case "rpc_response": {
      const response = check(responseSchema, message, "PROTOCOL_ERROR");
      // "result" can hold any value for the schema, so an absent one needs its own check.
      if (response.ok && !Object.hasOwn(message, "result")) throw new BridgeError("PROTOCOL_ERROR");
      return { type: "rpc_response", response: response.ok ? { id: response.id, ok: true, result: response.result } : { id: response.id, ok: false, error: response.error } };
    }
    default: throw new BridgeError("PROTOCOL_ERROR");
  }
}

/** A request before the check of its operation. parseOperation gives FORBIDDEN_OPERATION or INVALID_REQUEST, which the Mac answers. */
export interface RequestEnvelope { id: string; provider: string; tool: string; args: Record<string, unknown>; deadlineMs: number }
const requestSchema = z.strictObject({
  v: z.literal(1), type: z.literal("rpc_request"), id: z.string().regex(BRIDGE_ID), provider: name, tool: name, args: z.record(z.string(), z.unknown()),
  deadlineMs: z.number().int().positive(),
});

/** A message that Hosted Warden sent. `limits`: the limits of the handshake, when it is done. */
export function parseServerMessage(text: string, limits: Pick<NegotiatedLimits, "maxRequestBytes"> = BRIDGE_LIMITS): HelloAckMessage | PongMessage | { type: "rpc_request"; request: RequestEnvelope } {
  const message = envelope(text);
  switch (message.type) {
    case "pong": check(z.strictObject({ v: z.literal(1), type: z.literal("pong") }), message, "PROTOCOL_ERROR"); return { v: 1, type: "pong" };
    case "hello_ack":
      if (utf8Bytes(text) > BRIDGE_LIMITS.maxHandshakeBytes) throw new BridgeError("PAYLOAD_TOO_LARGE");
      return check(ackSchema, message, "PROTOCOL_ERROR");
    case "rpc_request": {
      if (utf8Bytes(text) > limits.maxRequestBytes) throw new BridgeError("PAYLOAD_TOO_LARGE");
      const { id, provider, tool, args, deadlineMs } = check(requestSchema, message, "PROTOCOL_ERROR");
      return { type: "rpc_request", request: { id, provider, tool, args, deadlineMs } };
    }
    default: throw new BridgeError("PROTOCOL_ERROR");
  }
}

/* ---------- WhatsApp operations ---------- */

const EPOCH = 0;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const time = z.string().refine((value) => UTC_TIME.test(value) && parseTimeArg(value, new Date(EPOCH)) !== null);
const chatUri = z.string().regex(CHAT_URI);
const chats = z.array(chatUri).max(WHATSAPP_LIMITS.maxChats).refine(unique);
const ordered = (range: { since?: string | undefined; until?: string | undefined }) => !range.since || !range.until || Date.parse(range.since) <= Date.parse(range.until);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** The same count as the reader: the normalized terms with one space between them. */
const terms = z.array(z.string().min(1).max(WHATSAPP_LIMITS.maxTermChars).refine((term) => normalize(term).trim() === term)).min(1).max(WHATSAPP_LIMITS.maxTerms)
  .refine((all) => unique(all) && all.join(" ").length <= WHATSAPP_LIMITS.maxTermChars);

const operationSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("listChats"), includeArchived: z.boolean() }),
  z.strictObject({ op: z.literal("search"), filter: z.strictObject({ terms, chats, from: z.string().max(WHATSAPP_LIMITS.maxFromChars).refine((v) => v.trim().length > 0).optional(),
    since: time.optional(), until: time.optional(), limit: positive.max(WHATSAPP_LIMITS.maxSearch) }).refine(ordered) }),
  z.strictObject({ op: z.literal("read"), chat: chatUri, range: z.strictObject({ around: z.string().regex(MESSAGE_URI).optional(), since: time.optional(), until: time.optional(),
    limit: positive.max(WHATSAPP_LIMITS.maxRead) }).refine(ordered) }).refine((args) => args.range.around === undefined || chatOfMessage(args.range.around) === args.chat),
  z.strictObject({ op: z.literal("since"), time, includeArchived: z.boolean(), perChat: positive.max(WHATSAPP_LIMITS.maxPerChat), chats }),
  z.strictObject({ op: z.literal("attachment"), message: z.string().regex(MESSAGE_URI), item: positive, maxBytes: positive.max(BRIDGE_LIMITS.maxAttachmentBytes), format: z.literal("text").optional() }),
]);

/** A read-only WhatsApp tool with one of its own operations and valid arguments. The static lists decide first, then the arguments. */
export function parseOperation(provider: string, tool: string, args: unknown): { tool: WhatsAppTool; args: WhatsAppOperation } {
  if (provider !== WHATSAPP_CAPABILITY.provider || !Object.hasOwn(WHATSAPP_TOOL_OPERATIONS, tool)) throw new BridgeError("FORBIDDEN_OPERATION");
  const op = args && typeof args === "object" ? (args as { op?: unknown }).op : undefined;
  const allowed: readonly string[] = WHATSAPP_TOOL_OPERATIONS[tool as WhatsAppTool];
  if (typeof op !== "string" || !allowed.includes(op)) throw new BridgeError("FORBIDDEN_OPERATION");
  return { tool: tool as WhatsAppTool, args: check(operationSchema, args, "INVALID_REQUEST") as WhatsAppOperation };
}

/** The longest time of one operation. A text request can be an audio file, and only the Mac knows its type. */
export function maxDurationMs(args: WhatsAppOperation | BeeperOperation): number {
  return args.op === "attachment" && args.format === "text" ? BRIDGE_TIMEOUTS.audioMs : BRIDGE_TIMEOUTS.rpcMs;
}

/** The time that remains, by the clock of the caller. An expired deadline and one that is too far away fail. */
export function remainingMs(args: WhatsAppOperation | BeeperOperation, deadlineMs: number, now: number): number {
  const max = maxDurationMs(args);
  const left = deadlineMs - now;
  if (left <= 0) throw new BridgeError("DEADLINE_EXCEEDED");
  if (left > max + BRIDGE_LIMITS.deadlineSkewMs) throw new BridgeError("INVALID_REQUEST");
  return Math.min(left, max);
}

/** A checked request as JSON text, for Hosted Warden. */
export function encodeRequest(request: Omit<RpcRequest, "v" | "type">): string {
  if (!BRIDGE_ID.test(request.id)) throw new BridgeError("INVALID_REQUEST");
  const { tool, args } = request.provider === "beeper" ? parseBeeperOperation(request.tool, request.args) : parseOperation(request.provider, request.tool, request.args);
  return encodeMessage({ v: 1, type: "rpc_request", id: request.id, provider: request.provider, tool, args, deadlineMs: request.deadlineMs }, BRIDGE_LIMITS.maxRequestBytes);
}

/* ---------- WhatsApp results ---------- */

const chatSchema = z.strictObject({ uri: chatUri, name: z.string(), kind: z.enum(["person", "group"]), archived: z.boolean(), lastMessageAt: time.nullable() });
const count = z.number().int().nonnegative();
const messageSchema = z.strictObject({
  uri: z.string().regex(MESSAGE_URI), chat: chatUri, from: z.string(), at: time, text: z.string(),
  attachments: z.array(z.strictObject({ item: positive, name: z.string(), type: z.string(), size: count.nullable() })).optional(),
}).refine((m) => chatOfMessage(m.uri) === m.chat);
const digestSchema = z.strictObject({ chat: chatSchema, count, firstAt: time, lastAt: time, messages: z.array(messageSchema) })
  .refine((entry) => entry.count >= entry.messages.length && Date.parse(entry.firstAt) <= Date.parse(entry.lastAt) && entry.messages.every((m) => m.chat === entry.chat.uri));

/** The number of bytes of canonical base64, or null when the text is not canonical base64. */
export function base64Size(data: string): number | null {
  if (data.length % 4 !== 0) return null;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const body = data.slice(0, data.length - padding);
  if (/[^A-Za-z0-9+/]/.test(body)) return null;
  // The unused bits of the last character must be zero.
  if (padding === 2 && !/[AQgw]$/.test(body) || padding === 1 && !/[AEIMQUYcgkosw048]$/.test(body)) return null;
  return data.length / 4 * 3 - padding;
}

const file = { name: z.string().refine((value) => safeWhatsAppName(value) === value), type: z.string().refine(isSupportedMedia), size: count };
/** The extension of the name wins over the declared type, as in the rest of Warden. */
const typeFits = (f: { name: string; type: string }) => (mediaType(f.name, "") ?? f.type) === f.type;
const attachmentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("bytes"), ...file, data: z.string().max(BRIDGE_LIMITS.maxAttachmentBase64) }).refine((r) => typeFits(r) && base64Size(r.data) === r.size),
  z.strictObject({ kind: z.literal("text"), ...file, text: z.strictObject({ status: z.enum(["ok", "unsupported", "failed", "timeout", "busy", "unavailable"]), chars: count, truncated: z.boolean(),
    text: z.string().optional() }).refine((t) => t.status === "ok" ? t.text !== undefined && t.chars === t.text.length : t.text === undefined) }).refine(typeFits),
  z.strictObject({ kind: z.literal("too_large"), size: count }),
  z.strictObject({ kind: z.literal("missing") }),
]);

/** A result must answer its own request: nothing outside the scope, the limits and the format that the request gave. */
function fits(args: WhatsAppOperation, result: unknown): boolean {
  switch (args.op) {
    case "listChats": {
      const list = result as WhatsAppResults["listChats"];
      return unique(list.map((c) => c.uri)) && (args.includeArchived || list.every((c) => !c.archived));
    }
    case "search": {
      const scope = new Set(args.filter.chats);
      const list = result as WhatsAppResults["search"];
      return list.length <= args.filter.limit && list.every((m) => scope.has(m.chat));
    }
    case "read": {
      const list = result as WhatsAppResults["read"];
      return list.length <= args.range.limit && list.every((m) => m.chat === args.chat);
    }
    case "since": {
      const scope = new Set(args.chats);
      const list = result as WhatsAppResults["since"];
      return unique(list.map((e) => e.chat.uri)) && list.every((e) => scope.has(e.chat.uri) && e.messages.length <= args.perChat && (args.includeArchived || !e.chat.archived));
    }
    case "attachment": {
      const r = result as WireAttachment;
      if (r.kind === "missing") return true;
      if (r.kind === "too_large") return r.size > args.maxBytes;
      return r.size <= args.maxBytes && (r.kind === "text") === (args.format === "text");
    }
  }
}

const RESULT_SCHEMA = Object.freeze({
  listChats: z.array(chatSchema), search: z.array(messageSchema), read: z.array(messageSchema), since: z.array(digestSchema), attachment: attachmentSchema,
});

/**
 * The result of one request, checked against that request. The matching correlation ID alone proves nothing.
 * A message or digest result over its own byte limit gives PAYLOAD_TOO_LARGE.
 */
export function validateWhatsAppResult<A extends WhatsAppOperation>(args: A, result: unknown): WhatsAppResults[A["op"]] {
  const value = check(RESULT_SCHEMA[args.op] as z.ZodType, result, "PROTOCOL_ERROR");
  if (!fits(args, value)) throw new BridgeError("PROTOCOL_ERROR");
  if ((args.op === "search" || args.op === "read" || args.op === "since") && utf8Bytes(JSON.stringify(value)) > BRIDGE_LIMITS.maxResultBytes) throw new BridgeError("PAYLOAD_TOO_LARGE");
  return value as WhatsAppResults[A["op"]];
}

/* ---------- Beeper ---------- */

const beeperId = z.string().refine(isBeeperId);
const beeperChat = z.string().refine((uri) => parseBeeperChat(uri) !== null);
const accounts = z.array(beeperId).max(BEEPER_LIMITS.maxAccounts).refine(unique);
const denyChats = z.array(beeperChat).max(BEEPER_LIMITS.maxDenyChats).refine(unique);
const words = z.string().max(BEEPER_LIMITS.maxQueryChars).refine((v) => v.trim().length > 0);
const cursor = z.string().max(BEEPER_LIMITS.maxCursorChars).regex(/^[A-Za-z0-9_-]+$/);

/** An ID of the server. The Mac only compares it. */
const writeId = z.string().max(BEEPER_LIMITS.maxIdChars).regex(/^[\x21-\x7e]+$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
/** The owner approves the text that they see, so a hidden character is refused on both sides. */
const writeText = z.string().refine((value) => { const found = checkText(value); return "text" in found && found.text === value; });
const ownerApproval = z.strictObject({ kind: z.literal("owner_approved"), approvalId: writeId, contentHash: digest, expiresAt: time });
const draftPolicy = z.strictObject({ kind: z.literal("draft_policy"), requestId: writeId, contentHash: digest, expiresAt: time });

const beeperSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("listAccounts") }),
  z.strictObject({ op: z.literal("listChats"), accounts, denyChats, query: words.optional(), limit: positive.max(BEEPER_LIMITS.maxChats), cursor: cursor.optional() }),
  z.strictObject({ op: z.literal("getChat"), chat: beeperChat }),
  z.strictObject({ op: z.literal("search"), accounts, denyChats, chat: beeperChat.optional(), query: words, after: time.optional(), before: time.optional(), limit: positive.max(BEEPER_LIMITS.maxSearch), cursor: cursor.optional() })
    .refine((args) => ordered({ since: args.after, until: args.before }) && (args.chat === undefined || args.accounts.includes(parseBeeperChat(args.chat)?.account ?? ""))),
  z.strictObject({ op: z.literal("read"), chat: beeperChat, limit: positive.max(BEEPER_LIMITS.maxRead), cursor: cursor.optional() }),
  z.strictObject({ op: z.literal("createDraft"), requestId: writeId, chat: beeperChat, text: writeText, authorization: z.discriminatedUnion("kind", [ownerApproval, draftPolicy]) })
    .refine((args) => args.authorization.kind !== "draft_policy" || args.authorization.requestId === args.requestId),
  z.strictObject({ op: z.literal("sendDraft"), requestId: writeId, chat: beeperChat, text: writeText, participantsHash: digest, draftFingerprint: digest, authorization: ownerApproval }),
  z.strictObject({ op: z.literal("sendMessage"), requestId: writeId, chat: beeperChat, text: writeText, participantsHash: digest, authorization: ownerApproval }),
]);

/** A write names an approval of the owner. Only a new draft can have a grant of the draft policy in its place. */
function authorized(args: BeeperWriteOperation): boolean {
  // The arguments can come unchecked from the wire.
  const given: unknown = args.authorization;
  if (!given || typeof given !== "object") return false;
  const { kind, approvalId } = given as { kind?: unknown; approvalId?: unknown };
  return kind === "owner_approved" ? typeof approvalId === "string" && approvalId !== "" : args.op === "createDraft" && kind === "draft_policy";
}

/**
 * The authorization of a write, against the exact write and the clock of the caller. The Mac calls it before each write, whatever the
 * server checked. The end is strict: an approval has no clock tolerance. It does not know if an ID was used before.
 * `now`: a function is read last, after the hash, so the time of the hash counts too.
 */
export function checkBeeperAuthorization(args: BeeperWriteOperation, now: number | (() => number)): void {
  if (!authorized(args)) throw new BridgeError("APPROVAL_REQUIRED");
  if (args.authorization.contentHash !== beeperWriteContentHash(args)) throw new BridgeError("CONTENT_HASH_MISMATCH");
  // A time that nobody can read is not in the future.
  if (!(Date.parse(args.authorization.expiresAt) > (typeof now === "function" ? now() : now))) throw new BridgeError("APPROVAL_EXPIRED");
}

/** A Beeper tool with one of its own operations and valid arguments. The static lists decide first, then the authorization, then the arguments. */
export function parseBeeperOperation(tool: string, args: unknown): { tool: BeeperTool; args: BeeperOperation } {
  const op = args && typeof args === "object" ? (args as { op?: unknown }).op : undefined;
  const allowed: readonly string[] = Object.hasOwn(BEEPER_TOOL_OPERATIONS, tool) ? BEEPER_TOOL_OPERATIONS[tool as BeeperTool] : [];
  if (typeof op !== "string" || !allowed.includes(op)) throw new BridgeError("FORBIDDEN_OPERATION");
  if (isBeeperWrite(args as { op: string }) && !authorized(args as BeeperWriteOperation)) throw new BridgeError("APPROVAL_REQUIRED");
  return { tool: tool as BeeperTool, args: check(beeperSchema, args, "INVALID_REQUEST") as BeeperOperation };
}

const shortName = z.string().max(BEEPER_LIMITS.maxNameChars);
const chatFields = { uri: beeperChat, network: shortName, title: shortName, kind: z.enum(["person", "group"]), participants: z.array(shortName).max(BEEPER_LIMITS.maxParticipants),
  participantCount: count, lastActivityAt: time.nullable() };
const beeperChatSchema = z.strictObject(chatFields);
const beeperDetails = z.strictObject({ ...chatFields, people: z.array(z.strictObject({ id: beeperId, name: shortName, named: z.boolean(), handles: z.array(shortName).max(3), self: z.boolean() })),
  participantsComplete: z.boolean(), participantsHash: digest.nullable(), hasDraft: z.boolean(), draftFingerprint: digest.nullable(), isMerged: z.boolean(), isReadOnly: z.boolean(), maxTextChars: count.nullable(), sameName: z.enum(["distinct", "alike"]).nullable() })
  .refine((chat) => chat.participantsComplete ? chat.participantsHash === participantsHash(chat.people) : chat.participantsHash === null && !chat.people.length)
  .refine((chat) => chat.hasDraft || chat.draftFingerprint === null);
const draftReceipt = z.strictObject({ chat: beeperChat, accountId: beeperId, hasDraft: z.literal(true), draftFingerprint: digest.nullable(), participantsHash: digest.nullable() });
const sentSchema = z.strictObject({ sent: z.literal(true), chat: beeperChat, messageId: beeperId });
const beeperMessages = z.strictObject({ next: cursor.nullable(), messages: z.array(z.strictObject({ chat: beeperChat, chatTitle: shortName, from: shortName, fromOwner: z.boolean(), at: time.nullable(),
  text: z.string().max(BEEPER_LIMITS.maxTextChars).nullable(), textTruncated: z.boolean(), type: shortName.nullable(), attachments: count })) });
const BEEPER_RESULT_SCHEMA = Object.freeze({
  listAccounts: z.array(z.strictObject({ account: beeperId, network: shortName })), listChats: z.strictObject({ chats: z.array(beeperChatSchema), next: cursor.nullable() }),
  getChat: z.union([beeperChatSchema, beeperDetails]), search: beeperMessages, read: beeperMessages,
  createDraft: draftReceipt, sendDraft: sentSchema, sendMessage: sentSchema,
});

/** A result must answer its own request, as for WhatsApp. */
function beeperFits(args: BeeperOperation, result: unknown): boolean {
  const inScope = (scope: { accounts: string[]; denyChats: string[] }) => {
    const [open, denied] = [new Set(scope.accounts), new Set(scope.denyChats)];
    return (uri: string) => open.has(parseBeeperChat(uri)!.account) && !denied.has(uri);
  };
  switch (args.op) {
    case "listAccounts": return unique((result as BeeperResults["listAccounts"]).map((a) => a.account));
    case "listChats": {
      const uris = (result as { chats: BeeperChatRef[] }).chats.map((c) => c.uri);
      return uris.length <= args.limit && unique(uris) && uris.every(inScope(args));
    }
    case "getChat": return (result as BeeperChatRef).uri === args.chat;
    case "createDraft": {
      const { chat, accountId } = result as BeeperDraftReceipt;
      return chat === args.chat && accountId === parseBeeperChat(args.chat)!.account;
    }
    case "sendDraft": case "sendMessage": return (result as BeeperSent).chat === args.chat;
    case "search": {
      const { messages } = result as { messages: BeeperMessage[] };
      const open = inScope(args);
      return messages.length <= args.limit && messages.every((m) => open(m.chat) && (args.chat === undefined || m.chat === args.chat));
    }
    case "read": {
      const { messages } = result as { messages: BeeperMessage[] };
      return messages.length <= args.limit && messages.every((m) => m.chat === args.chat);
    }
  }
}

/** The result of one Beeper request, checked against that request. A result over the byte limit gives PAYLOAD_TOO_LARGE. */
export function validateBeeperResult<A extends BeeperOperation>(args: A, result: unknown): BeeperResults[A["op"]] {
  const value = check(BEEPER_RESULT_SCHEMA[args.op] as z.ZodType, result, "PROTOCOL_ERROR");
  if (!beeperFits(args, value)) throw new BridgeError("PROTOCOL_ERROR");
  if (utf8Bytes(JSON.stringify(value)) > BRIDGE_LIMITS.maxResultBytes) throw new BridgeError("PAYLOAD_TOO_LARGE");
  return value as BeeperResults[A["op"]];
}
